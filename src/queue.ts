// The work queue (BLUEPRINT §: "in-process on one node, NATS for a swarm, where
// workers pull jobs, so scaling means adding workers").
//   inproc  one node: a plain map of subscriptions (the M0 default)
//   nats    swarm: NATS core pub/sub with a queue group, so each job goes to
//           exactly one `tfab worker`. A minimal client over raw TCP — no
//           dependency, just the NATS text protocol (INFO/CONNECT/PUB/SUB/MSG).
//           JetStream persistence for the ledger comes with the Postgres store;
//           the transport here is core NATS queue groups.
import type { Config } from "./config";

export interface QueueMessage { subject: string; data: any }

export interface Queue {
  driver: string;
  publish(subject: string, data: unknown): Promise<void>;
  /** queueGroup = NATS queue group: each message is delivered to one subscriber in the group. */
  subscribe(subject: string, queueGroup: string, cb: (m: QueueMessage) => void): Promise<() => void>;
  close(): Promise<void>;
}

export class InprocQueue implements Queue {
  readonly driver = "inproc";
  private subs = new Map<string, Set<(m: QueueMessage) => void>>();

  async publish(subject: string, data: unknown): Promise<void> {
    for (const cb of this.subs.get(subject) ?? []) cb({ subject, data });
  }

  async subscribe(subject: string, _queueGroup: string, cb: (m: QueueMessage) => void): Promise<() => void> {
    const set = this.subs.get(subject) ?? new Set();
    set.add(cb);
    this.subs.set(subject, set);
    return () => { set.delete(cb); };
  }

  async close(): Promise<void> { this.subs.clear(); }
}

type Handler = { subject: string; qg: string; cb: (m: QueueMessage) => void };

/** Minimal NATS core client: CONNECT/PING/PONG, PUB, SUB with queue groups, MSG. */
export class NatsQueue implements Queue {
  readonly driver = "nats";
  private sock!: Bun.TCPSocket;
  private buf = "";
  private subs = new Map<number, Handler>();
  private sid = 0;
  private ready!: () => void;
  private readyP = new Promise<void>((r) => (this.ready = r));
  private err: Error | null = null;

  static async connect(url: string): Promise<NatsQueue> {
    const u = new URL(url.includes("://") ? url : `nats://${url}`);
    const q = new NatsQueue();
    q.sock = await Bun.connect({
      hostname: u.hostname || "127.0.0.1",
      port: Number(u.port || 4222),
      socket: {
        data: (_s, chunk) => q.onData(chunk),
        open: () => { /* INFO arrives via data */ },
        close: () => { if (!q.readySettled) q.ready(); },
        error: (_s, e) => { q.err = e instanceof Error ? e : new Error(String(e)); if (!q.readySettled) q.ready(); },
      },
    });
    await q.readyP; // INFO arrived → CONNECT+PING sent → PONG resolves
    if (q.err) throw q.err;
    return q;
  }
  private readySettled = false;

  private onData(chunk: Uint8Array): void {
    this.buf += new TextDecoder().decode(chunk);
    for (;;) {
      const nl = this.buf.indexOf("\r\n");
      if (nl < 0) return;
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 2);
      if (line.startsWith("MSG ")) {
        // MSG <subject> <sid> [reply-to] <#bytes> — payload follows on the next #bytes
        const parts = line.split(" ");
        const bytes = Number(parts[parts.length - 1]);
        if (this.buf.length < bytes + 2) { this.buf = line + "\r\n" + this.buf; return; } // wait for the full payload
        const payload = this.buf.slice(0, bytes);
        this.buf = this.buf.slice(bytes + 2);
        const sid = Number(parts[2]);
        const h = this.subs.get(sid);
        if (h) {
          try { h.cb({ subject: h.subject, data: JSON.parse(payload) }); } catch { /* a broken handler must not kill the socket */ }
        }
        continue;
      }
      if (line === "PING") { this.sock.write("PONG\r\n"); continue; }
      if (line === "PONG") { this.readySettled = true; this.ready(); continue; }
      if (line.startsWith("INFO")) { this.sock.write('CONNECT {"verbose":false,"pedantic":false,"name":"taktfab","lang":"js","version":"1"}\r\nPING\r\n'); continue; }
      if (line.startsWith("-ERR")) { this.err = new Error(line); continue; }
      // +OK and anything else: ignore
    }
  }

  async publish(subject: string, data: unknown): Promise<void> {
    const payload = JSON.stringify(data ?? {});
    this.sock.write(`PUB ${subject} ${payload.length}\r\n${payload}\r\n`);
  }

  async subscribe(subject: string, queueGroup: string, cb: (m: QueueMessage) => void): Promise<() => void> {
    const sid = ++this.sid;
    this.subs.set(sid, { subject, qg: queueGroup, cb });
    this.sock.write(`SUB ${subject} ${queueGroup} ${sid}\r\n`);
    return () => { this.subs.delete(sid); this.sock.write(`UNSUB ${sid}\r\n`); };
  }

  async close(): Promise<void> {
    try { this.sock.write("CLOSE\r\n"); } catch { /* closing */ }
    this.sock.end();
  }
}

/** queue.driver: "inproc" (default) or "nats://host:4222". */
export async function openQueue(cfg: Config): Promise<Queue> {
  if (cfg.queue.driver === "nats") return NatsQueue.connect(cfg.queue.url);
  return new InprocQueue();
}
