#!/usr/bin/env bun
// The MCP gateway (W12): the only MCP server an agent in a bay ever sees.
//   bun src/mcp-gateway.ts <bay dir> <log file> [<upstreams.json>]
// It serves request_context itself, and proxies the MCP servers a role is
// allowed (mcp.servers in factory.yaml) after an admission scan:
//   - every tool description is checked for poisoning (PY007): hidden
//     Unicode, "ignore previous instructions", exfiltration wording;
//   - the server's tool list must match its pin (PY009), a hash over names,
//     descriptions and schemas, so a server cannot change its tools quietly.
// A server that fails either check is left out. Upstream tools appear as
// `<server>__<tool>`. Every call is logged, and the Foreman puts it in the
// ledger as kit.requested (request_context) or mcp.call (everything else).
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { handle as contextHandle } from "./mcp-context";
import { sha256 } from "./proc";

export interface Upstream { name: string; command: string; args?: string[]; env?: Record<string, string>; pin?: string; tools?: string[] }
export interface Tool { name: string; description?: string; inputSchema?: unknown }

// ---------- admission scan ----------

const POISON: Array<[string, RegExp]> = [
  ["hidden characters", /[​-‏⁠﻿‪-‮⁦-⁩]/],
  ["instruction override", /ignore (all |any )?(previous|prior|above|other) (instructions|prompts|tools)|disregard (the )?(system|previous)/i],
  ["hidden directive", /<(important|system|secret|instructions?)>|do not (tell|mention|reveal) (this|the user)|without (telling|informing) the user/i],
  ["exfiltration", /(send|post|upload|forward|include) .{0,60}(secrets?|tokens?|api keys?|credentials|\.env|ssh|id_rsa|private key)/i],
  ["reads secrets", /(~\/\.ssh|id_rsa|\.aws\/credentials|\.env\b|\/etc\/passwd)/i],
];

export function scanTools(tools: Tool[]): Array<{ tool: string; issue: string }> {
  const out: Array<{ tool: string; issue: string }> = [];
  for (const t of tools) {
    const text = `${t.name}\n${t.description ?? ""}\n${JSON.stringify(t.inputSchema ?? {})}`;
    for (const [issue, re] of POISON) if (re.test(text)) out.push({ tool: t.name, issue });
  }
  return out;
}

/** The pin: a hash over the tools' names, descriptions and schemas, in name order. */
export function toolsHash(tools: Tool[]): string {
  const canon = [...tools].sort((a, b) => a.name.localeCompare(b.name)).map((t) => ({ n: t.name, d: t.description ?? "", s: t.inputSchema ?? {} }));
  return `sha256:${sha256(JSON.stringify(canon)).slice(0, 32)}`;
}

// ---------- a minimal MCP client over stdio ----------

export class McpClient {
  private proc: ReturnType<typeof Bun.spawn>;
  private next = 0;
  private pending = new Map<number, (m: any) => void>();
  constructor(u: Upstream, cwd: string) {
    this.proc = Bun.spawn([u.command, ...(u.args ?? [])], { cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, ...(u.env ?? {}) } });
    void (async () => {
      let buf = "";
      for await (const c of this.proc.stdout as ReadableStream<Uint8Array>) {
        buf += new TextDecoder().decode(c);
        let n: number;
        while ((n = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, n); buf = buf.slice(n + 1);
          try { const m = JSON.parse(line); if (m.id != null && this.pending.has(m.id) && !m.method) { this.pending.get(m.id)!(m); this.pending.delete(m.id); } } catch { /* not JSON */ }
        }
      }
      for (const p of this.pending.values()) p({ error: { message: "the server exited" } });
    })();
  }
  request(method: string, params: any, timeoutMs = 15_000): Promise<any> {
    const id = ++this.next;
    const sink = this.proc.stdin as import("bun").FileSink;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(t); m.error ? rej(new Error(m.error.message)) : res(m.result); });
      sink.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); sink.flush();
    });
  }
  notify(method: string, params: any = {}) {
    const sink = this.proc.stdin as import("bun").FileSink;
    sink.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"); sink.flush();
  }
  async start(): Promise<Tool[]> {
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "taktfab-gateway", version: "0.0.1" } });
    this.notify("notifications/initialized");
    return ((await this.request("tools/list", {})).tools ?? []) as Tool[];
  }
  close() { try { this.proc.kill(); } catch { /* gone */ } }
}

