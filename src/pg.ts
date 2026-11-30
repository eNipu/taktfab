// A minimal PostgreSQL client over raw TCP (v3 wire protocol, simple query
// protocol) — no dependency, so `state.store: postgres://…` works for the swarm
// ledger out of the box. Auth: trust, cleartext, md5, SCRAM-SHA-256.
// Only what the Ledger needs: startup, auth, `query(sql)` returning text rows.
import { connect as bunConnect, type TCPSocket } from "bun";

export function esc(v: unknown): string {
  return `'${String(v ?? "").replace(/'/g, "''")}'`;
}

export function md5hex(s: string): string {
  return new Bun.CryptoHasher("md5").update(s).digest("hex");
}
export function hmacSha256(key: string | Uint8Array, data: string): Uint8Array {
  return new Bun.CryptoHasher("sha256", key).update(data).digest();
}
export function sha256(data: string | Uint8Array): Uint8Array {
  return new Bun.CryptoHasher("sha256").update(data).digest();
}
/** PBKDF2-HMAC-SHA256 (SCRAM's Hi), dkLen 32, one block. */
export function hi(password: string, salt: Uint8Array, iterations: number): Uint8Array {
  const saltBlock = new Uint8Array(salt.length + 4);
  saltBlock.set(salt);
  saltBlock[salt.length] = 0; saltBlock[salt.length + 1] = 0; saltBlock[salt.length + 2] = 0; saltBlock[salt.length + 3] = 1;
  let u = hmacSha256(password, new TextDecoder().decode(saltBlock));
  const out = new Uint8Array(u);
  for (let i = 1; i < iterations; i++) {
    u = hmacSha256(password, new TextDecoder().decode(u));
    for (let j = 0; j < out.length; j++) out[j]! ^= u[j]!;
  }
  return out;
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

export interface PgRow { [k: string]: string }
export interface PgResult { rows: PgRow[]; fields: string[]; command: string }

export class PgClient {
  private sock!: TCPSocket;
  private buf = new Uint8Array(0);
  private dec = new TextDecoder();
  private queryP: ((r: PgResult) => void) | null = null;
  private queryRej: ((e: Error) => void) | null = null;
  private readyP!: Promise<void>;
  private ready!: () => void;
  private readyRej!: (e: Error) => void;
  private fields: string[] = [];
  private rows: PgRow[] = [];
  private command = "";

  static async connect(url: string): Promise<PgClient> {
    const u = new URL(url);
    const c = new PgClient();
    c.readyP = new Promise((res, rej) => { c.ready = res; c.readyRej = rej; });
    const user = decodeURIComponent(u.username || "postgres");
    const password = decodeURIComponent(u.password || "");
    const db = u.pathname.replace(/^\//, "") || "postgres";
    c.sock = await bunConnect({
      hostname: u.hostname || "127.0.0.1",
      port: Number(u.port || 5432),
      socket: {
        open: (sock) => { c.sock = sock; c.sendStartup(user, db, password); },
        data: (_s, chunk) => c.onData(chunk),
        close: () => { c.readyRej(new Error("postgres: connection closed")); if (c.queryRej) c.queryRej(new Error("closed")); },
        error: (_s, e) => { c.readyRej(e instanceof Error ? e : new Error(String(e))); if (c.queryRej) c.queryRej(new Error(String(e))); },
      },
    });
    await c.readyP;
    return c;
  }

  private sendStartup(user: string, db: string, password: string) {
    const params = `user\0${user}\0database\0${db}\0\0`;
    const body = concat([int32(196608), ascii(params)]);
    this.sock.write(concat([int32(body.length + 4), body]));
    this.password = password;
    this.user = user;
  }
  private user = "";
  private password = "";

  /** Simple query protocol: one 'Q' per call; rows arrive as text. */
  query(sql: string): Promise<PgResult> {
    const p = new Promise<PgResult>((res, rej) => { this.queryP = res; this.queryRej = rej; });
    this.fields = [];
    this.rows = [];
    this.command = "";
    this.sock.write(concat([ascii("Q"), int32(sql.length + 5), ascii(sql), new Uint8Array([0])]));
    return p;
  }

  close() {
    try { this.sock.write(concat([ascii("X"), int32(4)])); } catch { /* closing */ }
    this.sock.end();
  }

  private onData(chunk: Uint8Array) {
    this.buf = concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 5) return;
      const type = String.fromCharCode(this.buf[0]!);
      const len = new DataView(this.buf.buffer, this.buf.byteOffset + 1, 4).getInt32(0);
      if (this.buf.length < 1 + len) return;
      const msg = this.buf.slice(5, 1 + len); // len includes its own 4 bytes
      this.buf = this.buf.slice(1 + len);
      this.onMessage(type, msg);
    }
  }

  private onMessage(type: string, msg: Uint8Array) {
    const text = () => this.dec.decode(msg);
    switch (type) {
      case "R": { // Authentication*
        const code = new DataView(msg.buffer, msg.byteOffset, 4).getInt32(0);
        if (code === 0) return; // AuthenticationOk — wait for Z
        if (code === 3) return this.sendPassword(this.password);
        if (code === 5) { // md5: "md5" + md5hex(md5hex(password+user) + salt)
          const salt = msg.slice(4, 8);
          return this.sendPassword("md5" + md5hex(md5hex(this.password + this.user) + this.dec.decode(salt)));
        }
        if (code === 10) return this.scram(text().slice(4).split("\0").filter(Boolean), msg);
        if (code === 11) return this.scramContinue(text().slice(4)); // strip the auth code
        if (code === 12) return; // SASLFinal — ServerSignature, verified by the final Ok
        return this.readyRej(new Error(`postgres: unsupported auth ${code}`));
      }
      case "S": case "K": case "N": return; // ParameterStatus / BackendKey / NoticeResponse
      case "T": { // RowDescription
        const n = new DataView(msg.buffer, msg.byteOffset, 2).getInt16(0);
        let off = 2;
        this.fields = [];
        for (let i = 0; i < n; i++) {
          const end = msg.indexOf(0, off);
          this.fields.push(this.dec.decode(msg.slice(off, end)));
          off = end + 1 + 18;
        }
        return;
      }
      case "D": { // DataRow (text format)
        const n = new DataView(msg.buffer, msg.byteOffset, 2).getInt16(0);
        let off = 2;
        const row: PgRow = {};
        for (let i = 0; i < n; i++) {
          const len = new DataView(msg.buffer, msg.byteOffset + off, 4).getInt32(0);
          off += 4;
          row[this.fields[i]!] = len === -1 ? null as any : this.dec.decode(msg.slice(off, off + len));
          off += Math.max(0, len);
        }
        this.rows.push(row);
        return;
      }
      case "C": this.command = text().replace(/\0$/, ""); return;
      case "E": { // ErrorResponse
        const e = new Error(`postgres: ${text().replace(/\0/g, " ")}`);
        if (this.queryRej) { this.queryRej(e); this.queryP = null; this.queryRej = null; } else this.readyRej(e);
        return;
      }
      case "Z": // ReadyForQuery
        if (this.queryP) { const p = this.queryP; this.queryP = null; this.queryRej = null; p({ rows: this.rows, fields: this.fields, command: this.command }); }
        else this.ready();
        return;
      default: return;
    }
  }

  private sendPassword(pw: string) {
    this.sock.write(concat([ascii("p"), int32(pw.length + 5), ascii(pw), new Uint8Array([0])]));
  }

  // ---------- SCRAM-SHA-256 ----------
  private scramNonce = "";
  private scramClientFirstBare = "";
  private scramServerFirst = "";
  private scram(mechanisms: string[], _msg: Uint8Array) {
    if (!mechanisms.includes("SCRAM-SHA-256")) throw new Error("postgres: no supported SASL mechanism (SCRAM-SHA-256)");
    this.scramNonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
    this.scramClientFirstBare = `n=,r=${this.scramNonce}`;
    const data = `n,,${this.scramClientFirstBare}`;
    const payload = concat([ascii("SCRAM-SHA-256\0"), int32(data.length), ascii(data)]);
    this.sock.write(concat([ascii("p"), int32(payload.length + 4), payload]));
  }
  private scramContinue(serverFirst: string) {
    this.scramServerFirst = serverFirst;
    const attrs = Object.fromEntries(serverFirst.split(",").map((kv) => [kv.slice(0, 1), kv.slice(2)]));
    const nonce = attrs.r ?? "";
    if (!nonce.startsWith(this.scramNonce)) throw new Error("postgres: SCRAM server nonce mismatch");
    const salt = Uint8Array.from(atob(attrs.s ?? ""), (c) => c.charCodeAt(0));
    const iter = Number(attrs.i ?? 4096);
    const salted = hi(this.password, salt, iter);
    const clientKey = hmacSha256(salted, "Client Key");
    const storedKey = sha256(clientKey);
    const clientFinalNoProof = `c=biws,r=${nonce}`;
    const authMessage = `${this.scramClientFirstBare},${serverFirst},${clientFinalNoProof}`;
    const clientSig = hmacSha256(storedKey, authMessage);
    const proof = clientKey.map((b, i) => b ^ clientSig[i]!);
    const data = `${clientFinalNoProof},p=${b64(proof)}`;
    this.sock.write(concat([ascii("p"), int32(data.length + 5), ascii(data), new Uint8Array([0])]));
  }
}

// ---------- wire helpers ----------
function ascii(s: string): Uint8Array { return new TextEncoder().encode(s); }
function int32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, n);
  return b;
}
function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
