// Central Complexity Dispatcher (Heijunka):
// Scores every task 0..100 from deterministic signals (+ optional historical fitness
// and optional cheap LLM complexity bump), assigns Complexity Tier 0/1/2, selects
// cross-family models (cheap for easy tasks, Sonnet/Codex for standard, Opus/Pro for
// complex/security tasks), and provides an upward escalation cascade on retry.
import type { FitnessRow } from "./fitness";
import { familyOf, parseArm } from "./harness";

export type ComplexityTier = 0 | 1 | 2;
export type TierLabel = "easy" | "standard" | "complex";

export interface TierSpec {
  planner?: string;
  tester: string;
  builder: string;
  verifier: string;
  /** Cross-family fallback tester if tester and builder share a family. */
  fallbackTester?: string;
  /** Ranked multi-vendor builder candidates for this tier (tried in order when available and within quota). */
  candidates?: string[];
  /** Ranked cross-family reviewer/tester candidates for this tier. */
  reviewerCandidates?: string[];
}

export interface DispatchTiers {
  0: TierSpec;
  1: TierSpec;
  2: TierSpec;
}

/**
 * Default cost-optimized tier routing:
 *   Tier 0 (easy, 0-25):     cheap local/flash/haiku builder, mid tester/verifier
 *   Tier 1 (standard, 26-59): Sonnet builder, cross-family Codex tester, Opus/Pro verifier
 *   Tier 2 (complex, 60-100): Opus planner & builder, cross-family Codex tester, frontier verifier
 */
export const DEFAULT_TIERS: DispatchTiers = {
  0: {
    tester: "opencode:ollama/qwen3-coder",
    builder: "claude-code@haiku",
    verifier: "claude-code@sonnet",
    fallbackTester: "codex@gpt-5-mini",
  },
  1: {
    planner: "claude-code@sonnet",
    tester: "codex-acp",
    builder: "claude-code@sonnet",
    verifier: "claude-code@opus",
    fallbackTester: "gemini-cli",
  },
  2: {
    planner: "claude-code@opus",
    tester: "codex-acp",
    builder: "claude-code@opus",
    verifier: "codex-acp@gpt-5.4",
    fallbackTester: "gemini-cli",
  },
};

export type PartialDispatchTiers = Partial<Record<ComplexityTier, Partial<TierSpec>>>;

export interface DispatchInput {
  goal: string;
  scope?: string[];
  testCmd?: string;
  testDir?: string;
  env?: "dev" | "staging" | "prod";
  /** Optional explicit override from the task/backlog item (0 | 1 | 2). */
  forceTier?: ComplexityTier;
  /** Optional historical Fitness Ledger rows for past failure-rate boosting. */
  history?: FitnessRow[];
  /** Custom tier routing table (merged over DEFAULT_TIERS). */
  tiers?: PartialDispatchTiers;
  /** Optional commercial mode: prefixes subscription vendor models with `api:` when needed. */
  commercial?: boolean;
}

export interface ComplexityAssessment {
  score: number;
  tier: ComplexityTier;
  label: TierLabel;
  bucket: string;
  reasons: string[];
  signals: {
    blastRadius: number;
    sensitiveDomain: number;
    ambiguity: number;
    verifiability: number;
    historicalRisk: number;
  };
}

export interface DispatchDecision {
  assessment: ComplexityAssessment;
  planner?: string;
  tester: string;
  builder: string;
  verifier: string;
  /** Ordered builder escalation chain starting at the chosen tier up to Tier 2. */
  escalationChain: Array<{
    tier: ComplexityTier;
    label: TierLabel;
    builder: string;
    tester: string;
    verifier: string;
    builderCandidates: string[];
    reviewerCandidates: string[];
  }>;
  /** Max recommended files the planner/builder should touch before forcing a split. */
  maxTargetFiles: number;
}

const SENSITIVE_RE = /\b(auth|oauth|oidc|saml|scim|jwt|rbac|crypto|encrypt\w*|decrypt\w*|tls|ssl|cert\w*|security|vulnerab\w*|cve|injection|xss|csrf|sandbox|airgap|firewall|egress|payment\w*|billing|stripe|invoice|migration\w*|schema|sql|prod(?:uction)?|secret\w*|token\w*|kernel|permission\w*)\b/i;
const COMPLEX_TECH_RE = /\b(architect\w*|refactor\w*|migrat\w*|rewrite|redesign|protocol|wire[- ]?protocol|concurren\w*|parallel|race|deadlock|distributed|consensus|swarm|compiler|parser|state[- ]?machine|graph|orchestrat\w*|multi-?tenant|replication|streaming|backpressure)\b/i;
const ANALYSIS_RE = /\b(analy[sz]\w*|audit|investigat\w*|root[- ]?cause|diagnos\w*|optimi[sz]\w*|benchmark|threat[- ]?model|trade-?off|design)\b/i;
const TRIVIAL_RE = /\b(typo|typos|spelling|rename|comment\w*|docstring|readme|changelog|prettier|whitespace|bump version|badge|text tweak|doc(?:s|umentation)?)\b/i;
const SENSITIVE_PATH_RE = /(^|\/)(auth|security|crypto|saml|oidc|scim|payments?|billing|migrations?|infra|terraform|k8s|docker|airgap|guards?|policypack|ledger|pg|queue)/i;

