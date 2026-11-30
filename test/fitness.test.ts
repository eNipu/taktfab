import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, fitnessRows, observeOutcomes, summarize, type FitnessRow } from "../src/fitness";
import { Foreman } from "../src/foreman";
import { registerScripted, Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { lintConfig } from "../src/lint";
import { gitOk, sh } from "../src/proc";
import { route, sampleBeta, seeded } from "../src/router";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

const SPEC = (repo: string) => ({ goal: "Make add() return the sum of two numbers", repo, testCmd: "bun test tests", testDir: "tests" });
const OBJ = { quality: 1, cost: 0.3, latency: 0.1 };
const GOOD = "export const add = (a, b) => a + b;\n";

const row = (arm: string, reward: number | null, over: Partial<FitnessRow> = {}): FitnessRow => ({
  run: "r", role: "builder", taskType: "feature", language: "javascript", size: "s", bucket: "feature/javascript/s",
  arm, harness: arm, family: "x", reward,
  outcome: { testsPassed: true, sealIntact: true, accepted: reward !== null ? reward > 0 : null, humanEditRatio: 0, reverted7d: false },
  costUsd: 0, costSource: "local", tokensIn: 0, tokensOut: 0, ms: 0, attempts: 1, ...over,
});

const input = (rows: FitnessRow[], strategy: "bandit" | "best" | "static" = "bandit", rand = seeded(7)) => ({
  role: "builder", bucket: "feature/javascript/s", rows, strategy, objective: OBJ, perRunUsd: 3, timeoutMs: 60_000, rand,
  candidates: [{ arm: "a", family: "anthropic" }, { arm: "b", family: "qwen" }],
});

describe("router", () => {
  test("Beta sampling has the right mean", () => {
    const r = seeded(1);
    let s = 0;
    for (let i = 0; i < 4000; i++) s += sampleBeta(8, 2, r);
    expect(s / 4000).toBeCloseTo(0.8, 1);
  });

  test("learns the arm that wins in this bucket", () => {
    const rows = [...Array(6)].flatMap(() => [row("a", 1), row("b", 0)]);
    const rand = seeded(42);
    const picks = [...Array(200)].map(() => route(input(rows, "bandit", rand)).arm);
    expect(picks.filter((p) => p === "a").length).toBeGreaterThan(190);
  });

  test("still explores when it knows nothing", () => {
    const rand = seeded(3);
    const picks = new Set([...Array(50)].map(() => route(input([], "bandit", rand)).arm));
    expect(picks).toEqual(new Set(["a", "b"]));
  });

  test("a sparse bucket borrows the role-wide record as a prior", () => {
    const elsewhere = [...Array(4)].flatMap(() => [row("a", 1, { bucket: "bugfix/python/m" }), row("b", 0, { bucket: "bugfix/python/m" })]);
    const c = route(input(elsewhere, "best"));
    expect(c.arm).toBe("a");
    expect(c.scores.a!.n).toBe(0); // nothing in this bucket yet
  });

  test("at equal quality, the cheaper agent wins", () => {
    const rows = [...Array(5)].flatMap(() => [row("a", 1, { costUsd: 2.5 }), row("b", 1, { costUsd: 0 })]);
    expect(route(input(rows, "best")).arm).toBe("b");
  });

  test("pending rows do not train it; static takes the first candidate", () => {
    const rows = [row("b", null), row("b", null)];
    expect(route(input(rows, "best")).scores.b!.n).toBe(0);
    expect(route(input([row("b", 1)], "static")).arm).toBe("a");
  });
});

describe("classifier", () => {
  test("task type, language and size from the goal and the scoped files", async () => {
    const repo = await demoRepo();
    expect(await classify("Fix the crash in login", repo, ["src/auth"])).toEqual({ taskType: "bugfix", language: "javascript", size: "s", bucket: "bugfix/javascript/s" });
    expect((await classify("Add a CSV export", repo, ["docs"])).bucket).toBe("feature/other/s");
  });
});

describe("config and lint", () => {
  test("models.prefer: [ledger] with candidates routes the role", () => {
    const cfg = testConfig({ roles: { builder: { models: { prefer: ["ledger"] }, candidates: ["claude-code", "opencode:ollama/qwen3-coder"] } } });
    expect(cfg.roles.builder!.harness).toBe("ledger");
    expect(cfg.routing.strategy).toBe("bandit");
    expect(lintConfig(cfg).map((f) => f.id)).not.toContain("PY010");
  });

  test("PY019: a routed role with no candidates; PY015 checks each candidate", () => {
    expect(lintConfig(testConfig({ roles: { builder: { harness: "ledger" } } })).map((f) => f.id)).toContain("PY019");
    const commercial = testConfig({ factory: { commercial: true }, roles: { builder: { harness: "ledger", candidates: ["opencode:ollama/qwen3-coder", "claude-code"] } } });
    expect(lintConfig(commercial).filter((f) => f.id === "PY015").length).toBeGreaterThanOrEqual(1);
  });
});

// ---------- end to end with scripted agents ----------

const tester = () => new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));

