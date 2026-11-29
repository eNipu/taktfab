import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Foreman } from "../src/foreman";
import { Scripted, type Harness } from "../src/harness";
import { Ledger } from "../src/ledger";
import { deployWithCanary, deployerAvailable, doraMetrics, makeDeployer, triageIncident, type Deployer } from "../src/ops";
import { ADD_TEST, demoRepo, testConfig, tmp, write } from "./helpers";

// ---------- fakes ----------

/** A fake `kamal` CLI on PATH: logs every invocation to $FAKE_KAMAL_LOG. */
function fakeKamal() {
  const dir = tmp("kamal-bin-");
  write(dir, {
    kamal: `#!${process.execPath}
const fs = await import("node:fs");
const log = process.env.FAKE_KAMAL_LOG!;
if (process.argv[2] === "version") { console.log("kamal 2.3.0 (fake)"); process.exit(0); }
fs.appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2), env: { dest: process.env.KAMAL_DESTINATION, canary: process.env.CANARY_PERCENT, rev: process.env.TAKTFAB_REVISION } }) + "\\n");
process.exit(0);
`,
  });
  chmodSync(join(dir, "kamal"), 0o755);
  const log = join(dir, "calls.jsonl");
  process.env.FAKE_KAMAL_LOG = log;
  const oldPath = process.env.PATH ?? "";
  process.env.PATH = `${dir}:${oldPath}`;
  return { log, restore: () => { process.env.PATH = oldPath; delete process.env.FAKE_KAMAL_LOG; } };
}

/** A fake deploy-hook HTTP server: records POSTs, /health answers 200 (or 500 when told). */
function fakeHook() {
  const calls: any[] = [];
  let healthOk = true;
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url);
      if (u.pathname === "/health") return new Response(healthOk ? "ok" : "down", { status: healthOk ? 200 : 500 });
      calls.push({ path: u.pathname, body: await req.json().catch(() => null), secret: req.headers.get("x-taktfab-secret") });
      return Response.json({ ok: true });
    },
  });
  return { srv, calls, setHealth: (ok: boolean) => { healthOk = ok; }, base: `http://127.0.0.1:${srv.port}`, stop: () => srv.stop(true) };
}

/** A fake deployer injected into the Foreman. */
class FakeDeployer implements Deployer {
  readonly id = "fake";
  calls: Array<Record<string, any>> = [];
  constructor(public failDeploy = false) {}
  available() { return Promise.resolve(true); }
  deploy(_t: any, o: any) { this.calls.push({ op: "deploy", ...o }); return Promise.resolve({ ok: !this.failDeploy, detail: this.failDeploy ? "boom" : "ok", ms: 1, code: this.failDeploy ? 1 : 0 }); }
  rollback(_t: any, o: any) { this.calls.push({ op: "rollback", ...o }); return Promise.resolve({ ok: true, detail: "rolled back", ms: 1 }); }
}

const tester = () => new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
const goodBuilder = () => new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }), 0.4);

function opsFactory(cfgOverrides: any, deps: Partial<ConstructorParameters<typeof Foreman>[2]> = {}) {
  const cfg = testConfig(cfgOverrides);
  const ledger = new Ledger(cfg.ledgerPath);
  const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester() : goodBuilder()), ...deps });
  return { cfg, ledger, foreman };
}

// raw factory.yaml keys (snake_case) — normalize() maps them to the config object
const webhookTarget = (base: string) => ({
  adapter: "webhook", url: `${base}/hook`, health_url: `${base}/health`, max_error_rate: 0.01,
});

// ---------- deployers ----------

