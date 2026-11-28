import { describe, expect, test } from "bun:test";
import { fitnessRows } from "../src/fitness";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { loadConfig } from "../src/config";
import { riskScore } from "../src/risk";
import { cvssToSeverity, parseGitleaks, parseOsv, parseSemgrep, parseTrivy, type Scanner, type SecFinding } from "../src/security";
import { gitOk, sh } from "../src/proc";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

const SPEC = (repo: string) => ({ goal: "Make add() return the sum of two numbers", repo, testCmd: "bun test tests", testDir: "tests" });
const GOOD = "export const add = (a, b) => a + b;\n";
const tester = () => new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
const builder = (extra: Record<string, string> = {}) =>
  new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": GOOD, ...extra }));

const finding = (severity: SecFinding["severity"], over: Partial<SecFinding> = {}): SecFinding =>
  ({ scanner: "fake", rule: "r1", severity, title: `a ${severity} thing`, file: "src/math.js", line: 1, key: `fake:${severity}`, ...over });

const fake = (out: SecFinding[] | Error, id = "fake"): Scanner & { seen: string[][] } => {
  const seen: string[][] = [];
  return {
    id, seen,
    available: async () => true,
    scan: async (c) => { seen.push(c.files); if (out instanceof Error) throw out; return { findings: out }; },
  };
};

function factory(scanners: Scanner[] | undefined, b = builder(), cfgOver: any = {}) {
  const cfg = testConfig(cfgOver);
  const ledger = new Ledger(cfg.ledgerPath);
  return { cfg, ledger, foreman: new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester() : b), scanners }) };
}

describe("parsers", () => {
  test("gitleaks: critical, and the secret never reaches the finding", () => {
    const [f] = parseGitleaks([{ RuleID: "aws-access-token", File: "cfg.js", StartLine: 3, Secret: "AKIAZ7Q3XW4PLKD2MNVA", Match: "k = AKIAZ7Q3XW4PLKD2MNVA" }]);
    expect(f).toMatchObject({ scanner: "gitleaks", severity: "critical", file: "cfg.js", line: 3 });
    expect(JSON.stringify(f)).not.toContain("AKIA");
  });

  test("semgrep: old and new severity words", () => {
    const fs = parseSemgrep({ results: [
      { check_id: "js.eval", path: "a.js", start: { line: 4 }, extra: { severity: "ERROR", message: "eval of user input\nmore" } },
      { check_id: "js.weak", path: "b.js", start: { line: 1 }, extra: { severity: "LOW", message: "weak" } },
    ] });
    expect(fs.map((f) => [f.severity, f.title])).toEqual([["high", "eval of user input"], ["low", "weak"]]);
  });

  test("osv-scanner: one finding per group, CVE alias and CVSS severity", () => {
    const fs = parseOsv({ results: [{ source: { path: "/x/package-lock.json" }, packages: [{
      package: { name: "lodash", version: "4.17.15", ecosystem: "npm" },
      vulnerabilities: [{ id: "GHSA-35jh-r3h4-6jhm", summary: "Command Injection in lodash" }],
      groups: [{ ids: ["GHSA-35jh-r3h4-6jhm"], aliases: ["CVE-2021-23337", "GHSA-35jh-r3h4-6jhm"], max_severity: "7.2" }],
    }] }] });
    expect(fs).toEqual([{
      scanner: "osv-scanner", rule: "GHSA-35jh-r3h4-6jhm", severity: "high", title: "lodash@4.17.15: Command Injection in lodash",
      file: "package-lock.json", vuln: "CVE-2021-23337", package: "npm/lodash@4.17.15", key: "osv:npm/lodash:GHSA-35jh-r3h4-6jhm",
    }]);
  });

  test("trivy: failed misconfigurations only", () => {
    const fs = parseTrivy({ Results: [{ Target: "Dockerfile", Misconfigurations: [
      { AVDID: "AVD-DS-0002", Title: "Image user should not be root", Severity: "HIGH", Status: "FAIL", CauseMetadata: { StartLine: 1 } },
      { AVDID: "AVD-DS-0001", Title: "ok", Severity: "MEDIUM", Status: "PASS" },
    ] }] });
    expect(fs.map((f) => [f.rule, f.severity, f.line])).toEqual([["AVD-DS-0002", "high", 1]]);
  });

  test("CVSS buckets", () => {
    expect([9.8, 7.2, 5.3, 2, NaN].map(cvssToSeverity)).toEqual(["critical", "high", "medium", "low", "medium"]);
  });
});

describe("config", () => {
  test("the example config takes its scanners from the security role and its threshold from G_sec", () => {
    const c = loadConfig(new URL("../factory.example.yaml", import.meta.url).pathname);
    expect(c.security.scanners).toEqual(["semgrep", "gitleaks", "osv-scanner", "trivy"]);
    expect(c.security.blockAt).toBe("high");
  });

  test("block_at and an explicit scanner list", () => {
    const c = testConfig({ security: { scanners: ["gitleaks", "nope"], block_at: "medium" } });
    expect(c.security).toMatchObject({ scanners: ["gitleaks"], blockAt: "medium" });
  });

  test("risk rises with security findings", () => {
    const base = { env: "dev" as const, filesChanged: ["a.js"], newDependencies: 0, externalEffect: false, testCoverageOfDiff: 1 };
    expect(riskScore({ ...base, securityFindings: 2 }).score - riskScore(base).score).toBe(10);
  });
});