function seedHistory(ledger: Ledger, arm: string, family: string, ok: boolean, n: number) {
  for (let i = 0; i < n; i++) {
    const run = `r-hist-${arm}-${i}`;
    ledger.append(run, "task.created", { spec: { goal: "old" }, budgetUsd: 3 });
    ledger.append(run, "step.done", { step: "kit", context: { taskType: "feature", language: "javascript", size: "s", bucket: "feature/javascript/s" } });
    ledger.append(run, "harness.result", { role: "builder", harness: arm, arm, family, attempt: 1, ok, costUsd: 0, ms: 10 });
    ledger.append(run, ok ? "run.done" : "run.failed", ok ? {} : { step: "build", error: "tests failing" });
  }
}

describe("routed runs", () => {
  const good = new Scripted("scripted:builder-good:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": GOOD }), 0.1);
  const bad = new Scripted("scripted:builder-bad:qwen", "qwen", () => { throw new Error("cannot do it"); });
  const sameFamily = new Scripted("scripted:builder-oai:openai", "openai", (t) => write(t.workdir, { "src/math.js": GOOD }));
  registerScripted(tester());
  for (const h of [good, bad, sameFamily]) registerScripted(h);

  const routedFactory = (candidates: string[], extra: any = {}) => {
    const cfg = testConfig({ roles: { tester: { harness: "scripted:tester:openai" }, builder: { harness: "ledger", candidates } }, ...extra });
    const ledger = new Ledger(cfg.ledgerPath);
    return { cfg, ledger, foreman: new Foreman(ledger, cfg, { rand: seeded(11) }) };
  };

  test("the router picks the builder with the better record, and the run writes a fitness row", async () => {
    const repo = await demoRepo();
    const { ledger, foreman } = routedFactory(["scripted:builder-bad:qwen", "scripted:builder-good:anthropic"]);
    seedHistory(ledger, "scripted:builder-good:anthropic", "anthropic", true, 5);
    seedHistory(ledger, "scripted:builder-bad:qwen", "qwen", false, 5);
    const id = await foreman.start({ ...SPEC(repo), scope: ["src/math.js"] });
    const s = await foreman.run(id);

    expect(s.status).toBe("done");
    expect(s.done.kit.context.bucket).toBe("feature/javascript/s");
    expect(s.done.kit.routes.builder.arm).toBe("scripted:builder-good:anthropic");
    expect(ledger.events(id).some((e) => e.type === "route.chosen")).toBe(true);
    expect(readFileSync(join(repo, "src/math.js"), "utf8")).toBe(GOOD);

    const mine = fitnessRows(ledger).filter((r) => r.run === id);
    expect(mine.map((r) => [r.role, r.arm, r.reward])).toEqual([
      ["tester", "scripted:tester:openai", 1],
      ["builder", "scripted:builder-good:anthropic", 1],
    ]);
    expect(mine[1]!.costUsd).toBeCloseTo(0.1);
    const best = summarize(fitnessRows(ledger)).find((a) => a.role === "builder")!;
    expect(best.arm).toBe("scripted:builder-good:anthropic");
    expect(best.n).toBe(6);
  });

  test("diversity is a hard constraint: a same-family builder is never picked", async () => {
    const repo = await demoRepo();
    const { ledger, foreman } = routedFactory(["scripted:builder-oai:openai", "scripted:builder-good:anthropic"]);
    seedHistory(ledger, "scripted:builder-oai:openai", "openai", true, 10);
    const s = await foreman.run(await foreman.start(SPEC(repo)));
    expect(s.done.kit.routes.builder.arm).toBe("scripted:builder-good:anthropic");
    expect(Object.keys(s.done.kit.routes.builder.scores)).toEqual(["scripted:builder-good:anthropic"]);
  });

  test("a failed builder scores 0 for that arm", async () => {
    const repo = await demoRepo();
    const { ledger, foreman } = routedFactory(["scripted:builder-bad:qwen"]);
    const id = await foreman.start(SPEC(repo));
    const s = await foreman.run(id);
    expect(s.status).toBe("failed");
    const rows = fitnessRows(ledger).filter((r) => r.run === id);
    expect(rows.find((r) => r.role === "builder")!.reward).toBe(0);
    expect(rows.find((r) => r.role === "tester")!.reward).toBeNull(); // not the tester's fault
  });
});

