import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ACP_AGENTS, AcpHarness } from "../src/acp";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { projectKey } from "../src/memory";
import { gitOk } from "../src/proc";
import { buildRepoMap, kitUsage, symbolsOf, usefulness } from "../src/repomap";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

describe("symbols", () => {
  test("exported names per language", () => {
    expect(symbolsOf("a.ts", "export const add = 1;\nexport async function load() {}\nconst hidden = 2;\nexport default class Store {}\nexport interface Opts {}")).toEqual(["add", "load", "Store", "Opts"]);
    expect(symbolsOf("a.py", "def parse(x):\n  pass\nclass Money:\n  def inner(self): pass")).toEqual(["parse", "Money"]);
    expect(symbolsOf("a.go", "func (s *Srv) Serve() {}\nfunc helper() {}\ntype Config struct{}")).toEqual(["Serve", "Config"]);
    expect(symbolsOf("README.md", "# hi")).toEqual([]);
  });
});

describe("the map", () => {
  test("ranks by relevance to the goal, and packs under the budget with an index of the rest", async () => {
    const repo = await demoRepo();
    const m = await buildRepoMap({ repo, goal: "Make add() in math return the sum", scope: ["."], budgetTokens: 1000 });
    expect(m.ranked[0]!.path).toBe("src/math.js");
    expect(m.text.split("\n")[0]).toBe("- src/math.js: add");
    expect(m.items).not.toContain("AGENTS.md"); // instructions come through the spine, not the map
    const tiny = await buildRepoMap({ repo, goal: "Make add() in math return the sum", scope: ["."], budgetTokens: 6 });
    expect(tiny.items).toEqual(["src/math.js"]);
    expect(tiny.text).toContain("Other files: ");
    expect(tiny.tokens).toBeLessThanOrEqual(6 + 400);
  });

  test("scope: files in the task's scope outrank the rest", async () => {
    const repo = await demoRepo();
    const m = await buildRepoMap({ repo, goal: "return the right value", scope: ["src/auth"], budgetTokens: 1000 });
    expect(m.ranked[0]!.path).toBe("src/auth/login.js");
  });

  test("usefulness: a file earlier runs used rises; one kitted and never used sinks", async () => {
    const repo = await demoRepo();
    const base = await buildRepoMap({ repo, goal: "update the docs", scope: ["."], budgetTokens: 1000 });
    const docs = base.ranked.findIndex((x) => x.path === "docs/README.md");
    const pkg = base.ranked.find((x) => x.path === "package.json")!.score;
    const hist = new Map([["package.json", { used: 3, unused: 0 }], ["docs/README.md", { used: 0, unused: 4 }]]);
    const learned = await buildRepoMap({ repo, goal: "update the docs", scope: ["."], budgetTokens: 1000, history: hist });
    expect(learned.ranked.find((x) => x.path === "package.json")!.score).toBeCloseTo(pkg * 2.5, 2);
    expect(learned.ranked.find((x) => x.path === "docs/README.md")!.score).toBeLessThan(base.ranked[docs]!.score);
  });

  test("precision and recall", () => {
    expect(kitUsage(["a", "b", "c", "d"], ["a", "x"])).toEqual({ used: ["a", "x"], missed: ["x"], unused: ["b", "c", "d"], precision: 0.25, recall: 0.5 });
    expect(kitUsage([], [])).toMatchObject({ precision: null, recall: null });
  });
});

describe("in the line", () => {
  const SPEC = (repo: string) => ({ goal: "Make add() return the sum of two numbers", repo, testCmd: "bun test tests", testDir: "tests" });
  const tester = () => new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));

  test("the map reaches the prompts; kit.usage records what the builder changed and teaches the next run", async () => {
    const repo = await demoRepo();
    write(repo, { "src/util/strings.js": "export const pad = (s) => s;\n" });
    await gitOk(["add", "-A"], repo);
    await gitOk(["commit", "-qm", "more"], repo);
    const prompts: string[] = [];
    const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t) => {
      prompts.push(t.prompt);
      write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n", "src/util/strings.js": "export const pad = (s) => ` ${s}`;\n" });
    });
    const cfg = testConfig();
    const ledger = new Ledger(cfg.ledgerPath);
    const f = new Foreman(ledger, cfg, { harness: (r) => (r === "tester" ? tester() : builder) });
    const id = await f.start(SPEC(repo));
    expect((await f.run(id)).status).toBe("done");
    expect(prompts[0]).toContain("Repo map (files ranked by relevance to the goal");
    expect(prompts[0]).toContain("- src/math.js: add");
    const u = ledger.events(id).find((e) => e.type === "kit.usage")!.data;
    expect(u.used).toEqual(["src/math.js", "src/util/strings.js"]);
    expect(u.project).toBe(await projectKey(repo));
    expect(usefulness(ledger, u.project).get("src/math.js")).toEqual({ used: 1, unused: 0 });
  });

  test("an ACP builder's reads and writes count as used", async () => {
    process.env.FAKE_ACP = "build";
    const acp = new AcpHarness(ACP_AGENTS["codex-acp"]!, undefined, ["bun", join(import.meta.dir, "fixtures", "fake-acp.ts")]);
    const cfg = testConfig();
    const ledger = new Ledger(cfg.ledgerPath);
    const f = new Foreman(ledger, cfg, { harness: (r) => (r === "tester" ? tester() : acp) });
    const id = await f.start(SPEC(await demoRepo()));
    expect((await f.run(id)).status).toBe("done");
    expect(ledger.events(id).find((e) => e.type === "harness.result" && e.data.role === "builder")!.data.touched).toEqual(["src/math.js"]);
  }, 30_000);

  test("kitting.map_tokens: 0 switches the map off", async () => {
    const prompts: string[] = [];
    const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t) => { prompts.push(t.prompt); write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }); });
    const cfg = testConfig({ kitting: { map_tokens: 0 } });
    const ledger = new Ledger(cfg.ledgerPath);
    const f = new Foreman(ledger, cfg, { harness: (r) => (r === "tester" ? tester() : builder) });
    const id = await f.start(SPEC(await demoRepo()));
    await f.run(id);
    expect(prompts[0]).not.toContain("Repo map");
    expect(ledger.events(id).some((e) => e.type === "kit.usage")).toBe(false);
  });
});
