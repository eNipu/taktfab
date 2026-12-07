import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CogneeIndex, datasetName } from "../src/cognee";
import { normalize } from "../src/config";
import { Cortex } from "../src/memory";
import { tmp } from "./helpers";

// A fake Cognee server, following the REST API of cognee 1.6.
const SYN: Record<string, string[]> = { money: ["cents", "price"], flaky: ["intermittent"] };
const ds: Array<{ id: string; name: string; data: Array<{ id: string; name: string; text: string }> }> = [];
const cognified: string[][] = [];
let n = 0, wrapped = true, needKey = "k-1", down = false;
const srv = Bun.serve({ port: 0, async fetch(req) {
  if (down) return new Response("down", { status: 503 });
  if (needKey && req.headers.get("x-api-key") !== needKey) return new Response("unauthorized", { status: 401 });
  const u = new URL(req.url), p = u.pathname;
  if (req.method === "POST" && p === "/api/v1/add") {
    const f = await req.formData();
    const file = f.get("data") as File, name = String(f.get("datasetName"));
    if (!file || !name) return new Response("need data and datasetName", { status: 400 });
    let d = ds.find((x) => x.name === name);
    if (!d) ds.push(d = { id: `ds-${++n}`, name, data: [] });
    const item = { id: `data-${++n}`, name: file.name.replace(/\.md$/, ""), text: await file.text() };
    d.data.push(item);
    return Response.json({ status: "PipelineRunCompleted", dataset_id: d.id, dataset_name: name, data_ids: [item.id] });
  }
  if (req.method === "POST" && p === "/api/v1/cognify") { const b: any = await req.json(); cognified.push(b.datasets); return Response.json({}); }
  if (req.method === "GET" && p === "/api/v1/datasets") return Response.json(ds.map(({ id, name }) => ({ id, name, createdAt: "x" })));
  let m = /^\/api\/v1\/datasets\/([^/]+)\/data$/.exec(p);
  if (req.method === "GET" && m) return Response.json(ds.find((x) => x.id === m![1])?.data.map(({ id, name }) => ({ id, name })) ?? []);
  m = /^\/api\/v1\/datasets\/([^/]+)\/data\/([^/]+)$/.exec(p);
  if (req.method === "DELETE" && m) { const d = ds.find((x) => x.id === m![1])!; d.data = d.data.filter((x) => x.id !== m![2]); return Response.json({ status: "success" }); }
  m = /^\/api\/v1\/datasets\/([^/]+)$/.exec(p);
  if (req.method === "DELETE" && m) { ds.splice(ds.findIndex((x) => x.id === m![1]), 1); return new Response(null); }
  if (req.method === "POST" && p === "/api/v1/search") {
    const b: any = await req.json();
    if (b.search_type !== "CHUNKS") return new Response("expected CHUNKS", { status: 400 });
    const words = Object.entries(SYN).filter(([k]) => b.query.toLowerCase().includes(k)).flatMap(([, v]) => v);
    const chunk = (x: { id: string; text: string }) => {
      const hit = words.some((w) => x.text.toLowerCase().includes(w));
      return { id: `chunk-${x.id}`, text: x.text, chunk_index: 0, document_id: x.id, document_name: x.text.slice(1, 15), score: hit ? 0.3 : 0.7 };
    };
    const byScore = (a: any, c: any) => a.score - c.score;
    const per = ds.filter((d) => b.datasets.includes(d.name)).map((d) => ({ dataset_name: d.name, dataset_id: d.id, search_result: d.data.map(chunk).sort(byScore) }));
    // Like cognee without access control: one store, and `datasets` is ignored.
    const flat = ds.flatMap((d) => d.data.map(chunk)).sort(byScore);
    return Response.json(wrapped ? per : flat);
  }
  return new Response("not found", { status: 404 });
} });
afterAll(() => srv.stop(true));
const URL_ = `http://127.0.0.1:${srv.port}`;
const reset = () => { ds.length = 0; cognified.length = 0; down = false; wrapped = false; };
const cortex = () => new Cortex({ enabled: true, dir: join(tmp("tf-cg-"), "memory"), budgetTokens: 1200, untrustedWrites: "review", index: { kind: "cognee", url: URL_, apiKey: "k-1" } });
const human = (text: string, over: any = {}) => ({ scope: "project" as const, project: "p-1", trust: "human" as const, text, provenance: { by: "t", evidence: [] }, ...over });

