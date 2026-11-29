// Taktfab as an MCP server (BLUEPRINT §3: "expose Foreman as a Superplane
// component … via its API/MCP"). `tfab mcp serve` speaks JSON-RPC 2.0 over stdio
// (newline-delimited), so Superplane — or any MCP client — can drive the factory:
// create runs, read the floor, approve/reject gates (G4 included), audit the ledger.
// The MCP client is a trusted local process (same trust as `tfab` itself).
import type { Config } from "./config";
import type { Foreman } from "./foreman";
import type { GrowthLine } from "./growth";
import type { Ledger } from "./ledger";
import { openQueue } from "./queue";
import { resolve } from "node:path";

export interface McpDeps { foreman: Foreman; cfg: Config; ledger: Ledger; growth: GrowthLine | null }

const TOOLS = [
  {
    name: "tfab_task",
    description: "Start a run: plan → seal tests → build → verify → gate → merge. With enqueue: publish to the work queue for a `tfab worker` (swarm mode).",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "What to build" },
        test: { type: "string", description: "Test command, e.g. \"bun test tests\"" },
        tests: { type: "string", description: "Test dir, e.g. \"tests\"" },
        repo: { type: "string", description: "Repo path (default: cwd)" },
        scope: { type: "string", description: "Comma-separated paths in scope" },
        env: { type: "string", enum: ["dev", "staging", "prod"] },
        enqueue: { type: "boolean", description: "Publish to the queue instead of running locally" },
      },
      required: ["goal", "test", "tests"],
    },
  },
  {
    name: "tfab_status",
    description: "Runs and their state; one run in detail when `run` is given.",
    inputSchema: { type: "object", properties: { run: { type: "string" } } },
  },
  {
    name: "tfab_gates",
    description: "Open Jidoka gates (G2 merge, G4 outbound, G-sec, budgets) waiting on a human.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tfab_approve",
    description: "Approve a gate (e.g. a G4 publish).",
    inputSchema: { type: "object", properties: { gate: { type: "string" } }, required: ["gate"] },
  },
  {
    name: "tfab_reject",
    description: "Reject a gate, with a reason.",
    inputSchema: { type: "object", properties: { gate: { type: "string" }, reason: { type: "string" } }, required: ["gate"] },
  },
  {
    name: "tfab_growth",
    description: "Growth Line (M3): launch-kit drafts and the outbound queue with their G4 gates.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tfab_verify",
    description: "Verify the hash-chained audit ledger.",
    inputSchema: { type: "object", properties: {} },
  },
] as const;

const text = (v: unknown) => ({ type: "text" as const, text: JSON.stringify(v, null, 2) });

async function callTool(deps: McpDeps, name: string, args: any): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  const { foreman, cfg, ledger, growth } = deps;
  switch (name) {
    case "tfab_task": {
      if (!args?.goal || !args?.test || !args?.tests) return { content: [text({ error: "need goal, test, tests" })], isError: true };
      const id = await foreman.start({
        goal: String(args.goal), repo: resolve(String(args.repo ?? ".")),
        testCmd: String(args.test), testDir: String(args.tests),
        scope: typeof args.scope === "string" ? args.scope.split(",") : undefined,
        env: (args.env ?? "dev") as any,
      });
      if (args.enqueue) {
        const q = await openQueue(cfg);
        await q.publish("taktfab.runs", { run: id });
        await q.close();
        return { content: [text({ run: id, enqueued: true })] };
      }
      const s = await foreman.run(id);
      return { content: [text({ run: id, status: s.status, error: s.error, gates: s.gates.filter((g) => g.status === "open") })] };
    }
    case "tfab_status": {
      if (args?.run) { const s = foreman.state(String(args.run)); return { content: [text({ ...s, spec: { goal: s.spec.goal, repo: s.spec.repo } })] }; }
      return { content: [text({ runs: foreman.runs().map((r) => ({ id: r.id, goal: r.spec.goal, status: r.status, step: r.current, costUsd: r.costUsd, error: r.error })) })] };
    }
    case "tfab_gates":
      return { content: [text(foreman.openGates())] };
    case "tfab_approve": {
      const s = await foreman.approve(String(args?.gate), "mcp");
      return { content: [text({ gate: args?.gate, status: s.gates.find((g) => g.id === args?.gate)?.status ?? "approved" })] };
    }
    case "tfab_reject": {
      const s = foreman.reject(String(args?.gate), "mcp", String(args?.reason ?? ""));
      return { content: [text({ gate: args?.gate, status: s.gates.find((g) => g.id === args?.gate)?.status ?? "rejected" })] };
    }
    case "tfab_growth": {
      if (!growth) return { content: [text({ error: "Growth Line is off (no growth:/G4_external in factory.yaml)" })], isError: true };
      return { content: [text({ drafts: growth.drafts(), outbound: growth.outbound() })] };
    }
    case "tfab_verify":
      return { content: [text(ledger.verify())] };
    default:
      return { content: [text({ error: `unknown tool ${name}` })], isError: true };
  }
}

/** Handle one JSON-RPC line. Returns the response line, or null for notifications. */
export async function handleMessage(deps: McpDeps, line: string): Promise<string | null> {
  let msg: any;
  try { msg = JSON.parse(line); } catch { return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
  const { id, method, params } = msg ?? {};
  const reply = (result: unknown) => (id === undefined ? null : JSON.stringify({ jsonrpc: "2.0", id, result }));
  const replyErr = (code: number, message: string) => (id === undefined ? null : JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
  try {
    switch (method) {
      case "initialize":
        return reply({ protocolVersion: "2024-11-05", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "taktfab", version: "0.0.1" } });
      case "notifications/initialized": case "notifications/cancelled":
        return null;
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
      case "tools/call": {
        const name = String(params?.name ?? "");
        const args = (params?.arguments ?? {}) as any;
        if (!(TOOLS as readonly any[]).some((t) => t.name === name)) return replyErr(-32602, `unknown tool ${name}`);
        return reply(await callTool(deps, name, args));
      }
      default:
        return replyErr(-32601, `method not found: ${method}`);
    }
  } catch (e: any) {
    return replyErr(-32000, String(e?.message ?? e));
  }
}

/** Serve JSON-RPC over stdio, one message per line. */
export async function serveStdio(deps: McpDeps, input: AsyncIterable<string> | ReadableStream<Uint8Array>, write: (s: string) => void): Promise<void> {
  let buf = "";
  const onLine = async (line: string) => {
    const r = await handleMessage(deps, line);
    if (r !== null) write(r + "\n");
  };
  if (typeof (input as any).getReader === "function") {
    const reader = (input as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); if (line.trim()) await onLine(line); }
    }
  } else {
    for await (const chunk of input as AsyncIterable<string>) {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); if (line.trim()) await onLine(line); }
    }
  }
}
