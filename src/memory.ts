// Cortex (W6 6.1–6.4): the factory's memory. Every memory is a Markdown file
// with YAML front matter in its own git repo, so people can read, edit, diff,
// blame and revert what the factory remembers. The search index is rebuilt
// from the files; nothing lives only in an index.
//
//   agent/<role>/<id>.md       tactics and mistakes for one role
//   project/<project>/<id>.md  conventions and gotchas for one repository
//   org/<id>.md                lessons for every project
//
// Provenance and trust are the defence against memory poisoning:
//   human     written or reviewed by a person
//   evidence  derived by Taktfab from machine evidence (a reverted file, a gate)
//   model     written by a model (the Commentator)
// A model-written memory, a suspicious one, or anything bound for org scope
// that a person did not write goes onto a `review/<id>` branch: a memory PR,
// merged by `tfab memory accept`.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { git, gitOk, shortId, tail } from "./proc";
import { hasSecret } from "./guards";
import { CogneeIndex } from "./cognee";
import { Mem0Index, type MemoryIndex } from "./mem0";
import { sanitizeUntrusted } from "./sanitize";

export type Scope = "session" | "shared-session" | "agent" | "project" | "org";
export type Trust = "human" | "evidence" | "model";
export const TRUST_WEIGHT: Record<Trust, number> = { human: 1, evidence: 0.8, model: 0.5 };

export interface Memory {
  id: string;
  scope: Scope;
  /** For agent or private session scope: the role it is for. */
  role?: string;
  /** For project scope: the project key (see projectKey). */
  project?: string;
  /** For session / shared-session scope: the active job or session ID. */
  sessionId?: string;
  trust: Trust;
  provenance: { run?: string; by: string; evidence: string[] };
  created: string;
  expires?: string;
  tags: string[];
  text: string;
}

export interface MemoryConfig {
  enabled: boolean;
  /** The memory git repo. */
  dir: string;
  /** Token budget for memories in each agent's prompt. */
  budgetTokens: number;
  /** "review": model-written memories become memory PRs. "allow": they land directly (never in org scope). */
  untrustedWrites: "review" | "allow";
  /** A semantic index mirrored from the git repo, such as a Mem0 server. */
  index?: { kind: "mem0" | "cognee"; url: string; apiKey?: string; user?: string; password?: string };
}

export interface Written { id: string; path: string; pending: boolean; duplicateOf?: string; why?: string; indexError?: string }

export interface Recalled {
  memories: Array<Memory & { score: number }>;
  tokens: number;
  text: string;
  byTier?: {
    session: Array<Memory & { score: number }>;
    sharedSession: Array<Memory & { score: number }>;
    persistent: Array<Memory & { score: number }>;
  };
}

const STOP = new Set("the and for with that this from into when then than are was were will not but you your its it's has have had can should would could must use used using only also each any all one two our out about after before over make made".split(" "));