describe("M4 ops: deployer adapters", () => {
  test("kamal CLI adapter: availability, deploy args, rollback, env pass-through", async () => {
    const fake = fakeKamal();
    try {
      const d = makeDeployer("kamal");
      expect(await d.available({ adapter: "kamal" } as any)).toBe(true);
      const t = { name: "prod", adapter: "kamal", destination: "production", args: ["--skip-push"], env: { KAMAL_DESTINATION: "production" }, maxErrorRate: 0.01 } as any;
      const r = await d.deploy(t, { revision: "abc123", canaryPercent: 5 });
      expect(r.ok).toBe(true);
      await d.rollback(t, { revision: "abc123" });
      const calls = readFileSync(fake.log, "utf8").trim().split("\n").map(JSON.parse);
      expect(calls[0].argv).toEqual(["deploy", "--destination", "production", "--skip-push"]);
      expect(calls[0].env).toEqual({ dest: "production", canary: "5", rev: "abc123" });
      expect(calls[1].argv[0]).toBe("rollback");
      expect(calls[1].argv).toContain("abc123");
      const avail = await deployerAvailable(t);
      expect(avail.ok).toBe(true);
    } finally { fake.restore(); }
  });

  test("webhook adapter: POSTs deploy/rollback with the secret header; availability via health", async () => {
    const hook = fakeHook();
    try {
      const t = { name: "staging", adapter: "webhook", url: `${hook.base}/hook`, apiKey: "s3cret", healthUrl: `${hook.base}/health`, maxErrorRate: 0.01 } as any;
      expect((await deployerAvailable(t)).ok).toBe(true);
      const d = makeDeployer("webhook");
      await d.deploy(t, { revision: "deadbeef", canaryPercent: 25 });
      await d.rollback(t, { revision: "deadbeef" });
      expect(hook.calls.length).toBe(2);
      expect(hook.calls[0].body).toEqual({ event: "deploy", target: "staging", revision: "deadbeef", canaryPercent: 25 });
      expect(hook.calls[1].body.event).toBe("rollback");
      expect(hook.calls[0].secret).toBe("s3cret");
      hook.setHealth(false);
      expect((await deployerAvailable(t)).ok).toBe(false);
    } finally { hook.stop(); }
  });

  test("coolify adapter over HTTP API", async () => {
    const calls: any[] = [];
    const srv = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: async (req) => {
        const u = new URL(req.url);
        calls.push({ path: u.pathname, q: u.search, auth: req.headers.get("authorization"), body: await req.json().catch(() => null) });
        if (u.pathname === "/api/v1/health") return new Response("ok");
        return Response.json({ status: "ok" });
      },
    });
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const t = { name: "prod", adapter: "coolify", url: base, apiKey: "tok", uuid: "app-1", maxErrorRate: 0.01 } as any;
      expect((await deployerAvailable(t)).ok).toBe(true);
      const d = makeDeployer("coolify");
      const r = await d.deploy(t, { revision: "abc", canaryPercent: 5 });
      expect(r.ok).toBe(true);
      await d.rollback(t, {});
      expect(calls[1].path).toBe("/api/v1/deploy");
      expect(calls[1].q).toContain("uuid=app-1");
      expect(calls[1].auth).toBe("Bearer tok");
      expect(calls[1].body.canary_percent).toBe(5);
      expect(calls[2].path).toBe("/api/v1/applications/app-1/rollback");
    } finally { srv.stop(true); }
  });

  test("unknown adapter throws; air-gapped target with a public URL is refused", async () => {
    expect(() => makeDeployer("heroku")).toThrow(/unknown deploy adapter/);
    const t = { name: "prod", adapter: "webhook", url: "https://hooks.example.com/x", maxErrorRate: 0.01 } as any;
    const a = await deployerAvailable(t, true);
    expect(a.ok).toBe(false);
    expect(a.detail).toContain("air-gapped");
  });
});

// ---------- canary + SLO watch ----------

