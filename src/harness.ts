// Harnesses: the agents that do the work. Every harness implements one small
// contract; the router (src/router.ts) learns which one wins each kind of task.
//
// Adapters:
//   claude-code       `claude -p` headless, file-edit tools only, own subscription login
//   codex             `codex exec --sandbox workspace-write`, own subscription login
//   codex-acp         Codex over ACP (src/acp.ts), own subscription login
//   gemini-cli        `gemini --acp` (src/acp.ts), own Google login
//   claude-acp        `claude-agent-acp` (src/acp.ts), own Claude login
//   opencode[:model]  `opencode run -m <model>` (e.g. opencode:ollama/qwen3-coder)
//   native:<model>    Taktfab itself, over an OpenAI-compatible local API (Ollama et al.)
//   scripted:<name>   deterministic functions, for tests and demos
// Any harness takes a model as `harness@model`.
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ACP_AGENTS, AcpHarness } from "./acp";
import { sh, sha256, tail } from "./proc";

export interface HarnessTask {
  role: string;
  prompt: string;
  workdir: string;
  timeoutMs?: number;
  /** The request_context MCP server (stdio) to give the agent, if any. */
  context?: { command: string; args: string[] };
  /** Runs the agent's command somewhere else, such as its own container (runtime.agents.in_bay). */
  wrap?: (cmd: string[]) => string[];
  /** guards.tools: decide a permission request before the built-in default. */
  policy?: (q: { kind?: string; title?: string; paths: string[] }) => "allow" | "deny" | undefined;
}

export const CONTEXT_TOOL = "mcp__taktfab__request_context";

export interface HarnessResult {
  ok: boolean;
  summary: string;
  costUsd: number;
  tokensIn?: number;
  tokensOut?: number;
  tokensCached?: number;
  destination: string;
  ms: number;
  /** The model the agent says it used, when it was not pinned. */
  model?: string;
  /** Files the agent read or wrote, relative to the bay, when the harness can tell (ACP). */
  touched?: string[];
  /** Permission requests the agent made, when the harness can tell (ACP). */
  permissions?: { allowed: number; denied: number; byRule: number };
}

export interface Harness {
  id: string;
  family: string;
  model?: string;
  /** True when the harness is configured for API-key / enterprise-seat commercial use (e.g. `api:` model prefix or `auth_mode`). */
  apiKeyMode?: boolean;
  /** Original model specifier before stripping `api:` (preserved for router/cascade arm keys). */
  rawModel?: string;
  available(): Promise<boolean>;
  run(task: HarnessTask): Promise<HarnessResult>;
}

const VENDOR: Record<string, string> = { droid: "anthropic", "claude-code": "anthropic", "claude-acp": "anthropic", codex: "openai", "codex-acp": "openai", "gemini-cli": "google", "agy-acp": "google", vibe: "mistral", "vibe-acp": "mistral", "vibe-api-acp": "mistral" };

const EFFORT_LEVELS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

/** Split optional `:effort` suffix (e.g. `gpt-6.2-sol:medium` → `{ model: "gpt-6.2-sol", effort: "medium" }`).
 *  Non-effort tags like Ollama's `qwen3-coder:30b` are left intact. */
export function splitModelEffort(spec?: string): { model?: string; effort?: string } {
  if (!spec) return { model: undefined, effort: undefined };
  const idx = spec.lastIndexOf(":");
  if (idx > 0) {
    const suffix = spec.slice(idx + 1).toLowerCase();
    if (EFFORT_LEVELS.has(suffix)) {
      return { model: spec.slice(0, idx) || undefined, effort: suffix };
    }
  }
  return { model: spec, effort: undefined };
}

export function stripApiPrefix(model?: string): { model?: string; apiKeyMode: boolean } {
  if (!model) return { model: undefined, apiKeyMode: false };
  if (model.startsWith("api:")) {
    const rest = model.slice(4);
    return { model: rest || undefined, apiKeyMode: true };
  }
  return { model, apiKeyMode: false };
}

export function familyOf(harness: string, model?: string): string {
  if (harness.startsWith("scripted:")) return harness.split(":")[2] ?? "scripted";
  if (harness.includes("@") && !model) ({ harness, model } = parseArm(harness));
  const cleanModel = stripApiPrefix(model).model;
  const vendor = VENDOR[harness];
  if (vendor) {
    // A vendor CLI can be pointed at another family's model (Codex at a local
    // Qwen, say); trust the model name when it names a family.
    const f = cleanModel ? modelFamily(cleanModel.toLowerCase()) : undefined;
    return f ?? vendor;
  }
  const m = (cleanModel ?? stripApiPrefix(harness.split(":").slice(1).join(":")).model ?? "").toLowerCase();
  return modelFamily(m) ?? (m || "unknown");
}