describe("Cognee as Cortex's index", () => {
  test("datasets per namespace", () => {
    expect(datasetName({ scope: "agent", role: "builder" })).toBe("taktfab-agent-builder");
    expect(datasetName({ scope: "project", project: "demo-1a2b" })).toBe("taktfab-project-demo-1a2b");
    expect(datasetName({ scope: "org" })).toBe("taktfab-org");
  });

  test("writes upload <id>.md and start cognify in the background; search maps chunks back to memories", async () => {
    reset();
    const c = cortex();
    const a = await c.remember(human("Prices are stored in integer cents."));
    await c.remember(human("Docs use British spelling."));
    const theirs = await c.remember(human("Testers check prices in cents.", { scope: "agent", role: "tester", project: undefined }));
    expect(ds.map((d) => [d.name, d.data.map((x) => x.name)])).toEqual([["taktfab-project-p-1", [a.id, expect.any(String)]], ["taktfab-agent-tester", [expect.any(String)]]]);
    expect(ds[0]!.data[0]!.text).toBe(`[${a.id}] Prices are stored in integer cents.`);
    expect(cognified).toEqual([["taktfab-project-p-1"], ["taktfab-project-p-1"], ["taktfab-agent-tester"]]);
    for (const w of [true, false]) {
      wrapped = w; // with and without access control
      const rel = (await c.indexScores("handle money rounding", "builder", "p-1"))!;
      expect([...rel.keys()][0]).toBe(a.id);
      const r = c.recall({ query: "handle money rounding", role: "builder", project: "p-1", relevance: rel });
      expect(r.memories[0]!.text).toBe("Prices are stored in integer cents.");
      expect(rel.has(theirs.id)).toBe(false); // the tester's memory matches too, but is not the builder's
      expect(rel.get(a.id)).toBeCloseTo(0.7);
    }
  });

  test("forget deletes the item; reindex replaces the dataset with what git holds", async () => {
    reset();
    const c = cortex();
    const w = await c.remember(human("Use pnpm."));
    await c.forget(w.id);
    expect(ds[0]!.data).toEqual([]);
    await c.remember(human("Use bun."));
    ds[0]!.data.push({ id: "stray", name: "m-gone", text: "[m-gone] stale" });
    expect(await c.reindex()).toBe(1);
    expect(ds.flatMap((d) => d.data.map((x) => x.text))).toEqual([expect.stringContaining("Use bun.")]);
    expect(cognified.at(-1)).toEqual(["taktfab-project-p-1"]);
  });

  test("a wrong key or a server that is down never loses a memory", async () => {
    reset();
    const bad = new Cortex({ enabled: true, dir: join(tmp("tf-cg-"), "memory"), budgetTokens: 1200, untrustedWrites: "review", index: { kind: "cognee", url: URL_, apiKey: "wrong" } });
    const w = await bad.remember(human("Money is integer cents."));
    expect(w.indexError).toContain("HTTP 401");
    expect(bad.all().length).toBe(1);
    down = true;
    expect(await cortex().indexScores("money", "builder", "p-1")).toBeNull();
  });

  test("login: user and password get a bearer token", async () => {
    const seen: string[] = [];
    const s2 = Bun.serve({ port: 0, async fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/login") { const f = await req.formData(); return f.get("password") === "pw" ? Response.json({ access_token: "tok", token_type: "bearer" }) : new Response("LOGIN_BAD_CREDENTIALS", { status: 400 }); }
      seen.push(req.headers.get("authorization") ?? "");
      return Response.json([]);
    } });
    try {
      expect((await new CogneeIndex(`http://127.0.0.1:${s2.port}`, { user: "u@x", password: "pw" }).search("q", { project: "p" })).size).toBe(0);
      expect(seen[0]).toBe("Bearer tok");
      await expect(new CogneeIndex(`http://127.0.0.1:${s2.port}`, { user: "u@x", password: "no" }).search("q", {})).rejects.toThrow("cognee login: HTTP 400");
    } finally { s2.stop(true); }
  });

  test("session, shared-session, and persistent memory scopes isolate cleanly across roles and sessions in Cortex + Cognee", async () => {
    reset();
    const c = cortex();
    // Persistent project memory (available in all sessions)
    const pers = await c.remember(human("Money amounts use integer cents across every service."));
    // Shared session memory for job-154 (visible to builder AND reviewer in job-154, hidden from job-155)
    const shared154 = await c.remember({
      scope: "shared-session", sessionId: "job-154", trust: "evidence",
      provenance: { run: "job-154", by: "planner", evidence: ["plan.json"] },
      text: "Shared handoff for job-154: keep money rounding helpers in session.rs.",
    });
    // Private session memory for builder in job-154 (visible ONLY to builder in job-154)
    const privBuilder154 = await c.remember({
      scope: "session", sessionId: "job-154", role: "builder", trust: "evidence",
      provenance: { run: "job-154", by: "gate", evidence: ["154c:gate#1"] },
      text: "Builder scratchpad: money test failed on empty cents list.",
    });
    // Private session memory for job-155 (must NOT leak into job-154)
    const otherSession = await c.remember({
      scope: "shared-session", sessionId: "job-155", trust: "evidence",
      provenance: { run: "job-155", by: "planner", evidence: ["plan.json"] },
      text: "Unrelated job-155 money summary note.",
    });

    expect(datasetName({ scope: "session", sessionId: "job-154", role: "builder" })).toBe("taktfab-session-job-154-builder");
    expect(datasetName({ scope: "shared-session", sessionId: "job-154" })).toBe("taktfab-shared-session-job-154");

    // Builder in job-154 sees: private builder session + shared job-154 + persistent project (NOT job-155)
    wrapped = true;
    const relB = (await c.indexScores("money rounding", "builder", "p-1", "job-154"))!;
    const recB = c.recall({ query: "money rounding", role: "builder", project: "p-1", sessionId: "job-154", relevance: relB });
    const idsB = recB.memories.map((m) => m.id);
    expect(idsB).toContain(privBuilder154.id);
    expect(idsB).toContain(shared154.id);
    expect(idsB).toContain(pers.id);
    expect(idsB).not.toContain(otherSession.id);
    const formatted = c.formatRecallForPrompt(recB);
    expect(formatted).toContain("### Session Memory");
    expect(formatted).toContain("### Shared Session Memory");
    expect(formatted).toContain("### Persistent Memory");

    // Reviewer in job-154 sees: shared job-154 + persistent project (NOT builder's private session, NOT job-155)
    const relR = (await c.indexScores("money rounding", "reviewer", "p-1", "job-154"))!;
    const recR = c.recall({ query: "money rounding", role: "reviewer", project: "p-1", sessionId: "job-154", relevance: relR });
    const idsR = recR.memories.map((m) => m.id);
    expect(idsR).toContain(shared154.id);
    expect(idsR).toContain(pers.id);
    expect(idsR).not.toContain(privBuilder154.id);
    expect(idsR).not.toContain(otherSession.id);
  });

  test("config: kind cognee, default port 8000, secrets from env:", () => {
    process.env.TF_TEST_COGNEE = "s3cret";
    expect(normalize({ memory: { index: { kind: "cognee", user: "a@b", password: "env:TF_TEST_COGNEE" } } }, tmp()).memory.index)
      .toEqual({ kind: "cognee", url: "http://127.0.0.1:8000", apiKey: undefined, user: "a@b", password: "s3cret" });
  });
});

