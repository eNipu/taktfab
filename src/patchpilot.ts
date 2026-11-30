// Patch Pilot (BLUEPRINT ⑪, §7): the CVE fast lane. A critical vulnerability in a
// dependency cannot wait for a person to wake up, so a run started by Patch Pilot
// does not stop at the G2 gate: it acts, then tells you immediately
// (patchpilot.acted in the ledger), and you can undo with one tap — the merge is a
// normal commit on the base branch, and `git revert` undoes it. Only findings with
// a CVE/GHSA id and a package qualify, at or above `patch_pilot.min_severity`
// (critical by default); everything else still goes through the gates.
import type { SecFinding, Severity } from "./security";
import { rank } from "./security";

export interface PatchTask {
  vuln: string;
  package: string;
  severity: Severity;
  finding: SecFinding;
  goal: string;
  /** Lockfiles and manifests the bump may touch. */
  scope: string[];
}

const LOCKFILES = ["package.json", "package-lock.json", "bun.lockb", "bun.lock", "yarn.lock", "pnpm-lock.yaml", "requirements.txt", "pyproject.toml", "uv.lock", "go.mod", "go.sum", "Cargo.toml", "Cargo.lock", "Gemfile.lock", "composer.lock", "pom.xml", "build.gradle"];

/** Which findings become Patch Pilot tasks. */
export function patchTasks(findings: SecFinding[], minSeverity: Severity = "critical"): PatchTask[] {
  const out: PatchTask[] = [];
  const seen = new Set<string>();
  for (const f of findings) {
    if (!f.vuln || !f.package || rank(f.severity) < rank(minSeverity)) continue;
    const key = `${f.vuln}:${f.package}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      vuln: f.vuln, package: f.package, severity: f.severity, finding: f,
      goal: `Bump ${f.package} to a version that fixes ${f.vuln} (${f.severity}) and keep the tests green`,
      scope: LOCKFILES,
    });
  }
  return out.sort((a, b) => rank(b.severity) - rank(a.severity));
}

/** The findings of the latest scan of a run (or of every run, when no run is given). */
export function latestFindings(ledger: { eventsOfType(types: string[], sinceTs?: string): Array<{ run: string; data: any }> }, run?: string): SecFinding[] {
  const byRun = new Map<string, SecFinding[]>();
  for (const e of ledger.eventsOfType(["scan.result"])) {
    if (run && e.run !== run) continue;
    byRun.set(e.run, (e.data.findings ?? []) as SecFinding[]); // ordered by seq: the last scan of each run wins
  }
  return [...byRun.values()].flat();
}