function modelFamily(m: string): string | undefined {
  if (/claude|anthropic/.test(m)) return "anthropic";
  if (/gpt|openai|codex/.test(m)) return "openai";
  if (/gemini|google/.test(m)) return "google";
  if (/qwen/.test(m)) return "qwen";
  if (/llama/.test(m)) return "meta";
  if (/mistral|devstral/.test(m)) return "mistral";
  if (/deepseek/.test(m)) return "deepseek";
  if (/glm|zhipu/.test(m)) return "zhipu";
  if (/kimi|moonshot/.test(m)) return "moonshot";
  if (/grok|xai/.test(m)) return "xai";
  if (/gemma/.test(m)) return "google";
  return undefined;
}

const AUTH = /\b401\b|unauthori[sz]ed|expired_secret_key|api key (has )?expired|not logged in|please (log|sign) ?in|invalid api key|authentication/i;

/** One readable line for a failed CLI run, instead of a screen of retry noise. */
export function failureSummary(bin: string, loginCmd: string, out: string, code: number): string {
  if (code === 127) return `${bin} is not installed`;
  if (code === 124) return `${bin} timed out`;
  if (AUTH.test(out)) {
    const why = /expired/i.test(out) ? "its API key has expired" : "it is not signed in";
    return `${bin} could not authenticate: ${why}. Run \`${loginCmd}\` yourself, then start the task again.`;
  }
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  const err = [...lines].reverse().find((l) => /error|fail|denied|refus/i.test(l));
  return tail(err ?? lines.at(-1) ?? `${bin} exited with code ${code}`, 400);
}

const has = async (bin: string) => (await sh(["sh", "-c", `command -v ${bin}`])).code === 0;

/** Codex arguments that keep your own MCP servers and plugins (browser, computer use) out of the bay.
 *  `-c mcp_servers={}` is merged into the table, not a replacement, so each server is switched off by name. */
export function codexContext(c?: { command: string; args: string[] }): string[] {
  if (!c) return [];
  return ["-c", `mcp_servers.taktfab.command=${JSON.stringify(c.command)}`, "-c", `mcp_servers.taktfab.args=${JSON.stringify(c.args)}`, "-c", "mcp_servers.taktfab.enabled=true"];
}

export async function codexIsolation(): Promise<string[]> {
  const r = await sh(["codex", "-c", "features.plugins=false", "mcp", "list", "--json"]);
  let servers: Array<{ name: string; enabled?: boolean }> = [];
  try { servers = JSON.parse(r.stdout); } catch { throw new Error(`could not list codex's MCP servers, so they cannot be kept out of the bay: ${tail(r.stderr || r.stdout, 200)}`); }
  const on = servers.filter((s) => s.enabled !== false).map((s) => s.name);
  const odd = on.filter((n) => !/^[A-Za-z0-9_-]+$/.test(n));
  if (odd.length) throw new Error(`codex has MCP servers whose names cannot be switched off from the command line (${odd.join(", ")}); rename them in ~/.codex/config.toml`);
  return ["-c", "features.plugins=false", ...on.flatMap((n) => ["-c", `mcp_servers.${n}.enabled=false`])];
}

class ClaudeCode implements Harness {
  id = "claude-code";
  family = "anthropic";
  constructor(public model?: string) {}
  available() { return has("claude"); }
  async run(t: HarnessTask): Promise<HarnessResult> {
    // --strict-mcp-config: only the MCP servers given here, none of your own.
    const args = ["claude", "-p", t.prompt, "--output-format", "json", "--permission-mode", "acceptEdits", "--strict-mcp-config",
      "--allowedTools", `Read,Edit,Write,Glob,Grep${t.context ? `,${CONTEXT_TOOL}` : ""}`];
    if (t.context) args.push("--mcp-config", JSON.stringify({ mcpServers: { taktfab: { type: "stdio", ...t.context } } }));
    const { model, effort } = splitModelEffort(this.model);
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    const r = await sh(t.wrap ? t.wrap(args) : args, { cwd: t.workdir, timeoutMs: t.timeoutMs });
    let j: any = {};
    try { j = JSON.parse(r.stdout); } catch { /* non-JSON output */ }
    const ok = r.code === 0 && !j.is_error;
    return {
      ok,
      summary: ok ? tail(String(j.result ?? r.stdout), 1500) : failureSummary("claude", "claude /login", `${j.result ?? ""}\n${r.stdout}\n${r.stderr}`, r.code),
      costUsd: Number(j.total_cost_usd ?? 0),
      tokensIn: j.usage?.input_tokens, tokensOut: j.usage?.output_tokens,
      tokensCached: j.usage?.cache_read_input_tokens,
      destination: "Anthropic (via Claude Code, own login)", ms: r.ms,
    };
  }
}

