// The Commentator: a local model that turns the ledger into plain language.
//   narrate(run)  one status line for the cockpit and `tfab status`
//   lessons(run)  after a run with friction (a retry, a failure, a rejection),
//                 up to two durable lessons for Cortex. They are written by a
//                 model, so they arrive as memory PRs unless configured otherwise.
// It reads only the ledger, never the code, and its output is only text. With
// no local model reachable it falls back to a plain template, so nothing waits on it.
import { isPublicUrl, urlHost } from "./airgap";
import type { Config } from "./config";
import type { LedgerEvent } from "./ledger";
import type { RunState } from "./foreman";
import { sanitizeUntrusted } from "./sanitize";

export interface LocalModel {
  id: string;
  complete(system: string, user: string, opts?: { json?: boolean; maxTokens?: number; timeoutMs?: number }): Promise<string>;
}

/** Any OpenAI-compatible server: Ollama, LM Studio, MLX, vLLM. */
export class OpenAICompat implements LocalModel {
  id: string;
  constructor(public endpoint: string, public model: string) { this.id = `local:${model}`; }
  async complete(system: string, user: string, opts: { json?: boolean; maxTokens?: number; timeoutMs?: number } = {}) {
    const call = (thinking: boolean) => fetch(`${this.endpoint.replace(/\/$/, "")}/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
      body: JSON.stringify({
        model: this.model, temperature: 0.2, max_tokens: opts.maxTokens ?? 400, stream: false,
        // A thinking model would spend the whole budget reasoning and answer nothing.
        ...(thinking ? {} : { reasoning_effort: "none" }),
        ...(opts.json ? { response_format: { type: "json_object" } } : {}),
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      }),
    });
    let r = await call(false);
    if (r.status === 400) r = await call(true); // a server that does not know reasoning_effort
    if (!r.ok) throw new Error(`${this.model} at ${this.endpoint}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    const j: any = await r.json();
    const text = String(j.choices?.[0]?.message?.content ?? "").trim();
    if (!text) throw new Error(`${this.model} returned no text (finish_reason ${j.choices?.[0]?.finish_reason ?? "?"})`);
    return text;
  }
}

/** Loopback, LAN, or internal service host over HTTP(S): the ledger must never go to a public host. */
export function isLocalEndpoint(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  return Boolean(urlHost(url)) && !isPublicUrl(url);
}

/**
 * The Commentator's model: `commentator.model` and `commentator.endpoint`, or else the
 * first model of the `providers.local` entry named in `roles.commentator.models.prefer` that the
 * server actually has.
 */
export async function findLocalModel(cfg: Config): Promise<{ model?: LocalModel; why: string }> {
  const raw = cfg.raw ?? {};
  const prefer: string[] = raw.roles?.commentator?.models?.prefer ?? [];
  const local: any[] = raw.providers?.local ?? [];
  const entry = local.find((l) => prefer.includes(l.name)) ?? local[0];
  const endpoint: string | undefined = raw.commentator?.endpoint ?? entry?.endpoint;
  if (!endpoint) return { why: "no local model is configured (providers.local)" };
  if (!isLocalEndpoint(endpoint)) return { why: `${endpoint} is not on this machine; the Commentator only uses a local model` };
  const wanted: string[] = raw.commentator?.model ? [raw.commentator.model] : (entry?.models ?? []).map(String);
  let have: string[] = [];
  try {
    const r = await fetch(`${endpoint.replace(/\/$/, "")}/models`, { signal: AbortSignal.timeout(1500) });
    have = ((await r.json()) as any).data?.map((m: any) => String(m.id)) ?? [];
  } catch { return { why: `nothing answers at ${endpoint}` }; }
  const pick = wanted.find((w) => have.includes(w) || have.includes(`${w}:latest`));
  if (!pick) return { why: `none of ${wanted.join(", ") || "(no models listed)"} is available at ${endpoint}` };
  return { model: new OpenAICompat(endpoint, pick), why: `${pick} at ${endpoint}` };
}

export interface Lesson { scope: "project" | "agent"; role?: "builder" | "tester"; text: string }

const sec = (ms: number) => `${Math.round(ms / 1000)} s`;

/** The plain template, used when no model is reachable, and as the model's facts. */
export function statusLine(s: RunState, evs: LedgerEvent[]): string {
  const cost = `$${s.costUsd.toFixed(2)}`;
  const last = evs.filter((e) => e.type === "harness.result").at(-1)?.data;
  const tries = evs.filter((e) => e.type === "verify.result").length;
  const open = s.gates.find((g) => g.status === "open");
  if (s.status === "done") return `Merged "${s.spec.goal.slice(0, 60)}"${tries > 1 ? ` after ${tries} attempts` : ""}; ${cost}.`;
  if (s.status === "failed") return `Stopped at ${evs.find((e) => e.type === "run.failed")?.data.step ?? "?"}: ${String(s.error ?? "").slice(0, 120)}; ${cost}.`;
  if (open) return `Waiting for you at ${open.kind}: ${open.title}.`;
  if (s.status === "stopped") return "Stopped by Andon.";
  const who = s.current === "seal" ? "Tester" : s.current === "build" ? "Builder" : "Foreman";
  return `${who} on ${s.current ?? "the next step"}${s.current === "build" && tries ? `, attempt ${tries + 1}` : ""}${last ? ` (${last.harness}, last took ${sec(last.ms ?? 0)})` : ""}; ${cost}.`;
}

function facts(s: RunState, evs: LedgerEvent[]): string {
  const lines = [`goal: ${s.spec.goal}`, `status: ${s.status}${s.error ? ` (${s.error})` : ""}`, `cost: $${s.costUsd.toFixed(2)}`];
  for (const e of evs) {
    const d = e.data;
    if (e.type === "verify.result") lines.push(`verify attempt ${d.attempt}: ${d.passed ? "passed" : "failed"}${d.passed ? "" : `\n${String(d.output ?? "").slice(-600)}`}`);
    if (e.type === "harness.result") lines.push(`${d.role} ${d.harness} attempt ${d.attempt}: ${d.ok ? "ok" : "error"}`);
    if (e.type === "gate.rejected") lines.push(`a person rejected the change: ${d.reason || "(no reason given)"}`);
    if (e.type === "poka.warning") lines.push(`warning ${d.id}: ${d.message}`);
    if (e.type === "seal.broken") lines.push(`the builder changed sealed tests: ${d.files?.join(", ")}`);
  }
  // The ledger holds agent output; clean it before a model reads it.
  return sanitizeUntrusted(lines.join("\n")).text;
}

export class Commentator {
  private cache = new Map<string, string>();
  private inflight = new Set<string>();
  constructor(public model?: LocalModel) {}

