// Jidoka risk score v1 (docs/workstreams.md, W1). Weights are deliberately
// simple; Kaizen recalibrates them against escaped defects later.

export interface RiskInput {
  env: "dev" | "staging" | "prod";
  filesChanged: string[];
  newDependencies: number;
  externalEffect: boolean;
  /** 0..1, share of the diff covered by tests. Unknown → 0.5. */
  testCoverageOfDiff?: number;
  crossFamilyDisagreement?: boolean;
  /** Medium findings, plus serious ones a human already waved through at G-sec. */
  securityFindings?: number;
  /** Files changed outside the task's --scope. */
  outsideScope?: number;
}

export const SENSITIVE = [
  /(^|\/)auth/i, /payment/i, /(^|\/)infra\//i, /migrations?\//i, /secret/i,
  /\.github\/workflows\//, /(^|\/)Dockerfile$/, /\.env/, /(^|\/)terraform\//, /\.tf$/,
];

export function riskScore(i: RiskInput): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  const env = i.env === "prod" ? 1 : i.env === "staging" ? 0.4 : 0;
  if (env) { score += 25 * env; reasons.push(`targets ${i.env}`); }
  const sensitive = i.filesChanged.filter((f) => SENSITIVE.some((re) => re.test(f)));
  if (sensitive.length) { score += 20; reasons.push(`touches sensitive paths: ${sensitive.slice(0, 3).join(", ")}`); }
  const size = Math.min(1, i.filesChanged.length / 30);
  if (size > 0) { score += 15 * size; if (i.filesChanged.length >= 10) reasons.push(`${i.filesChanged.length} files changed`); }
  if (i.externalEffect) { score += 15; reasons.push("has an external effect"); }
  if (i.newDependencies > 0) { score += 10; reasons.push(`${i.newDependencies} new dependenc${i.newDependencies === 1 ? "y" : "ies"}`); }
  const cov = i.testCoverageOfDiff ?? 0.5;
  score += 10 * (1 - cov);
  if (cov < 0.5) reasons.push("diff is poorly covered by tests");
  if (i.securityFindings) { score += Math.min(15, 5 * i.securityFindings); reasons.push(`${i.securityFindings} security finding${i.securityFindings === 1 ? "" : "s"}`); }
  if (i.outsideScope) { score += 10; reasons.push(`${i.outsideScope} file${i.outsideScope === 1 ? "" : "s"} changed outside the task's scope`); }
  if (i.crossFamilyDisagreement) { score += 5; reasons.push("reviewers from different model families disagree"); }
  return { score: Math.round(score), reasons };
}