describe("M4 ops: canary + SLO watch", () => {
  const target = (hookBase: string) => ({ name: "prod", adapter: "webhook", url: `${hookBase}/hook`, healthUrl: `${hookBase}/health`, maxErrorRate: 0.01, args: [], env: {} });

  test("happy path: every stage deploys, 100% not watched", async () => {
    const hook = fakeHook();
    try {
      const d = new FakeDeployer();
      const res = await deployWithCanary(target(hook.base) as any, d, "rev1", { stages: [5, 25, 100], watchMs: 20, intervalMs: 5, maxFailures: 2 }, {
        probe: async () => true, sleep: async () => {},
      });
      expect(res.ok).toBe(true);
      expect(res.stages).toEqual([5, 25, 100]);
      expect(d.calls.filter((c) => c.op === "deploy").map((c) => c.canaryPercent)).toEqual([5, 25, 100]);
      expect(d.calls.some((c) => c.op === "rollback")).toBe(false);
    } finally { hook.stop(); }
  });

  test("SLO burn at 5%: auto-rollback, ok=false, burnedAt set", async () => {
    const hook = fakeHook();
    try {
      const d = new FakeDeployer();
      const res = await deployWithCanary(target(hook.base) as any, d, "rev1", { stages: [5, 25, 100], watchMs: 50, intervalMs: 5, maxFailures: 2 }, {
        probe: async () => false, // health always down
        sleep: async () => {},
      });
      expect(res.ok).toBe(false);
      expect(res.burnedAt).toBe(5);
      expect(res.detail).toContain("SLO burn");
      expect(d.calls.some((c) => c.op === "rollback")).toBe(true);
      // only the 5% deploy happened before the burn
      expect(d.calls.filter((c) => c.op === "deploy").length).toBe(1);
    } finally { hook.stop(); }
  });

  test("error-rate probe above max_error_rate is a burn too", async () => {
    const hook = fakeHook();
    try {
      const d = new FakeDeployer();
      const t = { ...target(hook.base), errorRateUrl: `${hook.base}/metrics` } as any;
      const res = await deployWithCanary(t, d, "rev1", { stages: [5, 100], watchMs: 50, intervalMs: 5, maxFailures: 2 }, {
        probe: async () => true,
        rateProbe: async () => 0.5, // 50% errors > 1%
        sleep: async () => {},
      });
      expect(res.ok).toBe(false);
      expect(res.burnedAt).toBe(5);
    } finally { hook.stop(); }
  });

  test("deploy failure at a stage stops without rollback", async () => {
    const d = new FakeDeployer(true);
    const res = await deployWithCanary({ name: "x", adapter: "webhook", url: "http://127.0.0.1:1/h", args: [], env: {}, maxErrorRate: 0.01 } as any, d, "rev", { stages: [5, 100], watchMs: 10, intervalMs: 5, maxFailures: 2 });
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("deploy at 5% failed");
    expect(d.calls.some((c) => c.op === "rollback")).toBe(false);
  });
});

// ---------- foreman: deploy step + G3 + runbooks ----------