function jsonEvents(raw: string): any[] {
  return raw.split("\n").flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  }).filter((event) => event && typeof event === "object");
}

class Droid implements Harness {
  id = "droid";
  family: string;
  constructor(public model?: string) { this.family = familyOf(this.id, model); }
  available() { return has("droid"); }
  async run(t: HarnessTask): Promise<HarnessResult> {
    const args = ["droid", "exec", "--output-format", "stream-json", "--auto", "low", "--enabled-tools", "Read,Glob,Grep,LS,Create,Edit"];
    const { model, effort } = splitModelEffort(this.model);
    if (model) args.push("--model", model);
    if (effort) args.push("--reasoning-effort", effort);
    args.push("--", t.prompt);
    const r = await sh(t.wrap ? t.wrap(args) : args, { cwd: t.workdir, timeoutMs: t.timeoutMs });
    const events = jsonEvents(r.stdout);
    const completion = events.findLast((event) => event.type === "completion" || event.type === "result");
    const usage = completion?.usage;
    const ok = r.code === 0 && !!completion && !completion.is_error && completion.subtype !== "failure";
    const answer = completion?.finalText ?? completion?.result ?? completion?.text;
    const error = events.findLast((event) => event.type === "error");
    return {
      ok,
      summary: ok ? tail(typeof answer === "string" ? answer : "[Droid completed]", 1500)
        : failureSummary("droid", "droid", [error?.message, error?.error?.message, r.stderr, answer, r.stdout].filter(Boolean).join("\n"), r.code || 1),
      costUsd: 0,
      model: events.find((event) => event.type === "system")?.model,
      // Factory separates ordinary input, cache writes, and cache reads.
      tokensIn: usage ? usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) : undefined,
      tokensOut: usage?.output_tokens,
      tokensCached: usage?.cache_read_input_tokens,
      destination: "Factory (via Droid CLI)",
      ms: r.ms,
    };
  }
}

