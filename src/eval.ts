// W9 9.5 eval layer: score drafts and outbound copy against the brand voice.
// Two scorers: a deterministic heuristic (the hard floor lives in growth.ts;
// this scores structure/length) and an optional local model over an
// OpenAI-compatible endpoint (the promptfoo-style rubric eval). Results are
// recorded as growth.eval events — the human at G4 sees the score; hard
// violations are already refused before queueing (outbound.offbrand).
import type { Config } from "./config";
import { checkBrandVoice } from "./growth";

export interface EvalResult { score: number; pass: boolean; notes: string[] }

/** Deterministic scorer: 1.0 minus penalties (long sentences, no structure, length). */
export function heuristicEval(text: string, minChars: number, maxChars: number): EvalResult {
  const notes: string[] = [];
  let score = 1;
  const sentences = text.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean);
  const avgLen = sentences.length ? text.length / sentences.length : text.length;
  if (avgLen > 140) { score -= 0.3; notes.push("sentences run long (avg > 140 chars)"); }
  if (sentences.length < 2 && text.length > 80) { score -= 0.2; notes.push("one long block — break it up"); }
  if (text.length < minChars) { score -= 0.5; notes.push("too short"); }
  if (text.length > maxChars) { score -= 0.5; notes.push("too long"); }
  if (!/[.!?]$/.test(text.trim())) { score -= 0.1; notes.push("no closing punctuation"); }
  score = Math.max(0, Math.min(1, score));
  return { score, pass: score >= 0.5, notes };
}

const RUBRIC = (brandVoice: string) =>
  `You are the brand-voice eval for outbound copy. Score the text 0..1 against this voice guide:\n${brandVoice}\nReply ONLY with JSON: {"score": <0..1>, "notes": ["..."]}.`;

/** Model scorer over an OpenAI-compatible endpoint (local Ollama/vLLM/LiteLLM). */
export async function modelEval(text: string, brandVoice: string, o: { endpoint: string; model: string; fetchFn?: typeof fetch }): Promise<EvalResult> {
  const f = o.fetchFn ?? fetch;
  const r = await f(`${o.endpoint.replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: o.model,
      messages: [{ role: "user", content: `${RUBRIC(brandVoice)}\n\nTEXT:\n${text}` }],
      temperature: 0,
    }),
  });
  if (!r.ok) throw new Error(`eval model ${r.status}`);
  const j: any = await r.json();
  const raw = String(j.choices?.[0]?.message?.content ?? "");
  const m = /\{[\s\S]*\}/.exec(raw);
  if (!m) throw new Error("eval model did not return JSON");
  const parsed = JSON.parse(m[0]);
  const score = Math.max(0, Math.min(1, Number(parsed.score ?? 0)));
  return { score, pass: score >= 0.5, notes: Array.isArray(parsed.notes) ? parsed.notes.map(String) : [] };
}

/**
 * Eval one text: model when growth.eval.endpoint is set (falling back to the
 * heuristic on any error), heuristic otherwise. Hard brand-voice violations
 * force score 0.
 */
export async function evalDraft(text: string, cfg: Config, deps: { fetchFn?: typeof fetch; brandVoiceText?: string } = {}): Promise<EvalResult> {
  const bv = cfg.growth.brandVoice;
  const violations = checkBrandVoice(text, bv);
  const ev = cfg.growth.eval;
  let base: EvalResult;
  if (ev.endpoint && ev.model) {
    try {
      base = await modelEval(text, deps.brandVoiceText ?? `Banned: ${bv.banned.join(", ") || "none"}; ${bv.minChars}-${bv.maxChars} chars; no spam.`, { endpoint: ev.endpoint, model: ev.model, fetchFn: deps.fetchFn });
    } catch {
      base = heuristicEval(text, bv.minChars, bv.maxChars);
      base.notes.push("model eval unavailable → heuristic score");
    }
  } else {
    base = heuristicEval(text, bv.minChars, bv.maxChars);
  }
  if (violations.length) return { score: 0, pass: false, notes: [...violations, ...base.notes] };
  return { ...base, pass: base.score >= ev.minScore };
}
