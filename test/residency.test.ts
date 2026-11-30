import { describe, expect, test } from "bun:test";
import { Foreman } from "../src/foreman";
import { registerScripted, Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { allows, labelPolicies, residencyFor } from "../src/residency";
import { gitOk } from "../src/proc";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

const SPEC = (repo: string, scope?: string[]) => ({ goal: "Make add() return the sum of two numbers", repo, testCmd: "bun test tests", testDir: "tests", scope });

describe("residency rules", () => {
  test("a repo rule matches the folder name or the origin's owner/name", async () => {
    const repo = await demoRepo();
    await gitOk(["remote", "add", "origin", "git@github.com:acme/internal-billing.git"], repo);
    const byOrigin = await residencyFor(testConfig({ routing: { rules: [{ residency: { repos: ["acme/internal-*"], only: ["local"] } }] } }), repo, ["."]);
    expect(byOrigin).toMatchObject({ only: ["local"], labels: [] });
    expect(byOrigin.rules[0]).toBe('repo matches "acme/internal-*" → only local');
    const none = await residencyFor(testConfig({ routing: { rules: [{ residency: { repos: ["other/*"], only: ["local"] } }] } }), repo, ["."]);
    expect(none.only).toBeNull();
  });

  test("labels taint a run only when its scope can see them; rules intersect", async () => {
    const repo = await demoRepo();
    write(repo, { "customers/list.csv": "a,b\n" });
    await gitOk(["add", "-A"], repo);
    await gitOk(["commit", "-qm", "customers"], repo);
    const cfg = testConfig({
      data: { labels: { "customers/**": "pii", "infra/**": "secret" }, policy: { pii: { only: ["local", "subscription"] } } },
      routing: { rules: [{ residency: { repos: ["tf-repo-*"], only: ["local", "api"] } }] },
    });
    const whole = await residencyFor(cfg, repo, ["."]);
    expect(whole).toMatchObject({ labels: ["pii"], only: ["local"] });
    const narrow = await residencyFor(cfg, repo, ["src"]);
    expect(narrow).toMatchObject({ labels: [], only: ["api", "local"] });
  });

  test("the example's run.read reaction is a local-only policy", () => {
    expect(labelPolicies({ reactions: [{ when: "run.read", where: "labels contains pii", do: "route::local_only" }] })).toEqual({ pii: ["local"] });
  });

  test("only: by cost source, quota pool, family or harness", () => {
    const r = (only: string[]) => ({ labels: [], rules: [], only });
    expect(allows(r(["local"]), "opencode:ollama/qwen3-coder")).toBe(true);
    expect(allows(r(["local"]), "claude-code")).toBe(false);
    expect(allows(r(["chatgpt"]), "codex-acp")).toBe(true);
    expect(allows(r(["anthropic"]), "claude-code")).toBe(true);
    expect(allows(r(["gemini-cli"]), "gemini-cli")).toBe(true);
    expect(allows({ labels: [], rules: [], only: null }, "claude-code")).toBe(true);
  });
});

describe("in the line", () => {
  const LOCAL_ONLY = { routing: { rules: [{ residency: { repos: ["tf-repo-*"], only: ["local"] } }] } };

  test("routed: cloud candidates are left out before anything starts, and lineage carries the labels", async () => {
    const t = new Scripted("scripted:rtester:openai", "openai", (x) => write(x.workdir, { "tests/add.test.js": ADD_TEST }));
    const b = new Scripted("scripted:rbuilder:qwen", "qwen", (x) => write(x.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }));
    registerScripted(t); registerScripted(b);
    const repo = await demoRepo();
    write(repo, { "customers/x.csv": "1\n" });
    await gitOk(["add", "-A"], repo);
    await gitOk(["commit", "-qm", "c"], repo);
    const cfg = testConfig({ ...LOCAL_ONLY, data: { labels: { "customers/**": "pii" } },
      roles: { tester: { harness: "scripted:rtester:openai" }, builder: { harness: "ledger", candidates: ["claude-code", "scripted:rbuilder:qwen"] } } });
    const ledger = new Ledger(cfg.ledgerPath);
    const f = new Foreman(ledger, cfg);
    const id = await f.start(SPEC(repo));
    expect((await f.run(id)).status).toBe("done");
    const r = ledger.events(id).find((e) => e.type === "route.chosen")!.data;
    expect(r.arm).toBe("scripted:rbuilder:qwen");
    expect(Object.keys(r.scores)).toEqual(["scripted:rbuilder:qwen"]);
    expect(ledger.events(id).find((e) => e.type === "run.tainted")!.data).toMatchObject({ labels: ["pii"], only: ["local"] });
    expect(ledger.events(id).filter((e) => e.type === "lineage").every((e) => e.data.labels.includes("pii"))).toBe(true);
  });

  test("pinned: an agent the rule forbids fails the run at kit, before it is started", async () => {
    const cloud = new Scripted("claude-code", "anthropic", () => { throw new Error("must not run"); });
    const tester = new Scripted("scripted:tester:openai", "openai", (x) => write(x.workdir, { "tests/add.test.js": ADD_TEST }));
    const cfg = testConfig(LOCAL_ONLY);
    const ledger = new Ledger(cfg.ledgerPath);
    const f = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester : cloud) });
    const id = await f.start(SPEC(await demoRepo()));
    const s = await f.run(id);
    expect(s.status).toBe("failed");
    expect(s.error).toBe('PY023: the builder claude-code may not see this repository (repo matches "tf-repo-*" → only local)');
    expect(ledger.events(id).some((e) => e.type === "harness.result")).toBe(false);
  });
});