class Codex implements Harness {
  id = "codex";
  family = "openai";
  constructor(public model?: string) {}
  available() { return has("codex"); }
  async run(t: HarnessTask): Promise<HarnessResult> {
    let iso: string[];
    try { iso = await codexIsolation(); } catch (e: any) { return { ok: false, summary: String(e.message), costUsd: 0, destination: "nowhere (not started)", ms: 0 }; }
    const args = ["codex", "exec", "--json", "--sandbox", "workspace-write", "--skip-git-repo-check", ...iso, ...codexContext(t.context)];
    const { model, effort } = splitModelEffort(this.model);
    if (model) args.push("--model", model);
    if (effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
    args.push(t.prompt);
    const r = await sh(t.wrap ? t.wrap(args) : args, { cwd: t.workdir, timeoutMs: t.timeoutMs });
    const events = jsonEvents(r.stdout);
    const usage = events.findLast((event) => event.type === "turn.completed")?.usage;
    const message = events.findLast((event) => event.type === "item.completed" && event.item?.type === "agent_message")?.item.text;
    const error = events.findLast((event) => event.type === "turn.failed")?.error?.message;
    const ok = r.code === 0 && !error;
    return {
      ok,
      summary: ok ? tail(message ?? r.stdout, 1500) : failureSummary("codex", "codex login", error ?? `${r.stderr}\n${r.stdout}`, r.code || 1),
      costUsd: 0,
      tokensIn: usage?.input_tokens,
      tokensOut: usage?.output_tokens,
      tokensCached: usage?.cached_input_tokens,
      destination: "OpenAI (via Codex CLI, own login)",
      ms: r.ms,
    };
  }
}

class OpenCode implements Harness {
  id: string;
  family: string;
  constructor(public model?: string) {
    this.id = model ? `opencode:${model}` : "opencode";
    this.family = familyOf("opencode", model);
  }
  available() { return has("opencode"); }
  async run(t: HarnessTask): Promise<HarnessResult> {
    // OpenCode keys a project by .git/opencode, or else by the repo's first commit,
    // and reuses the root it stored for that key. A bay shares the first commit
    // with your checkout, so without its own id OpenCode edits your checkout.
    const git = join(t.workdir, ".git");
    if (existsSync(git) && statSync(git).isDirectory() && !existsSync(join(git, "opencode"))) {
      writeFileSync(join(git, "opencode"), sha256(`taktfab-bay:${t.workdir}`).slice(0, 40));
    }
    // OpenCode 2's --standalone: a private server in the bay, not the shared service
    // (1.x has none), and --archived keeps bay sessions out of your list. 1.x's
    // --pure leaves your plugins out. Ask the CLI that will run which it has: the
    // one in an agent image can be a different version from yours.
    const help = await sh(t.wrap ? t.wrap(["opencode", "run", "--help"]) : ["opencode", "run", "--help"], { cwd: t.workdir, timeoutMs: 60_000 });
    const offered = `${help.stdout}\n${help.stderr}`;
    const args = ["opencode", "run", ...["--standalone", "--archived", "--pure"].filter((f) => new RegExp(`${f}\\b`).test(offered))];
    if (this.model) args.push("-m", this.model);
    args.push(t.prompt);
    const r = await sh(t.wrap ? t.wrap(args) : args, { cwd: t.workdir, timeoutMs: t.timeoutMs });
    const local = /^ollama\/|^lmstudio\//.test(this.model ?? "");
    const combined = `${r.stdout}\n${r.stderr}`.trim();
    // OpenCode v2 can exit 0 while printing `Error: Free usage limit reached...` or provider errors.
    const printedError = /^\s*Error:\s+.+/m.test(combined);
    const ok = r.code === 0 && !printedError;
    return {
      ok,
      summary: ok ? tail(r.stdout || r.stderr, 1500) : failureSummary("opencode", "opencode auth login", combined, r.code || 1),
      costUsd: 0,
      destination: local ? "local model (this machine)" : /^opencode-go\//.test(this.model ?? "") ? "OpenCode Go (subscription)" : /-free$/i.test(this.model ?? "") ? "OpenCode (free tier)" : "provider via OpenCode",
      ms: r.ms,
    };
  }
}

class Vibe implements Harness {
  id = "vibe";
  family: string;
  constructor(public model?: string) {
    this.family = familyOf("vibe", model);
  }
  available() { return has("vibe"); }
  async run(t: HarnessTask): Promise<HarnessResult> {
    const { model, effort } = splitModelEffort(this.model);
    const args = ["vibe", "-p", t.prompt, "--approval-policy", "accept-edits", "--output", "text"];
    if (model) args.push("--model", model);
    if (effort) args.push("--thinking", effort);
    const r = await sh(t.wrap ? t.wrap(args) : args, { cwd: t.workdir, timeoutMs: t.timeoutMs });
    const combined = `${r.stdout}\n${r.stderr}`.trim();
    const ok = r.code === 0 && !/^\s*(Error|Traceback):/m.test(combined);
    return {
      ok,
      summary: ok ? tail(r.stdout || r.stderr, 1500) : failureSummary("vibe", "vibe --setup", combined, r.code || 1),
      costUsd: 0,
      destination: /-free$/i.test(model ?? "") ? "Mistral Vibe (free tier)" : "Mistral (via Vibe CLI, own API/account)",
      ms: r.ms,
      model: model ?? this.model,
    };
  }
}

class Pi implements Harness {
  id = "pi";
  family: string;
  constructor(public model?: string) { this.family = familyOf(this.id, model); }

  private managedBin = join(homedir(), ".pi", "agent", "bin", "pi");

  async available() { return existsSync(this.managedBin) || await has("pi"); }

