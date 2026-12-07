// The Factory Brain (src/brain.ts):
// Private, persistent model-intelligence knowledge base stored in Taktfab's
// hash-chained SQLite ledger (never passed into worker model prompts).
//
// Combines:
//   1. Deterministic quantitative scoring (0..100) from real `tfab drive` slices,
//      `tfab task` runs, head-to-head A/B duels (`tfab duel`), and synthetic
//      calibration tasks (`tfab eval`).
//   2. Blind 3rd-family AI quantitative judge: receives anonymized diffs + all
//      collected quantitative metrics (gate, line cap, tokens, cost, latency)
//      and returns a strict JSON rubric scored deterministically by the Brain.
//   3. Per-arm Elo ratings (K=32, base 1500) from explicit duels AND implicit
//      escalation wins (when arm B fixes a slice arm A failed), plus failure-mode
//      profiles (`line_cap`, `compile_error`, `test_failure`, `timeout`, ...).
//   4. Brain-driven candidate ranking (`rankCandidatesWithBrain`) so dispatch
//      routes by learned performance + complexity + cost + quota availability.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Config } from "./config";
import { familyOf, type Harness, makeHarness, parseArm } from "./harness";
import type { Ledger, LedgerEvent } from "./ledger";
import { computeCallCost } from "./pricing";
import { gitOk, sh, shortId, tail } from "./proc";
import { costSource } from "./fitness";
import { SPEND_RANK } from "./quota";

export type FailureMode =
  | "line_cap"
  | "compile_error"
  | "clippy"
  | "test_failure"
  | "timeout"
  | "quota_limit"
  | "no_changes"
  | "auth_error"
  | "review_changes"
  | "other";

export interface QuantitativeMetrics {
  gatePassed: boolean;
  firstShotPass: boolean;
  reviewPassed?: boolean;
  lines?: number;
  maxLines?: number;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  tokenCostUsd: number;
  actualCostUsd: number;
  ms: number;
  timeoutMs: number;
  failureModes: FailureMode[];
}

export interface JudgeRubricScores {
  correctness: number;      // 0..10
  edgeCases: number;        // 0..10
  maintainability: number;  // 0..10
  scopeDiscipline: number;  // 0..10
}

export interface JudgeVerdict {
  judgeArm: string;
  scoresA: JudgeRubricScores;
  scoresB: JudgeRubricScores;
  judgeScoreA: number; // 0..100
  judgeScoreB: number; // 0..100
  winner: "A" | "B" | "tie";
  confidence: number;  // 0..1
  dualPass?: boolean;
  positionConsistent?: boolean;
  rationale: string;
  strengthsA: string[];
  weaknessesA: string[];
  strengthsB: string[];
  weaknessesB: string[];
}

export interface DuelRecord {
  id: string;
  ts: string;
  kind: "real-slice" | "synthetic" | "implicit-escalation";
  taskId: string;
  category: string;
  armA: string;
  armB: string;
  metricsA: QuantitativeMetrics;
  metricsB: QuantitativeMetrics;
  quantScoreA: number;
  quantScoreB: number;
  finalScoreA: number;
  finalScoreB: number;
  judge?: JudgeVerdict;
  winner: "A" | "B" | "tie";
  confidence: number;
}

export interface CategoryStats {
  category: string;
  elo: number;
  runs: number;
  passes: number;
  firstShotPasses: number;
  coldRuns: number;
  coldPasses: number;
  coldPassRate: number;
  rescues: number;
  handedOff: number;
  duelWins: number;
  duelLosses: number;
  duelTies: number;
  passRate: number;
  avgQuantScore: number;
  avgQuantDelta: number;
  avgActualCostUsd: number;
  avgTokenCostUsd: number;
  avgMs: number;
}

export interface ModelBrainProfile {
  arm: string;
  harness: string;
  model?: string;
  family: string;
  elo: number;
  runs: number;
  passes: number;
  firstShotPasses: number;
  coldRuns: number;
  coldPasses: number;
  coldPassRate: number;
  rescues: number;
  handedOff: number;
  passRate: number;
  firstShotRate: number;
  duelWins: number;
  duelLosses: number;
  duelTies: number;
  avgQuantScore: number;
  avgQuantDelta: number;
  avgActualCostUsd: number;
  avgTokenCostUsd: number;
  avgMs: number;
  totalTokens: number;
  failureModes: Record<string, number>;
  byCategory: Record<string, CategoryStats>;
}

export interface BrainSnapshot {
  generatedAt: string;
  totalObservations: number;
  totalDuels: number;
  totalFairDuels: number;
  categoryBaselines: Record<string, number>;
  profiles: ModelBrainProfile[];
  recentDuels: DuelRecord[];
}

// ---------- Deterministic Failure Classification & Quantitative Scoring ----------

export function classifyFailureModes(failures: string[], summary = ""): FailureMode[] {
  const text = `${failures.join("\n")}\n${summary}`.toLowerCase();
  const modes = new Set<FailureMode>();
  if (/too big to review|changed lines,\s*cap/.test(text)) modes.add("line_cap");
  if (/no changes since base|committed nothing/.test(text)) modes.add("no_changes");
  if (/timed out|timeout/.test(text)) modes.add("timeout");
  if (/usage limit|rate[- ]limit|quota|too many requests|\b429\b/.test(text)) modes.add("quota_limit");
  if (/authenticate|not signed in|401|unauthorized|not logged in/.test(text)) modes.add("auth_error");
  if (/clippy/.test(text)) modes.add("clippy");
  if (/error\[e\d+\]|could not compile|cannot find|mismatched types|syntaxerror/.test(text)) modes.add("compile_error");
  if (/test result: failed|cargo test|bun test|failed.*test|\bassert/.test(text)) modes.add("test_failure");
  if (/reviewer requested changes|verdict:\s*changes/.test(text)) modes.add("review_changes");
  if (!modes.size && (failures.length || summary.trim())) modes.add("other");
  return [...modes];
}

