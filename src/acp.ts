// ACP harnesses (Agent Client Protocol): JSON-RPC 2.0, one message per line,
// over the agent's stdin and stdout. Taktfab is the client, so it answers the
// agent's own requests, and that is where the bay's walls go:
//   - file reads and writes are served only inside the bay, never in .git;
//   - permission requests are granted only for reading and editing inside
//     the bay. Shell commands, network access and anything outside the bay
//     that the agent asks to do are refused;
//   - the session runs in the agent's "edit files, ask for the rest" mode,
//     never a full-access one, and without the MCP servers in your own
//     agent config.
//
//   gemini-cli    `gemini --acp`, own Google login
//   codex-acp     `codex-acp` (the ACP bridge to Codex), own ChatGPT login
//   claude-acp    `claude-agent-acp` (the ACP bridge to Claude Code), own Claude login
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import type { Harness, HarnessResult, HarnessTask } from "./harness";
import { codexIsolation, failureSummary } from "./harness";
import { sh, tail } from "./proc";

type Json = any;

export interface AcpAgent {
  id: string;
  family: string;
  /** Command line that starts the agent in ACP mode. */
  cmd: string[];
  /** Extra arguments that pin the model. */
  modelArgs?: (model: string) => string[];
  /** Extra arguments worked out at start, to keep the agent's own tools out of the bay. Throws to refuse to start. */
  isolate?: () => Promise<string[]>;
  /** `_meta` sent with session/new: agent-specific options, such as keeping your own settings out. */
  sessionMeta?: Json;
  loginCmd: string;
  destination: string;
}

export const ACP_AGENTS: Record<string, AcpAgent> = {
  "gemini-cli": {
    // Only Taktfab's own request_context server may load: none of your own MCP servers reach the bay.
    id: "gemini-cli", family: "google", cmd: ["gemini", "--acp", "--allowed-mcp-server-names", "taktfab"], modelArgs: (m) => ["--model", m],
    loginCmd: "gemini", destination: "Google (via Gemini CLI, own login)",
  },
  "claude-acp": {
    // No model flag: the model is chosen through the session's config option.
    // No settings sources: your own ~/.claude settings, hooks, plugins, skills
    // and MCP servers stay out of the bay, as do the bay repo's .claude files.
    id: "claude-acp", family: "anthropic", cmd: ["claude-agent-acp"],
    sessionMeta: { claudeCode: { options: { settingSources: [], strictMcpConfig: true } } },
    loginCmd: "claude /login", destination: "Anthropic (via Claude Code over ACP, own login)",
  },
  "codex-acp": {
    id: "codex-acp", family: "openai", cmd: ["codex-acp"], modelArgs: (m) => ["-c", `model=${JSON.stringify(m)}`], isolate: codexIsolation,
    loginCmd: "codex login", destination: "OpenAI (via Codex over ACP, own login)",
  },
};

/** Modes that let the agent edit the workspace and ask for everything else, best first. */
const EDIT_MODES = ["auto", "autoEdit", "auto_edit", "acceptEdits", "default"];
/** Tool kinds a bay agent may be granted without a human. */
const SAFE_KINDS = new Set(["read", "edit", "delete", "move", "search", "think"]);


class RpcError extends Error {
  constructor(public code: number, message: string, public data?: Json) { super(message); }
}

/** A JSON-RPC 2.0 peer over newline-delimited JSON. */
class Conn {
  private next = 0;
  private pending = new Map<number, { res: (v: Json) => void; rej: (e: Error) => void }>();
  closed: Error | null = null;

  constructor(
    private write: (line: string) => void,
    private onRequest: (method: string, params: Json) => Promise<Json>,
    private onNotify: (method: string, params: Json) => void,
  ) {}

  request(method: string, params: Json): Promise<Json> {
    if (this.closed) return Promise.reject(this.closed);
    const id = ++this.next;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  notify(method: string, params: Json) {
    if (!this.closed) this.write(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  async receive(line: string) {
    let m: Json;
    try { m = JSON.parse(line); } catch { return; } // agents sometimes log to stdout
    if (m.method && m.id != null) {
      try {
        const result = await this.onRequest(m.method, m.params ?? {});
        this.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: result ?? null }));
      } catch (e: any) {
        const code = e instanceof RpcError ? e.code : -32603;
        this.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code, message: String(e?.message ?? e) } }));
      }
    } else if (m.method) {
      this.onNotify(m.method, m.params ?? {});
    } else if (m.id != null && this.pending.has(m.id)) {
      const p = this.pending.get(m.id)!;
      this.pending.delete(m.id);
      if (m.error) p.rej(new RpcError(m.error.code, m.error.message, m.error.data));
      else p.res(m.result);
    }
  }

  close(why: Error) {
    this.closed ??= why;
    for (const p of this.pending.values()) p.rej(why);
    this.pending.clear();
  }
}