  async run(t: HarnessTask): Promise<HarnessResult> {
    const bin = !t.wrap && existsSync(this.managedBin) ? this.managedBin : "pi";
    const args = [bin, "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates",
      "--no-approve", "--tools", "read,grep,find,ls,edit,write", "--mode", "json", "--print"];
    if (this.model) args.push("--model", this.model);
    args.push("--", t.prompt);
    const r = await sh(t.wrap ? t.wrap(args) : args, { cwd: t.workdir, timeoutMs: t.timeoutMs });
    const messages = jsonEvents(r.stdout)
      .filter((e) => e.type === "message_end" && e.message?.role === "assistant")
      .map((e) => e.message);
    const last = messages.at(-1);
    const ok = r.code === 0 && last?.stopReason === "stop";
    const summary = last?.content?.filter((part: { type: string }) => part.type === "text")
      .map((part: { text: string }) => part.text).join("\n");
    const usage = messages.flatMap((message) => message.usage ? [message.usage] : []);
    return {
      ok,
      summary: ok ? tail(summary || "(no message)", 1500)
        : failureSummary("pi", "pi auth login", last?.errorMessage || r.stderr || "Pi did not complete the prompt", r.code || 1),
      costUsd: usage.reduce((sum, u) => sum + (u.cost?.total ?? 0), 0),
      tokensIn: usage.length ? usage.reduce((sum, u) => sum + u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0), 0) : undefined,
      tokensOut: usage.length ? usage.reduce((sum, u) => sum + u.output, 0) : undefined,
      tokensCached: usage.length ? usage.reduce((sum, u) => sum + (u.cacheRead ?? 0), 0) : undefined,
      model: last?.model,
      destination: last?.provider ? `${last.provider} (via Pi CLI)` : "Configured model provider (via Pi CLI)",
      ms: r.ms,
    };
  }
}

/**
 * The native harness: Taktfab itself talks to a local model over an
 * OpenAI-compatible API (Ollama, LM Studio, vLLM), no CLI in between, so it works
 * in an agent image and on a machine with no vendor login. The model answers with
 * text plus ```file <path> blocks; the harness applies those writes inside the bay
 * only. Endpoint: TF_LOCAL_ENDPOINT, default Ollama's.
 */
const NATIVE_SYSTEM = `You are an agent in a sandboxed repository (the "bay"). Do the task with the files you have.

To write or change a file, include a fenced block in your reply:

\`\`\`file <path relative to the repo root>
<exact full file content>
\`\`\`

Rules: paths must stay inside the repository (no ../, no absolute paths); write each file's full content, not a diff; keep changes minimal. Explain briefly in plain text outside the blocks.`;