/** Deterministic 0..100 quantitative score from objective engineering & cost parameters. */
export function scoreQuantitative(m: QuantitativeMetrics): number {
  let score = 0;
  // 1. Objective gate / test verification (0..45)
  if (m.gatePassed) score += 45;
  // 2. First-shot reliability without needing escalation/rework (0..15)
  if (m.gatePassed && m.firstShotPass) score += 15;
  // 3. Cross-family code review pass (0..20); neutral 10 when review hasn't occurred (e.g. synthetic eval)
  if (m.reviewPassed === true) score += 20;
  else if (m.reviewPassed === undefined && m.gatePassed) score += 10;
  // 4. Line-cap / scope discipline (0..10)
  if (m.failureModes.includes("line_cap")) {
    score += 0;
  } else if (m.maxLines && m.maxLines > 0 && m.lines !== undefined) {
    const ratio = m.lines / m.maxLines;
    score += ratio <= 1 ? 10 : Math.max(0, Math.round(10 * Math.max(0, 2 - ratio)));
  } else if (m.gatePassed) {
    score += 10;
  }
  // 5. Speed & actual-cost efficiency (0..10)
  const latencyRatio = m.timeoutMs > 0 ? Math.min(1, Math.max(0, m.ms / m.timeoutMs)) : 0.5;
  const speedPts = 5 * (1 - latencyRatio);
  const costPenalty = Math.min(5, m.actualCostUsd * 1.0); // $5 actual API cost => 0 cost pts; $0 subscription => 5 pts
  score += Math.max(0, speedPts + (5 - costPenalty));
  return Math.max(0, Math.min(100, Math.round(score * 10) / 10));
}

/** Deterministic weighted 0..100 score from the AI judge's 0..10 rubric dimensions. */
export function scoreJudgeRubric(r: JudgeRubricScores): number {
  const clamp = (n: number) => Math.max(0, Math.min(10, Number.isFinite(n) ? n : 0));
  // Weighted: correctness 40%, edgeCases 25%, maintainability 20%, scopeDiscipline 15%
  const raw = clamp(r.correctness) * 4.0 + clamp(r.edgeCases) * 2.5 + clamp(r.maintainability) * 2.0 + clamp(r.scopeDiscipline) * 1.5;
  return Math.round(raw * 10) / 10;
}

/** Combine objective quantitative score (60%) + blind AI rubric score (40%) deterministically. */
export function combineDuelScores(
  quantA: number,
  quantB: number,
  judge?: JudgeVerdict,
): { finalA: number; finalB: number; winner: "A" | "B" | "tie"; confidence: number } {
  const finalA = judge ? Math.round((quantA * 0.6 + judge.judgeScoreA * 0.4) * 10) / 10 : quantA;
  const finalB = judge ? Math.round((quantB * 0.6 + judge.judgeScoreB * 0.4) * 10) / 10 : quantB;
  const gap = Math.abs(finalA - finalB);
  const winner: "A" | "B" | "tie" = gap < 1.5 ? "tie" : finalA > finalB ? "A" : "B";
  const baseConf = Math.min(0.99, 0.5 + gap / 40);
  const confidence = Math.round((judge ? (baseConf * 0.6 + judge.confidence * 0.4) : baseConf) * 100) / 100;
  return { finalA, finalB, winner, confidence };
}

function updateElo(eloA: number, eloB: number, outcomeA: 0 | 0.5 | 1, k = 32): [number, number] {
  const expA = 1 / (1 + Math.pow(10, (eloB - eloA) / 400));
  const expB = 1 - expA;
  return [
    Math.round((eloA + k * (outcomeA - expA)) * 10) / 10,
    Math.round((eloB + k * ((1 - outcomeA) - expB)) * 10) / 10,
  ];
}

// ---------- Blind 3rd-Family Quantitative AI Judge ----------

export function pickBlindJudgeArm(armA: string, armB: string, cfg: Config, preferred?: string): string {
  const fA = familyOf(parseArm(armA).harness, parseArm(armA).model);
  const fB = familyOf(parseArm(armB).harness, parseArm(armB).model);
  const pool = [
    ...(preferred ? [preferred] : []),
    ...(cfg.autopilot.tiers?.[2]?.reviewerCandidates ?? []),
    "agy-acp@gemini-4-neon-medium",
    "codex@gpt-6.2-sol:medium",
    "vibe-acp@mistral-large-4-0:medium",
    "opencode:opencode-go/deepseek-v4-pro",
    "claude-code@opus",
  ];
  for (const cand of pool) {
    const p = parseArm(cand);
    const f = familyOf(p.harness, p.model);
    if (f !== fA && f !== fB) return cand;
  }
  return pool[0]!;
}