describe("M4 foreman: deploy step, G3 gate, ops actions", () => {
  const opsCfg = (hookBase: string, extra: any = {}) => ({
    gates: { G2_merge: { when: "risk < 100" } },
    ops: {
      targets: { staging: webhookTarget(hookBase), prod: webhookTarget(hookBase) },
      canary: { stages: [5, 100], watch: "20ms", interval: "5ms", max_failures: 2 },
      ...extra,
    },
  });

  test("staging run deploys automatically after merge (L3), canary events in the ledger", async () => {
    const hook = fakeHook();
    try {
      const repo = await demoRepo();
      const dep = new FakeDeployer();
      const { cfg, ledger, foreman } = opsFactory(opsCfg(hook.base), { deployer: () => dep, probe: async () => true, sleep: async () => {} });
      const id = await foreman.start({ goal: "Make add() return the sum", repo, testCmd: "bun test tests", testDir: "tests", env: "staging" });
      const s = await foreman.run(id);
      expect(s.status).toBe("done");
      expect(s.done.deploy.env).toBe("staging");
      expect(s.done.deploy.stages).toEqual([5, 100]);
      const g3 = s.gates.find((g) => g.kind === "G3");
      expect(g3?.status).toBe("approved");
      expect(g3?.by).toContain("staging");
      const ev = ledger.events(id).find((e) => e.type === "ops.deployed");
      expect(ev?.data.revision).toHaveLength(40);
      expect(ev?.data.stages).toEqual([5, 100]);
      expect(dep.calls.filter((c) => c.op === "deploy").map((c) => c.canaryPercent)).toEqual([5, 100]);
    } finally { hook.stop(); }
  });

  test("prod run waits at G3; approve deploys; reject fails the run", async () => {
    const hook = fakeHook();
    try {
      const repo = await demoRepo();
      const dep = new FakeDeployer();
      const { ledger, foreman } = opsFactory(opsCfg(hook.base), { deployer: () => dep, probe: async () => true, sleep: async () => {} });
      const id = await foreman.start({ goal: "Make add() return the sum", repo, testCmd: "bun test tests", testDir: "tests", env: "prod" });
      let s = await foreman.run(id);
      expect(s.status).toBe("waiting");
      const g3 = s.gates.find((g) => g.kind === "G3" && g.status === "open")!;
      expect(g3).toBeTruthy();
      expect(g3.title).toContain("prod");
      expect(dep.calls.length).toBe(0); // nothing deployed before the human says yes

      s = await foreman.approve(g3.id, "human");
      expect(s.status).toBe("done");
      expect(s.done.deploy?.env).toBe("prod");
      expect(ledger.events(id).some((e) => e.type === "ops.deployed")).toBe(true);

      // rejection path
      const repo2 = await demoRepo();
      const id2 = await foreman.start({ goal: "Make add() return the sum", repo: repo2, testCmd: "bun test tests", testDir: "tests", env: "prod" });
      let s2 = await foreman.run(id2);
      const g = s2.gates.find((x) => x.kind === "G3" && x.status === "open")!;
      s2 = foreman.reject(g.id, "human", "not now");
      expect(s2.status).toBe("failed");
      expect(s2.error).toContain("rejected at G3");
    } finally { hook.stop(); }
  });

  test("prod auto-deploys below gates.G3_prod.auto_below_risk (PY027 guards the threshold)", async () => {
    const hook = fakeHook();
    try {
      const repo = await demoRepo();
      const dep = new FakeDeployer();
      const cfgOv = opsCfg(hook.base);
      cfgOv.gates.G3_prod = { approve: "auto", auto_below_risk: 100 };
      const { foreman } = opsFactory(cfgOv, { deployer: () => dep, probe: async () => true, sleep: async () => {} });
      const id = await foreman.start({ goal: "Make add() return the sum", repo, testCmd: "bun test tests", testDir: "tests", env: "prod" });
      const s = await foreman.run(id);
      expect(s.status).toBe("done");
      expect(s.done.deploy?.env).toBe("prod");
    } finally { hook.stop(); }
  });

  test("canary burn on prod fails the run and records ops.rollback", async () => {
    const hook = fakeHook();
    try {
      const repo = await demoRepo();
      const dep = new FakeDeployer();
      const { ledger, foreman } = opsFactory(opsCfg(hook.base), { deployer: () => dep, probe: async () => false, sleep: async () => {} });
      const id = await foreman.start({ goal: "Make add() return the sum", repo, testCmd: "bun test tests", testDir: "tests", env: "staging" });
      const s = await foreman.run(id);
      expect(s.status).toBe("failed");
      expect(s.error).toContain("SLO burn");
      expect(ledger.events(id).some((e) => e.type === "ops.rollback")).toBe(true);
      expect(ledger.events(id).some((e) => e.type === "ops.deploy_failed")).toBe(true);
      expect(dep.calls.some((c) => c.op === "rollback")).toBe(true);
    } finally { hook.stop(); }
  });

  test("runbook on staging runs immediately; on prod it waits at G3 and executes on approve", async () => {
    const out = join(tmp("rb-"), "out.txt");
    const cfgOv = opsCfg("http://127.0.0.1:1", {
      runbooks: {
        restart: { target: "staging", command: `echo ran-$TAKTFAB_RUN >> "$OUT"`, gate: "auto", on: ["timeout"] },
        reboot: { target: "prod", command: `echo reboot >> "$OUT"`, gate: "human", on: ["down"] },
      },
    });
    cfgOv.ops.targets.staging.env = { OUT: out };
    cfgOv.ops.targets.prod.env = { OUT: out };
    const repo = await demoRepo();
    const { ledger, foreman } = opsFactory(cfgOv, { deployer: () => new FakeDeployer(), probe: async () => true, sleep: async () => {} });

    // staging: immediate
    const id1 = await foreman.start({ goal: "runbook restart on staging", repo, testCmd: "true", testDir: ".", env: "staging", ops: { action: "restart", target: "staging" } });
    const s1 = await foreman.run(id1);
    expect(s1.status).toBe("done");
    expect(s1.done.ops?.action).toBe("restart");
    expect(existsSync(out) && readFileSync(out, "utf8")).toContain("ran-" + id1);
    expect(ledger.events(id1).find((e) => e.type === "ops.runbook")?.data.code).toBe(0);

    // prod: waits at G3, runs on approve
    const id2 = await foreman.start({ goal: "runbook reboot on prod", repo, testCmd: "true", testDir: ".", env: "prod", ops: { action: "reboot", target: "prod" } });
    let s2 = await foreman.run(id2);
    expect(s2.status).toBe("waiting");
    const g = s2.gates.find((x) => x.kind === "G3" && x.status === "open")!;
    expect(g.title).toContain("reboot");
    s2 = await foreman.approve(g.id, "human");
    expect(s2.status).toBe("done");
    expect(readFileSync(out, "utf8")).toContain("reboot");

    // unknown runbook fails
    const id3 = await foreman.start({ goal: "nope", repo, testCmd: "true", testDir: ".", env: "staging", ops: { action: "nope", target: "staging" } });
    const s3 = await foreman.run(id3);
    expect(s3.status).toBe("failed");
    expect(s3.error).toContain("unknown runbook");
  });

  test("manual ops deploy (__deploy__) to staging deploys HEAD revision", async () => {
    const hook = fakeHook();
    try {
      const repo = await demoRepo();
      const dep = new FakeDeployer();
      const { ledger, foreman } = opsFactory(opsCfg(hook.base), { deployer: () => dep, probe: async () => true, sleep: async () => {} });
      const id = await foreman.start({ goal: "deploy on staging", repo, testCmd: "true", testDir: ".", env: "staging", ops: { action: "__deploy__", target: "staging" } });
      const s = await foreman.run(id);
      expect(s.status).toBe("done");
      expect(s.done.ops.deployed).toBe("staging");
      const ev = ledger.events(id).find((e) => e.type === "ops.deployed");
      expect(ev?.data.manual).toBe(true);
      expect(dep.calls[0].revision).toHaveLength(40); // HEAD of the demo repo
    } finally { hook.stop(); }
  });
});

