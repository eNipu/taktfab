// The security reviewer (W7 7.1): scanners run on what this change adds, not
// on the whole repository, and their findings are normalised to one shape.
//   gitleaks      secrets in the run's own commits (base..HEAD), always redacted
//   semgrep       SAST on the changed files
//   osv-scanner   known vulnerabilities, only for lockfiles the change touched,
//                 and only those that the base did not already have
//   trivy         IaC misconfiguration in the changed files
// Findings at or above `security.block_at` open the G-sec gate. The reviewer
// can block; it never merges on its own.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { git, sh } from "./proc";

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];
export const rank = (s: Severity) => SEVERITIES.length - SEVERITIES.indexOf(s);

export interface SecFinding {
  scanner: string;
  rule: string;
  severity: Severity;
  title: string;
  file?: string;
  line?: number;
  /** CVE or GHSA id, for vulnerabilities. */
  vuln?: string;
  package?: string;
  /** Stable identity, used to tell new findings from ones the base already had. */
  key: string;
}

export interface ScanContext {
  dir: string;
  base: string;
  /** Files the change adds or modifies (deleted files excluded). */
  files: string[];
  timeoutMs?: number;
  semgrepConfig: string;
}

export interface ScanOutput { findings: SecFinding[]; note?: string }

export interface Scanner {
  id: string;
  available(): Promise<boolean>;
  scan(ctx: ScanContext): Promise<ScanOutput>;
}

const has = async (bin: string) => (await sh(["sh", "-c", `command -v ${bin}`])).code === 0;

function parseJson(out: string, tool: string): any {
  try { return JSON.parse(out); } catch { throw new Error(`${tool} printed something that is not JSON: ${out.slice(0, 200)}`); }
}

export function cvssToSeverity(score: number): Severity {
  if (!(score > 0)) return "medium"; // unknown: neither ignore it nor block on it
  return score >= 9 ? "critical" : score >= 7 ? "high" : score >= 4 ? "medium" : "low";
}

const word = (s: string | undefined): Severity | undefined => {
  const w = (s ?? "").toLowerCase();
  if (w === "critical") return "critical";
  if (w === "high" || w === "error") return "high";
  if (w === "medium" || w === "moderate" || w === "warning") return "medium";
  if (w === "low") return "low";
  if (w === "info" || w === "informational" || w === "unknown") return "info";
  return undefined;
};

// ---------- parsers (exported for tests) ----------

export function parseGitleaks(j: any): SecFinding[] {
  // Secret and Match are dropped even though we pass --redact: the ledger is append-only.
  return (Array.isArray(j) ? j : []).map((f: any) => ({
    scanner: "gitleaks", rule: f.RuleID, severity: "critical" as Severity,
    title: `possible secret (${f.RuleID}) committed`, file: f.File, line: f.StartLine,
    key: `gitleaks:${f.RuleID}:${f.File}:${f.StartLine}`,
  }));
}

export function parseSemgrep(j: any): SecFinding[] {
  return (j?.results ?? []).map((r: any) => ({
    scanner: "semgrep", rule: r.check_id, severity: word(r.extra?.severity) ?? "medium",
    title: String(r.extra?.message ?? r.check_id).split("\n")[0]!.slice(0, 200), file: r.path, line: r.start?.line,
    key: `semgrep:${r.check_id}:${r.path}:${r.start?.line}`,
  }));
}

export function parseOsv(j: any): SecFinding[] {
  const out: SecFinding[] = [];
  for (const res of j?.results ?? []) {
    const file = res.source?.path ? basename(res.source.path) : undefined;
    for (const p of res.packages ?? []) {
      const pkg = `${p.package?.ecosystem}/${p.package?.name}`;
      const summaries = new Map<string, string>((p.vulnerabilities ?? []).map((v: any) => [v.id, v.summary ?? ""]));
      for (const g of p.groups ?? []) {
        const id = g.ids?.[0] ?? "unknown";
        const cve = (g.aliases ?? []).find((a: string) => a.startsWith("CVE-")) ?? id;
        out.push({
          scanner: "osv-scanner", rule: id, severity: cvssToSeverity(Number(g.max_severity)),
          title: `${p.package?.name}@${p.package?.version}: ${summaries.get(id) || cve}`.slice(0, 200),
          file, vuln: cve, package: `${pkg}@${p.package?.version}`, key: `osv:${pkg}:${id}`,
        });
      }
    }
  }
  return out;
}

export function parseTrivy(j: any): SecFinding[] {
  const out: SecFinding[] = [];
  for (const r of j?.Results ?? []) {
    for (const m of r.Misconfigurations ?? []) {
      if (m.Status && m.Status !== "FAIL") continue;
      out.push({
        scanner: "trivy", rule: m.AVDID ?? m.ID, severity: word(m.Severity) ?? "medium",
        title: String(m.Title ?? m.Message ?? m.ID).slice(0, 200), file: r.Target, line: m.CauseMetadata?.StartLine,
        key: `trivy:${m.AVDID ?? m.ID}:${r.Target}`,
      });
    }
    for (const v of r.Vulnerabilities ?? []) {
      out.push({
        scanner: "trivy", rule: v.VulnerabilityID, severity: word(v.Severity) ?? "medium",
        title: `${v.PkgName}@${v.InstalledVersion}: ${v.Title ?? v.VulnerabilityID}`.slice(0, 200), file: r.Target,
        vuln: v.VulnerabilityID, package: `${v.PkgName}@${v.InstalledVersion}`, key: `trivy:${v.VulnerabilityID}:${v.PkgName}`,
      });
    }
  }
  return out;
}

// ---------- scanners ----------

const LOCKFILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock|Cargo\.lock|go\.mod|poetry\.lock|Pipfile\.lock|uv\.lock|requirements[^/]*\.txt|Gemfile\.lock|composer\.lock|pubspec\.lock|mix\.lock|gradle\.lockfile|pom\.xml)$/;
const IAC = /(^|\/)(Dockerfile[^/]*|[^/]*\.tf|[^/]*\.ya?ml|[^/]*\.json)$/;

class Gitleaks implements Scanner {
  id = "gitleaks";
  available() { return has("gitleaks"); }
  async scan(c: ScanContext): Promise<ScanOutput> {
    const r = await sh(["gitleaks", "git", `--log-opts=${c.base}..HEAD`, "--report-format", "json", "--report-path", "-",
      "--no-banner", "--redact", "--exit-code", "0", "."], { cwd: c.dir, timeoutMs: c.timeoutMs });
    if (r.code !== 0) throw new Error(`gitleaks exited ${r.code}: ${r.stderr.trim().slice(-300)}`);
    return { findings: parseGitleaks(parseJson(r.stdout || "[]", "gitleaks")) };
  }
}

class Semgrep implements Scanner {
  id = "semgrep";
  available() { return has("semgrep"); }
  async scan(c: ScanContext): Promise<ScanOutput> {
    if (!c.files.length) return { findings: [], note: "no changed files" };
    const r = await sh(["semgrep", "scan", "--config", c.semgrepConfig, "--json", "--metrics", "off", "--quiet", ...c.files],
      { cwd: c.dir, timeoutMs: c.timeoutMs });
    if (r.code !== 0 && r.code !== 1) throw new Error(`semgrep exited ${r.code}: ${r.stderr.trim().slice(-300)}`);
    return { findings: parseSemgrep(parseJson(r.stdout, "semgrep")) };
  }
}

class OsvScanner implements Scanner {
  id = "osv-scanner";
  available() { return has("osv-scanner"); }
  async scan(c: ScanContext): Promise<ScanOutput> {
    const locks = c.files.filter((f) => LOCKFILES.test(f));
    if (!locks.length) return { findings: [], note: "no lockfile changed" };
    const run = async (path: string) => {
      const r = await sh(["osv-scanner", "scan", "source", "--format", "json", "-L", path], { cwd: c.dir, timeoutMs: c.timeoutMs });
      // 0 = clean, 1 = vulnerabilities found, 128 = no packages found
      if (r.code === 128) return [];
      if (r.code !== 0 && r.code !== 1) throw new Error(`osv-scanner exited ${r.code}: ${r.stderr.trim().slice(-300)}`);
      return parseOsv(parseJson(r.stdout, "osv-scanner"));
    };
    const head: SecFinding[] = [];
    const before = new Set<string>();
    const tmp = mkdtempSync(join(tmpdir(), "tf-osv-"));
    try {
      for (const [i, lock] of locks.entries()) {
        head.push(...(await run(join(c.dir, lock))).map((f) => ({ ...f, file: lock })));
        const old = await git(["show", `${c.base}:${lock}`], c.dir);
        if (old.code !== 0) continue; // new lockfile: everything in it is new
        const dir = join(tmp, String(i));
        mkdirSync(dir);
        writeFileSync(join(dir, basename(lock)), old.stdout);
        for (const f of await run(join(dir, basename(lock)))) before.add(f.key);
      }
    } finally { rmSync(tmp, { recursive: true, force: true }); }
    const fresh = head.filter((f) => !before.has(f.key));
    const kept = head.length - fresh.length;
    return { findings: fresh, note: kept ? `${kept} known vulnerabilit${kept === 1 ? "y was" : "ies were"} already in the base` : undefined };
  }
}

class Trivy implements Scanner {
  id = "trivy";
  available() { return has("trivy"); }
  async scan(c: ScanContext): Promise<ScanOutput> {
    const iac = c.files.filter((f) => IAC.test(f));
    if (!iac.length) return { findings: [], note: "no infrastructure files changed" };
    const r = await sh(["trivy", "fs", "--scanners", "misconfig", "--format", "json", "--quiet", "."], { cwd: c.dir, timeoutMs: c.timeoutMs });
    if (r.code !== 0) throw new Error(`trivy exited ${r.code}: ${r.stderr.trim().slice(-300)}`);
    const changed = new Set(iac);
    return { findings: parseTrivy(parseJson(r.stdout, "trivy")).filter((f) => f.file && changed.has(f.file)) };
  }
}

export const SCANNERS = ["gitleaks", "semgrep", "osv-scanner", "trivy"] as const;

export function makeScanner(id: string): Scanner {
  switch (id) {
    case "gitleaks": return new Gitleaks();
    case "semgrep": return new Semgrep();
    case "osv-scanner": return new OsvScanner();
    case "trivy": return new Trivy();
  }
  throw new Error(`unknown scanner "${id}" (supported: ${SCANNERS.join(", ")})`);
}

/** Files the change adds or modifies, relative to the repo root. */
export async function changedFiles(dir: string, base: string): Promise<string[]> {
  const r = await git(["diff", "--name-only", "--diff-filter=d", `${base}...HEAD`], dir);
  return r.code === 0 ? r.stdout.split("\n").filter(Boolean).filter((f) => existsSync(join(dir, f))) : [];
}

export function countBySeverity(fs: SecFinding[]): Partial<Record<Severity, number>> {
  const c: Partial<Record<Severity, number>> = {};
  for (const f of fs) c[f.severity] = (c[f.severity] ?? 0) + 1;
  return c;
}

export function describe(f: SecFinding): string {
  return `${f.severity} · ${f.scanner} · ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}`;
}
