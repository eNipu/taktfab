// The event ledger: append-only, hash-chained, SQLite. Every run state, the
// cockpit and the audit log are projections of these events.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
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

type Listener = (e: LedgerEvent) => void;

export class Ledger {
  readonly db: Database;
  private listeners = new Set<Listener>();

  constructor(path = ":memory:") {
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

  append(run: string, type: string, data: unknown = {}): LedgerEvent {
    const last = this.db.query("SELECT hash FROM events ORDER BY seq DESC LIMIT 1").get() as { hash: string } | null;
    const prev = last?.hash ?? "genesis";
    const ts = new Date().toISOString();
    const json = JSON.stringify(data ?? {});
    const hash = sha256(`${prev}|${ts}|${run}|${type}|${json}`);
    const row = this.db
      .query("INSERT INTO events (ts, run, type, data, prev, hash) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq")
      .get(ts, run, type, json, prev, hash) as { seq: number };
    const ev: LedgerEvent = { seq: row.seq, ts, run, type, data: JSON.parse(json), prev, hash };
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
    const rows = (run
      ? this.db.query("SELECT * FROM events WHERE run = ? AND seq > ? ORDER BY seq").all(run, afterSeq)
      : this.db.query("SELECT * FROM events WHERE seq > ? ORDER BY seq").all(afterSeq)) as any[];
    return rows.map((r) => ({ ...r, data: JSON.parse(r.data) }));
  }

  eventsOfType(types: string[], sinceTs = ""): LedgerEvent[] {
    const rows = this.db.query(`SELECT * FROM events WHERE type IN (${types.map(() => "?").join(",")}) AND ts >= ? ORDER BY seq`).all(...types, sinceTs) as any[];
    return rows.map((r) => ({ ...r, data: JSON.parse(r.data) }));
  }

  runs(): string[] {
    return (this.db.query("SELECT run FROM events WHERE type = 'task.created' ORDER BY seq").all() as any[]).map((r) => r.run);
  }

  /** Recompute the hash chain. Any edited, inserted or deleted row breaks it. */
  verify(): { ok: boolean; count: number; brokenAt?: number } {
    const rows = this.db.query("SELECT * FROM events ORDER BY seq").all() as any[];
    let prev = "genesis";
    for (const r of rows) {
      const expect = sha256(`${prev}|${r.ts}|${r.run}|${r.type}|${r.data}`);
      if (r.prev !== prev || r.hash !== expect) return { ok: false, count: rows.length, brokenAt: r.seq };
      prev = r.hash;
    }
    return { ok: true, count: rows.length };
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  close() {
    this.db.close();
  }
}
