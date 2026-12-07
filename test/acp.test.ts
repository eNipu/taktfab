import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { ACP_AGENTS, AcpHarness, insideBay } from "../src/acp";
import { Foreman } from "../src/foreman";
import { codexIsolation, familyOf, makeHarness, Scripted, splitModelEffort } from "../src/harness";
import { Ledger } from "../src/ledger";
import { lintConfig } from "../src/lint";
import { sh } from "../src/proc";
import { poolOf } from "../src/quota";
import { ADD_TEST, demoRepo, testConfig, tmp, write } from "./helpers";

const FAKE = join(import.meta.dir, "fixtures", "fake-acp.ts");
const fakeAgent = (mode: string, model = "fake-1") => {
  process.env.FAKE_ACP = mode;
  process.env.FAKE_MODEL = model;
  return new AcpHarness(ACP_AGENTS["codex-acp"]!, undefined, ["bun", FAKE]);
};
const task = (workdir: string, timeoutMs = 20_000) => ({ role: "builder", prompt: "make add() work", workdir, timeoutMs });

describe("ACP client", () => {
  test("serves files inside the bay, refuses the rest, and grants only safe permissions", async () => {
    const repo = await demoRepo();
    const r = await fakeAgent("build").run(task(repo));
    expect(r.ok).toBe(true);
    expect(readFileSync(join(repo, "src/math.js"), "utf8")).toContain("a + b");
    expect(r.summary).toContain("write=ok read=same escape=error(refused");
    expect(r.summary).toContain("hook=error(refused");
    expect(r.summary).toContain("edit=yes exec=no far=no term=error(terminal/create is not offered");
    expect(r.summary).toContain("mode=auto");
    expect(r.summary).toContain("refused: execute: rm -rf /; edit: edit etc");
    expect(existsSync(join(repo, "..", "escape.txt"))).toBe(false);
    expect(existsSync(join(repo, ".git/hooks/pre-commit"))).toBe(false);
    expect(r).toMatchObject({ costUsd: 0.25, tokensIn: 120, tokensOut: 30, model: "fake-1" });
  }, 30_000);

  test("not signed in: one readable line naming the login command", async () => {
    const r = await fakeAgent("auth").run(task(await demoRepo()));
    expect(r.ok).toBe(false);
    expect(r.summary).toBe("codex-acp could not authenticate: it is not signed in. Run `codex login` yourself, then start the task again.");
  });

  test("a refusal is a failure", async () => {
    const r = await fakeAgent("refuse").run(task(await demoRepo()));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("stopped: refusal");
  });

  test("a hung agent is cancelled at the timeout", async () => {
    const r = await fakeAgent("hang").run(task(await demoRepo(), 500));
    expect(r.ok).toBe(false);
    expect(r.summary).toBe("codex-acp timed out");
    expect(r.ms).toBeLessThan(5_000);
  });

  test("a missing binary is reported, not thrown", async () => {
    const h = new AcpHarness(ACP_AGENTS["gemini-cli"]!, undefined, ["tf-no-such-agent"]);
    expect(await h.available()).toBe(false);
    expect((await h.run(task(tmp()))).summary).toBe("gemini is not installed");
  });

  test("insideBay: parents, .git and symlinks out are refused", () => {
    const bay = tmp("tf-bay-");
    write(bay, { "a/b.txt": "x" });
    symlinkSync("/etc", join(bay, "out"));
    expect(insideBay(bay, "a/b.txt")).toBe(true);
    expect(insideBay(bay, join(bay, "new/dir/file.ts"))).toBe(true);
    expect(insideBay(bay, "../x")).toBe(false);
    expect(insideBay(bay, ".git/config")).toBe(false);
    expect(insideBay(bay, "out/hosts")).toBe(false);
  });
});

