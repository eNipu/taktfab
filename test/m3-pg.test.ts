import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { esc, hi, hmacSha256, md5hex, PgClient, sha256 } from "../src/pg";
import { normalize } from "../src/config";
import { ADD_TEST, demoRepo, testConfig, tmp, write } from "./helpers";

// ---------- a fake PostgreSQL server over raw TCP ----------
// Speaks enough of the v3 wire protocol for the Ledger: startup + auth
// (trust | md5 | scram-sha-256), simple queries against an in-memory events table.

const enc = new TextEncoder();
const dec = new TextDecoder();
const int16 = (n: number) => { const b = new Uint8Array(2); new DataView(b.buffer).setInt16(0, n); return b; };
const int32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, n); return b; };
const cat = (parts: Uint8Array[]) => { const o = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let f = 0; for (const p of parts) { o.set(p, f); f += p.length; } return o; };
const msg = (type: string, payload: Uint8Array) => cat([enc.encode(type), int32(payload.length + 4), payload]);
const rowDesc = (fields: string[]) => {
  const parts: Uint8Array[] = [int16(fields.length)];
  for (const f of fields) parts.push(enc.encode(f), new Uint8Array([0]), int32(0), int16(0), int32(25), int16(-1), int32(-1), int16(0));
  return msg("T", cat(parts));
};
const dataRow = (cols: (string | null)[]) => msg("D", cat([int16(cols.length), ...cols.map((c) => (c === null ? int32(-1) : cat([int32(enc.encode(c).length), enc.encode(c)])))]));
const cmdComplete = (tag: string) => msg("C", cat([enc.encode(tag), new Uint8Array([0])]));
const ready = () => msg("Z", enc.encode("I"));
const authOk = () => msg("R", int32(0));

interface Row { seq: number; ts: string; run: string; type: string; data: string; prev: string; hash: string }
const unesc = (s: string) => s.replace(/''/g, "'");

class FakePg {
  rows: Row[] = [];
  private seq = 0;
  private listener: any;
  mode: "trust" | "md5" | "scram";
  user: string; password: string;
  seenSql: string[] = [];
  authOkCount = 0;

  constructor(mode: "trust" | "md5" | "scram", user = "taktfab", password = "s3cret") {
    this.mode = mode; this.user = user; this.password = password;
  }

