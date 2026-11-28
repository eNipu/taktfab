// The router (W3 3.6): Thompson sampling over whole agents, per role and task
// bucket, learned from Fitness Ledger rewards. Hard constraints come first:
// a candidate must be installed, and builder and tester must come from
// different model families (PY010). Among the rest the router maximises
//   quality·θ − cost·(avg $ / run budget) − latency·(avg ms / timeout)
//                 − quota·pressure − 0.02·spend_rank
// where θ ~ Beta(α, β) is the arm's sampled success rate, pressure grows as a
// subscription window runs low, and spend_rank (subscription 0, local 1, API 2)
// breaks near-ties in the spend order. Pools that are out of quota never get
// here: the Foreman drops them first.
//
// Sparse buckets borrow strength from the role as a whole: the role-level
// mean becomes a prior worth up to PRIOR_WEIGHT observations.
import type { CostSource, FitnessRow } from "./fitness";
import { SPEND_RANK } from "./quota";

export type Strategy = "bandit" | "best" | "static";

export interface Objective { quality: number; cost: number; latency: number; quota?: number }

export interface Candidate {
  arm: string;
  family: string;
  source?: CostSource;
  /** 0..1 of the pool's window left, when known. */
  remaining?: number;
}

export interface RouteInput {
  role: string;
  bucket: string;
  candidates: Candidate[];
  rows: FitnessRow[];
  strategy: Strategy;
  objective: Objective;
  perRunUsd: number;
  timeoutMs: number;
  rand?: () => number;
}

export interface ArmScore { n: number; mean: number; alpha: number; beta: number; theta: number; score: number; pressure?: number }

export interface RouteChoice { arm: string; family: string; strategy: Strategy; reason: string; scores: Record<string, ArmScore> }

const PRIOR_WEIGHT = 4;

export function route(i: RouteInput): RouteChoice {
  if (!i.candidates.length) throw new Error(`no candidates to route role "${i.role}"`);
  const rand = i.rand ?? Math.random;
  const scores: Record<string, ArmScore> = {};
  for (const c of i.candidates) {
    const all = i.rows.filter((r) => r.role === i.role && r.arm === c.arm);
    const scored = all.filter((r) => r.reward !== null);
    const inBucket = scored.filter((r) => r.bucket === i.bucket);
    const roleMean = scored.length ? sum(scored.map((r) => r.reward!)) / scored.length : 0.5;
    const k = Math.min(scored.length, PRIOR_WEIGHT);
    const s = sum(inBucket.map((r) => r.reward!));
    const alpha = 1 + k * roleMean + s;
    const beta = 1 + k * (1 - roleMean) + (inBucket.length - s);
    const mean = alpha / (alpha + beta);
    const theta = i.strategy === "bandit" ? sampleBeta(alpha, beta, rand) : mean;
    const cost = all.length ? sum(all.map((r) => r.costUsd)) / all.length : 0;
    const ms = all.length ? sum(all.map((r) => r.ms)) / all.length : 0;
    // Pressure is 0 until a quarter of the window is left, then rises to 1.
    const pressure = c.remaining === undefined ? 0 : Math.max(0, Math.min(1, (0.25 - c.remaining) / 0.25));
    const score = i.objective.quality * theta
      - i.objective.cost * (i.perRunUsd > 0 ? cost / i.perRunUsd : 0)
      - i.objective.latency * (i.timeoutMs > 0 ? ms / i.timeoutMs : 0)
      - (i.objective.quota ?? 0.3) * pressure
      - 0.02 * SPEND_RANK[c.source ?? "api"];
    scores[c.arm] = { n: inBucket.length, mean: round(mean), alpha: round(alpha), beta: round(beta), theta: round(theta), score: round(score), ...(pressure ? { pressure: round(pressure) } : {}) };
  }
  const pick = i.strategy === "static"
    ? i.candidates[0]!
    : i.candidates.reduce((best, c) => (scores[c.arm]!.score > scores[best.arm]!.score ? c : best));
  const sc = scores[pick.arm]!;
  const reason = i.strategy === "static"
    ? "static: first candidate"
    : `${i.strategy}: score ${sc.score} (mean ${sc.mean} over ${sc.n} run${sc.n === 1 ? "" : "s"} in ${i.bucket})`;
  return { arm: pick.arm, family: pick.family, strategy: i.strategy, reason, scores };
}

// ---------- sampling ----------

/** Beta(a, b) via two Gamma draws. */
export function sampleBeta(a: number, b: number, rand: () => number): number {
  const x = sampleGamma(a, rand), y = sampleGamma(b, rand);
  return x / (x + y);
}

/** Marsaglia–Tsang, valid for shape ≥ 1 (all our shapes are). */
function sampleGamma(shape: number, rand: () => number): number {
  if (shape < 1) return sampleGamma(shape + 1, rand) * Math.pow(rand() || 1e-12, 1 / shape);
  const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number, v: number;
    do { x = normal(rand); v = 1 + c * x; } while (v <= 0);
    v = v * v * v;
    const u = rand() || 1e-12;
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

function normal(rand: () => number): number {
  return Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand());
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const round = (x: number) => Math.round(x * 1000) / 1000;

/** A deterministic RNG for tests and replays (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
