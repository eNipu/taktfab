import { describe, expect, test } from "bun:test";
import { benchCases, benchTable, champion, replayCase, runBench } from "../src/bench";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

const tester = () => new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
const goodBuilder = () => new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }), 0.4);

async function oneMergedRun() {
  const repo = await demoRepo();
  const cfg = testConfig();
  const ledger = new Ledger(cfg.ledgerPath);
  const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester() : goodBuilder()) });
  const id = await foreman.start({ goal: "Make add() return the sum of two numbers", repo, testCmd: "bun test tests", testDir: "tests" });
  const s = await foreman.run(id);
  expect(s.status).toBe("done");
  return { repo, cfg, ledger, foreman };
}

describe("replay bench", () => {
  test("a merged run becomes a case: base is before the sealed tests, with the seal commit recorded", async () => {
    const { ledger, foreman } = await oneMergedRun();
    const cases = await benchCases(foreman);
    expect(cases.length).toBe(1);
    const c = cases[0]!;
    expect(c.goal).toContain("sum of two numbers");
    expect(c.testCmd).toBe("bun test tests");
    expect(c.merge).toMatch(/^[0-9a-f]{40}$/);
    expect(c.sealCommit).not.toBe(c.merge);
    expect(c.base).not.toBe(c.sealCommit);
    // the base has no tests yet, the seal commit has them
    const { gitOk } = await import("../src/proc");
    expect(await gitOk(["show", `${c.base}:tests/add.test.js`], c.repo).catch(() => "missing")).toBe("missing");
    expect(await gitOk(["show", `${c.sealCommit}:tests/add.test.js`], c.repo)).toContain("adds two numbers");
    expect(ledger.events().every((e) => e.type !== "bench.result")).toBe(true);
  });

  test("replaying a case with a good agent passes and is recorded; a bad agent fails", async () => {
    const { cfg, ledger, foreman } = await oneMergedRun();
    const [c] = await benchCases(foreman);
    const good = new Scripted("scripted:challenger:openai", "openai", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }), 0.1);
    const bad = new Scripted("scripted:challenger:openai", "openai", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => 0;\n" }), 0.1);
    const r1 = await replayCase(cfg, ledger, c, "scripted:challenger:openai", { harness: () => good });
    const r2 = await replayCase(cfg, ledger, c, "scripted:challenger:openai", { harness: () => bad });
    expect(r1.passed).toBe(true);
    expect(r2.passed).toBe(false);
    expect(r1.costUsd).toBeCloseTo(0.1);
    const evs = ledger.eventsOfType(["bench.result"]);
    expect(evs.length).toBe(2);
    expect(evs[0]!.data.passed).toBe(true);
    // the replay bay is gone, the repo untouched
    expect(ledger.eventsOfType(["poka.violation"]).length).toBe(0);
  });

  test("champion is the best pass rate; a challenger that beats it is promoted", async () => {
    const { cfg, ledger, foreman } = await oneMergedRun();
    const [c] = await benchCases(foreman);
    // champion arm: two passing replays
    const good = () => new Scripted("scripted:champ:openai", "openai", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }), 0.2);
    const weak = () => new Scripted("scripted:weak:openai", "openai", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => 0;\n" }), 0.05);
    await replayCase(cfg, ledger, c, "scripted:champ:openai", { harness: good });
    await replayCase(cfg, ledger, c, "scripted:champ:openai", { harness: good });
    await replayCase(cfg, ledger, c, "scripted:weak:openai", { harness: weak });
    const table = benchTable(ledger);
    expect(champion(table)?.arm).toBe("scripted:champ:openai");
    expect(champion(table)?.passRate).toBe(1);
    // challenger that fails is not promoted
    const v1 = await runBench(cfg, ledger, foreman, { against: "scripted:weak:openai", last: 1, harness: weak });
    expect(v1.promoted).toBe(false);
    expect(ledger.eventsOfType(["bench.promoted"]).length).toBe(0);
    // challenger that passes is promoted over... itself equal; use a fresh better arm
    const better = () => new Scripted("scripted:better:openai", "openai", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }), 0.01);
    const v2 = await runBench(cfg, ledger, foreman, { against: "scripted:better:openai", last: 1, harness: better });
    expect(v2.results[0]!.passed).toBe(true);
    // equal pass rate (1.0) but lower cost wins
    expect(v2.promoted).toBe(true);
    expect(ledger.eventsOfType(["bench.promoted"]).length).toBe(1);
    expect(ledger.eventsOfType(["bench.promoted"])[0]!.data.arm).toBe("scripted:better:openai");
  });
});
