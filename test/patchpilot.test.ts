import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { latestFindings, patchTasks } from "../src/patchpilot";
import type { SecFinding } from "../src/security";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

const finding = (over: Partial<SecFinding> = {}): SecFinding => ({
  scanner: "osv-scanner", rule: "vuln", severity: "critical", title: "CVE-2026-1234 in lodash",
  vuln: "CVE-2026-1234", package: "lodash", key: "CVE-2026-1234:lodash", ...over,
});

describe("patch pilot: which findings become tasks", () => {
  test("only CVEs at or above the severity threshold, one task per vuln+package", () => {
    const fs = [
      finding(),
      finding({ vuln: "CVE-2026-1234", package: "lodash", key: "dup" }), // same vuln+package: deduped
      finding({ vuln: "CVE-2026-9999", package: "lodash", severity: "high" }),
      finding({ severity: "critical", vuln: undefined, package: undefined, key: "no-vuln" }), // no CVE id: not a patch task
      { scanner: "gitleaks", rule: "secret", severity: "critical", title: "hardcoded key", key: "secret" },
    ];
    const tasks = patchTasks(fs as SecFinding[]);
    expect(tasks.length).toBe(1);
    expect(tasks[0]!.vuln).toBe("CVE-2026-1234");
    expect(tasks[0]!.goal).toContain("lodash");
    expect(tasks[0]!.goal).toContain("CVE-2026-1234");
    expect(tasks[0]!.scope).toContain("package.json");
    // with minSeverity high, the high one joins
    expect(patchTasks(fs as SecFinding[], "high").length).toBe(2);
  });

  test("latestFindings takes the last scan of each run", () => {
    const ledger = new Ledger(":memory:");
    ledger.append("r-1", "scan.result", { scanner: "osv-scanner", findings: [finding({ vuln: "CVE-1" })] });
    ledger.append("r-1", "scan.result", { scanner: "osv-scanner", findings: [finding({ vuln: "CVE-2" })] });
    ledger.append("r-2", "scan.result", { scanner: "osv-scanner", findings: [finding({ vuln: "CVE-3" })] });
    expect(latestFindings(ledger).map((f) => f.vuln).sort()).toEqual(["CVE-2", "CVE-3"]);
    expect(latestFindings(ledger, "r-1").map((f) => f.vuln)).toEqual(["CVE-2"]);
  });
});

describe("patch pilot runs act at G2, then notify", () => {
  const setup = async () => {
    const repo = await demoRepo();
    const cfg = testConfig();
    const ledger = new Ledger(cfg.ledgerPath);
    const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
    // the "fix": touches a sensitive path and targets prod, so risk is high (>= 30)
    const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t) => {
      write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n", "src/auth/login.js": "export const login = () => true;\n" });
    }, 0.3);
    const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester : builder) });
    return { repo, ledger, foreman };
  };

  test("without patchPilot a high-risk prod change waits at the gate", async () => {
    const { repo, foreman } = await setup();
    const id = await foreman.start({ goal: "fix", repo, testCmd: "bun test tests", testDir: "tests", env: "prod" });
    const s = await foreman.run(id);
    expect(s.status).toBe("waiting");
    expect(s.gates.some((g) => g.kind === "G2" && g.status === "open" && (g.risk ?? 0) >= 30)).toBe(true);
  });

  test("with patchPilot the same change merges, and the ledger says who acted and how to undo", async () => {
    const { repo, ledger, foreman } = await setup();
    const id = await foreman.start({
      goal: "Bump lodash to a version that fixes CVE-2026-1234 (critical) and keep the tests green",
      repo, testCmd: "bun test tests", testDir: "tests", env: "prod",
      patchPilot: { vuln: "CVE-2026-1234", package: "lodash", severity: "critical" },
    });
    const s = await foreman.run(id);
    expect(s.status).toBe("done");
    expect(s.done.gate.approvedBy).toBe("patch-pilot");
    const acted = ledger.events(id).find((e) => e.type === "patchpilot.acted");
    expect(acted?.data.vuln).toBe("CVE-2026-1234");
    expect(acted?.data.risk).toBeGreaterThanOrEqual(30);
    expect(acted?.data.undo).toContain("git revert");
    expect(acted?.data.files).toContain("src/auth/login.js");
    // it really merged: the sensitive-path change is in main
    expect(readFileSync(join(repo, "src/auth/login.js"), "utf8")).toContain("true");
  });
});