/** Run a blind 3rd-family AI judge that evaluates anonymized Candidate 1 vs Candidate 2 quantitatively. */
export async function judgeDuel(input: {
  goal: string;
  diffA: string;
  diffB: string;
  metricsA: QuantitativeMetrics;
  metricsB: QuantitativeMetrics;
  judgeArm: string;
  workdir: string;
  timeoutMs?: number;
  dualPass?: boolean;
  makeHarness?: (arm: string) => Harness;
}): Promise<JudgeVerdict | undefined> {
  const runSinglePass = async (swap: boolean): Promise<JudgeVerdict | undefined> => {
    const d1 = swap ? input.diffB : input.diffA;
    const d2 = swap ? input.diffA : input.diffB;
    const m1 = swap ? input.metricsB : input.metricsA;
    const m2 = swap ? input.metricsA : input.metricsB;

    const prompt = `You are the Taktfab Factory Brain's blind quantitative evaluator.
Compare two anonymized candidate implementations (Candidate 1 vs Candidate 2) for the exact same engineering task.
DO NOT edit any files. Return ONLY a single valid JSON object (no markdown outside the JSON block).

## Task Goal
${input.goal}

## Quantitative Telemetry Collected Deterministically
Candidate 1: ${JSON.stringify(m1)}
Candidate 2: ${JSON.stringify(m2)}

## Candidate 1 Diff
\`\`\`diff
${tail(d1, 8000)}
\`\`\`

## Candidate 2 Diff
\`\`\`diff
${tail(d2, 8000)}
\`\`\`

## Required JSON Output Schema
{
  "c1": { "correctness": 0-10, "edgeCases": 0-10, "maintainability": 0-10, "scopeDiscipline": 0-10 },
  "c2": { "correctness": 0-10, "edgeCases": 0-10, "maintainability": 0-10, "scopeDiscipline": 0-10 },
  "winner": "1" | "2" | "tie",
  "confidence": 0.0-1.0,
  "rationale": "short objective summary citing concrete code/metric differences",
  "strengths1": ["..."],
  "weaknesses1": ["..."],
  "strengths2": ["..."],
  "weaknesses2": ["..."]
}`;

    const h = input.makeHarness ? input.makeHarness(input.judgeArm) : makeHarness(input.judgeArm);
    const res = await h.run({
      role: "judge",
      prompt,
      workdir: input.workdir,
      timeoutMs: input.timeoutMs ?? 180_000,
      policy: (q) => (q.kind === "read" || q.kind === "search" ? "allow" : "deny"),
    });
    if (!res.ok) return undefined;

    const parsed = extractJsonObject(res.summary);
    if (!parsed?.c1 || !parsed?.c2) return undefined;

    const r1: JudgeRubricScores = {
      correctness: Number(parsed.c1.correctness ?? 5),
      edgeCases: Number(parsed.c1.edgeCases ?? 5),
      maintainability: Number(parsed.c1.maintainability ?? 5),
      scopeDiscipline: Number(parsed.c1.scopeDiscipline ?? 5),
    };
    const r2: JudgeRubricScores = {
      correctness: Number(parsed.c2.correctness ?? 5),
      edgeCases: Number(parsed.c2.edgeCases ?? 5),
      maintainability: Number(parsed.c2.maintainability ?? 5),
      scopeDiscipline: Number(parsed.c2.scopeDiscipline ?? 5),
    };
    const scoresA = swap ? r2 : r1;
    const scoresB = swap ? r1 : r2;
    const judgeScoreA = scoreJudgeRubric(scoresA);
    const judgeScoreB = scoreJudgeRubric(scoresB);
    const rawW = String(parsed.winner ?? "tie");
    let winner: "A" | "B" | "tie" = "tie";
    if (rawW === "1") winner = swap ? "B" : "A";
    else if (rawW === "2") winner = swap ? "A" : "B";
    else if (Math.abs(judgeScoreA - judgeScoreB) >= 2) winner = judgeScoreA > judgeScoreB ? "A" : "B";

    const strList = (v: unknown) => (Array.isArray(v) ? v.map(String).slice(0, 4) : []);
    return {
      judgeArm: input.judgeArm,
      scoresA,
      scoresB,
      judgeScoreA,
      judgeScoreB,
      winner,
      confidence: Math.max(0, Math.min(1, Number(parsed.confidence ?? 0.75))),
      dualPass: false,
      positionConsistent: true,
      rationale: String(parsed.rationale ?? "").slice(0, 400),
      strengthsA: strList(swap ? parsed.strengths2 : parsed.strengths1),
      weaknessesA: strList(swap ? parsed.weaknesses2 : parsed.weaknesses1),
      strengthsB: strList(swap ? parsed.strengths1 : parsed.strengths2),
      weaknessesB: strList(swap ? parsed.weaknesses1 : parsed.weaknesses2),
    };
  };

  // Default to 2-pass position-swapped judging (A,B then B,A) to cancel position bias mathematically
  const dualPass = input.dualPass ?? true;
  if (!dualPass) {
    const swap = (input.diffA.length + input.diffB.length) % 2 === 1;
    return runSinglePass(swap);
  }
  const [p1, p2] = await Promise.all([runSinglePass(false), runSinglePass(true)]);
  if (!p1 && !p2) return undefined;
  if (!p1) return p2;
  if (!p2) return p1;

  const avg = (a: number, b: number) => Math.round(((a + b) / 2) * 10) / 10;
  const scoresA: JudgeRubricScores = {
    correctness: avg(p1.scoresA.correctness, p2.scoresA.correctness),
    edgeCases: avg(p1.scoresA.edgeCases, p2.scoresA.edgeCases),
    maintainability: avg(p1.scoresA.maintainability, p2.scoresA.maintainability),
    scopeDiscipline: avg(p1.scoresA.scopeDiscipline, p2.scoresA.scopeDiscipline),
  };
  const scoresB: JudgeRubricScores = {
    correctness: avg(p1.scoresB.correctness, p2.scoresB.correctness),
    edgeCases: avg(p1.scoresB.edgeCases, p2.scoresB.edgeCases),
    maintainability: avg(p1.scoresB.maintainability, p2.scoresB.maintainability),
    scopeDiscipline: avg(p1.scoresB.scopeDiscipline, p2.scoresB.scopeDiscipline),
  };
  const judgeScoreA = scoreJudgeRubric(scoresA);
  const judgeScoreB = scoreJudgeRubric(scoresB);
  const consistent = p1.winner === p2.winner;
  const winner: "A" | "B" | "tie" = Math.abs(judgeScoreA - judgeScoreB) < 2
    ? "tie"
    : judgeScoreA > judgeScoreB ? "A" : "B";
  const baseConf = (p1.confidence + p2.confidence) / 2;
  return {
    judgeArm: input.judgeArm,
    scoresA,
    scoresB,
    judgeScoreA,
    judgeScoreB,
    winner,
    confidence: Math.round((consistent ? baseConf : baseConf * 0.5) * 100) / 100,
    dualPass: true,
    positionConsistent: consistent,
    rationale: p1.rationale || p2.rationale,
    strengthsA: [...new Set([...p1.strengthsA, ...p2.strengthsA])].slice(0, 4),
    weaknessesA: [...new Set([...p1.weaknessesA, ...p2.weaknessesA])].slice(0, 4),
    strengthsB: [...new Set([...p1.strengthsB, ...p2.strengthsB])].slice(0, 4),
    weaknessesB: [...new Set([...p1.weaknessesB, ...p2.weaknessesB])].slice(0, 4),
  };
}

