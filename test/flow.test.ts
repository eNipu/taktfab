import { expect, test } from "bun:test";
import { dataFlow, promptSources } from "../src/flow";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { gitOk } from "../src/proc";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

test("prompt sources add up to the prompt", () => {
  const kit = { compiled: "x".repeat(100), map: { text: "y".repeat(50) }, memory: { builder: { text: "z".repeat(20) } } };
  expect(promptSources(1000, kit, "builder")).toEqual({ task: 830, instructions: 100, "repo map": 50, memory: 20 });
  expect(promptSources(10, undefined, "tester")).toEqual({ task: 10, instructions: 0, "repo map": 0, memory: 0 });
});

test("flow: sources → agent → destination, bytes conserved, labels carried", async () => {
  const repo = await demoRepo();
  write(repo, { "customers/a.csv": "1\n" });
  await gitOk(["add", "-A"], repo);
  await gitOk(["commit", "-qm", "c"], repo);
  const cfg = testConfig({ data: { labels: { "customers/**": "pii" } } });
  const ledger = new Ledger(cfg.ledgerPath);
  const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
  const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }));
  const f = new Foreman(ledger, cfg, { harness: (r) => (r === "tester" ? tester : builder) });
  await f.run(await f.start({ goal: "Make add() return the sum of two numbers", repo, testCmd: "bun test tests", testDir: "tests" }));
  const fl = dataFlow(ledger);
  expect(fl.calls).toBe(2);
  const agent = "builder · scripted:builder:anthropic";
  const into = fl.links.filter((l) => l.to === agent).reduce((a, l) => a + l.bytes, 0);
  const out = fl.links.find((l) => l.from === agent)!;
  expect(out.to).toBe("scripted (no model)");
  expect(into).toBe(out.bytes);
  expect(fl.links.find((l) => l.from === "repo map" && l.to === agent)!.bytes).toBeGreaterThan(0);
  expect(out.labels).toEqual(["code", "pii"]);
  expect(fl.totalBytes).toBe(fl.links.filter((l) => !["task", "instructions", "repo map", "memory"].includes(l.from)).reduce((a, l) => a + l.bytes, 0));
});