export const tokens = (s: string) => (s.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((w) => w.length >= 3 && !STOP.has(w));

/** A stable key for a repository: its name plus its first commit, so every clone shares memories. */
export async function projectKey(repo: string): Promise<string> {
  const r = await git(["rev-list", "--max-parents=0", "HEAD"], repo);
  const root = r.code === 0 ? r.stdout.trim().split("\n").at(-1)!.slice(0, 8) : "nogit";
  const top = await git(["rev-parse", "--show-toplevel"], repo);
  const name = basename(top.code === 0 ? top.stdout.trim() : repo).toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  return `${name}-${root}`;
}

export function parseMemory(src: string, path = "?"): Memory {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(src);
  if (!m) throw new Error(`${path}: no front matter`);
  const fm: any = Bun.YAML.parse(m[1]!) ?? {};
  return {
    id: String(fm.id ?? basename(path, ".md")), scope: fm.scope, role: fm.role, project: fm.project, sessionId: fm.sessionId,
    trust: (["human", "evidence", "model"].includes(fm.trust) ? fm.trust : "model") as Trust,
    provenance: { run: fm.provenance?.run, by: String(fm.provenance?.by ?? "unknown"), evidence: fm.provenance?.evidence ?? [] },
    created: String(fm.created ?? ""), expires: fm.expires ? String(fm.expires) : undefined,
    tags: Array.isArray(fm.tags) ? fm.tags.map(String) : [], text: m[2]!.trim(),
  };
}

export function renderMemory(m: Memory): string {
  const { text, ...fm } = m;
  const clean = Object.fromEntries(Object.entries(fm).filter(([, v]) => v !== undefined));
  return `---\n${Bun.YAML.stringify(clean, null, 2).trim()}\n---\n${text.trim()}\n`;
}

const safeSeg = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "default";

export function memoryPath(m: Pick<Memory, "id" | "scope" | "role" | "project" | "sessionId">): string {
  if (m.scope === "session") return `session/${safeSeg(m.sessionId ?? "default")}/role-${safeSeg(m.role ?? "any")}/${m.id}.md`;
  if (m.scope === "shared-session") return `session/${safeSeg(m.sessionId ?? "default")}/shared/${m.id}.md`;
  if (m.scope === "agent") return `agent/${m.role ?? "any"}/${m.id}.md`;
  if (m.scope === "project") return `project/${m.project ?? "unknown"}/${m.id}.md`;
  return `org/${m.id}.md`;
}

export class Cortex {
  /** One git writer at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Rebuildable from git at any time; a failure here never loses a memory. */
  readonly index: MemoryIndex | null;
  /** The last index failure, for the caller to report. */
  indexError?: string;
  constructor(public cfg: MemoryConfig, index?: MemoryIndex | null) {
    const ix = cfg.index;
    this.index = index !== undefined ? index
      : ix?.kind === "mem0" ? new Mem0Index(ix.url, ix.apiKey)
      : ix?.kind === "cognee" ? new CogneeIndex(ix.url, { apiKey: ix.apiKey, user: ix.user, password: ix.password })
      : null;
  }

  private async mirror(fn: (ix: MemoryIndex) => Promise<unknown>): Promise<string | undefined> {
    if (!this.index) return undefined;
    try { await fn(this.index); this.indexError = undefined; return undefined; } catch (e: any) {
      return (this.indexError = `${this.index.name}: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  }

  /** Relevance from the index, or null to fall back to BM25. */
  async indexScores(query: string, role?: string, project?: string, sessionId?: string): Promise<Map<string, number> | null> {
    if (!this.index) return null;
    try { return await this.index.search(query, { role, project, sessionId }); } catch (e: any) {
      this.indexError = `${this.index.name}: ${String(e?.message ?? e).slice(0, 200)}`;
      return null;
    }
  }

  /** Write every memory on main back into the index. */
  async reindex(): Promise<number> {
    if (!this.index) throw new Error("no memory index is configured (memory.index)");
    return this.index.rebuild(this.all());
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  async init(): Promise<void> {
    const d = this.cfg.dir;
    if (existsSync(join(d, ".git"))) return;
    mkdirSync(d, { recursive: true });
    await gitOk(["init", "-q", "-b", "main"], d);
    writeFileSync(join(d, "README.md"), "# Factory memory\n\nEach file is one memory: YAML front matter (scope, trust, provenance) and the text.\nEdit, delete or revert them like any other file; Taktfab rebuilds its index from here.\nMemory PRs are branches named `review/<id>`: `tfab memory pending`, then `accept` or `reject`.\n");
    await gitOk(["add", "README.md"], d);
    await gitOk(["commit", "-q", "-m", "memory: start"], d);
  }

  /** Every memory on main (the working tree people edit). */
  all(): Memory[] {
    const out: Memory[] = [];
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (f.endsWith(".md")) {
          try { out.push(parseMemory(readFileSync(p, "utf8"), relative(this.cfg.dir, p))); } catch { /* a hand-edited file that no longer parses is skipped */ }
        }
      }
    };
    for (const s of ["session", "agent", "project", "org"]) walk(join(this.cfg.dir, s));
    return out;
  }

  /** Write a memory: straight to main, or onto a review branch when it needs a person. */
  remember(input: Omit<Memory, "id" | "created" | "tags"> & { tags?: string[]; id?: string }): Promise<Written> {
    return this.serial(async () => {
      await this.init();
      const clean = sanitizeUntrusted(input.text);
      const text = clean.text.trim();
      if (!text) throw new Error("empty memory");
      if (hasSecret(text)) throw new Error("PY003: this memory looks like it contains a secret; it was not saved");
      const isSession = input.scope === "session" || input.scope === "shared-session";
      const defaultExpires = isSession && !input.expires
        ? new Date(Date.now() + 7 * 86_400_000).toISOString()
        : input.expires;
      const m: Memory = { ...input, id: input.id ?? shortId("m"), text, tags: input.tags ?? [], created: new Date().toISOString(), ...(defaultExpires ? { expires: defaultExpires } : {}) };
      if (m.scope === "agent" && !m.role) throw new Error("an agent-scope memory needs a role");
      if (m.scope === "project" && !m.project) throw new Error("a project-scope memory needs a project");
      if (isSession && !m.sessionId) throw new Error(`a ${m.scope}-scope memory needs a sessionId`);

      const dup = this.all().find((x) => x.scope === m.scope && x.role === m.role && x.project === m.project && x.sessionId === m.sessionId && similar(x.text, m.text) >= 0.8);
      if (dup) return { id: dup.id, path: memoryPath(dup), pending: false, duplicateOf: dup.id };

      const why = m.trust !== "human" && m.scope === "org" ? "org memory needs a person"
        : clean.suspicious.length ? "looks like a prompt injection"
        : !isSession && m.trust === "model" && this.cfg.untrustedWrites === "review" ? "written by a model"
        : undefined;
      const path = memoryPath(m);
      const msg = `memory: ${m.scope} ${m.id} (${m.trust}${m.provenance.run ? `, run ${m.provenance.run}` : ""})\n\n${tail(m.text, 300)}`;
      if (!why) {
        mkdirSync(dirname(join(this.cfg.dir, path)), { recursive: true });
        writeFileSync(join(this.cfg.dir, path), renderMemory(m));
        await gitOk(["add", "--", path], this.cfg.dir);
        await gitOk(["commit", "-q", "-m", msg, "--", path], this.cfg.dir);
        const indexError = await this.mirror((ix) => ix.upsert(m));
        return { id: m.id, path, pending: false, ...(indexError ? { indexError } : {}) };
      }
      await this.commitToBranch(`review/${m.id}`, path, renderMemory(m), `${msg}\n\nNeeds review: ${why}`);
      return { id: m.id, path, pending: true, why };
    });
  }

  /** Commit one file onto a new branch off main without touching the working tree. */
  private async commitToBranch(branch: string, path: string, content: string, msg: string) {
    const d = this.cfg.dir;
    const idx = join(d, ".git", `tf-index-${process.pid}`);
    const env = { GIT_INDEX_FILE: idx };
    const run = async (args: string[], stdin?: string) => {
      const p = Bun.spawn(["git", "-c", "user.name=Taktfab", "-c", "user.email=taktfab@localhost", "-c", "commit.gpgsign=false", ...args],
        { cwd: d, env: { ...process.env, ...env }, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
      const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
      if ((await p.exited) !== 0) throw new Error(`git ${args[0]} failed: ${err.trim()}`);
      return out.trim();
    };
    try {
      await run(["read-tree", "main"]);
      const blob = await run(["hash-object", "-w", "--stdin"], content);
      await run(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
      const tree = await run(["write-tree"]);
      const commit = await run(["commit-tree", tree, "-p", "main", "-m", msg]);
      await run(["update-ref", `refs/heads/${branch}`, commit]);
    } finally { rmSync(idx, { force: true }); }
  }

  async pending(): Promise<Array<{ id: string; branch: string; memory: Memory; why: string }>> {
    if (!existsSync(join(this.cfg.dir, ".git"))) return [];
    const refs = (await gitOk(["for-each-ref", "--format=%(refname:short)", "refs/heads/review/"], this.cfg.dir)).split("\n").filter(Boolean);
    const out = [];
    for (const branch of refs) {
      const files = (await gitOk(["diff", "--name-only", `main...${branch}`], this.cfg.dir)).split("\n").filter((f) => f.endsWith(".md"));
      if (!files[0]) continue;
      const src = await gitOk(["show", `${branch}:${files[0]}`], this.cfg.dir);
      const body = await gitOk(["log", "-1", "--format=%B", branch], this.cfg.dir);
      out.push({ id: branch.slice("review/".length), branch, memory: parseMemory(src, files[0]), why: /Needs review: (.*)/.exec(body)?.[1] ?? "" });
    }
    return out;
  }

  /** Merge a memory PR. A person reviewed it, so its trust becomes human. */
  accept(id: string, by = "human"): Promise<Memory> {
    return this.serial(async () => {
      const p = (await this.pending()).find((x) => x.id === id);
      if (!p) throw new Error(`no memory PR ${id} (see \`tfab memory pending\`)`);
      const m: Memory = { ...p.memory, trust: "human", provenance: { ...p.memory.provenance, evidence: [...p.memory.provenance.evidence, `reviewed-by:${by}`] } };
      const path = memoryPath(m);
      mkdirSync(dirname(join(this.cfg.dir, path)), { recursive: true });
      writeFileSync(join(this.cfg.dir, path), renderMemory(m));
      await gitOk(["add", "--", path], this.cfg.dir);
      await gitOk(["commit", "-q", "-m", `memory: accept ${id} (reviewed by ${by})`, "--", path], this.cfg.dir);
      await gitOk(["branch", "-D", p.branch], this.cfg.dir);
      await this.mirror((ix) => ix.upsert(m));
      return m;
    });
  }

  reject(id: string): Promise<void> {
    return this.serial(async () => {
      const r = await git(["branch", "-D", `review/${id}`], this.cfg.dir);
      if (r.code !== 0) throw new Error(`no memory PR ${id}`);
    });
  }

  /** Remove a memory from main. Git history keeps it. */
  forget(id: string, reason = ""): Promise<Memory> {
    return this.serial(async () => {
      const m = this.all().find((x) => x.id === id);
      if (!m) throw new Error(`no memory ${id}`);
      const path = memoryPath(m);
      await gitOk(["rm", "-q", "--", path], this.cfg.dir);
      await gitOk(["commit", "-q", "-m", `memory: forget ${id}${reason ? `: ${reason}` : ""}`], this.cfg.dir);
      await this.mirror((ix) => ix.remove(id, m));
      return m;
    });
  }

  /** The memories for one role on one task/session, across private session, shared-session, and persistent memory, packed under the token budget. */
  recall(q: { query: string; role?: string; project?: string; sessionId?: string; budgetTokens?: number; now?: Date; relevance?: Map<string, number> | null }): Recalled {
    const now = q.now ?? new Date();
    const pool = this.all().filter((m) =>
      (!m.expires || new Date(m.expires) > now)
      && (
        m.scope === "org"
        || (m.scope === "project" && m.project === q.project)
        || (m.scope === "agent" && m.role === q.role)
        || (m.scope === "shared-session" && !!q.sessionId && m.sessionId === q.sessionId)
        || (m.scope === "session" && !!q.sessionId && m.sessionId === q.sessionId && (!m.role || m.role === q.role))
      ));
    // The index's semantic scores when there are any, BM25 otherwise.
    const rel = q.relevance ? pool.map((m) => q.relevance!.get(m.id) ?? 0) : bm25(tokens(q.query), pool.map((m) => tokens(`${m.text} ${m.tags.join(" ")}`)));
    const top = Math.max(0, ...rel);
    const scored = pool.map((m, i) => {
      const ageDays = Math.max(0, (now.getTime() - new Date(m.created).getTime()) / 86_400_000);
      const recency = Math.max(0.3, Math.exp(-ageDays / 90));
      const tierBoost = m.scope === "session" ? 1.25 : m.scope === "shared-session" ? 1.15 : 1.0;
      // A floor on relevance, so a project convention with no word in common still has a chance.
      return { ...m, score: (0.15 + (top ? rel[i]! / top : 0)) * recency * TRUST_WEIGHT[m.trust] * tierBoost };
    }).sort((a, b) => b.score - a.score);
    const budget = q.budgetTokens ?? this.cfg.budgetTokens;
    const chosen: typeof scored = [];
    let used = 0;
    for (const m of scored) {
      const cost = Math.ceil(line(m).length / 4);
      if (used + cost > budget) continue;
      chosen.push(m);
      used += cost;
    }
    const byTier = {
      session: chosen.filter((m) => m.scope === "session"),
      sharedSession: chosen.filter((m) => m.scope === "shared-session"),
      persistent: chosen.filter((m) => m.scope === "agent" || m.scope === "project" || m.scope === "org"),
    };
    return { memories: chosen, tokens: used, text: chosen.map(line).join("\n"), byTier };
  }

  /** Format recalled memories into clean Session / Shared Session / Persistent prompt sections. */
  formatRecallForPrompt(r: Recalled): string {
    if (!r.memories.length) return "";
    const sections: string[] = [];
    const sess = r.byTier?.session ?? [];
    const shared = r.byTier?.sharedSession ?? [];
    const pers = r.byTier?.persistent ?? [];
    if (sess.length) sections.push(`### Session Memory (private to this role/session)\n${sess.map(line).join("\n")}`);
    if (shared.length) sections.push(`### Shared Session Memory (handoffs across agents in this job)\n${shared.map(line).join("\n")}`);
    if (pers.length) sections.push(`### Persistent Memory (project, role & org knowledge)\n${pers.map(line).join("\n")}`);
    return sections.length ? `## Factory Memory (Cortex)\n${sections.join("\n\n")}` : r.text;
  }
}

const line = (m: Memory) => `- [${m.id} · ${m.scope}${m.sessionId ? `@${m.sessionId}` : ""}${m.role ? `:${m.role}` : ""} · ${m.trust}] ${m.text.replace(/\s+/g, " ")}`;

export function similar(a: string, b: string): number {
  const x = new Set(tokens(a)), y = new Set(tokens(b));
  if (!x.size || !y.size) return a.trim() === b.trim() ? 1 : 0;
  let both = 0;
  for (const t of x) if (y.has(t)) both++;
  return both / (x.size + y.size - both);
}

/** Okapi BM25 of one query against each document. */
export function bm25(query: string[], docs: string[][], k1 = 1.2, b = 0.75): number[] {
  const n = docs.length;
  if (!n || !query.length) return docs.map(() => 0);
  const avg = docs.reduce((a, d) => a + d.length, 0) / n || 1;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  return docs.map((d) => {
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    let s = 0;
    for (const t of new Set(query)) {
      const f = tf.get(t);
      if (!f) continue;
      const idf = Math.log(1 + (n - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
      s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.length / avg));
    }
    return s;
  });
}
