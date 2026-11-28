#!/usr/bin/env bun
// request_context (brain.md §3.5): the one tool every agent gets. A tiny MCP
// server over stdio, started by the agent's CLI for the length of a run:
//   bun src/mcp-context.ts <bay dir> <log file>
// request_context(what, why) searches the bay (paths, exported names, text)
// and returns the best files, never anything outside the bay or in .git.
// Every request is appended to the log, which the Foreman reads into the
// ledger as kit.requested: frequent requests for a file mean the kit missed it.
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { insideBay } from "./acp";
import { bm25, tokens } from "./memory";
import { git } from "./proc";
import { symbolsOf } from "./repomap";

const MAX_FILES = 3, MAX_CHARS = 6000;

export async function search(dir: string, what: string): Promise<Array<{ path: string; text: string; truncated: boolean }>> {
  const ls = await git(["ls-files", "--cached", "--others", "--exclude-standard"], dir);
  const files = (ls.code === 0 ? ls.stdout.split("\n").filter(Boolean) : []).filter((f) => insideBay(dir, f));
  const srcs = files.map((f) => { try { return statSync(join(dir, f)).size < 300_000 ? readFileSync(join(dir, f), "utf8") : ""; } catch { return ""; } });
  // A path or a name the agent spells out wins outright.
  const exact = files.filter((f) => what.includes(f));
  const docs = files.map((f, i) => [...tokens(f.replace(/[/._-]+/g, " ")), ...symbolsOf(f, srcs[i]!).flatMap((s) => tokens(s)), ...tokens(srcs[i]!.slice(0, 20_000))]);
  const scores = bm25(tokens(what), docs);
  const ranked = files.map((f, i) => ({ f, s: scores[i]! + (exact.includes(f) ? 100 : 0) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, MAX_FILES);
  return ranked.map(({ f }) => {
    const src = srcs[files.indexOf(f)]!;
    return { path: f, text: src.slice(0, MAX_CHARS), truncated: src.length > MAX_CHARS };
  });
}

const TOOL = {
  name: "request_context",
  description: "Ask the factory for context that is not in your kit: files, functions or facts about this repository. Returns up to 3 of the most relevant files from the workspace. Say what you need and why.",
  inputSchema: {
    type: "object",
    properties: { what: { type: "string", description: "What you need: a file path, a function or type name, or a short description." }, why: { type: "string", description: "Why you need it, in one sentence." } },
    required: ["what"],
  },
};

export async function handle(dir: string, log: string, m: any): Promise<any | undefined> {
  const reply = (result: any) => ({ jsonrpc: "2.0", id: m.id, result });
  switch (m.method) {
    case "initialize":
      return reply({ protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "taktfab", version: "0.0.1" } });
    case "tools/list":
      return reply({ tools: [TOOL] });
    case "tools/call": {
      if (m.params?.name !== TOOL.name) return { jsonrpc: "2.0", id: m.id, error: { code: -32602, message: `unknown tool ${m.params?.name}` } };
      const what = String(m.params?.arguments?.what ?? "").slice(0, 500), why = String(m.params?.arguments?.why ?? "").slice(0, 500);
      const found = what ? await search(dir, what) : [];
      try { appendFileSync(log, JSON.stringify({ ts: new Date().toISOString(), what, why, files: found.map((f) => f.path) }) + "\n"); } catch { /* the log is best effort */ }
      const text = found.length
        ? found.map((f) => `=== ${f.path}${f.truncated ? ` (first ${MAX_CHARS} characters)` : ""} ===\n${f.text}`).join("\n\n")
        : `Nothing in the workspace matches "${what}". Try a file path or a name.`;
      return reply({ content: [{ type: "text", text }] });
    }
    case "ping":
      return reply({});
  }
  if (m.id != null) return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `${m.method} is not supported` } };
  return undefined; // notifications such as notifications/initialized
}

if (import.meta.main) {
  const [dir, log] = process.argv.slice(2);
  if (!dir || !log) { console.error("usage: mcp-context.ts <bay dir> <log file>"); process.exit(2); }
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += new TextDecoder().decode(chunk);
    let n: number;
    while ((n = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, n).trim();
      buf = buf.slice(n + 1);
      if (!line) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { continue; }
      const out = await handle(dir, log, m);
      if (out) process.stdout.write(JSON.stringify(out) + "\n");
    }
  }
}