// ---------- incident triage + DORA ----------

describe("M4 ops: incident triage and DORA metrics", () => {
  test("triageIncident summarizes failures and proposes the matching runbook", () => {
    const cfg = testConfig({ ops: { runbooks: { restart: { name: "restart", command: "x", on: ["timeout", "5xx"] } } } });
    const ledger = new Ledger(":memory:");
    ledger.append("r1", "run.failed", { step: "build", error: "test timed out after 30s" });
    ledger.append("r2", "ops.rollback", { env: "prod", detail: "SLO burn at 25%: 5xx rate high" });
    ledger.append("r3", "quota.limited", { pool: "claude" });
    const rep = triageIncident(ledger, cfg, 24);
    expect(rep.total).toBe(3);
    expect(rep.byType["run.failed"]).toBe(1);
    expect(rep.proposed).toBe("restart");
    expect(rep.summary.join("\n")).toContain("proposed runbook");
  });

  test("doraMetrics: deploy frequency, CFR, lead time, MTTR from the ledger", () => {
    const ledger = new Ledger(":memory:");
    const t0 = Date.now() - 3600_000;
    // a merged run: created 60 min before its merge
    ledger.append("r1", "task.created", { spec: { goal: "g", repo: ".", testCmd: "t", testDir: "t" }, base: "main", budgetUsd: 3 });
    ledger.append("r1", "step.done", { step: "merge", commit: "abc" });
    ledger.append("r1", "ops.deployed", { env: "staging", revision: "abc", stages: [100] });
    ledger.append("r2", "ops.deployed", { env: "prod", revision: "def", stages: [5, 100] });
    ledger.append("r2", "ops.rollback", { env: "prod", detail: "burn" });
    // an ops (incident) run: created → done in 10 min
    const c = ledger.append("r3", "task.created", { spec: { goal: "incident", repo: ".", testCmd: "t", testDir: "t", ops: { action: "restart", target: "prod" } }, base: "main", budgetUsd: 3 });
    ledger.append("r3", "run.done", {});
    const d = doraMetrics(ledger, 30);
    expect(d.deploys).toBe(2);
    expect(d.rollbacks).toBe(1);
    expect(d.changeFailureRate).toBe(0.5);
    expect(d.deployFrequencyPerWeek).toBeCloseTo(2 / (30 / 7), 1);
    expect(d.leadTimeP50Min).not.toBeNull();
    expect(d.mttrP50Min).not.toBeNull();
    expect(d.lastDeploys.length).toBe(2);
    expect(d.lastRollbacks[0].detail).toBe("burn");
    void t0; void c;
  });
});

