// Cognee as Cortex's index (W6 6.2). Cognee builds a knowledge graph from
// what it is given and searches it; the memory git repo stays the source of
// truth, and `tfab memory reindex` rebuilds Cognee from it. REST API
// (cognee 1.6, `uvicorn cognee.api.client:app`, port 8000):
//   POST   /api/v1/add        multipart: data (file), datasetName
//   POST   /api/v1/cognify    { datasets, run_in_background }
//   POST   /api/v1/search     { query, search_type: "CHUNKS", datasets, top_k }
//   GET    /api/v1/datasets   GET /api/v1/datasets/{id}/data
//   DELETE /api/v1/datasets/{id}/data/{dataId}   DELETE /api/v1/datasets/{id}
// One dataset per namespace (taktfab-agent-<role>, taktfab-project-<key>,
// taktfab-org), so a role's memories never come back for another role. Each
// memory is uploaded as `<id>.md` whose text starts with `[<id>]`, which is
// how search results map back to memories. cognify runs in the background
// after each write: it chunks and embeds first (enough for CHUNKS search),
// then has an LLM build the graph.
//
// Without access control (ENABLE_BACKEND_ACCESS_CONTROL=false) Cognee keeps
// one store and its search ignores `datasets`, so results are kept only when
// their document_id is an item of a dataset this role may see. With access
// control, results come per dataset, already separated. A chunk's `score` is
// a distance (lower is closer); 1 - distance is the relevance, and rank
// stands in when a result has no score.
import type { Memory } from "./memory";
import { type MemoryIndex, namespace } from "./mem0";

export interface CogneeAuth { apiKey?: string; user?: string; password?: string }

export const datasetName = (m: Pick<Memory, "scope" | "role" | "project" | "sessionId">) => namespace(m).replace(/[^A-Za-z0-9_-]+/g, "-");

const ID = /\[(m-[a-z0-9]+)\]/;

export class CogneeIndex implements MemoryIndex {
  name = "cognee";
  private token?: string;
  private ids = new Map<string, string>(); // dataset name → id

  constructor(private url: string, private auth: CogneeAuth = {}, private timeoutMs = 60_000) {} // a local server building its graph answers slowly