  async start(): Promise<string> {
    this.listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open: (sock) => { (sock as any).buf = new Uint8Array(0); (sock as any).started = false; },
        data: (sock, chunk) => this.onData(sock as any, chunk),
        close: () => {},
      },
    });
    return `postgres://${this.user}:${this.password}@127.0.0.1:${this.listener.port}/taktfab`;
  }

  private onData(sock: any, chunk: Uint8Array) {
    sock.buf = cat([sock.buf, chunk]);
    for (;;) {
      if (!sock.started) {
        if (sock.buf.length < 4) return;
        const len = new DataView(sock.buf.buffer, sock.buf.byteOffset, 4).getInt32(0);
        if (sock.buf.length < len) return;
        const body = sock.buf.slice(4, len);
        sock.buf = sock.buf.slice(len);
        sock.started = true;
        this.onStartup(sock, body);
        continue;
      }
      if (sock.buf.length < 5) return;
      const type = String.fromCharCode(sock.buf[0]!);
      const len = new DataView(sock.buf.buffer, sock.buf.byteOffset + 1, 4).getInt32(0);
      if (sock.buf.length < 1 + len) return;
      const payload = sock.buf.slice(5, 1 + len); // len includes its own 4 bytes
      sock.buf = sock.buf.slice(1 + len);
      if (type === "Q") this.onQuery(sock, dec.decode(payload).replace(/\0$/, ""));
      else if (type === "p") this.onPassword(sock, payload);
      else if (type === "X") sock.end();
    }
  }

  private onStartup(sock: any, body: Uint8Array) {
    // body: int32 protocol + key\0value\0…\0
    const kv = dec.decode(body.slice(4)).split("\0").filter(Boolean);
    sock.user = kv[0] === "user" ? kv[1] : this.user;
    if (this.mode === "trust") { sock.write(cat([authOk(), ready()])); this.authOkCount++; return; }
    if (this.mode === "md5") { sock.salt = crypto.getRandomValues(new Uint8Array(4)); sock.write(msg("R", cat([int32(5), sock.salt]))); return; }
    // scram: advertise SCRAM-SHA-256
    sock.write(msg("R", cat([int32(10), enc.encode("SCRAM-SHA-256\0")])));
  }

  private onPassword(sock: any, payload: Uint8Array) {
    const pw = dec.decode(payload).replace(/\0$/, "");
    if (this.mode === "md5") {
      const expect = "md5" + md5hex(md5hex(this.password + sock.user) + dec.decode(sock.salt));
      if (pw !== expect) { sock.write(msg("E", enc.encode("SFATAL\0C28P01\0Mpassword authentication failed\0"))); sock.end(); return; }
      sock.write(cat([authOk(), ready()])); this.authOkCount++;
      return;
    }
    // scram
    if (!sock.scramState) {
      // SASLInitialResponse: mechanism\0 int32 len data
      const z = payload.indexOf(0);
      const data = dec.decode(payload.slice(z + 5)); // skip mechanism\0 + int32 len
      if (!data.startsWith("n,,")) throw new Error("bad client-first");
      sock.scramState = { clientFirstBare: data.slice(3), nonce: /r=([^,]+)/.exec(data)![1] };
      sock.salt = crypto.getRandomValues(new Uint8Array(16));
      sock.iter = 4096;
      sock.serverFirst = `r=${sock.scramState.nonce}SRV,s=${btoa(String.fromCharCode(...sock.salt))},i=${sock.iter}`;
      sock.write(msg("R", cat([int32(11), enc.encode(sock.serverFirst)])));
      return;
    }
    // client-final
    const clientFinal = pw;
    const proofB64 = /p=([^,\0]+)/.exec(clientFinal)?.[1] ?? "";
    const clientFinalNoProof = clientFinal.slice(0, clientFinal.indexOf(",p="));
    const authMessage = `${sock.scramState.clientFirstBare},${sock.serverFirst},${clientFinalNoProof}`;
    const salted = hi(this.password, sock.salt, sock.iter);
    const clientKey = hmacSha256(salted, "Client Key");
    const storedKey = sha256(clientKey);
    const clientSig = hmacSha256(storedKey, authMessage);
    const proof = Uint8Array.from(atob(proofB64), (c) => c.charCodeAt(0));
    const expectProof = clientKey.map((b, i) => b ^ clientSig[i]!);
    if (btoa(String.fromCharCode(...proof)) !== btoa(String.fromCharCode(...expectProof))) {
      sock.write(msg("E", enc.encode("SFATAL\0C28P01\0MSCRAM proof mismatch\0"))); sock.end(); return;
    }
    const serverKey = hmacSha256(salted, "Server Key");
    const serverSig = hmacSha256(serverKey, authMessage);
    sock.write(msg("R", cat([int32(12), enc.encode(`v=${btoa(String.fromCharCode(...serverSig))}`)])));
    sock.write(cat([authOk(), ready()])); this.authOkCount++;
  }

  private onQuery(sock: any, sql: string) {
    this.seenSql.push(sql);
    const norm = sql.replace(/\s+/g, " ").trim();
    if (/^CREATE /i.test(norm)) { sock.write(cat([cmdComplete("CREATE TABLE"), ready()])); return; }
    const ins = /^INSERT INTO events \(ts, run, type, data, prev, hash\) VALUES \((.*)\)( RETURNING seq)?$/i.exec(norm);
    if (ins) {
      const vals = [...ins[1]!.matchAll(/'((?:[^']|'')*)'/g)].map((m) => unesc(m[1]!));
      const row: Row = { seq: ++this.seq, ts: vals[0]!, run: vals[1]!, type: vals[2]!, data: vals[3]!, prev: vals[4]!, hash: vals[5]! };
      this.rows.push(row);
      sock.write(cat([rowDesc(["seq"]), dataRow([String(row.seq)]), cmdComplete("INSERT 0 1"), ready()]));
      return;
    }
    const select = (fields: string[], rows: Row[], cols: (keyof Row)[]) =>
      sock.write(cat([rowDesc(fields), ...rows.map((r) => dataRow(cols.map((c) => String(r[c])))), cmdComplete(`SELECT ${rows.length}`), ready()]));
    if (norm === "SELECT hash FROM events ORDER BY seq DESC LIMIT 1") { select(["hash"], this.rows.slice(-1), ["hash"]); return; }
    let m = /^SELECT \* FROM events WHERE run = ('(?:[^']|'')*') AND seq > (\d+) ORDER BY seq$/i.exec(norm);
    if (m) { const run = unesc(m[1]!.slice(1, -1)); const after = Number(m[2]); select(["seq","ts","run","type","data","prev","hash"], this.rows.filter((r) => r.run === run && r.seq > after), ["seq","ts","run","type","data","prev","hash"]); return; }
    m = /^SELECT \* FROM events WHERE seq > (\d+) ORDER BY seq$/i.exec(norm);
    if (m) { const after = Number(m[1]); select(["seq","ts","run","type","data","prev","hash"], this.rows.filter((r) => r.seq > after), ["seq","ts","run","type","data","prev","hash"]); return; }
    m = /^SELECT \* FROM events WHERE type IN \(([^)]*)\) AND ts >= ('(?:[^']|'')*') ORDER BY seq$/i.exec(norm);
    if (m) {
      const types = [...m[1]!.matchAll(/'((?:[^']|'')*)'/g)].map((x) => unesc(x[1]!));
      const since = unesc(m[2]!.slice(1, -1));
      select(["seq","ts","run","type","data","prev","hash"], this.rows.filter((r) => types.includes(r.type) && r.ts >= since), ["seq","ts","run","type","data","prev","hash"]);
      return;
    }
    if (norm === "SELECT run FROM events WHERE type = 'task.created' ORDER BY seq") { select(["run"], this.rows.filter((r) => r.type === "task.created"), ["run"]); return; }
    if (norm === "SELECT * FROM events ORDER BY seq") { select(["seq","ts","run","type","data","prev","hash"], this.rows, ["seq","ts","run","type","data","prev","hash"]); return; }
    sock.write(cat([msg("E", enc.encode(`SFATAL\0C42601\0Msyntax error: ${norm.slice(0, 80)}\0`)), ready()]));
  }

  stop() { this.listener.stop(true); }
}

