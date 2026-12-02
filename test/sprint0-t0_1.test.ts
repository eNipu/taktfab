import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Ledger, PgBackend } from "../src/ledger";
import { tmp, write } from "./helpers";

const REPO_ROOT = resolve(import.meta.dir, "..");
const LEDGER_SRC = join(REPO_ROOT, "src", "ledger.ts");
const CLI_SRC = join(REPO_ROOT, "src", "cli.ts");
const EXAMPLE_CFG = join(REPO_ROOT, "factory.example.yaml");

/** Run `fn` with process.cwd() temporarily set to a fresh temp dir and clean up afterwards. */
async function withTempCwd<T>(fn: (cwd: string) => Promise<T> | T): Promise<T> {
  const prev = process.cwd();
  const dir = tmp("tf-t0_1-cwd-");
  process.chdir(dir);
  try {
    return await fn(dir);
  } finally {
    process.chdir(prev);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Spawn a subprocess asynchronously so in-process servers can service requests on the event loop. */
async function runSubprocess(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

// ---------- minimal in-process Postgres v3 wire-protocol mock server ----------
const enc = new TextEncoder();
const dec = new TextDecoder();
const int16 = (n: number) => { const b = new Uint8Array(2); new DataView(b.buffer).setInt16(0, n); return b; };
const int32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, n); return b; };
const cat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
};
const pgMsg = (type: string, payload: Uint8Array) => cat([enc.encode(type), int32(payload.length + 4), payload]);
const rowDesc = (fields: string[]) => {
  const parts: Uint8Array[] = [int16(fields.length)];
  for (const f of fields) parts.push(enc.encode(f), new Uint8Array([0]), int32(0), int16(0), int32(25), int16(-1), int32(-1), int16(0));
  return pgMsg("T", cat(parts));
};
const dataRow = (cols: (string | null)[]) =>
  pgMsg("D", cat([int16(cols.length), ...cols.map((c) => (c === null ? int32(-1) : cat([int32(enc.encode(c).length), enc.encode(c)])))]));
const cmdComplete = (tag: string) => pgMsg("C", cat([enc.encode(tag), new Uint8Array([0])]));
const readyForQuery = () => pgMsg("Z", enc.encode("I"));
const authOk = () => pgMsg("R", int32(0));

interface PgRow { seq: number; ts: string; run: string; type: string; data: string; prev: string; hash: string }

class MinimalFakePg {
  rows: PgRow[] = [];
  seenSql: string[] = [];
  connections = 0;
  private seq = 0;
  private listener!: ReturnType<typeof Bun.listen>;

  start(): number {
    this.listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open: (sock) => {
          this.connections++;
          (sock as any).buf = new Uint8Array(0);
          (sock as any).started = false;
        },
        data: (sock, chunk) => this.onData(sock as any, chunk),
        close: () => {},
      },
    });
    return this.listener.port;
  }

  private onData(sock: any, chunk: Uint8Array) {
    sock.buf = cat([sock.buf, chunk]);
    for (;;) {
      if (!sock.started) {
        if (sock.buf.length < 4) return;
        const len = new DataView(sock.buf.buffer, sock.buf.byteOffset, 4).getInt32(0);
        if (sock.buf.length < len) return;
        sock.buf = sock.buf.slice(len);
        sock.started = true;
        sock.write(cat([authOk(), readyForQuery()]));
        continue;
      }
      if (sock.buf.length < 5) return;
      const type = String.fromCharCode(sock.buf[0]!);
      const len = new DataView(sock.buf.buffer, sock.buf.byteOffset + 1, 4).getInt32(0);
      if (sock.buf.length < 1 + len) return;
      const payload = sock.buf.slice(5, 1 + len);
      sock.buf = sock.buf.slice(1 + len);
      if (type === "Q") this.onQuery(sock, dec.decode(payload).replace(/\0$/, ""));
      else if (type === "X") sock.end();
    }
  }

  private onQuery(sock: any, sql: string) {
    this.seenSql.push(sql);
    const norm = sql.replace(/\s+/g, " ").trim();
    if (/^CREATE /i.test(norm)) {
      sock.write(cat([cmdComplete("CREATE TABLE"), readyForQuery()]));
      return;
    }
    const ins = /^INSERT INTO events \(ts, run, type, data, prev, hash\) VALUES \((.*)\)( RETURNING seq)?$/i.exec(norm);
    if (ins) {
      const vals = [...ins[1]!.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.replace(/''/g, "'"));
      const row: PgRow = {
        seq: ++this.seq,
        ts: vals[0]!,
        run: vals[1]!,
        type: vals[2]!,
        data: vals[3]!,
        prev: vals[4]!,
        hash: vals[5]!,
      };
      this.rows.push(row);
      sock.write(cat([rowDesc(["seq"]), dataRow([String(row.seq)]), cmdComplete("INSERT 0 1"), readyForQuery()]));
      return;
    }
    if (norm === "SELECT * FROM events ORDER BY seq") {
      const cols: (keyof PgRow)[] = ["seq", "ts", "run", "type", "data", "prev", "hash"];
      sock.write(cat([
        rowDesc(cols),
        ...this.rows.map((r) => dataRow(cols.map((c) => String(r[c])))),
        cmdComplete(`SELECT ${this.rows.length}`),
        readyForQuery(),
      ]));
      return;
    }
    sock.write(cat([pgMsg("E", enc.encode(`SFATAL\0C42601\0Munsupported query: ${norm.slice(0, 80)}\0`)), readyForQuery()]));
  }

  stop() {
    this.listener.stop(true);
  }
}