const TIER_LABEL: Record<ComplexityTier, TierLabel> = { 0: "easy", 1: "standard", 2: "complex" };
const MAX_FILES_BY_TIER: Record<ComplexityTier, number> = { 0: 2, 1: 5, 2: 12 };

const SUB_HARNESSES = new Set(["claude-code", "claude-acp", "codex", "codex-acp", "gemini-cli", "agy-acp"]);

/** Convert a vendor CLI arm to `api:` prefix when commercial mode is active. */
function adaptCommercial(arm: string | undefined, commercial: boolean): string | undefined {
  if (!arm || !commercial) return arm;
  const { harness, model } = parseArm(arm);
  if (!SUB_HARNESSES.has(harness)) return arm;
  if (model?.startsWith("api:")) return arm;
  return model ? `${harness}@api:${model}` : `${harness}@api:`;
}

const BUCKET_TYPES: Array<[string, RegExp]> = [
  ["security", /\b(cve|vuln\w*|security|xss|csrf|injection|sanitiz\w*)\b/i],
  ["bugfix", /\b(fix\w*|bug\w*|broken|crash\w*|regress\w*|wrong|incorrect)\b/i],
  ["test", /\b(tests?|coverage|spec)\b/i],
  ["refactor", /\b(refactor\w*|rename\w*|clean ?up|simplif\w*|extract\w*)\b/i],
  ["docs", /\b(docs?|documentation|readme|comments?)\b/i],
];
const BUCKET_LANGS: Record<string, string> = {
  ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", go: "go", rs: "rust", java: "java", kt: "kotlin", swift: "swift", rb: "ruby", php: "php",
  cs: "csharp", c: "c", h: "c", cpp: "cpp", sh: "shell", sql: "sql", tf: "terraform",
};