describe("late outcomes", () => {
  test("human edits lower the reward and a revert zeroes it", async () => {
    const repo = await demoRepo();
    const cfg = testConfig();
    const ledger = new Ledger(cfg.ledgerPath);
    const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t) =>
      write(t.workdir, { "src/math.js": "export const add = (a, b) => {\n  const sum = a + b;\n  return sum;\n};\n" }));
    const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester() : builder) });
    const id = await foreman.start(SPEC(repo));
    const s = await foreman.run(id);
    expect(s.status).toBe("done");
    const reward = () => fitnessRows(ledger).find((r) => r.run === id && r.role === "builder")!.reward;
    expect(reward()).toBe(1);

    const human = ["git", "-c", "user.name=Human", "-c", "user.email=h@example.com", "-c", "commit.gpgsign=false"];
    write(repo, { "src/math.js": "export const add = (a, b) => {\n  return a + b;\n};\n" });
    expect((await sh([...human, "commit", "-qam", "tidy add"], { cwd: repo })).code).toBe(0);
    const seen = await observeOutcomes(ledger);
    expect(seen.length).toBe(1);
    expect(seen[0]!.humanEditRatio).toBeGreaterThan(0);
    expect(seen[0]!.final).toBe(false);
    expect(reward()).toBeLessThan(1);
    expect((await observeOutcomes(ledger)).length).toBe(0); // nothing new

    const merge = s.done.merge.commit as string;
    expect((await sh([...human, "revert", "--no-edit", "HEAD"], { cwd: repo })).code).toBe(0); // undo the tidy-up, then the merge
    expect((await sh([...human, "revert", "--no-edit", "-m", "1", merge], { cwd: repo })).code).toBe(0);
    await observeOutcomes(ledger);
    expect(reward()).toBe(0);

    // after 7 days the observation is final and is never repeated
    const later = Date.now() + 8 * 24 * 3600_000;
    expect((await observeOutcomes(ledger, later))[0]!.final).toBe(true);
    expect((await observeOutcomes(ledger, later)).length).toBe(0);
    expect(await gitOk(["log", "-1", "--format=%an"], repo)).toBe("Human");
  });
});

describe("daily budget", () => {
  const builder = () => new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": GOOD }), 0.2);

  test("opens a G-day gate when today's spend is over, continues after approval", async () => {
    const repo = await demoRepo();
    const cfg = testConfig({ budgets: { per_run_usd: 3, per_day_usd: 1 } });
    const ledger = new Ledger(cfg.ledgerPath);
    ledger.append("r-earlier", "harness.result", { role: "builder", harness: "x", costUsd: 1.5 });
    const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester() : builder()) });
    const s = await foreman.run(await foreman.start(SPEC(repo)));
    expect(s.status).toBe("waiting");
    expect(s.current).toBe("seal"); // stopped before any agent ran
    const g = s.gates.find((x) => x.kind === "G-day")!;
    expect(g.title).toContain("Daily budget reached");
    const done = await foreman.approve(g.id, "test");
    expect(done.status).toBe("done");
    expect(foreman.daily().limitUsd).toBe(2);
  });

  test("on_exceed: stop fails the run instead", async () => {
    const repo = await demoRepo();
    const cfg = testConfig({ budgets: { per_run_usd: 3, per_day_usd: 1, on_exceed: "stop" } });
    const ledger = new Ledger(cfg.ledgerPath);
    ledger.append("r-earlier", "harness.result", { role: "builder", harness: "x", costUsd: 1 });
    const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester() : builder()) });
    const s = await foreman.run(await foreman.start(SPEC(repo)));
    expect(s.status).toBe("failed");
    expect(s.error).toContain("Daily budget reached");
  });

  test("spend from another day does not count", async () => {
    const cfg = testConfig({ budgets: { per_run_usd: 3, per_day_usd: 1 } });
    const ledger = new Ledger(cfg.ledgerPath);
    ledger.append("r-earlier", "harness.result", { role: "builder", harness: "x", costUsd: 5 });
    const tomorrow = new Foreman(ledger, cfg, { now: () => new Date(Date.now() + 26 * 3600_000) });
    expect(tomorrow.daily().spentUsd).toBe(0);
  });
});
