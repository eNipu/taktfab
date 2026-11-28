import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig, normalize } from "../src/config";
import { Mem0Index, namespace } from "../src/mem0";
import { Cortex } from "../src/memory";
import { tmp } from "./helpers";

// A fake Mem0 REST server. Its "semantic" score: 0.9 when the memory shares a meaning-word with the query.
const SYN: Record<string, string[]> = { money: ["cents", "currency", "price"], flaky: ["intermittent", "retry"] };
const store: Array<{ id: string; memory: string; user_id: string; metadata: any }> = [];
let n = 0, failing = false;
const srv = Bun.serve({ port: 0, async fetch(req) {
  if (failing) return new Response("down", { status: 503 });
  const u = new URL(req.url);
  if (req.method === "POST" && u.pathname === "/memories") {
    const b: any = await req.json();
    if (b.infer !== false) return new Response("infer must be false", { status: 400 });
    const m = { id: `mem0-${++n}`, memory: b.messages[0].content, user_id: b.user_id, metadata: b.metadata };
    store.push(m);
    return Response.json({ results: [{ id: m.id, event: "ADD" }] });
  }
  if (req.method === "GET" && u.pathname === "/memories") return Response.json({ results: store.filter((m) => m.user_id === u.searchParams.get("user_id")) });
  if (req.method === "DELETE" && u.pathname.startsWith("/memories/")) {
    const i = store.findIndex((m) => m.id === decodeURIComponent(u.pathname.slice(10)));
    if (i >= 0) store.splice(i, 1);
    return Response.json({ message: "deleted" });
  }
  if (req.method === "POST" && u.pathname === "/search") {
    const b: any = await req.json();
    const q = b.query.toLowerCase();
    const words = Object.entries(SYN).filter(([k]) => q.includes(k)).flatMap(([, v]) => v);
    return Response.json({ results: store.filter((m) => m.user_id === b.user_id).map((m) => ({ ...m, score: words.some((w) => m.memory.toLowerCase().includes(w)) ? 0.9 : 0.1 })) });
  }
  return new Response("no", { status: 404 });
} });
afterAll(() => srv.stop(true));
const URL_ = `http://127.0.0.1:${srv.port}`;
const cortex = () => new Cortex({ enabled: true, dir: join(tmp("tf-m0-"), "memory"), budgetTokens: 1200, untrustedWrites: "review", index: { kind: "mem0", url: URL_ } });
const human = (text: string, over: any = {}) => ({ scope: "project" as const, project: "p-1", trust: "human" as const, text, provenance: { by: "t", evidence: [] }, ...over });

describe("Mem0 as Cortex's index", () => {
  test("namespaces per scope", () => {
    expect(namespace({ scope: "agent", role: "builder" })).toBe("taktfab:agent:builder");
    expect(namespace({ scope: "project", project: "x-1" })).toBe("taktfab:project:x-1");
    expect(namespace({ scope: "org" })).toBe("taktfab:org");
  });

  test("writes are mirrored as written; semantic relevance replaces keywords; other roles' memories stay out", async () => {
    store.length = 0;
    const c = cortex();
    const a = await c.remember(human("Prices are stored in integer cents."));
    await c.remember(human("Docs use British spelling."));
    await c.remember(human("Testers prefer table tests.", { scope: "agent", role: "tester", project: undefined }));
    expect(store.map((m) => [m.user_id, m.metadata.taktfab_id === a.id || m.metadata.taktfab_id.startsWith("m-")])).toEqual([
      ["taktfab:project:p-1", true], ["taktfab:project:p-1", true], ["taktfab:agent:tester", true]]);
    const rel = await c.indexScores("handle money rounding", "builder", "p-1");
    expect(rel!.get(a.id)).toBe(0.9);
    const r = c.recall({ query: "handle money rounding", role: "builder", project: "p-1", relevance: rel });
    expect(r.memories[0]!.text).toBe("Prices are stored in integer cents."); // no keyword in common: BM25 alone would not rank it first
    expect(r.memories.map((m) => m.text)).not.toContain("Testers prefer table tests.");
  });

  test("forget removes the copy; a hand edit in git wins after reindex", async () => {
    store.length = 0;
    const c = cortex();
    const w = await c.remember(human("Use pnpm."));
    await c.forget(w.id);
    expect(store.length).toBe(0);
    await c.remember(human("Use bun."));
    store.push({ id: "stray", memory: "stale copy", user_id: "taktfab:project:p-1", metadata: { taktfab_id: "m-gone" } });
    expect(await c.reindex()).toBe(1);
    expect(store.map((m) => m.memory)).toEqual(["Use bun."]);
  });

  test("an index that is down never loses a memory, and recall falls back to keywords", async () => {
    store.length = 0;
    const c = cortex();
    failing = true;
    try {
      const w = await c.remember(human("Money is integer cents."));
      expect(w.indexError).toContain("HTTP 503");
      expect(c.all().map((m) => m.id)).toEqual([w.id]);
      expect(await c.indexScores("money", "builder", "p-1")).toBeNull();
      expect(c.recall({ query: "money", role: "builder", project: "p-1" }).memories.length).toBe(1);
    } finally { failing = false; }
  });

  test("config: memory.index, or indexes.agent: mem0 with a url; the example picks Cognee", () => {
    expect(normalize({ memory: { index: { kind: "mem0", url: "http://127.0.0.1:8888" } } }, tmp()).memory.index).toMatchObject({ kind: "mem0", url: "http://127.0.0.1:8888" });
    expect(normalize({ memory: { indexes: { agent: "mem0" }, mem0: { url: "http://m:1" } } }, tmp()).memory.index?.url).toBe("http://m:1");
    expect(loadConfig(new URL("../factory.example.yaml", import.meta.url).pathname).memory.index).toMatchObject({ kind: "cognee", url: "http://127.0.0.1:8000" });
    expect(new Mem0Index("x").name).toBe("mem0");
  });
});