  /** Never waits on the model: the last line it wrote for this state, or the template, while it writes a new one. */
  quick(s: RunState, evs: LedgerEvent[]): string {
    const key = `${s.id}:${evs.at(-1)?.seq ?? 0}`;
    const hit = this.cache.get(key);
    if (hit || !this.model) return hit ?? statusLine(s, evs);
    if (!this.inflight.has(key)) {
      this.inflight.add(key);
      void this.narrate(s, evs).finally(() => this.inflight.delete(key));
    }
    return statusLine(s, evs);
  }

  async narrate(s: RunState, evs: LedgerEvent[]): Promise<string> {
    const plain = statusLine(s, evs);
    if (!this.model) return plain;
    const key = `${s.id}:${evs.at(-1)?.seq ?? 0}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    try {
      const out = await this.model.complete(
        "You write the one-line status of a run in a software factory, for the person who owns it. One sentence, at most 25 words, plain English, present tense. Use only the facts given. No markdown.",
        `Status line from the template: ${plain}\n\nFacts:\n${facts(s, evs.slice(-30))}`, { maxTokens: 80, timeoutMs: 20_000 });
      const line = out.split("\n")[0]!.replace(/^["'*\s]+|["'*\s]+$/g, "").slice(0, 240) || plain;
      this.cache.set(key, line);
      return line;
    } catch { return plain; }
  }

  /** Durable lessons from a run that had friction. None from a run that went smoothly. */
  async lessons(s: RunState, evs: LedgerEvent[]): Promise<Lesson[]> {
    if (!this.model) return [];
    const friction = s.status === "failed" || evs.filter((e) => e.type === "verify.result").length > 1
      || evs.some((e) => e.type === "gate.rejected" || e.type === "seal.broken");
    if (!friction) return [];
    const out = await this.model.complete(
      `You keep the memory of a software factory. From one run's record, write at most two lessons that would help a future agent working on the same repository. A lesson is a durable, specific fact or rule ("Tests import from src/index.js, not src/math.js"), not a summary of what happened and not general advice. If there is no such lesson, return none.
Answer with JSON only: {"lessons":[{"scope":"project"|"agent","role":"builder"|"tester","text":"..."}]}. Use scope "agent" with a role for a lesson about how that role should work; "project" for a fact about the repository. Each text at most 200 characters.`,
      facts(s, evs), { json: true, maxTokens: 400 });
    let j: any;
    try { j = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)); } catch { return []; }
    return (Array.isArray(j?.lessons) ? j.lessons : []).slice(0, 2).flatMap((l: any): Lesson[] => {
      const text = String(l?.text ?? "").trim().slice(0, 300);
      if (!text) return [];
      if (l.scope === "agent" && (l.role === "builder" || l.role === "tester")) return [{ scope: "agent", role: l.role, text }];
      return [{ scope: "project", text }];
    });
  }
}
