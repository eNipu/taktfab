import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { InprocQueue, NatsQueue, openQueue } from "../src/queue";
import { normalize } from "../src/config";
import { readFileSync } from "node:fs";
import { ADD_TEST, demoRepo, testConfig, tmp, write } from "./helpers";

// A fake NATS server over raw TCP: INFO on connect, PING→PONG, SUB registers,
// PUB routes to subscribers (one per queue group, round-robin — the swarm semantics).
class FakeNats {
  subs: Array<{ sock: any; subject: string; qg: string; sid: number }> = [];
  lines: string[] = [];
  private rr = new Map<string, number>();
  private listener: any;

  async start(): Promise<string> {
    this.listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open: (sock) => { sock.buf = ""; sock.write('INFO {"server_id":"fake","version":"2.10.0","max_payload":1048576}\r\n'); },
        data: (sock, chunk) => this.onData(sock, chunk),
        close: (sock) => { this.subs = this.subs.filter((s) => s.sock !== sock); },
      },
    });
    return `nats://127.0.0.1:${this.listener.port}`;
  }

  private onData(sock: any, chunk: Uint8Array) {
    sock.buf += new TextDecoder().decode(chunk);
    for (;;) {
      const nl = sock.buf.indexOf("\r\n");
      if (nl < 0) return;
      const line = sock.buf.slice(0, nl);
      sock.buf = sock.buf.slice(nl + 2);
      this.lines.push(line);
      if (line === "PING") { sock.write("PONG\r\n"); continue; }
      if (line.startsWith("PUB ")) {
        const parts = line.split(" ");
        const bytes = Number(parts[parts.length - 1]);
        if (sock.buf.length < bytes + 2) { sock.buf = line + "\r\n" + sock.buf; return; }
        const payload = sock.buf.slice(0, bytes);
        sock.buf = sock.buf.slice(bytes + 2);
        const subject = parts[1]!;
        const matching = this.subs.filter((s) => s.subject === subject);
        const groups = new Map<string, typeof matching>();
        const plain = matching.filter((s) => !s.qg);
        for (const s of matching) if (s.qg) { const g = groups.get(s.qg) ?? []; g.push(s); groups.set(s.qg, g); }
        const targets = [...plain];
        for (const [qg, arr] of groups) { const i = (this.rr.get(qg) ?? 0) % arr.length; this.rr.set(qg, (this.rr.get(qg) ?? 0) + 1); targets.push(arr[i]!); }
        for (const t of targets) t.sock.write(`MSG ${subject} ${t.sid} ${payload.length}\r\n${payload}\r\n`);
        continue;
      }
      if (line.startsWith("SUB ")) { const p = line.split(" "); this.subs.push({ sock, subject: p[1]!, qg: p.length === 4 ? p[2]! : "", sid: Number(p[p.length - 1]) }); continue; }
      if (line.startsWith("UNSUB ")) { const sid = Number(line.split(" ")[1]); this.subs = this.subs.filter((s) => !(s.sock === sock && s.sid === sid)); continue; }
      // CONNECT / CLOSE / +OK: ignore
    }
  }

  stop() { this.listener.stop(true); }
}

describe("queue config", () => {
  test("inproc by default; nats:// URL parsed; bare host:port gets the scheme", () => {
    expect(normalize({}, tmp()).queue).toEqual({ driver: "inproc", url: "" });
    expect(normalize({ queue: { driver: "inproc" } }, tmp()).queue).toEqual({ driver: "inproc", url: "" });
    expect(normalize({ queue: { driver: "nats://nats:4222" } }, tmp()).queue).toEqual({ driver: "nats", url: "nats://nats:4222" });
    expect(normalize({ queue: { driver: "nats:4222" } }, tmp()).queue).toEqual({ driver: "nats", url: "nats://nats:4222" });
  });
});