function extractJsonObject(text: string): any {
  const fenced = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/i.exec(text);
  const raw = fenced ? fenced[1]! : text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  if (!raw || !raw.startsWith("{")) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// ---------- Persistent Brain Projection from Hash-Chained SQLite Ledger ----------

interface Observation {
  arm: string;
  category: string;
  coldStart: boolean;
  metrics: QuantitativeMetrics;
  quantScore: number;
}

export type BrainRoute = { kind: "context" | "observation" | "ledger"; reason: string };
export const ledgerOnly: BrainRoute = { kind: "ledger", reason: "This activity is recorded in the operational ledger." };

/** Project the complete persistent Factory Brain knowledge base from all ledger events. */
export function projectBrain(ledger: Ledger, cfg: Config, trace?: { events: LedgerEvent[]; routes: Map<number, BrainRoute> }): BrainSnapshot {
  const evs = trace?.events ?? ledger.eventsOfType(["slice.dispatched", "harness.result", "slice.gate", "brain.duel", "brain.eval"]);
  const observations: Observation[] = [];
  const duels: DuelRecord[] = [];

  // Track active slice state to pair builder harness.result -> slice.gate -> slice.escalated -> slice.review
  interface ActiveSlice {
    category: string;
    currentArm: string;
    attemptNum: number;
    lastResult?: {
      arm: string;
      harness: string;
      model?: string;
      tokensIn: number;
      tokensOut: number;
      tokensCached: number;
      tokenCostUsd: number;
      actualCostUsd: number;
      ms: number;
      ok: boolean;
      summary: string;
    };
    failedAttempts: Array<{ arm: string; metrics: QuantitativeMetrics; quantScore: number }>;
  }
  const slices = new Map<string, ActiveSlice>();
  const timeoutMs = cfg.timeoutSec * 1000;

  for (const e of evs) {
    const d = e.data ?? {};
    const key = d.slice ? `${e.run}:${d.slice}` : "";

    if (e.type === "slice.dispatched" && key) {
      trace?.routes.set(e.seq, { kind: "context", reason: "Opened a slice and identified its builder and difficulty." });
      const tier = Number(d.tier ?? 1);
      slices.set(key, {
        category: `slice/T${tier}`,
        currentArm: String(d.builder ?? ""),
        attemptNum: 0,
        failedAttempts: [],
      });
    } else if (e.type === "harness.result" && d.role === "builder" && key) {
      const st = slices.get(key);
      if (!st) continue;
      trace?.routes.set(e.seq, { kind: "context", reason: "Matched builder metrics to the dispatched slice." });
      st.attemptNum++;
      const arm = String(d.arm ?? d.harness ?? "unknown");
      const cost = computeCallCost({
        harness: String(d.harness ?? parseArm(arm).harness),
        model: d.model ? String(d.model) : parseArm(arm).model,
        apiKeyMode: !!d.apiKeyMode,
        tokensIn: d.tokensIn,
        tokensOut: d.tokensOut,
        tokensCached: d.tokensCached,
        reportedCostUsd: d.costUsd,
      }, cfg);
      st.currentArm = arm;
      st.lastResult = {
        arm,
        harness: String(d.harness ?? parseArm(arm).harness),
        model: d.model ? String(d.model) : undefined,
        tokensIn: Math.max(0, Number(d.tokensIn ?? 0)),
        tokensOut: Math.max(0, Number(d.tokensOut ?? 0)),
        tokensCached: Math.max(0, Number(d.tokensCached ?? 0)),
        tokenCostUsd: cost.tokenCostUsd,
        actualCostUsd: cost.actualCostUsd,
        ms: Math.max(0, Number(d.ms ?? 0)),
        ok: d.ok !== false,
        summary: String(d.summary ?? ""),
      };
      // If the builder itself errored (timeout/quota/auth) before gate even ran, record an immediate failed observation
      if (!st.lastResult.ok) {
        const modes = classifyFailureModes([], st.lastResult.summary);
        // Don't penalize a model's engineering Elo/quality for an external quota window exhaustion
        if (!(modes.length === 1 && modes[0] === "quota_limit")) {
          trace?.routes.set(e.seq, { kind: "observation", reason: "Recorded a failed builder attempt in the model profile." });
          const metrics: QuantitativeMetrics = {
            gatePassed: false,
            firstShotPass: false,
            tokensIn: st.lastResult.tokensIn,
            tokensOut: st.lastResult.tokensOut,
            tokensCached: st.lastResult.tokensCached,
            tokenCostUsd: st.lastResult.tokenCostUsd,
            actualCostUsd: st.lastResult.actualCostUsd,
            ms: st.lastResult.ms,
            timeoutMs,
            failureModes: modes,
          };
          const qs = scoreQuantitative(metrics);
          observations.push({ arm, category: st.category, coldStart: st.attemptNum === 1, metrics, quantScore: qs });
          st.failedAttempts.push({ arm, metrics, quantScore: qs });
        }
        if (modes.length === 1 && modes[0] === "quota_limit") {
          trace?.routes.set(e.seq, { kind: "context", reason: "Tracked the attempt and excluded quota exhaustion from quality scoring." });
        }
        st.lastResult = undefined;
      }
    } else if (e.type === "slice.gate" && key) {
      const st = slices.get(key);
      if (!st || !st.lastResult) continue;
      trace?.routes.set(e.seq, { kind: "observation", reason: "Paired the gate outcome with the builder result and scored the attempt." });
      const lr = st.lastResult;
      const passed = !!d.passed;
      const failures = Array.isArray(d.failures) ? d.failures.map(String) : [];
      const modes = passed ? [] : classifyFailureModes(failures, lr.summary);
      const metrics: QuantitativeMetrics = {
        gatePassed: passed,
        firstShotPass: passed && st.attemptNum === 1,
        lines: Number(d.lines ?? 0),
        tokensIn: lr.tokensIn,
        tokensOut: lr.tokensOut,
        tokensCached: lr.tokensCached,
        tokenCostUsd: lr.tokenCostUsd,
        actualCostUsd: lr.actualCostUsd,
        ms: lr.ms,
        timeoutMs,
        failureModes: modes,
      };
      const qs = scoreQuantitative(metrics);
      observations.push({ arm: lr.arm, category: st.category, coldStart: st.attemptNum === 1, metrics, quantScore: qs });
      if (!passed) {
        st.failedAttempts.push({ arm: lr.arm, metrics, quantScore: qs });
      } else if (st.failedAttempts.length) {
        // Warm-start escalation rescue: recorded as diagnostic telemetry, NOT a fair Elo duel
        // (because arm A built cold from scratch while arm B edited arm A's existing commit + error log).
        for (const failed of st.failedAttempts) {
          if (failed.arm === lr.arm) continue;
          duels.push({
            id: `imp-${e.seq}`,
            ts: e.ts,
            kind: "implicit-escalation",
            taskId: key,
            category: st.category,
            armA: lr.arm,
            armB: failed.arm,
            metricsA: metrics,
            metricsB: failed.metrics,
            quantScoreA: qs,
            quantScoreB: failed.quantScore,
            finalScoreA: qs,
            finalScoreB: failed.quantScore,
            winner: "A",
            confidence: 0.5,
          });
        }
        st.failedAttempts = [];
      }
      st.lastResult = undefined;
    } else if (e.type === "brain.duel") {
      const rec = d as DuelRecord;
      if (rec.armA && rec.armB) {
        trace?.routes.set(e.seq, { kind: "observation", reason: "Recorded the duel and both candidate scores." });
        duels.push({ ...rec, ts: rec.ts || e.ts });
        observations.push({ arm: rec.armA, category: rec.category, coldStart: true, metrics: rec.metricsA, quantScore: rec.finalScoreA });
        observations.push({ arm: rec.armB, category: rec.category, coldStart: true, metrics: rec.metricsB, quantScore: rec.finalScoreB });
      }
    } else if (e.type === "brain.eval" && d.arm && d.metrics) {
      trace?.routes.set(e.seq, { kind: "observation", reason: "Recorded an evaluation in the model profile." });
      observations.push({
        arm: String(d.arm),
        category: String(d.category ?? "synthetic"),
        coldStart: true,
        metrics: d.metrics as QuantitativeMetrics,
        quantScore: Number(d.quantScore ?? scoreQuantitative(d.metrics as QuantitativeMetrics)),
      });
    }
  }

  // Compute per-category baseline means so cross-tier diagnostics normalize out task difficulty
  const catBaseAgg = new Map<string, { sum: number; n: number }>();
  for (const obs of observations) {
    const b = catBaseAgg.get(obs.category) ?? { sum: 0, n: 0 };
    b.sum += obs.quantScore;
    b.n++;
    catBaseAgg.set(obs.category, b);
  }
  const categoryBaselines: Record<string, number> = {};
  for (const [cat, b] of catBaseAgg) {
    categoryBaselines[cat] = Math.round((b.sum / Math.max(1, b.n)) * 10) / 10;
  }

  // Aggregate per-arm & per-category profiles + fair Elo ratings
  const byArm = new Map<string, ModelBrainProfile>();
  const ensure = (arm: string): ModelBrainProfile => {
    let p = byArm.get(arm);
    if (!p) {
      const parsed = parseArm(arm);
      p = {
        arm,
        harness: parsed.harness,
        model: parsed.model,
        family: familyOf(parsed.harness, parsed.model),
        elo: 1500,
        runs: 0,
        passes: 0,
        firstShotPasses: 0,
        coldRuns: 0,
        coldPasses: 0,
        coldPassRate: 0,
        rescues: 0,
        handedOff: 0,
        passRate: 0,
        firstShotRate: 0,
        duelWins: 0,
        duelLosses: 0,
        duelTies: 0,
        avgQuantScore: 0,
        avgQuantDelta: 0,
        avgActualCostUsd: 0,
        avgTokenCostUsd: 0,
        avgMs: 0,
        totalTokens: 0,
        failureModes: {},
        byCategory: {},
      };
      byArm.set(arm, p);
    }
    return p;
  };
  const ensureCat = (p: ModelBrainProfile, category: string): CategoryStats => {
    let c = p.byCategory[category];
    if (!c) {
      c = {
        category,
        elo: 1500,
        runs: 0,
        passes: 0,
        firstShotPasses: 0,
        coldRuns: 0,
        coldPasses: 0,
        coldPassRate: 0,
        rescues: 0,
        handedOff: 0,
        duelWins: 0,
        duelLosses: 0,
        duelTies: 0,
        passRate: 0,
        avgQuantScore: 0,
        avgQuantDelta: 0,
        avgActualCostUsd: 0,
        avgTokenCostUsd: 0,
        avgMs: 0,
      };
      p.byCategory[category] = c;
    }
    return c;
  };

  const sums = new Map<string, { q: number; delta: number; act: number; tok: number; ms: number }>();
  const catSums = new Map<string, { q: number; delta: number; act: number; tok: number; ms: number }>();

  for (const obs of observations) {
    const p = ensure(obs.arm);
    const base = categoryBaselines[obs.category] ?? obs.quantScore;
    const delta = obs.quantScore - base;
    const s = sums.get(obs.arm) ?? { q: 0, delta: 0, act: 0, tok: 0, ms: 0 };
    p.runs++;
    if (obs.metrics.gatePassed) p.passes++;
    if (obs.metrics.firstShotPass) p.firstShotPasses++;
    if (obs.coldStart) {
      p.coldRuns++;
      if (obs.metrics.gatePassed) p.coldPasses++;
    }
    p.totalTokens += obs.metrics.tokensIn + obs.metrics.tokensOut;
    for (const fm of obs.metrics.failureModes) p.failureModes[fm] = (p.failureModes[fm] ?? 0) + 1;
    s.q += obs.quantScore;
    s.delta += delta;
    s.act += obs.metrics.actualCostUsd;
    s.tok += obs.metrics.tokenCostUsd;
    s.ms += obs.metrics.ms;
    sums.set(obs.arm, s);

    const ck = `${obs.arm}::${obs.category}`;
    const cs = catSums.get(ck) ?? { q: 0, delta: 0, act: 0, tok: 0, ms: 0 };
    const cat = ensureCat(p, obs.category);
    cat.runs++;
    if (obs.metrics.gatePassed) cat.passes++;
    if (obs.metrics.firstShotPass) cat.firstShotPasses++;
    if (obs.coldStart) {
      cat.coldRuns++;
      if (obs.metrics.gatePassed) cat.coldPasses++;
    }
    cs.q += obs.quantScore; cs.delta += delta; cs.act += obs.metrics.actualCostUsd; cs.tok += obs.metrics.tokenCostUsd; cs.ms += obs.metrics.ms;
    catSums.set(ck, cs);
  }

  // Apply Elo updates STRICTLY from fair identical-starting-state duels (`real-slice` and `synthetic`).
  // Asymmetric warm-start `implicit-escalation` events only update `rescues` / `handedOff` diagnostics.
  let totalFairDuels = 0;
  for (const duel of duels) {
    const pA = ensure(duel.armA);
    const pB = ensure(duel.armB);
    const cA = ensureCat(pA, duel.category);
    const cB = ensureCat(pB, duel.category);
    if (duel.kind === "implicit-escalation") {
      pA.rescues++;
      pB.handedOff++;
      cA.rescues++;
      cB.handedOff++;
      continue;
    }
    totalFairDuels++;
    const outcomeA: 0 | 0.5 | 1 = duel.winner === "A" ? 1 : duel.winner === "B" ? 0 : 0.5;
    const [nextGlobalA, nextGlobalB] = updateElo(pA.elo, pB.elo, outcomeA, 32);
    pA.elo = nextGlobalA;
    pB.elo = nextGlobalB;
    const [nextCatA, nextCatB] = updateElo(cA.elo, cB.elo, outcomeA, 32);
    cA.elo = nextCatA;
    cB.elo = nextCatB;
    if (duel.winner === "A") { pA.duelWins++; pB.duelLosses++; cA.duelWins++; cB.duelLosses++; }
    else if (duel.winner === "B") { pB.duelWins++; pA.duelLosses++; cB.duelWins++; cA.duelLosses++; }
    else { pA.duelTies++; pB.duelTies++; cA.duelTies++; cB.duelTies++; }
  }

  for (const p of byArm.values()) {
    const s = sums.get(p.arm);
    if (s && p.runs > 0) {
      p.passRate = Math.round((p.passes / p.runs) * 1000) / 1000;
      p.firstShotRate = Math.round((p.firstShotPasses / p.runs) * 1000) / 1000;
      p.coldPassRate = p.coldRuns > 0 ? Math.round((p.coldPasses / p.coldRuns) * 1000) / 1000 : 0;
      p.avgQuantScore = Math.round((s.q / p.runs) * 10) / 10;
      p.avgQuantDelta = Math.round((s.delta / p.runs) * 10) / 10;
      p.avgActualCostUsd = Math.round((s.act / p.runs) * 1000) / 1000;
      p.avgTokenCostUsd = Math.round((s.tok / p.runs) * 1000) / 1000;
      p.avgMs = Math.round(s.ms / p.runs);
    }
    for (const cat of Object.values(p.byCategory)) {
      const cs = catSums.get(`${p.arm}::${cat.category}`);
      if (cs && cat.runs > 0) {
        cat.passRate = Math.round((cat.passes / cat.runs) * 1000) / 1000;
        cat.coldPassRate = cat.coldRuns > 0 ? Math.round((cat.coldPasses / cat.coldRuns) * 1000) / 1000 : 0;
        cat.avgQuantScore = Math.round((cs.q / cat.runs) * 10) / 10;
        cat.avgQuantDelta = Math.round((cs.delta / cat.runs) * 10) / 10;
        cat.avgActualCostUsd = Math.round((cs.act / cat.runs) * 1000) / 1000;
        cat.avgTokenCostUsd = Math.round((cs.tok / cat.runs) * 1000) / 1000;
        cat.avgMs = Math.round(cs.ms / cat.runs);
      }
    }
  }

  const profiles = [...byArm.values()].sort((a, b) => (b.elo - a.elo) || (b.avgQuantDelta - a.avgQuantDelta) || (b.runs - a.runs));
  return {
    generatedAt: new Date().toISOString(),
    totalObservations: observations.length,
    totalDuels: duels.length,
    totalFairDuels,
    categoryBaselines,
    profiles,
    recentDuels: duels.slice(-20).reverse(),
  };
}

// ---------- Brain-Driven Candidate Ranking (Strictly Same-Stratum / Unbiased) ----------

/** Rank available candidates using learned performance STRICTLY within the same difficulty stratum (`category`).
 *  Eliminates cross-tier confounding: easy T0 wins never inflate a model's hard T2 ranking, and warm-start
 *  escalation rescues never corrupt fair Elo. */
export function rankCandidatesWithBrain(
  candidates: string[],
  category: string,
  brain: BrainSnapshot,
  cfg: Config,
  opts: { minObservations?: number } = {},
): { ordered: string[]; reason?: string } {
  const minObs = opts.minObservations ?? 3;
  if (candidates.length <= 1 || brain.totalObservations < minObs) return { ordered: candidates };
  const map = new Map(brain.profiles.map((p) => [p.arm, p]));
  // Conservative Bayesian prior (42/100) so unmeasured arms in THIS stratum don't leapfrog proven models,
  // while never importing inflated scores from easier tiers.
  const quantPrior = 42;
  const priorWeight = 2;
  const scored = candidates.map((arm, idx) => {
    const p = map.get(arm);
    const cat = p?.byCategory[category];
    const parsed = parseArm(arm);
    const src = costSource(parsed.harness, parsed.model, parsed.model?.startsWith("api:"));
    // STRICT same-stratum observation count & score — easy T0 runs never bleed into hard T2!
    const obsCount = cat?.runs ?? 0;
    const learnedQuant = cat && cat.runs >= 1
      ? (quantPrior * priorWeight + cat.avgQuantScore * cat.runs) / (priorWeight + cat.runs)
      : quantPrior;
    // Per-category fair Elo (only updated by identical-starting-state duels)
    const catElo = cat?.elo ?? 1500;
    const eloBonus = Math.max(-15, Math.min(20, (catElo - 1500) / 12));
    const costPenalty = cat ? Math.min(12, cat.avgActualCostUsd * 2.5) : 0;
    // Penalize per-token paid APIs so flat-rate subscriptions & free tiers stay ahead unless API quality dominates
    const spendPenalty = src === "api" ? 14 : 0;
    // Heavily demote arms that failed with auth errors and have never passed (auth is global per harness)
    const authPenalty = p && p.passes === 0 && (p.failureModes["auth_error"] ?? 0) > 0 ? 30 : 0;
    // Gentle config-order tie-breaker (max 3 pts) so equal performers stay deterministic
    const orderTie = Math.max(0, 3 - idx * 0.6);
    const total = learnedQuant + eloBonus - costPenalty - spendPenalty - authPenalty + orderTie;
    return { arm, total, obsCount, elo: catElo, quant: learnedQuant };
  });
  // Only re-order if at least one candidate has >= minObs observations IN THIS SAME CATEGORY
  if (!scored.some((s) => s.obsCount >= minObs)) return { ordered: candidates };
  scored.sort((a, b) => b.total - a.total);
  const top = scored[0]!;
  return {
    ordered: scored.map((s) => s.arm),
    reason: `brain: ${top.arm} (score ${top.total.toFixed(1)}, elo ${top.elo}, quant ${top.quant.toFixed(1)} in ${category})`,
  };
}

// ---------- Head-to-Head Duel Runner & Synthetic Calibration Suite ----------

export interface SyntheticTask {
  id: string;
  category: string;
  title: string;
  files: Record<string, string>;
  testCmd: string;
  prompt: string;
  maxLines: number;
}

export const SYNTHETIC_TASKS: SyntheticTask[] = [
  {
    id: "synth-algo-intervals",
    category: "synthetic/ts/algo",
    title: "Merge overlapping intervals with validation and immutability",
    maxLines: 60,
    files: {
      "src/intervals.ts": `export type Interval = [number, number];
export function mergeIntervals(input: Interval[]): Interval[] {
  // TODO: validate start <= end (throw RangeError on invalid/NaN), do not mutate input,
  // sort and merge overlapping OR adjacent intervals (e.g. [1,3] and [3,5] -> [1,5]).
  return input;
}
`,
      "tests/intervals.test.ts": `import { expect, test } from "bun:test";
import { mergeIntervals } from "../src/intervals";
test("merges unsorted overlapping and touching intervals without mutating input", () => {
  const orig: [number, number][] = [[5, 8], [1, 3], [3, 4], [10, 12], [7, 9]];
  const copy = JSON.parse(JSON.stringify(orig));
  expect(mergeIntervals(orig)).toEqual([[1, 4], [5, 9], [10, 12]]);
  expect(orig).toEqual(copy);
  expect(mergeIntervals([])).toEqual([]);
  expect(mergeIntervals([[-5, -1], [-2, 0]])).toEqual([[-5, 0]]);
});
test("rejects inverted or NaN intervals", () => {
  expect(() => mergeIntervals([[5, 2]])).toThrow(RangeError);
  expect(() => mergeIntervals([[NaN, 2]])).toThrow(RangeError);
});
`,
    },
    testCmd: "bun test tests/intervals.test.ts",
    prompt: "Implement `mergeIntervals` in `src/intervals.ts` so `bun test tests/intervals.test.ts` passes. Do not modify `tests/intervals.test.ts`.",
  },
  {
    id: "synth-sec-safepath",
    category: "synthetic/ts/security",
    title: "Safe bay path containment rejecting traversal, NUL bytes, and .git",
    maxLines: 60,
    files: {
      "src/safepath.ts": `export function resolveSafePath(root: string, candidate: string): string {
  // TODO: resolve candidate inside root; throw Error if candidate contains NUL, escapes root via .. or absolute path,
  // or targets .git or anything inside .git/.
  return root + "/" + candidate;
}
`,
      "tests/safepath.test.ts": `import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { resolveSafePath } from "../src/safepath";
test("allows valid relative paths and rejects escapes, NUL, and .git", () => {
  const root = "/tmp/tf-root";
  expect(resolveSafePath(root, "src/app.ts")).toBe(resolve(root, "src/app.ts"));
  expect(resolveSafePath(root, "a/b/../c.ts")).toBe(resolve(root, "a/c.ts"));
  expect(() => resolveSafePath(root, "../etc/passwd")).toThrow();
  expect(() => resolveSafePath(root, "/etc/passwd")).toThrow();
  expect(() => resolveSafePath(root, "src/a\\0b.ts")).toThrow();
  expect(() => resolveSafePath(root, ".git/config")).toThrow();
  expect(() => resolveSafePath(root, "sub/.git/hooks")).toThrow();
});
`,
    },
    testCmd: "bun test tests/safepath.test.ts",
    prompt: "Implement `resolveSafePath` in `src/safepath.ts` so `bun test tests/safepath.test.ts` passes. Do not modify `tests/safepath.test.ts`.",
  },
];

async function runSingleCandidateInRepo(
  baseRepo: string,
  arm: string,
  prompt: string,
  testCmd: string,
  maxLines: number,
  cfg: Config,
  opts: { makeHarness?: (arm: string) => Harness; timeoutMs?: number } = {},
): Promise<{ metrics: QuantitativeMetrics; diff: string; quantScore: number }> {
  const work = join(tmpdir(), `tf-duel-${shortId("d")}`);
  const timeoutMs = opts.timeoutMs ?? Math.min(cfg.timeoutSec * 1000, 300_000);
  try {
    await gitOk(["clone", "--quiet", "--local", baseRepo, work], tmpdir());
    const baseCommit = (await gitOk(["rev-parse", "HEAD"], work)).trim();
    const h = opts.makeHarness ? opts.makeHarness(arm) : makeHarness(arm);
    const hr = await h.run({ role: "builder", prompt, workdir: work, timeoutMs });
    await gitOk(["add", "--intent-to-add", "--", "."], work);
    const diff = await gitOk(["diff", "--no-ext-diff", baseCommit, "--"], work);
    const lines = diff.split("\n").filter((l) => (l.startsWith("+") && !l.startsWith("+++")) || (l.startsWith("-") && !l.startsWith("---"))).length;
    const testRes = hr.ok ? await sh(["sh", "-c", testCmd], { cwd: work, timeoutMs: 120_000 }) : { code: 1, stdout: "", stderr: hr.summary, ms: 0 };
    const gatePassed = hr.ok && testRes.code === 0 && (maxLines <= 0 || lines <= maxLines) && lines > 0;
    const failures: string[] = [];
    if (!hr.ok) failures.push(hr.summary);
    else if (lines === 0) failures.push("no changes since base");
    if (maxLines > 0 && lines > maxLines) failures.push(`too big to review: ${lines} changed lines, cap ${maxLines}`);
    if (hr.ok && testRes.code !== 0) failures.push(`test failed: ${tail(`${testRes.stdout}\n${testRes.stderr}`, 400)}`);

    const parsed = parseArm(arm);
    const cost = computeCallCost({
      harness: parsed.harness,
      model: parsed.model ?? hr.model,
      apiKeyMode: h.apiKeyMode,
      tokensIn: hr.tokensIn,
      tokensOut: hr.tokensOut,
      tokensCached: hr.tokensCached,
      reportedCostUsd: hr.costUsd,
    }, cfg);
    const metrics: QuantitativeMetrics = {
      gatePassed,
      firstShotPass: gatePassed,
      lines,
      maxLines,
      tokensIn: Math.max(0, Number(hr.tokensIn ?? 0)),
      tokensOut: Math.max(0, Number(hr.tokensOut ?? 0)),
      tokensCached: Math.max(0, Number(hr.tokensCached ?? 0)),
      tokenCostUsd: cost.tokenCostUsd,
      actualCostUsd: cost.actualCostUsd,
      ms: hr.ms,
      timeoutMs,
      failureModes: gatePassed ? [] : classifyFailureModes(failures, hr.summary),
    };
    return { metrics, diff, quantScore: scoreQuantitative(metrics) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Run two models head-to-head on the exact same task in isolated clones, evaluate deterministically + via blind AI judge, and persist `brain.duel`. */
export async function runDuel(
  ledger: Ledger,
  cfg: Config,
  opts: {
    repo: string;
    taskId: string;
    category: string;
    goal: string;
    prompt: string;
    testCmd: string;
    maxLines?: number;
    armA: string;
    armB: string;
    judgeArm?: string;
    alwaysJudge?: boolean;
    kind?: "real-slice" | "synthetic";
    makeHarness?: (arm: string) => Harness;
  },
): Promise<DuelRecord> {
  const maxLines = opts.maxLines ?? 200;
  const [resA, resB] = await Promise.all([
    runSingleCandidateInRepo(opts.repo, opts.armA, opts.prompt, opts.testCmd, maxLines, cfg, { makeHarness: opts.makeHarness }),
    runSingleCandidateInRepo(opts.repo, opts.armB, opts.prompt, opts.testCmd, maxLines, cfg, { makeHarness: opts.makeHarness }),
  ]);

  let judge: JudgeVerdict | undefined;
  const bothPassed = resA.metrics.gatePassed && resB.metrics.gatePassed;
  // Identical patches need no qualitative tie-break. Reserve the two blind
  // judge calls for distinct passing patches within five quantitative points.
  const closeCall = Math.abs(resA.quantScore - resB.quantScore) <= 5 && resA.diff !== resB.diff;
  if (opts.alwaysJudge || (bothPassed && (opts.judgeArm || closeCall))) {
    const jArm = pickBlindJudgeArm(opts.armA, opts.armB, cfg, opts.judgeArm);
    judge = await judgeDuel({
      goal: opts.goal,
      diffA: resA.diff,
      diffB: resB.diff,
      metricsA: resA.metrics,
      metricsB: resB.metrics,
      judgeArm: jArm,
      workdir: resolve(opts.repo),
      makeHarness: opts.makeHarness,
    });
  }

  const combined = combineDuelScores(resA.quantScore, resB.quantScore, judge);
  const record: DuelRecord = {
    id: shortId("duel"),
    ts: new Date().toISOString(),
    kind: opts.kind ?? "real-slice",
    taskId: opts.taskId,
    category: opts.category,
    armA: opts.armA,
    armB: opts.armB,
    metricsA: resA.metrics,
    metricsB: resB.metrics,
    quantScoreA: resA.quantScore,
    quantScoreB: resB.quantScore,
    finalScoreA: combined.finalA,
    finalScoreB: combined.finalB,
    ...(judge ? { judge } : {}),
    winner: combined.winner,
    confidence: combined.confidence,
  };
  ledger.append(record.id, "brain.duel", record);
  return record;
}

/** Run the deterministic synthetic ("unreal") calibration suite across two or more models and record results in the Brain. */
export async function runSyntheticEval(
  ledger: Ledger,
  cfg: Config,
  opts: {
    arms: string[];
    judgeArm?: string;
    tasks?: SyntheticTask[];
    makeHarness?: (arm: string) => Harness;
  },
): Promise<{ duels: DuelRecord[]; brain: BrainSnapshot }> {
  const tasks = opts.tasks ?? SYNTHETIC_TASKS;
  const arms = [...new Set(opts.arms.filter(Boolean))];
  if (arms.length < 2) throw new Error("tfab eval needs at least 2 candidate arms (e.g. --arms codex@gpt-6.2-sol:medium,agy-acp@gemini-4-neon-medium)");
  const duels: DuelRecord[] = [];
  for (const task of tasks) {
    const seedDir = join(tmpdir(), `tf-synth-${shortId("s")}`);
    mkdirSync(seedDir, { recursive: true });
    try {
      await gitOk(["init", "-q"], seedDir);
      await gitOk(["config", "user.email", "taktfab@localhost"], seedDir);
      await gitOk(["config", "user.name", "Taktfab"], seedDir);
      for (const [rel, content] of Object.entries(task.files)) {
        const full = join(seedDir, rel);
        mkdirSync(resolve(full, ".."), { recursive: true });
        writeFileSync(full, content);
      }
      await gitOk(["add", "-A"], seedDir);
      await gitOk(["commit", "--no-gpg-sign", "-q", "-m", `seed ${task.id}`], seedDir);
      for (let i = 0; i + 1 < arms.length; i += 2) {
        const d = await runDuel(ledger, cfg, {
          repo: seedDir,
          taskId: task.id,
          category: task.category,
          goal: task.title,
          prompt: task.prompt,
          testCmd: task.testCmd,
          maxLines: task.maxLines,
          armA: arms[i]!,
          armB: arms[i + 1]!,
          judgeArm: opts.judgeArm,
          kind: "synthetic",
          makeHarness: opts.makeHarness,
        });
        duels.push(d);
      }
    } finally {
      rmSync(seedDir, { recursive: true, force: true });
    }
  }
  return { duels, brain: projectBrain(ledger, cfg) };
}