describe("M4 cockpit: ops endpoints", () => {
  test("/api/floor has the ops section; POST /api/ops/run waits at G3 on prod (approver token)", async () => {
    const { serve } = await import("../src/server");
    const { Commentator } = await import("../src/commentator");
    const out = join(tmp("rb-"), "out.txt");
    const cfg = testConfig({
      auth: { tokens: { phone: { token: "tok-approver", role: "approver" } }, session_secret: "s" },
      gates: { G2_merge: { when: "risk < 100" } },
      ops: {
        targets: { prod: { adapter: "webhook", url: "http://127.0.0.1:1/hook", env: { OUT: out } } },
        canary: { stages: [100] },
        runbooks: { restart: { target: "prod", command: `echo ran >> "$OUT"`, gate: "human", on: ["timeout"] } },
      },
    });
    const ledger = new Ledger(cfg.ledgerPath);
    const foreman = new Foreman(ledger, cfg, { deployer: () => new FakeDeployer(), probe: async () => true, sleep: async () => {} });
    const repo = await demoRepo();
    ledger.append("r-old", "ops.deployed", { env: "prod", revision: "abc", stages: [100], ts: undefined });
    const srv = serve(foreman, cfg, 0, new Commentator(), null);
    const base = `http://127.0.0.1:${srv.port}`;
    const H = { authorization: "Bearer tok-approver" };
    try {
      const fl = await (await fetch(`${base}/api/floor`, { headers: H })).json();
      expect(fl.ops.targets.map((t: any) => t.name)).toEqual(["prod"]);
      expect(fl.ops.runbooks.map((r: any) => r.name)).toEqual(["restart"]);
      expect(fl.ops.dora.deploys).toBe(1);
      expect(fl.steps.map((s: any) => s.step)).toContain("deploy");
      // anonymous is denied (tokens configured)
      expect((await fetch(`${base}/api/floor`)).status).toBe(401);
      // run the runbook from the cockpit → 202 + G3 gate id
      const r = await fetch(`${base}/api/ops/run/restart`, { method: "POST", headers: { ...H, "x-taktfab": "1", "content-type": "application/json" }, body: JSON.stringify({ target: "prod", repo }) });
      expect(r.status).toBe(202);
      const j: any = await r.json();
      expect(j.run).toMatch(/^r-/);
      expect(j.kind).toBe("G3");
      expect(j.gate).toMatch(/^g3-/);
      // approve it → the runbook executes
      const ap = await foreman.approve(j.gate, "cockpit");
      expect(ap.status).toBe("done");
      expect(readFileSync(out, "utf8")).toContain("ran");
      // unknown runbook → 400
      const bad = await fetch(`${base}/api/ops/run/nope`, { method: "POST", headers: { ...H, "x-taktfab": "1", "content-type": "application/json" }, body: "{}" });
      expect(bad.status).toBe(400);
      void repo;
    } finally { srv.stop(true); }
  });
});