describe("ACP harnesses in the line", () => {
  test("makeHarness knows them; families follow the model when it names one", () => {
    expect(makeHarness("gemini-cli").family).toBe("google");
    expect(makeHarness("codex-acp@gpt-5.5")).toMatchObject({ id: "codex-acp", family: "openai", model: "gpt-5.5" });
    expect(familyOf("codex-acp", "gemma4:31b:cloud")).toBe("google");
    expect(familyOf("codex", "qwen3-coder")).toBe("qwen");
    expect(familyOf("claude-code", "sonnet")).toBe("anthropic");
  });

  test("a run with an ACP builder merges, and records the model the agent reported", async () => {
    const repo = await demoRepo();
    const cfg = testConfig();
    const ledger = new Ledger(cfg.ledgerPath);
    const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
    const builder = fakeAgent("build", "gemma4:31b:cloud");
    const f = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester : builder) });
    const id = await f.start({ goal: "Make add() return the sum of two numbers", repo, testCmd: "bun test tests", testDir: "tests" });
    expect((await f.run(id)).status).toBe("done");
    const hr = ledger.events(id).find((e) => e.type === "harness.result" && e.data.role === "builder")!.data;
    expect(hr).toMatchObject({ harness: "codex-acp", arm: "codex-acp", model: "gemma4:31b:cloud", family: "google", costUsd: 0.25 });
  }, 60_000);

  test("codex isolation: every enabled MCP server is switched off by name, plugins off; odd names refuse to start", async () => {
    const bin = tmp("tf-bin-");
    const fakeCodex = (servers: unknown) => {
      write(bin, { codex: `#!/bin/sh\necho '${JSON.stringify(servers)}'\n` });
      chmodSync(join(bin, "codex"), 0o755);
    };
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      fakeCodex([{ name: "railway", enabled: true }, { name: "off", enabled: false }, { name: "name-cheap_2" }]);
      expect(await codexIsolation()).toEqual(["-c", "features.plugins=false", "-c", "mcp_servers.railway.enabled=false", "-c", "mcp_servers.name-cheap_2.enabled=false"]);
      fakeCodex([{ name: "a.b", enabled: true }]);
      await expect(codexIsolation()).rejects.toThrow("cannot be switched off");
      const r = await makeHarness("codex-acp").run(task(tmp()));
      expect(r).toMatchObject({ ok: false, destination: "nowhere (not started)" });
    } finally { process.env.PATH = path; }
  });

  test("PY015 covers codex-acp on a subscription in a commercial factory", () => {
    const cfg = testConfig({ factory: { name: "t", commercial: true }, roles: { builder: { harness: "codex-acp" }, tester: { harness: "gemini-cli" } } });
    expect(lintConfig(cfg).filter((x) => x.id === "PY015").length).toBe(2);
  });
});

// ---------- real agents: they spend your subscription, so only on request ----------

const installed = async (bin: string) => (await sh(["sh", "-c", `command -v ${bin}`])).code === 0;
const REAL = !!process.env.TF_REAL_AGENTS;
const HAVE: Record<string, boolean> = {};
for (const id of Object.keys(ACP_AGENTS)) HAVE[id] = REAL && (await installed(ACP_AGENTS[id]!.cmd[0]!));

describe("real ACP agents (TF_REAL_AGENTS=1)", () => {
  for (const id of ["codex-acp", "gemini-cli", "claude-acp"]) {
    test.skipIf(!HAVE[id])(`${id} fixes add() in a bay`, async () => {
      const repo = await demoRepo();
      const r = await makeHarness(id).run({ role: "builder", workdir: repo, timeoutMs: 240_000,
        prompt: "In src/math.js, make add(a, b) return a + b. Change nothing else. Do not run any commands." });
      console.log(`${id}: ${r.ok ? "ok" : "FAILED"} · ${r.model ?? "?"} · ${r.ms} ms\n${r.summary}`);
      if (!r.ok && /authenticate/.test(r.summary)) return; // not signed in: reported, nothing to check
      expect(r.ok).toBe(true);
      expect(readFileSync(join(repo, "src/math.js"), "utf8")).toMatch(/a\s*\+\s*b/);
    }, 300_000);
  }
});