describe("pg client + postgres ledger (M3 swarm store)", () => {
  test("esc() quotes SQL literals", () => {
    expect(esc("o'clock")).toBe("'o''clock'");
    expect(esc(42)).toBe("'42'");
  });

  test("trust auth: append/query/verify against the wire protocol", async () => {
    const pg = new FakePg("trust");
    const url = await pg.start();
    try {
      const ledger = await Ledger.open(url);
      const seen: string[] = [];
      ledger.subscribe((e) => seen.push(e.type));
      ledger.append("r1", "task.created", { spec: { goal: "g" } });
      ledger.append("r1", "gate.opened", { gate: "g2-x", kind: "G2" });
      ledger.append("r2", "task.created", { spec: { goal: "h" } });
      expect(seen).toEqual(["task.created", "gate.opened", "task.created"]);
      expect(ledger.events("r1").map((e) => e.type)).toEqual(["task.created", "gate.opened"]);
      expect(ledger.eventsOfType(["gate.opened"]).length).toBe(1);
      expect(ledger.runs()).toEqual(["r1", "r2"]);
      const v = ledger.verify();
      expect(v).toEqual({ ok: true, count: 3 });
      // tamper: edit a row behind the ledger's back → the chain breaks at that seq
      await (ledger.backend as any).flushed();
      (ledger.backend as any).rows[0].data = JSON.stringify({ spec: { goal: "EVIL" } }); // tamper with the mirror
      const v2 = ledger.verify();
      expect(v2.ok).toBe(false);
      expect(v2.brokenAt).toBe(1);
      ledger.close();
    } finally { pg.stop(); }
  });

  test("md5 auth: right password connects, wrong password is rejected", async () => {
    const pg = new FakePg("md5", "taktfab", "s3cret");
    const url = await pg.start();
    try {
      const c = await PgClient.connect(url);
      const r = await c.query("SELECT hash FROM events ORDER BY seq DESC LIMIT 1");
      expect(r.rows).toEqual([]);
      c.close();
      const bad = url.replace("s3cret", "wrong");
      await expect(PgClient.connect(bad)).rejects.toThrow(/closed|authentication|password/i);
      expect(pg.authOkCount).toBe(1);
    } finally { pg.stop(); }
  });

  test("SCRAM-SHA-256 auth: the client proves itself correctly", async () => {
    const pg = new FakePg("scram", "taktfab", "s3cret");
    const url = await pg.start();
    try {
      const c = await PgClient.connect(url);
      const r = await c.query("SELECT hash FROM events ORDER BY seq DESC LIMIT 1");
      expect(r.rows).toEqual([]);
      c.close();
      expect(pg.authOkCount).toBe(1); // the fake verified the SCRAM proof before Ok
      const bad = url.replace("s3cret", "nope");
      await expect(PgClient.connect(bad)).rejects.toThrow();
    } finally { pg.stop(); }
  });

  test("the whole Foreman loop on a postgres:// store: seal, build, verify, merge, audit chain intact", async () => {
    const pg = new FakePg("trust");
    const url = await pg.start();
    try {
      const repo = await demoRepo();
      const cfg = testConfig();
      const ledger = await Ledger.open(url);
      const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
      const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t, n) =>
        write(t.workdir, { "src/math.js": n === 1 ? "export const add = (a, b) => a - b;\n" : "export const add = (a, b) => a + b;\n" }));
      const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester : builder) as any });
      const s = await foreman.run(await foreman.start({ goal: "Make add() return the sum", repo, testCmd: "bun test tests", testDir: "tests" }));
      expect(s.status).toBe("done");
      expect(s.done.build.attempts).toBe(2);
      expect(readFileSync(join(repo, "src/math.js"), "utf8")).toContain("a + b");
      expect(ledger.verify().ok).toBe(true);
      expect(ledger.events(s.id).length).toBeGreaterThan(5);
      // every statement really went over the wire to "postgres"
      expect(pg.seenSql.some((q) => q.startsWith("INSERT INTO events"))).toBe(true);
      ledger.close();
    } finally { pg.stop(); }
  }, 120_000);

  test("two processes sharing one Postgres see each other's runs after reload", async () => {
    const pg = new FakePg("trust");
    const url = await pg.start();
    try {
      const a = await Ledger.open(url);
      a.append("rA", "task.created", { spec: { goal: "from A" } });
      a.append("rA", "run.done", {});
      await (a.backend as any).flushed();
      expect(pg.seenSql.some((q) => q.startsWith("INSERT INTO events"))).toBe(true);
      const b = await Ledger.open(url); // "another worker" loads the shared store
      expect(b.runs()).toEqual(["rA"]);
      expect(b.events("rA").map((e) => e.type)).toEqual(["task.created", "run.done"]);
      expect(b.verify().ok).toBe(true);
      a.close(); b.close();
    } finally { pg.stop(); }
  });

  test("config: state.store is kept raw; postgres:// does not become a sqlite path", () => {
    const c = normalize({ state: { store: "postgres://u:p@db:5432/factory" } }, tmp());
    expect(c.storeUrl).toBe("postgres://u:p@db:5432/factory");
    expect(normalize({}, tmp()).storeUrl).toBe("sqlite://./.taktfab/ledger.db");
  });
});