  private async headers(): Promise<Record<string, string>> {
    if (this.auth.apiKey) return { "X-Api-Key": this.auth.apiKey };
    if (this.auth.user && this.auth.password) {
      if (!this.token) {
        const r = await fetch(`${this.base}/api/v1/auth/login`, {
          method: "POST", signal: AbortSignal.timeout(this.timeoutMs),
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ username: this.auth.user, password: this.auth.password }),
        });
        if (!r.ok) throw new Error(`cognee login: HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
        this.token = ((await r.json()) as any).access_token;
      }
      return { authorization: `Bearer ${this.token}` };
    }
    return {}; // ENABLE_BACKEND_ACCESS_CONTROL=false: a single-user local server
  }

  private get base() { return this.url.replace(/\/$/, ""); }

  private async call(method: string, path: string, body?: unknown, form?: FormData): Promise<any> {
    const r = await fetch(`${this.base}${path}`, {
      method, signal: AbortSignal.timeout(this.timeoutMs),
      headers: { ...(await this.headers()), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    if (r.status === 401) this.token = undefined;
    if (!r.ok) throw new Error(`cognee ${method} ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 160)}`);
    const t = await r.text();
    return t ? JSON.parse(t) : null;
  }

  private async datasetId(name: string): Promise<string | undefined> {
    if (this.ids.has(name)) return this.ids.get(name);
    const all = (await this.call("GET", "/api/v1/datasets")) ?? [];
    for (const d of all) this.ids.set(String(d.name), String(d.id));
    return this.ids.get(name);
  }

  private async items(ds: string): Promise<any[]> {
    const out: any[] = [];
    for (let offset = 0; ; offset += 1000) {
      const page = (await this.call("GET", `/api/v1/datasets/${ds}/data?limit=1000&offset=${offset}`)) ?? [];
      out.push(...page);
      if (page.length < 1000) return out;
    }
  }

  private async add(m: Memory) {
    await this.addDocument(datasetName(m), `${m.id}.md`, `[${m.id}] ${m.text}`);
  }

  /** Add one document to a dataset (the project graph uses this for repo files and run traces). */
  async addDocument(dataset: string, name: string, text: string) {
    const form = new FormData();
    form.append("data", new File([text], name, { type: "text/markdown" }));
    form.append("datasetName", dataset);
    const r = await this.call("POST", "/api/v1/add", undefined, form);
    if (r?.dataset_id) this.ids.set(dataset, String(r.dataset_id));
  }

  async cognifyDataset(dataset: string) {
    return this.cognify([dataset]);
  }

  /** Delete a dataset by name, if it exists. Used to rebuild the project graph. */
  async deleteDataset(name: string) {
    const ds = await this.datasetId(name);
    if (ds) { await this.call("DELETE", `/api/v1/datasets/${ds}`); this.ids.delete(name); }
  }

  private cognify(names: string[]) {
    return this.call("POST", "/api/v1/cognify", { datasets: names, run_in_background: true });
  }

  async upsert(m: Memory) {
    await this.remove(m.id, m);
    await this.add(m);
    await this.cognify([datasetName(m)]);
  }

  async remove(id: string, m: Pick<Memory, "scope" | "role" | "project" | "sessionId">) {
    const ds = await this.datasetId(datasetName(m));
    if (!ds) return;
    for (const x of await this.items(ds)) {
      if (x.name === id || x.name === `${id}.md`) await this.call("DELETE", `/api/v1/datasets/${ds}/data/${x.id}`);
    }
  }

  async search(query: string, q: { role?: string; project?: string; sessionId?: string }, k = 20) {
    const wanted = [
      datasetName({ scope: "org" }),
      ...(q.project ? [datasetName({ scope: "project", project: q.project })] : []),
      ...(q.role ? [datasetName({ scope: "agent", role: q.role })] : []),
      ...(q.sessionId ? [
        datasetName({ scope: "shared-session", sessionId: q.sessionId }),
        datasetName({ scope: "session", sessionId: q.sessionId, role: q.role ?? "any" }),
      ] : []),
    ];
    const datasets: string[] = [], items = new Set<string>();
    for (const n of wanted) {
      const ds = await this.datasetId(n);
      if (!ds) continue;
      datasets.push(n);
      for (const x of await this.items(ds)) items.add(String(x.id));
    }
    const out = new Map<string, number>();
    if (!datasets.length) return out;
    // Other datasets' chunks can crowd the top of an unfiltered search, so ask for more than k.
    const j = await this.call("POST", "/api/v1/search", { query, search_type: "CHUNKS", datasets, top_k: Math.min(k * 5, 200) });
    const list: any[] = Array.isArray(j) ? j : [];
    const chunks = list.flatMap((r: any) => Array.isArray(r?.search_result)
      ? (datasets.includes(String(r.dataset_name)) ? r.search_result : []) // per dataset, with access control
      : (items.has(String(r?.document_id)) ? [r] : [])); // one store: keep only this role's datasets
    chunks.forEach((c, i) => {
      const id = ID.exec(String(c?.text ?? ""))?.[1];
      if (!id || out.has(id)) return;
      const d = Number(c?.score);
      out.set(id, Number.isFinite(d) ? Math.max(0, Math.min(1, 1 - d)) : 1 - i / Math.max(chunks.length, 1));
    });
    return new Map([...out].sort((a, b) => b[1] - a[1]).slice(0, k));
  }

  async rebuild(all: Memory[]) {
    const names = [...new Set(all.map(datasetName))];
    for (const n of names) {
      const ds = await this.datasetId(n);
      if (ds) { await this.call("DELETE", `/api/v1/datasets/${ds}`); this.ids.delete(n); }
    }
    for (const m of all) await this.add(m);
    if (names.length) await this.cognify(names);
    return all.length;
  }
}