describe("inproc queue", () => {
  test("pub/sub delivers parsed messages", async () => {
    const q = new InprocQueue();
    const got: any[] = [];
    await q.subscribe("taktfab.runs", "workers", (m) => got.push(m));
    await q.publish("taktfab.runs", { run: "r_1" });
    expect(got).toEqual([{ subject: "taktfab.runs", data: { run: "r_1" } }]);
    await q.close();
  });
});

describe("nats queue (minimal core client over TCP)", () => {
  test("connect, subscribe with a queue group, publish, receive — against a fake NATS server", async () => {
    const srv = new FakeNats();
    const url = await srv.start();
    try {
      const sub = await NatsQueue.connect(url);
      const pub = await NatsQueue.connect(url);
      const got: any[] = [];
      await sub.subscribe("taktfab.runs", "taktfab-workers", (m) => got.push(m));
      await pub.publish("taktfab.runs", { run: "r_nats1", goal: "g" });
      await new Promise((r) => setTimeout(r, 100));
      expect(got).toEqual([{ subject: "taktfab.runs", data: { run: "r_nats1", goal: "g" } }]);
      // the SUB line carried the queue group (swarm load-balancing)
      expect(srv.lines.some((l) => l.startsWith("SUB taktfab.runs taktfab-workers"))).toBe(true);
      // PUB frame format: PUB <subject> <#bytes>
      expect(srv.lines.some((l) => /^PUB taktfab\.runs \d+$/.test(l))).toBe(true);
      await sub.close();
      await pub.close();
    } finally { srv.stop(); }
  });

  test("queue groups: each message goes to exactly one subscriber in the group", async () => {
    const srv = new FakeNats();
    const url = await srv.start();
    try {
      const a = await NatsQueue.connect(url);
      const b = await NatsQueue.connect(url);
      const pub = await NatsQueue.connect(url);
      const gotA: any[] = [], gotB: any[] = [];
      await a.subscribe("jobs", "workers", (m) => gotA.push(m));
      await b.subscribe("jobs", "workers", (m) => gotB.push(m));
      for (let i = 0; i < 6; i++) await pub.publish("jobs", { i });
      await new Promise((r) => setTimeout(r, 150));
      expect(gotA.length + gotB.length).toBe(6); // all delivered…
      expect(Math.min(gotA.length, gotB.length)).toBeGreaterThan(0); // …split across the group, not duplicated
      await a.close(); await b.close(); await pub.close();
    } finally { srv.stop(); }
  });

  test("a worker pulls a run off NATS and executes it (swarm mode end-to-end)", async () => {
    const srv = new FakeNats();
    const url = await srv.start();
    try {
      const repo = await demoRepo();
      const cfg = testConfig({ queue: { driver: "nats://placeholder" } });
      cfg.queue.url = url;
      const ledger = new Ledger(cfg.ledgerPath); // shared ledger, as Postgres would be on a swarm
      const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
      const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }));
      const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester : builder) as any });

      // the "frontend" creates the run in the shared ledger, then enqueues it
      const id = await foreman.start({ goal: "Make add() return the sum", repo, testCmd: "bun test tests", testDir: "tests" });
      const frontend = await openQueue(cfg);
      // the "worker" pulls jobs and runs them
      const worker = await openQueue(cfg);
      let ran: string | undefined;
      await worker.subscribe("taktfab.runs", "taktfab-workers", (m) => {
        ran = m.data?.run;
        void foreman.run(m.data.run).catch(() => {});
      });
      await frontend.publish("taktfab.runs", { run: id });

      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && !ledger.eventsOfType(["run.done"]).length) await new Promise((r) => setTimeout(r, 50));
      expect(ran).toBe(id);
      const s = foreman.state(id);
      expect(s.status).toBe("done");
      expect(readFileSync(join(repo, "src/math.js"), "utf8")).toContain("a + b");
      expect(ledger.verify().ok).toBe(true);
      await frontend.close();
      await worker.close();
    } finally { srv.stop(); }
  }, 60_000);
});
