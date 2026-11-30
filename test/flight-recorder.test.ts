import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

const SPEC = (repo: string) => ({ goal: "Make add() return the sum of two numbers", repo, testCmd: "bun test tests", testDir: "tests" });
const tester = () => new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
const good = () => new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }), 0.2);
const bad = () => new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => 0;\n" }), 0.2);

function factory(builder: () => Scripted) {
  const cfg = testConfig();
  const ledger = new Ledger(cfg.ledgerPath);
  let current = builder();
  const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester() : current) });
  return { cfg, ledger, foreman, swap: (b: () => Scripted) => { current = b(); } };
}

describe("flight recorder: replay, fork, take over", () => {
  test("replay starts the same spec as a fresh run, linked in the ledger", async () => {
    const repo = await demoRepo();
    const { foreman, ledger } = factory(good);
    const id = await foreman.start(SPEC(repo));
    expect((await foreman.run(id)).status).toBe("done");
    const again = await foreman.replay(id);
    expect(again).not.toBe(id);
    const ev = ledger.events(again).find((e) => e.type === "run.replayed");
    expect(ev?.data.from).toBe(id);
    expect(foreman.state(again).spec.goal).toBe(foreman.state(id).spec.goal);
    expect((await foreman.run(again)).status).toBe("done");
  });

  test("fork copies the done steps into a new run and continues in the same bay", async () => {
    const repo = await demoRepo();
    const { foreman, ledger, swap } = factory(bad);
    const id = await foreman.start(SPEC(repo));
    const failed = await foreman.run(id); // builder always wrong: retries exhausted, bay kept
    expect(failed.status).toBe("failed");
    const bayPath = failed.done.bay.path;
    expect(existsSync(bayPath)).toBe(true);

    swap(good);
    const forkId = await foreman.fork(id, "seal");
    const forked = foreman.state(forkId);
    const ev = ledger.events(forkId).find((e) => e.type === "run.forked");
    expect(ev?.data).toMatchObject({ from: id, upTo: "seal", bayAlive: true });
    expect(Object.keys(forked.done)).toEqual(["kit", "bay", "seal"]);
    expect(forked.done.bay.bayRun).toBe(id);
    // the fork's bay is the original run's bay
    expect(forked.done.bay.path).toBe(bayPath);
    const s = await foreman.run(forkId);
    expect(s.status).toBe("done");
    expect(s.done.build.attempts).toBe(1);
    // the sealed tests survived the fork: seal was not re-run, and the build passed against them
    expect(ledger.events(forkId).some((e) => e.type === "step.started" && e.data.step === "seal")).toBe(false);
  });

  test("fork without a live bay starts a fresh bay and re-seals", async () => {
    const repo = await demoRepo();
    const { foreman, ledger, swap } = factory(bad);
    const id = await foreman.start(SPEC(repo));
    await foreman.run(id); // fails; bay kept on disk though
    // remove the bay by hand: the fork must not depend on it
    const { removeBay } = await import("../src/bay");
    removeBay(foreman.state(id).done.bay.path);
    swap(good);
    const forkId = await foreman.fork(id, "seal");
    const ev = ledger.events(forkId).find((e) => e.type === "run.forked");
    expect(ev?.data.bayAlive).toBe(false);
    expect(Object.keys(foreman.state(forkId).done)).toEqual(["kit"]);
    expect((await foreman.run(forkId)).status).toBe("done");
  });

  test("takeover stops the run and keeps its bay for a human", async () => {
    const repo = await demoRepo();
    const { foreman, ledger } = factory(good);
    const id = await foreman.start(SPEC(repo));
    const s = foreman.takeover(id, "cli");
    expect(s.status).toBe("stopped");
    expect(ledger.events(id).some((e) => e.type === "run.taken_over" && e.data.by === "cli")).toBe(true);
    expect(existsSync(s.done.bay?.path ?? "")).toBe(false); // nothing done yet
    foreman.release(id, "cli");
    expect(foreman.state(id).status).toBe("running");
  });
});