describe("claude-acp, and models chosen in the session", () => {
  const agent = { ...ACP_AGENTS["claude-acp"]! };
  test("claude-acp: Anthropic family, the Claude pool, a subscription", () => {
    expect(makeHarness("claude-acp")).toMatchObject({ id: "claude-acp", family: "anthropic" });
    expect(familyOf("claude-acp", "qwen3-coder")).toBe("qwen");
  });
  test("with no model flag, the model is set through the session's config option", async () => {
    process.env.FAKE_ACP = "build";
    const r = await new AcpHarness(agent, "fake-2", ["bun", FAKE]).run(task(await demoRepo()));
    expect(r.ok).toBe(true);
    expect(r.summary).toContain("model=fake-2");
    expect(r.model).toBe("fake-2");
  }, 30_000);
  test("your own Claude settings stay out, and the model the agent reports wins over an alias", async () => {
    process.env.FAKE_ACP = "build";
    process.env.FAKE_REPORTED = "claude-sonnet-5-5";
    try {
      const r = await new AcpHarness(agent, "fake-2", ["bun", FAKE]).run(task(await demoRepo()));
      expect(r.ok).toBe(true);
      expect(r.summary).toContain('meta={"claudeCode":{"options":{"settingSources":[],"strictMcpConfig":true}}}');
      expect(r.model).toBe("claude-sonnet-5-5");
    } finally { delete process.env.FAKE_REPORTED; }
  }, 30_000);
  test("a model the agent does not offer fails clearly, before the prompt", async () => {
    process.env.FAKE_ACP = "build";
    const r = await new AcpHarness(agent, "opus-99", ["bun", FAKE]).run(task(await demoRepo()));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('does not offer the model "opus-99" (it offers: fake-1, fake-2)');
  }, 30_000);
});

describe("Codex reasoning effort and Antigravity ACP (agy-acp)", () => {
  test("splitModelEffort parses reasoning effort suffixes while preserving non-effort tags", () => {
    expect(splitModelEffort("gpt-6.2-sol:medium")).toEqual({ model: "gpt-6.2-sol", effort: "medium" });
    expect(splitModelEffort("gpt-6.2-sol:xhigh")).toEqual({ model: "gpt-6.2-sol", effort: "xhigh" });
    expect(splitModelEffort("gpt-6.2-sol")).toEqual({ model: "gpt-6.2-sol", effort: undefined });
    expect(splitModelEffort("qwen3-coder:30b")).toEqual({ model: "qwen3-coder:30b", effort: undefined });
    expect(splitModelEffort(undefined)).toEqual({ model: undefined, effort: undefined });
  });

  test("codex-acp modelArgs emits model and model_reasoning_effort flags", () => {
    const fn = ACP_AGENTS["codex-acp"]!.modelArgs!;
    expect(fn("gpt-6.2-sol:medium")).toEqual(["-c", 'model="gpt-6.2-sol"', "-c", 'model_reasoning_effort="medium"']);
    expect(fn("gpt-6.2-sol")).toEqual(["-c", 'model="gpt-6.2-sol"']);
  });

  test("agy-acp and vibe-acp register cleanly with model-aware families and distinct quota pools", () => {
    expect(makeHarness("agy-acp@gemini-4-neon-medium")).toMatchObject({ id: "agy-acp", family: "google", model: "gemini-4-neon-medium" });
    expect(makeHarness("vibe-acp@mistral-large-4-0:medium")).toMatchObject({ id: "vibe-acp", family: "mistral", model: "mistral-large-4-0:medium" });
    expect(makeHarness("vibe-acp@zai-glm-5-3-flash-vibe-free")).toMatchObject({ id: "vibe-acp", family: "zhipu" });
    expect(makeHarness("vibe@mistral-medium-latest")).toMatchObject({ id: "vibe", family: "mistral" });
    expect(familyOf("agy-acp", "gemini-4-neon-medium")).toBe("google");
    expect(familyOf("agy-acp", "claude-opus-5-5-medium")).toBe("anthropic");
    expect(familyOf("codex-acp", "gpt-6.2-sol:medium")).toBe("openai");
    expect(poolOf("vibe-acp", "mistral-large-4-0:medium")).toEqual({ pool: "mistral-vibe", source: "subscription" });
    expect(poolOf("vibe-api-acp", "zai-glm-5-4")).toEqual({ pool: "mistral-api", source: "api" });
    expect(poolOf("vibe-acp", "zai-glm-5-3-flash-vibe-free")).toEqual({ pool: "vibe-free", source: "local" });
    expect(poolOf("opencode:opencode/deepseek-v4.1-flash-free")).toEqual({ pool: "opencode-free", source: "local" });
    expect(poolOf("opencode:opencode-go/qwen3.8-max")).toEqual({ pool: "opencode-go", source: "subscription" });
    expect(poolOf("agy-acp", "gemini-4-neon-medium")).toEqual({ pool: "antigravity", source: "subscription" });
  });
});
