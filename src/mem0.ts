// Mem0 as Cortex's semantic index (W6 6.2). The memory git repo stays the
// source of truth; Mem0 holds a copy for search and can be rebuilt from git at
// any time (`tfab memory reindex`). Talks to a self-hosted Mem0 REST server:
//   POST /memories   { messages, user_id, metadata, infer: false }
//   POST /search     { query, user_id }  → { results: [{ id, score, metadata }] }
//   GET  /memories?user_id=…   DELETE /memories/{id}
// Each scope is its own namespace (user_id), so a role's private memories
// never come back for another role:
//   taktfab:agent:<role>   taktfab:project:<key>   taktfab:org
// Memories are stored as written (infer: false): Mem0 must not rewrite them.
import type { Memory } from "./memory";

export interface MemoryIndex {
  name: string;
  upsert(m: Memory): Promise<void>;
  remove(id: string, m: Pick<Memory, "scope" | "role" | "project" | "sessionId">): Promise<void>;
  /** Relevance per memory id, for the namespaces this role on this project/session may see. */
  search(query: string, q: { role?: string; project?: string; sessionId?: string }, k?: number): Promise<Map<string, number>>;
  /** Delete everything Taktfab put in the index, and write these memories back. */
  rebuild(all: Memory[]): Promise<number>;
}

export const namespace = (m: Pick<Memory, "scope" | "role" | "project" | "sessionId">) =>
  m.scope === "session" ? `taktfab:session:${m.sessionId}:${m.role ?? "any"}`
  : m.scope === "shared-session" ? `taktfab:shared-session:${m.sessionId}`
  : m.scope === "agent" ? `taktfab:agent:${m.role}`
  : m.scope === "project" ? `taktfab:project:${m.project}`
  : "taktfab:org";

export class Mem0Index implements MemoryIndex {
  name = "mem0";
  constructor(private url: string, private apiKey?: string, private timeoutMs = 10_000) {}

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const r = await fetch(`${this.url.replace(/\/$/, "")}${path}`, {
      method, signal: AbortSignal.timeout(this.timeoutMs),
      headers: { "content-type": "application/json", ...(this.apiKey ? { authorization: `Token ${this.apiKey}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`mem0 ${method} ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 160)}`);
    const t = await r.text();
    return t ? JSON.parse(t) : {};
  }

  private async listIn(ns: string): Promise<any[]> {
    const j = await this.call("GET", `/memories?user_id=${encodeURIComponent(ns)}`);
    return Array.isArray(j) ? j : j.results ?? [];
  }

  async upsert(m: Memory) {
    await this.remove(m.id, m); // one copy per memory, even after a hand edit
    await this.call("POST", "/memories", {
      messages: [{ role: "user", content: m.text }], user_id: namespace(m), infer: false,
      metadata: { taktfab_id: m.id, scope: m.scope, trust: m.trust, ...(m.role ? { role: m.role } : {}), ...(m.project ? { project: m.project } : {}) },
    });
  }

  async remove(id: string, m: Pick<Memory, "scope" | "role" | "project" | "sessionId">) {
    for (const x of await this.listIn(namespace(m))) {
      if (x?.metadata?.taktfab_id === id) await this.call("DELETE", `/memories/${encodeURIComponent(x.id)}`);
    }
  }

  async search(query: string, q: { role?: string; project?: string; sessionId?: string }, k = 20) {
    const spaces = [
      "taktfab:org",
      ...(q.project ? [`taktfab:project:${q.project}`] : []),
      ...(q.role ? [`taktfab:agent:${q.role}`] : []),
      ...(q.sessionId ? [`taktfab:shared-session:${q.sessionId}`, `taktfab:session:${q.sessionId}:${q.role ?? "any"}`] : []),
    ];
    const out = new Map<string, number>();
    for (const ns of spaces) {
      const j = await this.call("POST", "/search", { query, user_id: ns, limit: k });
      for (const r of (Array.isArray(j) ? j : j.results ?? [])) {
        const id = r?.metadata?.taktfab_id;
        if (id) out.set(id, Math.max(out.get(id) ?? 0, Number(r.score ?? 0)));
      }
    }
    return out;
  }

  async rebuild(all: Memory[]) {
    const spaces = new Set(all.map(namespace));
    for (const ns of spaces) for (const x of await this.listIn(ns)) if (x?.metadata?.taktfab_id) await this.call("DELETE", `/memories/${encodeURIComponent(x.id)}`);
    for (const m of all) await this.upsert(m);
    return all.length;
  }
}
