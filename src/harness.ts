// Harnesses: the agents that do the work. Every harness implements one small
// contract; the router (src/router.ts) learns which one wins each kind of task.
//
// M0 adapters:
//   claude-code       `claude -p` headless, file-edit tools only, own subscription login
//   codex             `codex exec --sandbox workspace-write`, own subscription login
//   opencode[:model]  `opencode run -m <model>` (e.g. opencode:ollama/qwen3-coder)
//   scripted:<name>   deterministic functions, for tests and demos
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sh, sha256, tail } from "./proc";

export interface HarnessTask {
  role: string;
  prompt: string;
  workdir: string;
  timeoutMs?: number;
}

export interface HarnessResult {
  ok: boolean;
  summary: string;
  costUsd: number;
  tokensIn?: number;
  tokensOut?: number;
  destination: string;
  ms: number;
}

export interface Harness {
  id: string;
  family: string;
  model?: string;
  available(): Promise<boolean>;
  run(task: HarnessTask): Promise<HarnessResult>;
}

export function familyOf(harness: string, model?: string): string {
  if (harness.startsWith("scripted:")) return harness.split(":")[2] ?? "scripted";
  if (harness === "claude-code") return "anthropic";
  if (harness === "codex") return "openai";
  if (harness === "gemini-cli") return "google";
  const m = (model ?? harness.split(":").slice(1).join(":")).toLowerCase();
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
  return m || "unknown";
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

class ClaudeCode implements Harness {
  id = "claude-code";
  family = "anthropic";
  constructor(public model?: string) {}
  available() { return has("claude"); }
  async run(t: HarnessTask): Promise<HarnessResult> {
    const args = ["claude", "-p", t.prompt, "--output-format", "json", "--permission-mode", "acceptEdits",
      "--allowedTools", "Read,Edit,Write,Glob,Grep"];
    if (this.model) args.push("--model", this.model);
    const r = await sh(args, { cwd: t.workdir, timeoutMs: t.timeoutMs });
    let j: any = {};
    try { j = JSON.parse(r.stdout); } catch { /* non-JSON output */ }
    const ok = r.code === 0 && !j.is_error;
    return {
      ok,
      summary: ok ? tail(String(j.result ?? r.stdout), 1500) : failureSummary("claude", "claude /login", `${j.result ?? ""}\n${r.stdout}\n${r.stderr}`, r.code),
      costUsd: Number(j.total_cost_usd ?? 0),
      tokensIn: j.usage?.input_tokens, tokensOut: j.usage?.output_tokens,
      destination: "Anthropic (via Claude Code, own login)", ms: r.ms,
    };
  }
}

class Codex implements Harness {
  id = "codex";
  family = "openai";
  constructor(public model?: string) {}
  available() { return has("codex"); }
  async run(t: HarnessTask): Promise<HarnessResult> {
    const args = ["codex", "exec", "--sandbox", "workspace-write", "--skip-git-repo-check"];
    if (this.model) args.push("--model", this.model);
    args.push(t.prompt);
    const r = await sh(args, { cwd: t.workdir, timeoutMs: t.timeoutMs });
    const ok = r.code === 0;
    return { ok, summary: ok ? tail(r.stdout || r.stderr, 1500) : failureSummary("codex", "codex login", `${r.stdout}\n${r.stderr}`, r.code), costUsd: 0, destination: "OpenAI (via Codex CLI, own login)", ms: r.ms };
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
    // --standalone: a private server that starts in the bay, not the shared service.
    const args = ["opencode", "run", "--standalone", "--archived"];
    if (this.model) args.push("-m", this.model);
    args.push(t.prompt);
    const r = await sh(args, { cwd: t.workdir, timeoutMs: t.timeoutMs });
    const local = /^ollama\/|^lmstudio\//.test(this.model ?? "");
    const ok = r.code === 0;
    return { ok, summary: ok ? tail(r.stdout || r.stderr, 1500) : failureSummary("opencode", "opencode auth login", `${r.stdout}\n${r.stderr}`, r.code), costUsd: 0, destination: local ? "local model (this machine)" : "provider via OpenCode", ms: r.ms };
  }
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

export function makeHarness(spec: string, model?: string): Harness {
  if (spec.includes("@") && !model) ({ harness: spec, model } = parseArm(spec));
  if (spec.startsWith("scripted:")) {
    const h = scripted.get(spec);
    if (!h) throw new Error(`scripted harness "${spec}" is not registered`);
    return h;
  }
  if (spec === "claude-code") return new ClaudeCode(model);
  if (spec === "codex") return new Codex(model);
  if (spec === "opencode" || spec.startsWith("opencode:")) return new OpenCode(model ?? (spec.split(":").slice(1).join(":") || undefined));
  throw new Error(`unknown harness "${spec}" (supported: claude-code, codex, opencode[:model], scripted:<name>)`);
}