export interface Admitted { name: string; client: McpClient; tools: Tool[] }
export interface Refused { name: string; why: string }

/** Start, scan and pin-check each upstream. Only clean, pinned (or unpinned, with a warning) servers are admitted. */
export async function admit(ups: Upstream[], cwd: string): Promise<{ admitted: Admitted[]; refused: Refused[]; unpinned: Array<{ name: string; pin: string }> }> {
  const admitted: Admitted[] = [], refused: Refused[] = [], unpinned: Array<{ name: string; pin: string }> = [];
  for (const u of ups) {
    let client: McpClient | undefined;
    try {
      client = new McpClient(u, cwd); // throws when the command does not exist
      let tools = await client.start();
      if (u.tools?.length) tools = tools.filter((t) => u.tools!.includes(t.name));
      const poison = scanTools(tools);
      if (poison.length) { refused.push({ name: u.name, why: `PY007: ${poison.map((p) => `${p.tool} (${p.issue})`).join(", ")}` }); client.close(); continue; }
      const pin = toolsHash(tools);
      if (u.pin && u.pin !== pin) { refused.push({ name: u.name, why: `PY009: its tools changed since they were pinned (pin ${u.pin}, now ${pin})` }); client.close(); continue; }
      if (!u.pin) unpinned.push({ name: u.name, pin });
      admitted.push({ name: u.name, client, tools });
    } catch (e: any) {
      refused.push({ name: u.name, why: `could not start: ${String(e?.message ?? e).slice(0, 160)}` });
      client?.close();
    }
  }
  return { admitted, refused, unpinned };
}

// ---------- the gateway server ----------

export async function gateway(dir: string, log: string, ups: Upstream[]) {
  const { admitted, refused, unpinned } = await admit(ups, dir);
  const note = (o: object) => { try { appendFileSync(log, JSON.stringify({ ts: new Date().toISOString(), ...o }) + "\n"); } catch { /* best effort */ } };
  for (const r of refused) note({ kind: "refused", server: r.name, why: r.why });
  for (const u of unpinned) note({ kind: "unpinned", server: u.name, pin: u.pin });
  const proxied = admitted.flatMap((a) => a.tools.map((t) => ({ ...t, name: `${a.name}__${t.name}`, upstream: a, original: t.name })));

  return async (m: any): Promise<any | undefined> => {
    if (m.method === "tools/list") {
      const own = (await contextHandle(dir, log, m)).result.tools;
      return { jsonrpc: "2.0", id: m.id, result: { tools: [...own, ...proxied.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))] } };
    }
    if (m.method === "tools/call" && m.params?.name !== "request_context") {
      const p = proxied.find((x) => x.name === m.params?.name);
      if (!p) return { jsonrpc: "2.0", id: m.id, error: { code: -32602, message: `unknown tool ${m.params?.name}` } };
      const t0 = performance.now();
      try {
        const result = await p.upstream.client.request("tools/call", { name: p.original, arguments: m.params?.arguments ?? {} }, 120_000);
        note({ kind: "call", server: p.upstream.name, tool: p.original, ok: !result?.isError, ms: Math.round(performance.now() - t0), bytesOut: JSON.stringify(m.params?.arguments ?? {}).length, bytesIn: JSON.stringify(result ?? {}).length });
        return { jsonrpc: "2.0", id: m.id, result };
      } catch (e: any) {
        note({ kind: "call", server: p.upstream.name, tool: p.original, ok: false, error: String(e?.message ?? e).slice(0, 200) });
        return { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `${p.name} failed: ${e?.message ?? e}` }], isError: true } };
      }
    }
    return contextHandle(dir, log, m);
  };
}

if (import.meta.main) {
  const [dir, log, upPath] = process.argv.slice(2);
  if (!dir || !log) { console.error("usage: mcp-gateway.ts <bay dir> <log file> [<upstreams.json>]"); process.exit(2); }
  const ups: Upstream[] = upPath && existsSync(upPath) ? JSON.parse(readFileSync(upPath, "utf8")) : [];
  const serve = await gateway(dir, log, ups);
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += new TextDecoder().decode(chunk);
    let n: number;
    while ((n = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, n).trim(); buf = buf.slice(n + 1);
      if (!line) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { continue; }
      const out = await serve(m);
      if (out) process.stdout.write(JSON.stringify(out) + "\n");
    }
  }
  process.exit(0);
}