export class Native implements Harness {
  id: string;
  family: string;
  endpoint: string;
  constructor(public model?: string) {
    this.id = model ? `native:${model}` : "native";
    this.family = model ? familyOf("native", model) : "local";
    this.endpoint = (process.env.TF_LOCAL_ENDPOINT ?? "http://127.0.0.1:11434/v1").replace(/\/$/, "");
  }
  async available() {
    if (!this.model) return false;
    try {
      const r = await fetch(`${this.endpoint}/models`, { signal: AbortSignal.timeout(2000) });
      const have: string[] = ((await r.json()) as any).data?.map((m: any) => String(m.id)) ?? [];
      return have.includes(this.model) || have.includes(`${this.model}:latest`);
    } catch { return false; }
  }
  async run(t: HarnessTask): Promise<HarnessResult> {
    const t0 = performance.now();
    if (!this.model) return { ok: false, summary: "native harness needs a model: native:<model>", costUsd: 0, destination: "nowhere (no model)", ms: 0 };
    let r: Response;
    try {
      r = await fetch(`${this.endpoint}/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(t.timeoutMs ?? 120_000),
        body: JSON.stringify({
          model: this.model, temperature: 0.2, stream: false,
          messages: [{ role: "system", content: NATIVE_SYSTEM }, { role: "user", content: t.prompt }],
        }),
      });
    } catch (e: any) {
      return { ok: false, summary: `native: ${this.model} at ${this.endpoint} unreachable: ${String(e?.message ?? e).slice(0, 200)}`, costUsd: 0, destination: "nowhere (endpoint down)", ms: Math.round(performance.now() - t0) };
    }
    if (!r.ok) return { ok: false, summary: `native: ${this.model} at ${this.endpoint}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`, costUsd: 0, destination: "nowhere (HTTP error)", ms: Math.round(performance.now() - t0) };
    const j: any = await r.json();
    const text = String(j.choices?.[0]?.message?.content ?? "").trim();
    if (!text) return { ok: false, summary: `native: ${this.model} returned no text`, costUsd: 0, destination: this.endpoint, ms: Math.round(performance.now() - t0) };
    const { summary, files, refused } = applyFileBlocks(text, t.workdir);
    const usage = j.usage ?? {};
    return {
      ok: true, costUsd: 0, destination: `local model ${j.model ?? this.model} (${this.endpoint})`, ms: Math.round(performance.now() - t0),
      summary: summary + (refused.length ? ` · refused paths: ${refused.join(", ")}` : ""),
      tokensIn: usage.prompt_tokens, tokensOut: usage.completion_tokens, model: j.model ?? this.model, touched: files,
    };
  }
}

/** Apply ```file <path> blocks into the bay; anything outside the bay is refused. */
export function applyFileBlocks(text: string, workdir: string): { summary: string; files: string[]; refused: string[] } {
  const re = /```file\s+([^\n`]+)\n([\s\S]*?)```/g;
  const files: string[] = [], refused: string[] = [];
  let summary = text.replace(re, "");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const p = m[1]!.trim();
    const target = resolve(workdir, p);
    if (target !== workdir && !target.startsWith(workdir + "/")) { refused.push(p); continue; }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, m[2]!.replace(/\n$/, "") + "\n");
    files.push(p);
  }
  return { summary: summary.trim(), files, refused };
}

export type ScriptFn = (t: HarnessTask, attempt: number) => void | Promise<void>;

export class Scripted implements Harness {
  private attempt = 0;
  constructor(public id: string, public family: string, private fn: ScriptFn, private cost = 0) {}
  async available() { return true; }
  async run(t: HarnessTask): Promise<HarnessResult> {
    const t0 = performance.now();
    this.attempt++;
    try {
      await this.fn(t, this.attempt);
      return { ok: true, summary: `${this.id} attempt ${this.attempt} done`, costUsd: this.cost, destination: "scripted (no model)", ms: Math.round(performance.now() - t0) };
    } catch (e) {
      return { ok: false, summary: String(e), costUsd: this.cost, destination: "scripted (no model)", ms: Math.round(performance.now() - t0) };
    }
  }
}

const scripted = new Map<string, Scripted>();
export function registerScripted(h: Scripted) { scripted.set(h.id, h); }

/** "claude-code@sonnet" → harness claude-code, model sonnet. */
export function parseArm(arm: string): { harness: string; model?: string } {
  const at = arm.indexOf("@");
  return at > 0 ? { harness: arm.slice(0, at), model: arm.slice(at + 1) } : { harness: arm };
}

export function makeHarness(spec: string, model?: string, authMode?: "subscription" | "api_key" | "enterprise_seat"): Harness {
  if (spec.includes("@")) {
    const parsed = parseArm(spec);
    spec = parsed.harness;
    if (model === undefined) model = parsed.model;
  }
  const stripped = stripApiPrefix(model);
  const apiKeyMode = stripped.apiKeyMode || authMode === "api_key" || authMode === "enterprise_seat";
  const rawModel = stripped.apiKeyMode ? model : stripped.model;
  const cleanModel = stripped.model;
  const attach = (h: Harness): Harness => {
    if (apiKeyMode) h.apiKeyMode = true;
    if (rawModel !== undefined) h.rawModel = rawModel;
    return h;
  };
  if (spec.startsWith("scripted:")) {
    const h = scripted.get(spec);
    if (!h) throw new Error(`scripted harness "${spec}" is not registered`);
    return h;
  }
  if (spec === "claude-code") return attach(new ClaudeCode(cleanModel));
  if (spec === "droid") return attach(new Droid(cleanModel));
  if (spec === "codex") return attach(new Codex(cleanModel));
  if (spec === "vibe") return attach(new Vibe(cleanModel));
  if (spec === "pi") return attach(new Pi(cleanModel));
  if (ACP_AGENTS[spec]) return attach(new AcpHarness(ACP_AGENTS[spec], cleanModel));
  if (spec === "opencode" || spec.startsWith("opencode:")) return attach(new OpenCode(cleanModel ?? stripApiPrefix(spec.split(":").slice(1).join(":") || undefined).model));
  if (spec === "native" || spec.startsWith("native:")) return attach(new Native(cleanModel ?? stripApiPrefix(spec.split(":").slice(1).join(":") || undefined).model));
  throw new Error(`unknown harness "${spec}" (supported: droid, claude-code, codex, vibe, pi, opencode[:model], native:<model>, scripted:<name>, ${Object.keys(ACP_AGENTS).join(", ")})`);
}