/** Synchronous task bucket matching fitness.ts (`type/lang/size`). */
function bucketOf(goal: string, scope: string[]): string {
  const type = BUCKET_TYPES.find(([, re]) => re.test(goal))?.[0] ?? "feature";
  const counts = new Map<string, number>();
  for (const p of scope) {
    const ext = p.split(".").pop()?.toLowerCase() ?? "";
    const l = BUCKET_LANGS[ext];
    if (l) counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  const lang = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "other";
  const size = scope.length <= 10 ? "s" : scope.length <= 100 ? "m" : "l";
  return `${type}/${lang}/${size}`;
}

/** Score a task 0..100 deterministically and classify into Tier 0 (easy), 1 (standard), or 2 (complex). */
export function assessComplexity(input: DispatchInput): ComplexityAssessment {
  const goal = input.goal.trim();
  const scope = (input.scope ?? []).filter(Boolean);
  const reasons: string[] = [];

  // 1. Blast radius (0..35)
  let blastRadius = 0;
  if (scope.length >= 5) {
    blastRadius = 35;
    reasons.push(`wide scope (${scope.length} paths)`);
  } else if (scope.length >= 2) {
    blastRadius = 26;
    reasons.push(`multi-file scope (${scope.length} paths)`);
  }
  if (COMPLEX_TECH_RE.test(goal)) {
    blastRadius = Math.min(35, blastRadius + 20);
    reasons.push("complex architectural/systems keywords");
  }
  if (goal.length > 260) {
    blastRadius = Math.min(35, blastRadius + 10);
    reasons.push("detailed multi-requirement specification");
  }

  // 2. Sensitive / high-risk domain (0..30)
  let sensitiveDomain = 0;
  if (SENSITIVE_RE.test(goal) || scope.some((p) => SENSITIVE_PATH_RE.test(p))) {
    sensitiveDomain = 30;
    reasons.push("touches security/auth/data/infra-sensitive domain");
  } else if (input.env === "prod") {
    sensitiveDomain = 25;
    reasons.push("targets production environment");
  } else if (input.env === "staging") {
    sensitiveDomain = 10;
    reasons.push("targets staging environment");
  }

  // 3. Ambiguity / deep analysis vs. trivial mechanical work (-10..25)
  let ambiguity = 0;
  if (ANALYSIS_RE.test(goal)) {
    ambiguity = 25;
    reasons.push("requires deep analysis/design reasoning");
  } else if (TRIVIAL_RE.test(goal) && sensitiveDomain === 0 && blastRadius === 0) {
    ambiguity = -10;
    reasons.push("mechanical/documentation task");
  }

  // 4. Verifiability (0..15)
  let verifiability = 0;
  if (!input.testCmd?.trim() || !input.testDir?.trim()) {
    verifiability = 15;
    reasons.push("no explicit test command/dir provided");
  }

  // 5. Historical failure risk from Fitness Ledger (0..20) — builder rows only (never double-count tester wins)
  const bucket = bucketOf(goal, scope);
  let historicalRisk = 0;
  if (input.history?.length) {
    const relevant = input.history.filter((r) => r.role === "builder" && r.bucket === bucket && r.outcome.accepted !== null);
    if (relevant.length >= 3) {
      const acceptRate = relevant.filter((r) => r.outcome.accepted === true).length / relevant.length;
      if (acceptRate < 0.6) {
        historicalRisk = 20;
        reasons.push(`low historical accept rate in bucket ${bucket} (${Math.round(acceptRate * 100)}%)`);
      } else if (acceptRate < 0.8) {
        historicalRisk = 10;
        reasons.push(`moderate failure rate in bucket ${bucket} (${Math.round(acceptRate * 100)}%)`);
      }
    }
  }

  const score = Math.max(0, Math.min(100, blastRadius + sensitiveDomain + ambiguity + verifiability + historicalRisk));
  const forced = input.forceTier === 0 || input.forceTier === 1 || input.forceTier === 2 ? input.forceTier : undefined;
  const tier: ComplexityTier =
    forced !== undefined
      ? forced
      : score >= 60
        ? 2
        : score >= 26
          ? 1
          : 0;
  if (forced !== undefined) reasons.push(`tier forced to ${forced} (${TIER_LABEL[forced]})`);
  if (!reasons.length) reasons.push("small, well-scoped task");

  return {
    score,
    tier,
    label: TIER_LABEL[tier],
    bucket,
    reasons,
    signals: { blastRadius, sensitiveDomain, ambiguity, verifiability, historicalRisk },
  };
}

function familyOfArm(arm: string): string {
  const { harness, model } = parseArm(arm);
  return familyOf(harness, model);
}

/** Ensure tester and builder come from different model families when a fallback is available. */
function resolveTierArms(spec: TierSpec, commercial: boolean): { planner?: string; tester: string; builder: string; verifier: string } {
  const builder = adaptCommercial(spec.builder, commercial)!;
  let tester = adaptCommercial(spec.tester, commercial)!;
  if (familyOfArm(tester) === familyOfArm(builder) && spec.fallbackTester) {
    const fb = adaptCommercial(spec.fallbackTester, commercial)!;
    if (familyOfArm(fb) !== familyOfArm(builder)) tester = fb;
  }
  const planner = adaptCommercial(spec.planner, commercial);
  const verifier = adaptCommercial(spec.verifier, commercial)!;
  return { planner, tester, builder, verifier };
}

/** Central decision function: classify task complexity and dispatch model tiers + escalation chain. */
export function dispatchTask(input: DispatchInput): DispatchDecision {
  const assessment = assessComplexity(input);
  const commercial = !!input.commercial;
  const tiers: DispatchTiers = {
    0: { ...DEFAULT_TIERS[0], ...(input.tiers?.[0] ?? {}) },
    1: { ...DEFAULT_TIERS[1], ...(input.tiers?.[1] ?? {}) },
    2: { ...DEFAULT_TIERS[2], ...(input.tiers?.[2] ?? {}) },
  };

  const chosen = resolveTierArms(tiers[assessment.tier], commercial);
  const escalationChain: DispatchDecision["escalationChain"] = [];
  for (let t = assessment.tier; t <= 2; t++) {
    const ct = t as ComplexityTier;
    const spec = tiers[ct];
    const arms = resolveTierArms(spec, commercial);
    const builderCandidates = [...new Set([
      arms.builder,
      ...(spec.candidates ?? []).map((a) => adaptCommercial(a, commercial)!),
    ].filter(Boolean))];
    const reviewerCandidates = [...new Set([
      arms.verifier,
      arms.tester,
      ...(spec.reviewerCandidates ?? []).map((a) => adaptCommercial(a, commercial)!),
      ...(spec.fallbackTester ? [adaptCommercial(spec.fallbackTester, commercial)!] : []),
    ].filter(Boolean))];
    escalationChain.push({
      tier: ct,
      label: TIER_LABEL[ct],
      builder: arms.builder,
      tester: arms.tester,
      verifier: arms.verifier,
      builderCandidates,
      reviewerCandidates,
    });
  }

  return {
    assessment,
    planner: chosen.planner,
    tester: chosen.tester,
    builder: chosen.builder,
    verifier: chosen.verifier,
    escalationChain,
    maxTargetFiles: MAX_FILES_BY_TIER[assessment.tier],
  };
}
