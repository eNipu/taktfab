// The event ledger: append-only, hash-chained. Storage is pluggable (M3 swarm):
//   sqlite    single node — bun:sqlite, `:memory:` or a file (the default)
//   postgres  swarm — `state.store: postgres://…`, via the minimal client in pg.ts
// Every run state, the cockpit and the audit log are projections of these events.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { esc, PgClient } from "./pg";
import { sha256 } from "./proc";

export interface LedgerEvent {
  seq: number;
  ts: string;
  run: string;
  type: string;
  data: any;
  prev: string;
  hash: string;
}

/** The storage behind the Ledger: run a statement, or query rows. */
export interface LedgerBackend {
  run(sql: string): void;
  query(sql: string): Array<Record<string, any>>;
  close(): void;
}

class SqliteBackend implements LedgerBackend {
  readonly db: Database;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS events (
      seq  INTEGER PRIMARY KEY AUTOINCREMENT,
      ts   TEXT NOT NULL,
      run  TEXT NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      prev TEXT NOT NULL,
      hash TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_run ON events(run);`);
  }
  run(sql: string): void { this.db.run(sql); }
  query(sql: string): Array<Record<string, any>> { return this.db.query(sql).all() as any[]; }
  close(): void { this.db.close(); }
}

/**
 * Postgres store for the swarm (state.store: postgres://…). The Ledger's API is
 * synchronous, so this backend keeps an in-memory mirror of the events table:
 * every query is answered from the mirror instantly, every INSERT is applied to
 * the mirror synchronously (seq = max+1) and flushed to Postgres in order via
 * an outbox. On connect it loads the whole table, so several workers sharing one
 * Postgres see each other's runs. Limitation: two processes appending in the same
 * instant can pick the same seq — the hash chain (verify()) detects that; the
 * fix is an async ledger with BIGSERIAL-assigned seqs, a deliberate follow-up.
 */
export class PgBackend implements LedgerBackend {
  private c: PgClient;
  private rows: Array<Record<string, any>> = [];
  private seq = 0;
  private outbox: Promise<unknown> = Promise.resolve();
  flushErrors: Error[] = [];

  private constructor(c: PgClient) { this.c = c; }

  static async connect(url: string): Promise<PgBackend> {
    const b = new PgBackend(await PgClient.connect(url));
    await b.c.query(`CREATE TABLE IF NOT EXISTS events (
      seq  BIGSERIAL PRIMARY KEY,
      ts   TEXT NOT NULL,
      run  TEXT NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      prev TEXT NOT NULL,
      hash TEXT NOT NULL
    )`);
    await b.c.query("CREATE INDEX IF NOT EXISTS events_run ON events(run)");
    const all = await b.c.query("SELECT * FROM events ORDER BY seq");
    b.rows = all.rows.map((r) => ({ ...r, seq: Number(r.seq) }));
    b.seq = b.rows.reduce((m, r) => Math.max(m, r.seq), 0);
    return b;
  }

  /** Resolves when every queued write has been flushed to Postgres. */
  flushed(): Promise<unknown> { return this.outbox; }

  private flush(sql: string): void {
    this.outbox = this.outbox.then(() => this.c.query(sql)).catch((e) => { this.flushErrors.push(e); });
  }

  run(sql: string): void {
    if (/^\s*CREATE/i.test(sql)) { this.flush(sql); return; }
  }

  query(sql: string): Array<Record<string, any>> {
    const norm = sql.replace(/\s+/g, " ").trim();
    const unq = (s: string) => s.slice(1, -1).replace(/''/g, "'");
    if (/^CREATE/i.test(norm)) return [];
    const ins = /^INSERT INTO events \(ts, run, type, data, prev, hash\) VALUES \((.*)\) RETURNING seq$/i.exec(norm);
    if (ins) {
      const vals = [...ins[1]!.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.replace(/''/g, "'"));
      const row = { seq: ++this.seq, ts: vals[0], run: vals[1], type: vals[2], data: vals[3], prev: vals[4], hash: vals[5] };
      this.rows.push(row);
      this.flush(`INSERT INTO events (ts, run, type, data, prev, hash) VALUES (${esc(row.ts)}, ${esc(row.run)}, ${esc(row.type)}, ${esc(row.data)}, ${esc(row.prev)}, ${esc(row.hash)})`);
      return [{ seq: row.seq }];
    }
    if (norm === "SELECT hash FROM events ORDER BY seq DESC LIMIT 1") return this.rows.slice(-1).map((r) => ({ hash: r.hash }));
    let m = /^SELECT \* FROM events WHERE run = ('(?:[^']|'')*') AND seq > (\d+) ORDER BY seq$/i.exec(norm);
    if (m) return this.rows.filter((r) => r.run === unq(m[1]!) && r.seq > Number(m[2]));
    m = /^SELECT \* FROM events WHERE seq > (\d+) ORDER BY seq$/i.exec(norm);
    if (m) return this.rows.filter((r) => r.seq > Number(m[1]!));
    m = /^SELECT \* FROM events WHERE type IN \(([^)]*)\) AND ts >= ('(?:[^']|'')*') ORDER BY seq$/i.exec(norm);
    if (m) {
      const types = [...m[1]!.matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1]!.replace(/''/g, "'"));
      const since = unq(m[2]!);
      return this.rows.filter((r) => types.includes(r.type) && r.ts >= since);
    }
    if (norm === "SELECT run FROM events WHERE type = 'task.created' ORDER BY seq") return this.rows.filter((r) => r.type === "task.created").map((r) => ({ run: r.run }));
    if (norm === "SELECT * FROM events ORDER BY seq") return [...this.rows];
    throw new Error(`PgBackend: unsupported query: ${norm.slice(0, 120)}`);
  }

  close(): void { this.c.close(); }
}

type Listener = (e: LedgerEvent) => void;

export class Ledger {
  readonly backend: LedgerBackend;
  private listeners = new Set<Listener>();

  /** SQLite (`:memory:` or a file path) — synchronous, the single-node default — or a ready backend. For postgres:// use Ledger.open. */
  constructor(pathOrBackend: string | LedgerBackend = ":memory:") {
    this.backend = typeof pathOrBackend === "string" ? new SqliteBackend(pathOrBackend) : pathOrBackend;
  }

  /** Open any store: postgres(ql)://… (async connect), sqlite://… or a SQLite path / :memory:. */
  static async open(store = ":memory:"): Promise<Ledger> {
    const raw = String(store);
    const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
    if (m) {
      const scheme = m[1]!.toLowerCase();
      if (scheme === "postgres" || scheme === "postgresql") return new Ledger(await PgBackend.connect(raw));
      if (scheme === "sqlite") {
        const path = raw.slice(m[0].length);
        if (!path.trim()) throw new Error("Ledger.open: sqlite:// URI requires a non-empty path");
        return new Ledger(path);
      }
      throw new Error(`Ledger.open: unsupported store URI scheme "${scheme}://"`);
    }
    return new Ledger(raw);
  }

  append(run: string, type: string, data: unknown = {}): LedgerEvent {
    const last = this.backend.query("SELECT hash FROM events ORDER BY seq DESC LIMIT 1")[0];
    const prev = (last?.hash as string) ?? "genesis";
    const ts = new Date().toISOString();
    const json = JSON.stringify(data ?? {});
    const hash = sha256(`${prev}|${ts}|${run}|${type}|${json}`);
    const rows = this.backend.query(
      `INSERT INTO events (ts, run, type, data, prev, hash) VALUES (${esc(ts)}, ${esc(run)}, ${esc(type)}, ${esc(json)}, ${esc(prev)}, ${esc(hash)}) RETURNING seq`,
    );
    const ev: LedgerEvent = { seq: Number(rows[0]!.seq), ts, run, type, data: JSON.parse(json), prev, hash };
    for (const l of this.listeners) {
      try {
        l(ev);
      } catch {
        /* a broken listener must never break the ledger */
      }
    }
    return ev;
  }

  events(run?: string, afterSeq = 0): LedgerEvent[] {
    const rows = run
      ? this.backend.query(`SELECT * FROM events WHERE run = ${esc(run)} AND seq > ${Number(afterSeq)} ORDER BY seq`)
      : this.backend.query(`SELECT * FROM events WHERE seq > ${Number(afterSeq)} ORDER BY seq`);
    return rows.map((r) => ({ ...r, seq: Number(r.seq), data: JSON.parse(r.data as string) }));
  }

  eventsOfType(types: string[], sinceTs = ""): LedgerEvent[] {
    const rows = this.backend.query(
      `SELECT * FROM events WHERE type IN (${types.map(esc).join(",")}) AND ts >= ${esc(sinceTs)} ORDER BY seq`,
    );
    return rows.map((r) => ({ ...r, seq: Number(r.seq), data: JSON.parse(r.data as string) }));
  }

  runs(): string[] {
    return this.backend.query(`SELECT run FROM events WHERE type = 'task.created' ORDER BY seq`).map((r) => r.run as string);
  }

  /** Recompute the hash chain. Any edited, inserted or deleted row breaks it. */
  verify(): { ok: boolean; count: number; brokenAt?: number } {
    const rows = this.backend.query("SELECT * FROM events ORDER BY seq");
    let prev = "genesis";
    for (const r of rows) {
      const expect = sha256(`${prev}|${r.ts}|${r.run}|${r.type}|${r.data}`);
      if (r.prev !== prev || r.hash !== expect) return { ok: false, count: rows.length, brokenAt: Number(r.seq) };
      prev = r.hash as string;
    }
    return { ok: true, count: rows.length };
  }

  /** The raw bun:sqlite handle (SQLite stores only) — tests use it to tamper. */
  get db(): Database {
    const b = this.backend as SqliteBackend;
    if (!(b instanceof SqliteBackend)) throw new Error("db is only available on SQLite stores (postgres:// uses the wire client)");
    return b.db;
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  close() {
    this.backend.close();
  }
}