// A real Cognee server: TF_COGNEE_URL=http://127.0.0.1:8010 bun test test/cognee.test.ts
const REAL = process.env.TF_COGNEE_URL;
describe("real Cognee (TF_COGNEE_URL=<url>)", () => {
  test.skipIf(!REAL)("remember, recall by meaning, forget, reindex", async () => {
    const project = `real-${Date.now().toString(36)}`;
    const c = new Cortex({ enabled: true, dir: join(tmp("tf-cg-real-"), "memory"), budgetTokens: 1200, untrustedWrites: "review",
      index: { kind: "cognee", url: REAL!, apiKey: process.env.TF_COGNEE_KEY } });
    const p = (text: string) => ({ ...human(text), project });
    const money = await c.remember(p("Prices are stored in integer cents, never floating point dollars."));
    const brit = await c.remember(p("Documentation uses British spelling such as colour and organise."));
    const other = await c.remember({ ...p("The tester role prefers table-driven tests."), scope: "agent", role: "tester", project: undefined });
    for (const w of [money, brit, other]) expect(w.indexError).toBeUndefined();
    // cognify chunks and embeds in the background; wait until chunk search answers.
    let rel = new Map<string, number>();
    for (let i = 0; i < 60 && !rel.has(money.id); i++) {
      rel = (await c.indexScores("how should currency amounts be represented?", "builder", project)) ?? rel;
      if (!rel.has(money.id)) await Bun.sleep(2000);
    }
    expect([...rel.keys()][0]).toBe(money.id);
    expect(rel.has(other.id)).toBe(false); // another role's memory never comes back
    await c.forget(brit.id);
    expect((await c.indexScores("spelling of colour", "builder", project))!.has(brit.id)).toBe(false);
    expect(await c.reindex()).toBe(2);
    let after = new Map<string, number>();
    for (let i = 0; i < 60 && !after.has(money.id); i++) {
      after = (await c.indexScores("currency amounts", "builder", project)) ?? after;
      if (!after.has(money.id)) await Bun.sleep(2000);
    }
    expect([...after.keys()][0]).toBe(money.id);
    expect(after.has(brit.id)).toBe(false);
    // Leave the server as it was: drop this run's datasets.
    const headers: Record<string, string> = process.env.TF_COGNEE_KEY ? { "X-Api-Key": process.env.TF_COGNEE_KEY } : {};
    const all: any[] = await (await fetch(`${REAL}/api/v1/datasets`, { headers })).json();
    for (const d of all) if (d.name === datasetName({ scope: "project", project }) || d.name === "taktfab-agent-tester") await fetch(`${REAL}/api/v1/datasets/${d.id}`, { method: "DELETE", headers });
  }, 600_000);
});
