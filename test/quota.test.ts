import { describe, expect, test } from "bun:test";
import { fitnessRows } from "../src/fitness";
import { Foreman } from "../src/foreman";
import { registerScripted, Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { isLimited, parseReset, poolOf, quotaStatus } from "../src/quota";
import { route } from "../src/router";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

const NOW = new Date("2026-11-28T10:00:00");
const H = 3600_000;

describe("usage-limit messages", () => {
  test("recognised, and real errors are not", () => {
    expect(isLimited("Claude AI usage limit reached|1795872000")).toBe(true);
    expect(isLimited("You've hit your usage limit. Try again in 2h 10m.")).toBe(true);
    expect(isLimited("HTTP 429 Too Many Requests")).toBe(true);
    expect(isLimited("Quota exceeded for quota metric 'Requests per day'")).toBe(true);
    expect(isLimited("TypeError: add is not a function")).toBe(false);
    expect(isLimited("codex could not authenticate: it is not signed in")).toBe(false);
  });

  test("reset times: epoch, ISO, relative, clock time", () => {
    expect(parseReset("Claude AI usage limit reached|1795872000", NOW)!.getTime()).toBe(1795872000_000);
    expect(parseReset("limit resets at 2026-11-28T15:00:00Z", NOW)!.toISOString()).toBe("2026-11-28T15:00:00.000Z");
    expect(parseReset("Try again in 2h 10m.", NOW)!.getTime() - NOW.getTime()).toBe(2 * H + 10 * 60_000);
    expect(parseReset("try again in 45 minutes", NOW)!.getTime() - NOW.getTime()).toBe(45 * 60_000);
    expect(parseReset("Your limit resets at 3pm", NOW)!.getHours()).toBe(15);
    expect(parseReset("resets 9am", NOW)!.getDate()).toBe(29); // already past today
    expect(parseReset("usage limit reached", NOW)).toBeUndefined();
  });

  test("pools: one per subscription account; codex and codex-acp share ChatGPT", () => {
    expect(poolOf("claude-code")).toEqual({ pool: "claude", source: "subscription" });
    expect(poolOf("codex").pool).toBe(poolOf("codex-acp").pool);
    expect(poolOf("gemini-cli").pool).toBe("gemini");
    expect(poolOf("opencode:ollama/qwen3-coder")).toEqual({ pool: "local", source: "local" });
    expect(poolOf("opencode:anthropic/claude-sonnet-4")).toEqual({ pool: "api", source: "api" });
  });
});

test("provider snapshots block only the exhausted model pool until its reported reset", () => {
  const clock = new Date();
  const ledger = new Ledger(":memory:");
  try {
    const resetsAt = new Date(clock.getTime() + H).toISOString();
    ledger.append("quota", "quota.provider_usage", { windows: [
      { pool: "antigravity", window: "Weekly", remaining: 0, resetsAt },
      { pool: "antigravity-claude-gpt", window: "Weekly", remaining: 0.9, resetsAt },
    ] });
    const usage = quotaStatus(ledger, {}, clock);
    expect(usage.find((q) => q.pool === "antigravity")).toMatchObject({ limitedUntil: resetsAt, limitSource: "live account" });
    expect(usage.find((q) => q.pool === "antigravity-claude-gpt")?.limitedUntil).toBeUndefined();
    expect(quotaStatus(ledger, {}, new Date(resetsAt)).every((q) => !q.limitedUntil)).toBe(true);
    expect(poolOf("agy-acp", "claude-sonnet-5-5-medium").pool).toBe("antigravity-claude-gpt");
    expect(poolOf("droid", "deepseek-v4-pro").pool).toBe("droid-core");
  } finally {
    ledger.close();
  }
});

describe("windows and learned limits", () => {
  const use = (l: Ledger, harness: string, tokens: number) =>
    l.append("r-x", "harness.result", { role: "builder", harness, ok: true, tokensIn: tokens, tokensOut: 0, ms: 0, costUsd: 0 });

  test("runs and tokens count in the open window; a closed window resets", () => {
    const l = new Ledger(`${testConfig().stateDir}/q.db`);
    use(l, "claude-code", 100);
    use(l, "codex", 7);
    use(l, "codex-acp", 3);
    const now = new Date();
    const q = quotaStatus(l, {}, now);
    expect(q.find((p) => p.pool === "claude")).toMatchObject({ used: { runs: 1, tokens: 100 }, windowMs: 5 * H });
    expect(q.find((p) => p.pool === "chatgpt")!.used).toEqual({ runs: 2, tokens: 10 });
    expect(new Date(q.find((p) => p.pool === "claude")!.resetsAt!).getTime() - now.getTime()).toBeLessThanOrEqual(5 * H);
    const later = quotaStatus(l, {}, new Date(now.getTime() + 6 * H));
    expect(later.find((p) => p.pool === "claude")).toMatchObject({ used: { runs: 0, tokens: 0 }, windowStart: undefined });
  });

  test("an observed limit teaches the limit, and the pool is out until the window ends", () => {
    const l = new Ledger(`${testConfig().stateDir}/q.db`);
    use(l, "claude-code", 1000);
    use(l, "claude-code", 3000);
    l.append("r-x", "quota.limited", { pool: "claude", harness: "claude-code" });
    const c = quotaStatus(l, {}, new Date()).find((p) => p.pool === "claude")!;
    expect(c.limit).toEqual({ tokens: 4000, learnedFrom: 1, runs: undefined });
    expect(c.remaining).toBe(0);
    expect(c.limitedUntil).toBe(c.resetsAt!);
    expect(quotaStatus(l, {}, new Date(Date.now() + 6 * H)).find((p) => p.pool === "claude")!.limitedUntil).toBeUndefined();
  });

  test("a configured limit wins; a runs limit closes the pool", () => {
    const l = new Ledger(`${testConfig().stateDir}/q.db`);
    use(l, "gemini-cli", 500);
    use(l, "gemini-cli", 500);
    const g = quotaStatus(l, { gemini: { runs: 2, tokens: 4000 } }, new Date()).find((p) => p.pool === "gemini")!;
    expect(g).toMatchObject({ windowMs: 24 * H, remaining: 0, limit: { runs: 2, tokens: 4000 } });
    expect(g.limitedUntil).toBeDefined();
    const cfg = testConfig({ quotas: { claude: { window: "8h", tokens: 2_000_000 } } });
    expect(cfg.quotas.claude).toEqual({ windowMs: 8 * H, tokens: 2_000_000 });
  });
});

describe("routing with quota", () => {
  const base = { role: "builder", bucket: "feature/js/s", rows: [], strategy: "best" as const, objective: { quality: 1, cost: 0.3, latency: 0.1, quota: 0.3 }, perRunUsd: 3, timeoutMs: 60_000 };

  test("spend order breaks ties: subscription, then local, then API", () => {
    const c = route({ ...base, candidates: [{ arm: "api", family: "x", source: "api" }, { arm: "local", family: "y", source: "local" }, { arm: "sub", family: "z", source: "subscription" }] });
    expect(c.arm).toBe("sub");
  });

  test("a window running low loses to one with room", () => {
    const c = route({ ...base, candidates: [{ arm: "sub-low", family: "x", source: "subscription", remaining: 0.05 }, { arm: "local", family: "y", source: "local" }] });
    expect(c.arm).toBe("local");
    expect(c.scores["sub-low"]!.pressure).toBe(0.8);
  });
});

describe("the line stops cleanly at a usage limit", () => {
  const SPEC = (repo: string) => ({ goal: "Make add() return the sum of two numbers", repo, testCmd: "bun test tests", testDir: "tests" });
  const tester = () => new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));

  test("no retries, the reset time is recorded, the builder is not charged, and the next run waits", async () => {
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const limited: any = new Scripted("scripted:builder:anthropic", "anthropic", () => {});
    limited.run = async () => ({ ok: false, summary: `Claude AI usage limit reached|${reset}`, costUsd: 0, destination: "x", ms: 5 });
    const cfg = testConfig();
    const ledger = new Ledger(cfg.ledgerPath);
    const f = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester() : limited) });
    const id = await f.start(SPEC(await demoRepo()));
    const s = await f.run(id);
    expect(s.status).toBe("failed");
    expect(s.error).toContain("hit the local usage limit");
    const evs = ledger.events(id);
    expect(evs.filter((e) => e.type === "harness.result" && e.data.role === "builder").length).toBe(1);
    expect(evs.find((e) => e.type === "quota.limited")!.data.resetsAt).toBe(new Date(reset * 1000).toISOString());
    expect(evs.find((e) => e.type === "run.failed")!.data).toMatchObject({ cause: "quota", pool: "local" });
    expect(fitnessRows(ledger).find((r) => r.run === id && r.role === "builder")!.reward).toBeNull();

    const id2 = await f.start(SPEC(await demoRepo()));
    const s2 = await f.run(id2);
    expect(s2.error).toContain("out of quota until");
    expect(ledger.events(id2).some((e) => e.type === "harness.result")).toBe(false); // nobody was started
  });

  test("routed: when every candidate is out of quota, the run fails at kit without charging anyone", async () => {
    const t = new Scripted("scripted:qtester:openai", "openai", (x) => write(x.workdir, { "tests/add.test.js": ADD_TEST }));
    const b = new Scripted("scripted:qbuilder:anthropic", "anthropic", (x) => write(x.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }));
    registerScripted(t); registerScripted(b);
    const cfg = testConfig({ roles: { tester: { harness: "scripted:qtester:openai" }, builder: { harness: "ledger", candidates: ["scripted:qbuilder:anthropic"] } } });
    const ledger = new Ledger(cfg.ledgerPath);
    ledger.append("r-old", "quota.limited", { pool: "local", harness: "scripted:qbuilder:anthropic", resetsAt: new Date(Date.now() + H).toISOString() });
    const f = new Foreman(ledger, cfg);
    const s = await f.run(await f.start(SPEC(await demoRepo())));
    expect(s.status).toBe("failed");
    expect(s.error).toContain("every installed builder candidate is out of quota: scripted:qbuilder:anthropic (local until");
  });
});