/** Is `p` inside `root`? Symlinks are resolved on the deepest part that exists. */
export function insideBay(root: string, p: string): boolean {
  const real = (x: string) => {
    let head = resolve(x), rest = "";
    while (!existsSync(head) && dirname(head) !== head) { rest = head.slice(dirname(head).length) + rest; head = dirname(head); }
    return realpathSync(head) + rest;
  };
  const r = real(root), q = real(resolve(root, p));
  if (q !== r && !q.startsWith(r + sep)) return false;
  return !q.slice(r.length).split(sep).includes(".git");
}

export class AcpHarness implements Harness {
  id: string;
  family: string;
  constructor(private agent: AcpAgent, public model?: string, private cmdOverride?: string[]) {
    this.id = agent.id;
    this.family = agent.family;
  }

  async available() {
    const bin = (this.cmdOverride ?? this.agent.cmd)[0]!;
    return (await sh(["sh", "-c", `command -v '${bin.replace(/'/g, "")}'`])).code === 0;
  }

  async run(t: HarnessTask): Promise<HarnessResult> {
    const t0 = performance.now();
    const bin = this.agent.cmd[0]!;
    const done = (ok: boolean, summary: string, extra: Partial<HarnessResult> = {}): HarnessResult => ({
      ok, summary, costUsd: 0, destination: this.agent.destination, ms: Math.round(performance.now() - t0), ...extra,
    });
    let iso: string[] = [];
    if (this.agent.isolate && !this.cmdOverride) {
      try { iso = await this.agent.isolate(); } catch (e: any) { return { ...done(false, String(e.message)), destination: "nowhere (not started)" }; }
    }
    const raw = [...(this.cmdOverride ?? this.agent.cmd), ...iso, ...(this.model && this.agent.modelArgs ? this.agent.modelArgs(this.model) : [])];
    const cmd = t.wrap ? t.wrap(raw) : raw;

    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(cmd, { cwd: t.workdir, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, PWD: resolve(t.workdir) } });
    } catch (e) {
      return done(false, failureSummary(bin, this.agent.loginCmd, String(e), 127));
    }
    const stdin = proc.stdin as import("bun").FileSink;
    let stderr = "";
    const message: string[] = [];
    const denied: string[] = [];
    let toolCalls = 0, costUsd = 0;
    let reportedModel: string | undefined; // the model that actually answered, when the agent says
    const permissions = { allowed: 0, denied: 0, byRule: 0 };
    const touched = new Set<string>();
    const touch = (p?: string) => { if (p && insideBay(t.workdir, p)) touched.add(relative(resolve(t.workdir), resolve(t.workdir, p))); };
    let sessionId = "";

    const serveFile = (p: string) => {
      if (!insideBay(t.workdir, p)) throw new RpcError(-32602, `refused: ${p} is outside the bay`);
      touch(p);
      return resolve(t.workdir, p);
    };
    const conn = new Conn(
      (line) => { try { stdin.write(line + "\n"); stdin.flush(); } catch { /* agent gone */ } },
      async (method, p) => {
        switch (method) {
          case "fs/read_text_file": {
            const text = readFileSync(serveFile(p.path), "utf8");
            if (p.line == null && p.limit == null) return { content: text };
            const start = Math.max(0, (p.line ?? 1) - 1);
            return { content: text.split("\n").slice(start, p.limit != null ? start + p.limit : undefined).join("\n") };
          }
          case "fs/write_text_file": {
            const f = serveFile(p.path);
            mkdirSync(dirname(f), { recursive: true });
            writeFileSync(f, p.content ?? "");
            return null;
          }
          case "session/request_permission": {
            const tc = p.toolCall ?? {};
            const paths: string[] = (tc.locations ?? []).map((l: any) => l.path).filter(Boolean);
            const inBay = paths.every((x) => insideBay(t.workdir, x));
            const rel = paths.map((x) => relative(resolve(t.workdir), resolve(t.workdir, x)));
            // A rule may allow commands, never anything outside the bay.
            const ruled = inBay ? t.policy?.({ kind: tc.kind, title: tc.title, paths: rel }) : undefined;
            if (ruled) permissions.byRule++;
            const allow = ruled ? ruled === "allow" : SAFE_KINDS.has(tc.kind) && inBay;
            if (allow) { paths.forEach(touch); permissions.allowed++; } else permissions.denied++;
            const opts: any[] = p.options ?? [];
            const pick = allow
              ? opts.find((o) => o.kind === "allow_once") ?? opts.find((o) => o.kind === "allow_always")
              : opts.find((o) => o.kind === "reject_once") ?? opts.find((o) => o.kind === "reject_always");
            if (!allow) denied.push(`${tc.kind ?? "tool"}: ${tc.title ?? "?"}`.slice(0, 120));
            return { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } };
          }
        }
        throw new RpcError(-32601, `${method} is not offered by Taktfab`);
      },
      (method, p) => {
        if (method !== "session/update") return;
        const u = p.update ?? {};
        if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") message.push(u.content.text);
        else if (u.sessionUpdate === "tool_call") { toolCalls++; for (const l of u.locations ?? []) touch(l?.path); }
        else if (u.sessionUpdate === "tool_call_update") for (const l of u.locations ?? []) touch(l?.path);
        else if (u.sessionUpdate === "usage_update") {
          if (u.cost?.currency === "USD") costUsd = Number(u.cost.amount) || costUsd;
          const m = u._meta?.["_claude/model"]; // claude-agent-acp names the concrete model; "default" or "sonnet" is only an alias
          if (typeof m === "string" && m) reportedModel = m;
        }
      },
    );

    const reading = (async () => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        let n: number;
        while ((n = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, n).trim();
          buf = buf.slice(n + 1);
          if (line) void conn.receive(line);
        }
      }
    })();
    const errs = (async () => {
      const dec = new TextDecoder();
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) stderr = tail(stderr + dec.decode(chunk, { stream: true }), 4000);
    })();
    void proc.exited.then((code) => conn.close(new RpcError(-1, `${bin} exited with code ${code}`)));

    let timedOut = false;
    const timer = t.timeoutMs ? setTimeout(() => {
      timedOut = true;
      if (sessionId) conn.notify("session/cancel", { sessionId });
      setTimeout(() => proc.kill(), 2000);
    }, t.timeoutMs) : undefined;

    try {
      const init = await conn.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
        clientInfo: { name: "taktfab", version: "0.0.1" },
      });
      if (init?.protocolVersion !== 1) throw new RpcError(-1, `${bin} speaks ACP version ${init?.protocolVersion}, Taktfab speaks 1`);
      const mcpServers = t.context ? [{ name: "taktfab", command: t.context.command, args: t.context.args, env: [] }] : [];
      const s = await conn.request("session/new", { cwd: resolve(t.workdir), mcpServers, ...(this.agent.sessionMeta ? { _meta: this.agent.sessionMeta } : {}) });
      sessionId = s.sessionId;
      const modes: string[] = (s.modes?.availableModes ?? []).map((m: any) => m.id);
      const mode = EDIT_MODES.find((m) => modes.includes(m));
      if (mode && mode !== s.modes?.currentModeId) await conn.request("session/set_mode", { sessionId, modeId: mode });
      const modelOpt = (s.configOptions ?? []).find((o: any) => o.category === "model");
      if (this.model && !this.agent.modelArgs) {
        // Pick the model in the session: a config option, or the older session/set_model.
        const values: string[] = (modelOpt?.options ?? []).map((o: any) => String(o.value));
        const ids: string[] = (s.models?.availableModels ?? []).map((m: any) => String(m.modelId));
        if (modelOpt && values.includes(this.model)) await conn.request("session/set_config_option", { sessionId, configId: modelOpt.id, value: this.model });
        else if (ids.includes(this.model)) await conn.request("session/set_model", { sessionId, modelId: this.model });
        else throw new RpcError(-1, `${bin} does not offer the model "${this.model}" (it offers: ${[...values, ...ids].join(", ") || "none listed"})`);
      }
      const chosenModel: string | undefined = this.model ?? modelOpt?.currentValue ?? s.models?.currentModelId;

      const r = await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: t.prompt }] });
      const usedModel = reportedModel ?? chosenModel;
      const text = message.join("").trim();
      const notes = [`${toolCalls} tool call${toolCalls === 1 ? "" : "s"}`, ...(denied.length ? [`refused: ${denied.slice(0, 3).join("; ")}`] : [])].join(" · ");
      const extra = { costUsd, tokensIn: r?.usage?.inputTokens, tokensOut: r?.usage?.outputTokens, model: usedModel, touched: [...touched].sort(), permissions };
      if (timedOut) return done(false, `${bin} timed out`, extra);
      if (r?.stopReason !== "end_turn") return done(false, `${bin} stopped: ${r?.stopReason ?? "no reason"} (${notes})`, extra);
      return done(true, tail(`${text || "(no message)"}\n[${notes}]`, 1500), extra);
    } catch (e: any) {
      if (timedOut) return done(false, `${bin} timed out`);
      // -32000 is ACP's auth_required.
      const why = e instanceof RpcError && e.code === -32000 ? `not logged in: ${e.message}` : String(e?.message ?? e);
      await Promise.race([errs, Bun.sleep(200)]);
      return done(false, failureSummary(bin, this.agent.loginCmd, `${why}\n${stderr}`, 1));
    } finally {
      if (timer) clearTimeout(timer);
      try { stdin.end(); } catch { /* already closed */ }
      proc.kill();
      await Promise.race([Promise.all([reading, proc.exited]), Bun.sleep(3000)]);
    }
  }
}
