// Data residency (W3 3.6 hard constraint; governance §3.3). Two sources of rules:
//   routing.rules[].residency: { repos: ["internal/*"], only: [local] }
//       every run on a matching repository may use only those agents;
//   data.labels: { "customers/**": pii } with a policy per label, from
//       data.policy.<label>.only, or a reaction
//       { when: run.read, where: "labels contains pii", do: route::local_only }.
// A run whose scope can see a labelled file is tainted with that label.
// `only` lists what may run: a cost source (local, subscription, api), a quota
// pool (claude, chatgpt, gemini) or a model family (anthropic, qwen, ...).
// Several rules intersect. Enforced on routed candidates and pinned agents
// alike, before anything starts; labels are not hopes.
import { basename } from "node:path";
import type { Config } from "./config";
import { familyOf } from "./harness";
import { git } from "./proc";
import { poolOf } from "./quota";

export interface Residency {
  /** Data labels the run can see. */
  labels: string[];
  /** What may run, or null when nothing restricts it. */
  only: string[] | null;
  /** Which rules applied, for the ledger and error messages. */
  rules: string[];
}

export function labelPolicies(raw: any): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [label, p] of Object.entries<any>(raw?.data?.policy ?? {})) if (Array.isArray(p?.only)) out[label] = p.only.map(String);
  for (const r of Array.isArray(raw?.reactions) ? raw.reactions : []) {
    const m = /labels\s+contains\s+([\w-]+)/.exec(String(r?.where ?? ""));
    if (m && r?.when === "run.read" && /route::local_only/.test(String(r?.do ?? ""))) out[m[1]!] = ["local"];
  }
  return out;
}

const repoRules = (raw: any) => (Array.isArray(raw?.routing?.rules) ? raw.routing.rules : [])
  .map((r: any) => r?.residency).filter((r: any) => r && Array.isArray(r.repos) && Array.isArray(r.only))
  .map((r: any) => ({ repos: r.repos.map(String) as string[], only: r.only.map(String) as string[] }));

/** The names a repo glob is matched against: its path, its folder name, and owner/name from origin. */
async function repoNames(repo: string): Promise<string[]> {
  const names = [repo, basename(repo)];
  const o = await git(["remote", "get-url", "origin"], repo);
  const m = o.code === 0 ? /[:/]([^/:]+\/[^/]+?)(\.git)?\s*$/.exec(o.stdout.trim()) : null;
  if (m) names.push(m[1]!);
  return names;
}

export async function residencyFor(cfg: Config, repo: string, scope: string[]): Promise<Residency> {
  const rules: string[] = [];
  let only: Set<string> | null = null;
  const restrict = (allowed: string[], why: string) => {
    only = only ? new Set([...only].filter((x) => allowed.includes(x))) : new Set(allowed);
    rules.push(`${why} → only ${allowed.join(", ")}`);
  };

  const names = await repoNames(repo);
  for (const r of repoRules(cfg.raw)) {
    const hit = r.repos.find((g) => names.some((n) => new Bun.Glob(g).match(n)));
    if (hit) restrict(r.only, `repo matches "${hit}"`);
  }

  const labelGlobs = Object.entries<string>(cfg.raw?.data?.labels ?? {});
  const labels = new Set<string>();
  if (labelGlobs.length) {
    const paths = scope.filter((p) => p && p !== ".");
    const ls = await git(["ls-files", "--", ...(paths.length ? paths : ["."])], repo);
    const files = ls.code === 0 ? ls.stdout.split("\n").filter(Boolean) : [];
    for (const [g, label] of labelGlobs) {
      const glob = new Bun.Glob(g);
      if (files.some((f) => glob.match(f))) labels.add(String(label));
    }
  }
  const policies = labelPolicies(cfg.raw);
  for (const l of [...labels].sort()) if (policies[l]) restrict(policies[l]!, `the run can see "${l}" files`);
  return { labels: [...labels].sort(), only: only ? [...only as Set<string>].sort() : null, rules };
}

/** May this agent run under these rules? */
export function allows(r: Residency, harness: string, model?: string, apiKeyMode = false): boolean {
  if (!r.only) return true;
  const { pool, source } = poolOf(harness, model, apiKeyMode);
  return r.only.includes(source) || r.only.includes(pool) || r.only.includes(familyOf(harness, model)) || r.only.includes(harness);
}
