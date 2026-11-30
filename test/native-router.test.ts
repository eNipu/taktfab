import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFileBlocks, makeHarness } from "../src/harness";
import { Ledger } from "../src/ledger";
import { TokenRouter, upstreamsFromConfig } from "../src/tokenrouter";

/** A fake OpenAI-compatible upstream. */
function fakeUpstream(name: string, models: string[], handler: (body: any) => { status?: number; json?: any }) {
  const calls: any[] = [];
  const srv = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    routes: {
      "/v1/models": () => Response.json({ object: "list", data: models.map((id) => ({ object: "model", id })) }),
      "/v1/chat/completions": {
        POST: async (req) => {
          const body = await req.json();
          calls.push(body);
          const h = handler(body);
          return Response.json(h.json ?? {}, { status: h.status ?? 200 });
        },
      },
    },
  });
  return { name, srv, calls, url: `http://${srv.hostname}:${srv.port}/v1` };
}

const chat = (text: string, model = "m") => ({ json: { model, choices: [{ message: { role: "assistant", content: text } }], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } } });

describe("native harness", () => {
  test("applyFileBlocks writes inside the bay and refuses escapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "tf-native-"));
    try {
      const text = "Here is the fix.\n```file src/math.js\nexport const add = (a, b) => a + b;\n```\nAnd a bad one:\n```file ../escape.js\nnope\n```\n";
      const r = applyFileBlocks(text, dir);
      expect(r.files).toEqual(["src/math.js"]);
      expect(r.refused).toEqual(["../escape.js"]);
      expect(readFileSync(join(dir, "src/math.js"), "utf8")).toContain("a + b");
      expect(r.summary).toContain("Here is the fix.");
      expect(r.summary).not.toContain("```file");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("native:<model> runs against an OpenAI-compatible endpoint and applies its file blocks", async () => {
    const up = fakeUpstream("ollama", ["qwen3"], (body) => chat("Done.\n```file src/math.js\nexport const add = (a, b) => a + b;\n```\n", body.model));
    process.env.TF_LOCAL_ENDPOINT = up.url;
    try {
      const h = makeHarness("native:qwen3");
      expect(h.id).toBe("native:qwen3");
      expect(h.family).toBe("qwen");
      expect(await h.available()).toBe(true);
      const dir = mkdtempSync(join(tmpdir(), "tf-native-"));
      try {
        const r = await h.run({ role: "builder", prompt: "fix add()", workdir: dir, timeoutMs: 10_000 });
        expect(r.ok).toBe(true);
        expect(r.model).toBe("qwen3");
        expect(r.tokensIn).toBe(11);
        expect(r.tokensOut).toBe(7);
        expect(r.touched).toEqual(["src/math.js"]);
        expect(readFileSync(join(dir, "src/math.js"), "utf8")).toContain("a + b");
        expect(up.calls[0].messages[0].role).toBe("system");
      } finally { rmSync(dir, { recursive: true, force: true }); }
    } finally { delete process.env.TF_LOCAL_ENDPOINT; up.srv.stop(true); }
  });

  test("an unreachable endpoint fails readably", async () => {
    process.env.TF_LOCAL_ENDPOINT = "http://127.0.0.1:1/v1";
    try {
      const h = makeHarness("native:qwen3");
      const r = await h.run({ role: "builder", prompt: "x", workdir: tmpdir(), timeoutMs: 3000 });
      expect(r.ok).toBe(false);
      expect(r.summary).toContain("unreachable");
    } finally { delete process.env.TF_LOCAL_ENDPOINT; }
  });
});

describe("token router", () => {
  test("routes to the upstream that lists the model, falls back on failure, records calls", async () => {
    const local = fakeUpstream("ollama", ["qwen3"], (body) => body.model === "qwen3" ? chat("local answer", body.model) : { status: 404, json: { error: "no such model" } });
    const broken = fakeUpstream("broken", ["*"], () => ({ status: 500, json: { error: "boom" } }));
    const paid = fakeUpstream("openai", ["gpt-5.5"], (body) => body.model === "gpt-5.5" ? chat("paid answer", "gpt-5.5") : { status: 404, json: { error: "no such model" } });
    const ledger = new Ledger(":memory:");
    const router = new TokenRouter([
      { name: broken.name, endpoint: broken.url, models: ["*"] },
      { name: local.name, endpoint: local.url, models: ["qwen3"] },
      { name: paid.name, endpoint: paid.url, models: ["gpt-5.5"], usdPer1k: 1 },
    ], ledger, "r-test");
    try {
      // qwen3: local lists it, but broken ("*") comes first in order? order() puts listing upstreams first
      const r1 = await router.complete("qwen3", [{ role: "user", content: "hi" }]);
      expect(r1.upstream).toBe("ollama");
      expect(r1.text).toBe("local answer");
      // unknown model: only the "*" fallback has it, and it is broken → error
      await expect(router.complete("nope", [{ role: "user", content: "hi" }])).rejects.toThrow(/no upstream served/);
      // gpt-5.5 routed to the paid upstream, cost computed
      const r3 = await router.complete("gpt-5.5", [{ role: "user", content: "hi" }]);
      expect(r3.upstream).toBe("openai");
      expect(r3.costUsd).toBeCloseTo(0.018);
      const evs = ledger.eventsOfType(["tokenrouter.call"]);
      expect(evs.map((e) => e.data.upstream)).toEqual(["ollama", "openai"]);
    } finally { local.srv.stop(true); broken.srv.stop(true); paid.srv.stop(true); }
  });

  test("fallback: when the listing upstream fails, the next one answers", async () => {
    const flaky = fakeUpstream("flaky", ["m1"], () => ({ status: 500, json: { error: "overloaded" } }));
    const ok = fakeUpstream("ok", ["*"], () => chat("fallback answer", "m1"));
    const router = new TokenRouter([
      { name: "flaky", endpoint: flaky.url, models: ["m1"] },
      { name: "ok", endpoint: ok.url, models: ["*"] },
    ]);
    try {
      const r = await router.complete("m1", [{ role: "user", content: "hi" }]);
      expect(r.upstream).toBe("ok");
      expect(r.text).toBe("fallback answer");
    } finally { flaky.srv.stop(true); ok.srv.stop(true); }
  });

  test("serves an OpenAI-compatible proxy on loopback", async () => {
    const up = fakeUpstream("ollama", ["qwen3"], () => chat("proxied", "qwen3"));
    const router = new TokenRouter([{ name: "ollama", endpoint: up.url, models: ["qwen3"] }]);
    const srv = router.serve(0);
    try {
      const base = `http://${srv.hostname}:${srv.port}`;
      const models = await (await fetch(`${base}/v1/models`)).json();
      expect(models.data.map((m: any) => m.id)).toEqual(["qwen3"]);
      const r = await fetch(`${base}/v1/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "qwen3", messages: [{ role: "user", content: "hi" }] }),
      });
      const j: any = await r.json();
      expect(j.choices[0].message.content).toBe("proxied");
      expect(j.usage.total_tokens).toBe(18);
    } finally { srv.stop(true); up.srv.stop(true); }
  });

  test("upstreamsFromConfig reads providers.local and named providers, resolving env: keys", () => {
    process.env.TF_TEST_KEY = "sk-test";
    try {
      const us = upstreamsFromConfig({
        providers: {
          local: [{ name: "ollama", endpoint: "http://127.0.0.1:11434/v1/", models: ["qwen3"] }],
          openai: { endpoint: "https://api.openai.com/v1", api_key: "env:TF_TEST_KEY", models: ["gpt-5.5"], usd_per_1k: 2 },
        },
      });
      expect(us.length).toBe(2);
      expect(us[0]).toMatchObject({ name: "ollama", endpoint: "http://127.0.0.1:11434/v1", models: ["qwen3"] });
      expect(us[1]).toMatchObject({ name: "openai", apiKey: "sk-test", usdPer1k: 2 });
    } finally { delete process.env.TF_TEST_KEY; }
  });
});