describe("T0.1: Ledger.open URI handling and CLI store resolution", () => {
  test("in-memory stores (omitted, ':memory:', 'sqlite://:memory:', 'SQLITE://:memory:') open SQLite in memory with zero disk artifacts", async () => {
    await withTempCwd(async (cwd) => {
      const cases: Array<string | undefined> = [undefined, ":memory:", "sqlite://:memory:", "SQLITE://:memory:"];
      for (const spec of cases) {
        const ledger = spec === undefined ? await Ledger.open() : await Ledger.open(spec);
        try {
          ledger.append("r-mem", "task.created", { spec: spec ?? "default" });
          expect(ledger.events("r-mem").length).toBe(1);
          expect(ledger.verify()).toEqual({ ok: true, count: 1 });
          // SQLite backend exposes .db
          expect(() => ledger.db).not.toThrow();
        } finally {
          ledger.close();
        }
      }
      expect(readdirSync(cwd)).toEqual([]);
      expect(existsSync(join(cwd, ":memory:"))).toBe(false);
      expect(existsSync(join(cwd, "sqlite:"))).toBe(false);
      expect(existsSync(join(cwd, "SQLITE:"))).toBe(false);
    });
  });

  test("absolute sqlite:/// URI preserves leading slash and path casing, persists across close/reopen, and creates no sqlite: dir", async () => {
    await withTempCwd(async (cwd) => {
      const targetDir = tmp("tf-t0_1-abs-");
      try {
        const dbPath = join(targetDir, "nested", "ledger.db");
        // dbPath starts with '/', so `sqlite://${dbPath}` has three slashes (`sqlite:///...`)
        const uri = `sqlite://${dbPath}`;

        const l1 = await Ledger.open(uri);
        l1.append("r-abs", "task.created", { goal: "persist-abs" });
        l1.close();

        expect(existsSync(dbPath)).toBe(true);
        expect(existsSync(join(cwd, "sqlite:"))).toBe(false);
        expect(readdirSync(cwd)).toEqual([]);

        const l2 = await Ledger.open(uri);
        try {
          const evs = l2.events("r-abs");
          expect(evs.length).toBe(1);
          expect(evs[0]!.type).toBe("task.created");
          expect(evs[0]!.data).toEqual({ goal: "persist-abs" });
          expect(l2.verify()).toEqual({ ok: true, count: 1 });
        } finally {
          l2.close();
        }

        // Case-insensitive scheme matching while preserving path casing
        const casedPath = join(targetDir, "MixedCaseDir", "LedgerFile.DB");
        const l3 = await Ledger.open(`SQLITE://${casedPath}`);
        l3.append("r-case", "task.created", { ok: true });
        l3.close();

        expect(existsSync(casedPath)).toBe(true);
        expect(existsSync(join(cwd, "SQLITE:"))).toBe(false);

        const l4 = await Ledger.open(`SQLITE://${casedPath}`);
        try {
          expect(l4.events("r-case").length).toBe(1);
          expect(l4.verify()).toEqual({ ok: true, count: 1 });
        } finally {
          l4.close();
        }
      } finally {
        rmSync(targetDir, { recursive: true, force: true });
      }
    });
  });

  test("relative sqlite://./.taktfab/ledger.db and sqlite://ledger.db in a fresh temp cwd subprocess open target files without creating sqlite:", async () => {
    const workDir = tmp("tf-t0_1-rel-");
    try {
      const script = `
        import { Ledger } from ${JSON.stringify(LEDGER_SRC)};
        const l1 = await Ledger.open("sqlite://./.taktfab/ledger.db");
        l1.append("r-rel", "task.created", { path: "dot-taktfab" });
        l1.close();
        const l2 = await Ledger.open("sqlite://./.taktfab/ledger.db");
        const evs = l2.events("r-rel");
        const v = l2.verify();
        l2.close();
        if (evs.length !== 1 || !v.ok || v.count !== 1) process.exit(11);

        const l3 = await Ledger.open("sqlite://ledger.db");
        l3.append("r-bare", "task.created", { path: "bare" });
        l3.close();
        const l4 = await Ledger.open("sqlite://ledger.db");
        const v2 = l4.verify();
        l4.close();
        if (!v2.ok || v2.count !== 1) process.exit(12);
      `;

      const res = await runSubprocess([process.execPath, "-e", script], workDir);
      expect(res.code).toBe(0);

      const taktfabDb = join(workDir, ".taktfab", "ledger.db");
      const bareDb = join(workDir, "ledger.db");
      expect(existsSync(taktfabDb)).toBe(true);
      expect(existsSync(bareDb)).toBe(true);
      expect(existsSync(join(workDir, "sqlite:"))).toBe(false);

      // Independently verify persisted events directly via SqliteBackend
      const check = new Ledger(taktfabDb);
      try {
        expect(check.events("r-rel").length).toBe(1);
        expect(check.events("r-rel")[0]!.data).toEqual({ path: "dot-taktfab" });
        expect(check.verify()).toEqual({ ok: true, count: 1 });
      } finally {
        check.close();
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("plain relative, absolute, and Windows-style paths without '://' continue to open as SQLite file paths", async () => {
    await withTempCwd(async (cwd) => {
      const absPath = join(cwd, "abs-plain.db");
      const relPath = "./rel-plain.db";
      const winLikePath = "C:\\path\\ledger.db";

      for (const p of [absPath, relPath, winLikePath]) {
        const l1 = await Ledger.open(p);
        l1.append("r-plain", "task.created", { p });
        l1.close();

        const l2 = await Ledger.open(p);
        try {
          expect(l2.events("r-plain").length).toBe(1);
          expect(l2.verify()).toEqual({ ok: true, count: 1 });
        } finally {
          l2.close();
        }
      }

      expect(existsSync(absPath)).toBe(true);
      expect(existsSync(join(cwd, "rel-plain.db"))).toBe(true);
      expect(existsSync(join(cwd, winLikePath))).toBe(true);
    });
  });

  test("postgresql:// and postgres:// (including uppercase schemes) connect via PgBackend without creating stray directories", async () => {
    await withTempCwd(async (cwd) => {
      const pg = new MinimalFakePg();
      const port = pg.start();
      try {
        const uris = [
          `postgresql://user:pass@127.0.0.1:${port}/db`,
          `postgres://user:pass@127.0.0.1:${port}/db`,
          `POSTGRESQL://user:pass@127.0.0.1:${port}/db`,
          `POSTGRES://user:pass@127.0.0.1:${port}/db`,
        ];

        for (const [idx, uri] of uris.entries()) {
          const ledger = await Ledger.open(uri);
          try {
            expect(ledger.backend).toBeInstanceOf(PgBackend);
            expect(() => ledger.db).toThrow();
            ledger.append(`r-pg-${idx}`, "task.created", { idx });
            expect(ledger.verify().ok).toBe(true);
            await (ledger.backend as PgBackend).flushed();
          } finally {
            ledger.close();
          }
        }

        expect(pg.connections).toBe(uris.length);
        expect(pg.seenSql.some((q) => q.startsWith("INSERT INTO events"))).toBe(true);
        expect(existsSync(join(cwd, "postgresql:"))).toBe(false);
        expect(existsSync(join(cwd, "postgres:"))).toBe(false);
        expect(existsSync(join(cwd, "POSTGRESQL:"))).toBe(false);
        expect(existsSync(join(cwd, "POSTGRES:"))).toBe(false);
        expect(readdirSync(cwd)).toEqual([]);
      } finally {
        pg.stop();
      }
    });
  });

  test("empty sqlite:// URIs and unsupported URI schemes reject without creating stray dirs or leaking credentials", async () => {
    await withTempCwd(async (cwd) => {
      const invalidCases: Array<{ uri: string; secrets: string[] }> = [
        { uri: "sqlite://", secrets: [] },
        { uri: "sqlite://   ", secrets: [] },
        { uri: "SQLITE://", secrets: [] },
        { uri: "mysql://admin:supersecretpw@localhost:3306/db", secrets: ["supersecretpw", "admin:supersecretpw"] },
        { uri: "http://user:topsecret@example.com/ledger.db", secrets: ["topsecret", "user:topsecret"] },
        { uri: "postgre://user:mysecret@127.0.0.1:5432/db", secrets: ["mysecret", "user:mysecret"] },
        { uri: "file:///tmp/should-not-open.db", secrets: [] },
      ];

      for (const { uri, secrets } of invalidCases) {
        let caught: unknown;
        try {
          const l = await Ledger.open(uri);
          l.close();
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(Error);
        const msg = (caught as Error).message;
        for (const s of secrets) {
          expect(msg).not.toContain(s);
        }
      }

      // No stray scheme directories or temp db files created in cwd
      expect(readdirSync(cwd)).toEqual([]);
    });
  });

  test("CLI from a different cwd with --config <dir>/factory.yaml opens <dir>/.taktfab/ledger.db and creates no stray dirs", async () => {
    const cfgDir = tmp("tf-t0_1-cfg-");
    const otherCwd = tmp("tf-t0_1-other-");
    try {
      write(cfgDir, {
        "factory.yaml": [
          "factory:",
          "  name: cli-test",
          "state:",
          "  store: sqlite://./.taktfab/ledger.db",
          "memory:",
          "  enabled: false",
          "",
        ].join("\n"),
      });

      // Seed an event at cfgDir/.taktfab/ledger.db to confirm CLI opens cfg.ledgerPath
      const seeded = new Ledger(join(cfgDir, ".taktfab", "ledger.db"));
      seeded.append("r-cli", "task.created", { from: "seed" });
      seeded.close();

      const res = await runSubprocess(
        [process.execPath, CLI_SRC, "ledger", "--config", join(cfgDir, "factory.yaml"), "--verify"],
        otherCwd,
      );
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("audit chain verified · 1 events");
      expect(existsSync(join(otherCwd, "sqlite:"))).toBe(false);
      expect(existsSync(join(cfgDir, "sqlite:"))).toBe(false);
      expect(existsSync(join(otherCwd, ".taktfab"))).toBe(false);
    } finally {
      rmSync(cfgDir, { recursive: true, force: true });
      rmSync(otherCwd, { recursive: true, force: true });
    }
  });

  test("CLI passes cfg.storeUrl directly for sqlite://:memory:, :memory:, postgresql://, and invalid schemes", async () => {
    const cfgDir = tmp("tf-t0_1-cli-modes-");
    const otherCwd = tmp("tf-t0_1-cli-cwd-");
    const pg = new MinimalFakePg();
    const port = pg.start();
    try {
      // 1. sqlite://:memory: and :memory:
      for (const [idx, store] of ["sqlite://:memory:", ":memory:"].entries()) {
        const cfgFile = join(cfgDir, `mem-${idx}.yaml`);
        write(cfgDir, {
          [`mem-${idx}.yaml`]: `factory:\n  name: mem\nstate:\n  store: "${store}"\nmemory:\n  enabled: false\n`,
        });
        const res = await runSubprocess(
          [process.execPath, CLI_SRC, "ledger", "--config", cfgFile, "--verify"],
          otherCwd,
        );
        expect(res.code).toBe(0);
        expect(res.stdout).toContain("audit chain verified · 0 events");
      }
      expect(existsSync(join(cfgDir, ":memory:"))).toBe(false);
      expect(existsSync(join(cfgDir, "sqlite:"))).toBe(false);
      expect(existsSync(join(cfgDir, ".taktfab"))).toBe(false);
      expect(existsSync(join(otherCwd, "sqlite:"))).toBe(false);
      expect(existsSync(join(otherCwd, ".taktfab"))).toBe(false);

      // 2. postgresql://
      const pgCfg = join(cfgDir, "pg.yaml");
      write(cfgDir, {
        "pg.yaml": `factory:\n  name: pg\nstate:\n  store: "postgresql://user:pass@127.0.0.1:${port}/db"\nmemory:\n  enabled: false\n`,
      });
      const pgRes = await runSubprocess(
        [process.execPath, CLI_SRC, "ledger", "--config", pgCfg, "--verify"],
        otherCwd,
      );
      expect(pgRes.code).toBe(0);
      expect(pgRes.stdout).toContain("audit chain verified");
      expect(pg.connections).toBeGreaterThanOrEqual(1);
      expect(existsSync(join(cfgDir, "postgresql:"))).toBe(false);
      expect(existsSync(join(otherCwd, "postgresql:"))).toBe(false);
      expect(existsSync(join(cfgDir, ".taktfab"))).toBe(false);

      // 3. Invalid scheme & empty sqlite:// must fail closed (not fall back to cfg.ledgerPath)
      const badCfg = join(cfgDir, "bad.yaml");
      write(cfgDir, {
        "bad.yaml": `factory:\n  name: bad\nstate:\n  store: "mysql://admin:cl1secret@localhost:3306/db"\nmemory:\n  enabled: false\n`,
      });
      const badRes = await runSubprocess(
        [process.execPath, CLI_SRC, "ledger", "--config", badCfg, "--verify"],
        otherCwd,
      );
      expect(badRes.code).not.toBe(0);
      expect(badRes.stdout + badRes.stderr).not.toContain("cl1secret");
      expect(existsSync(join(cfgDir, "mysql:"))).toBe(false);
      expect(existsSync(join(otherCwd, "mysql:"))).toBe(false);
      expect(existsSync(join(cfgDir, ".taktfab"))).toBe(false);

      const emptyCfg = join(cfgDir, "empty.yaml");
      write(cfgDir, {
        "empty.yaml": `factory:\n  name: empty\nstate:\n  store: "sqlite://"\nmemory:\n  enabled: false\n`,
      });
      const emptyRes = await runSubprocess(
        [process.execPath, CLI_SRC, "ledger", "--config", emptyCfg, "--verify"],
        otherCwd,
      );
      expect(emptyRes.code).not.toBe(0);
      expect(existsSync(join(cfgDir, "sqlite:"))).toBe(false);
      expect(existsSync(join(otherCwd, "sqlite:"))).toBe(false);
      expect(existsSync(join(cfgDir, ".taktfab"))).toBe(false);
    } finally {
      pg.stop();
      rmSync(cfgDir, { recursive: true, force: true });
      rmSync(otherCwd, { recursive: true, force: true });
    }
  });

  test("CLI lint with factory.example.yaml passes and creates zero stray sqlite: directories", async () => {
    const cfgDir = tmp("tf-t0_1-example-");
    const otherCwd = tmp("tf-t0_1-example-cwd-");
    try {
      const cfgCopy = join(cfgDir, "factory.example.yaml");
      copyFileSync(EXAMPLE_CFG, cfgCopy);

      const res = await runSubprocess(
        [process.execPath, CLI_SRC, "lint", "--config", cfgCopy],
        otherCwd,
      );
      expect(res.code).toBe(0);
      expect(existsSync(join(otherCwd, "sqlite:"))).toBe(false);
      expect(existsSync(join(cfgDir, "sqlite:"))).toBe(false);
      expect(existsSync(join(otherCwd, ".taktfab"))).toBe(false);
    } finally {
      rmSync(cfgDir, { recursive: true, force: true });
      rmSync(otherCwd, { recursive: true, force: true });
    }
  });
});
