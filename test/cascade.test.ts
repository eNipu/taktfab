import { expect, test } from "bun:test";
import { fitnessRows } from "../src/fitness";
import { Foreman } from "../src/foreman";
import { registerScripted, Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

const SPEC = (repo: string) => ({ goal: "Make add() return the sum of two numbers", repo, testCmd: "bun test tests", testDir: "tests" });
const prompts: Record<string, string[]> = { weak: [], strong: [] };
registerScripted(new Scripted("scripted:ctester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST })));
registerScripted(new Scripted("scripted:weak:qwen", "qwen", (t) => { prompts.weak!.push(t.prompt); write(t.workdir, { "src/math.js": "export const add = (a, b) => a - b;\n" }); }));
registerScripted(new Scripted("scripted:strong:anthropic", "anthropic", (t) => { prompts.strong!.push(t.prompt); write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }); }));
const roles = { tester: { harness: "scripted:ctester:openai" }, builder: { harness: "ledger", candidates: ["scripted:weak:qwen", "scripted:strong:anthropic"] } };

test("cascade: a failed attempt goes to the next candidate, with the failure notes; each agent gets its own fitness row", async () => {
  const cfg = testConfig({ roles, routing: { strategy: "static" } });
  const ledger = new Ledger(cfg.ledgerPath);
  const f = new Foreman(ledger, cfg);
  const id = await f.start(SPEC(await demoRepo()));
  const s = await f.run(id);
  expect(s.status).toBe("done");
  expect(s.done.build.attempts).toBe(2);
  expect(ledger.events(id).find((e) => e.type === "route.escalated")!.data).toMatchObject({ from: "scripted:weak:qwen", to: "scripted:strong:anthropic", attempt: 2 });
  expect(prompts.strong!.at(-1)).toContain("The previous attempt failed verification");
  const rows = fitnessRows(ledger).filter((r) => r.run === id && r.role === "builder");
  expect(rows.map((r) => [r.arm, r.reward]).sort()).toEqual([["scripted:strong:anthropic", 1], ["scripted:weak:qwen", 0]]);
});

test("routing.cascade: false keeps the same agent for every attempt", async () => {
  const cfg = testConfig({ roles, routing: { strategy: "static", cascade: false }, verify: { retries: 1 } });
  const ledger = new Ledger(cfg.ledgerPath);
  const f = new Foreman(ledger, cfg);
  const id = await f.start(SPEC(await demoRepo()));
  const s = await f.run(id);
  expect(s.status).toBe("failed");
  expect(ledger.events(id).some((e) => e.type === "route.escalated")).toBe(false);
  expect(new Set(ledger.events(id).filter((e) => e.type === "harness.result" && e.data.role === "builder").map((e) => e.data.harness))).toEqual(new Set(["scripted:weak:qwen"]));
});

test("the cascade never escalates into the tester's family", async () => {
  registerScripted(new Scripted("scripted:same:openai", "openai", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" })));
  const cfg = testConfig({ roles: { ...roles, builder: { harness: "ledger", candidates: ["scripted:weak:qwen", "scripted:same:openai"] } }, routing: { strategy: "static" }, verify: { retries: 1 } });
  const ledger = new Ledger(cfg.ledgerPath);
  const f = new Foreman(ledger, cfg);
  const s = await f.run(await f.start(SPEC(await demoRepo())));
  expect(s.status).toBe("failed");
});