describe("the scan step", () => {
  test("a high finding stops the line at G-sec; approval merges and the risk counts it", async () => {
    const repo = await demoRepo();
    const sc = fake([finding("high")]);
    const { foreman, ledger } = factory([sc]);
    const id = await foreman.start(SPEC(repo));
    const s = await foreman.run(id);
    expect(s.status).toBe("waiting");
    const g = s.gates.find((x) => x.kind === "G-sec")!;
    expect(g.title).toContain("1 security finding at or above high");
    expect(g.reasons).toEqual(["high · fake · a high thing (src/math.js:1)"]);
    expect(sc.seen[0]).toEqual(["src/math.js", "tests/add.test.js"]);

    const done = await foreman.approve(g.id, "test");
    expect(done.status).toBe("done");
    expect(done.done.scan).toMatchObject({ blocking: 1, approvedBy: "test" });
    expect(done.done.gate.risk).toBeGreaterThan(0);
    expect(sc.seen.length).toBe(1); // not rescanned after approval
    expect(ledger.verify().ok).toBe(true);
  });

  test("rejecting G-sec fails the run and charges the builder", async () => {
    const repo = await demoRepo();
    const { foreman, ledger } = factory([fake([finding("critical")])]);
    const id = await foreman.start(SPEC(repo));
    const s = await foreman.run(id);
    const r = foreman.reject(s.gates[0]!.id, "test", "leaks a key");
    expect(r.status).toBe("failed");
    expect(r.error).toBe("rejected at G-sec: leaks a key");
    expect(fitnessRows(ledger).find((x) => x.run === id && x.role === "builder")!.reward).toBe(0);
  });

  test("findings below the threshold pass, and feed the merge risk", async () => {
    const repo = await demoRepo();
    const { foreman } = factory([fake([finding("medium"), finding("low", { key: "fake:low" })])]);
    const s = await foreman.run(await foreman.start(SPEC(repo)));
    expect(s.status).toBe("done");
    expect(s.done.scan.counts).toEqual({ medium: 1, low: 1 });
  });

  test("a crashing scanner is a warning, not a pass in silence", async () => {
    const repo = await demoRepo();
    const { foreman } = factory([fake(new Error("boom"), "semgrep")]);
    const s = await foreman.run(await foreman.start(SPEC(repo)));
    expect(s.status).toBe("done");
    expect(s.warnings.some((w) => w.startsWith("PY020: semgrep failed"))).toBe(true);
  });

  test("no scanner installed: warns", async () => {
    const repo = await demoRepo();
    const missing: Scanner = { id: "trivy", available: async () => false, scan: async () => ({ findings: [] }) };
    const { foreman } = factory([missing]);
    const s = await foreman.run(await foreman.start(SPEC(repo)));
    expect(s.warnings.some((w) => w.includes("no security scanner is installed"))).toBe(true);
  });
});

// ---------- the real tools, when this machine has them ----------

const installed = async (bin: string) => (await sh(["sh", "-c", `command -v ${bin}`])).code === 0;
const HAS_GITLEAKS = await installed("gitleaks");
const HAS_OSV = await installed("osv-scanner") && !process.env.TF_OFFLINE;
const KEY = "AKIAZ7Q3XW4PLKD2MNVA";

describe("real scanners", () => {
  test.skipIf(!HAS_GITLEAKS)("gitleaks blocks a committed AWS key, and the key never enters the ledger", async () => {
    const repo = await demoRepo();
    const leaky = builder({ "src/config.js": `export const awsKey = "${KEY}";\n` });
    const { foreman, ledger } = factory(undefined, leaky, { security: { scanners: ["gitleaks"] } });
    const id = await foreman.start(SPEC(repo));
    const s = await foreman.run(id);
    expect(s.status).toBe("waiting");
    expect(s.gates[0]!.reasons!.join(" ")).toContain("aws-access-token");
    expect(JSON.stringify(ledger.events())).not.toContain(KEY);
  }, 30_000);

  test.skipIf(!HAS_GITLEAKS)("gitleaks ignores secrets already in the base", async () => {
    const repo = await demoRepo();
    write(repo, { "old.js": `export const k = "${KEY}";\n` });
    await gitOk(["add", "-A"], repo);
    await gitOk(["commit", "-qm", "old secret"], repo);
    const { foreman } = factory(undefined, builder(), { security: { scanners: ["gitleaks"] } });
    const s = await foreman.run(await foreman.start(SPEC(repo)));
    expect(s.status).toBe("done");
    expect(s.done.scan.counts).toEqual({});
  }, 30_000);

  const LOCK = (v: string) => JSON.stringify({ name: "demo", lockfileVersion: 3, packages: { "": { name: "demo" }, "node_modules/lodash": { version: v } } });

  test.skipIf(!HAS_OSV)("osv-scanner blocks a newly added vulnerable package, but not one the base had", async () => {
    const repo = await demoRepo();
    const adds = builder({ "package-lock.json": LOCK("4.17.15") });
    const { foreman } = factory(undefined, adds, { security: { scanners: ["osv-scanner"] } });
    const s = await foreman.run(await foreman.start(SPEC(repo)));
    expect(s.status).toBe("waiting");
    expect(s.gates[0]!.reasons!.join(" ")).toContain("lodash@4.17.15");

    const repo2 = await demoRepo();
    write(repo2, { "package-lock.json": LOCK("4.17.15") });
    await gitOk(["add", "-A"], repo2);
    await gitOk(["commit", "-qm", "old lodash"], repo2);
    const touches = builder({ "package-lock.json": LOCK("4.17.15") + "\n" });
    const f2 = factory(undefined, touches, { security: { scanners: ["osv-scanner"] } });
    const s2 = await f2.foreman.run(await f2.foreman.start(SPEC(repo2)));
    expect(s2.status).toBe("done");
    expect(s2.done.scan.scanners["osv-scanner"]).toContain("already in the base");
  }, 60_000);
});
