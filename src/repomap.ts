// Kitting, M1 (brain.md §3): a scored repo map. Every tracked file in the
// task's scope is a candidate kit item, scored
//   relevance (BM25 of the goal against the path, symbols and first comment)
//   × proximity (inside the task's scope, or not)
//   × usefulness (how often similar runs in this project used it, from kit.usage)
// and packed under a token budget: the best items go in with their exported
// symbols; the rest are listed by path in an index the agent can open itself.
// After the build, kit.usage records which items were used, which were
// missed (used but not kitted) and which were never touched, and that is what
// the next run's usefulness learns from.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Ledger } from "./ledger";
import { bm25, tokens } from "./memory";
import { git } from "./proc";

export interface MapItem { path: string; symbols: string[]; score: number }
export interface RepoMap { text: string; items: string[]; indexed: number; tokens: number }

const SKIP = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|\.gitignore|LICENSE[^/]*)$|\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|mp4|mov|svg|min\.js|map)$/i;

const SYMBOL_RES: Array<[RegExp, RegExp]> = [
  [/\.(m?[jt]sx?|cjs)$/, /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum|abstract\s+class)\s+([A-Za-z_$][\w$]*)/gm],
  [/\.py$/, /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/gm],
  [/\.go$/, /^(?:func(?:\s+\([^)]*\))?|type)\s+([A-Z]\w*)/gm],
  [/\.rs$/, /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|mod)\s+([A-Za-z_]\w*)/gm],
  [/\.(java|kt|scala|cs|swift)$/, /^\s*(?:public\s+|open\s+|internal\s+)?(?:final\s+|abstract\s+|data\s+|sealed\s+)*(?:class|interface|object|enum|struct|protocol|fun)\s+([A-Za-z_]\w*)/gm],
  [/\.rb$/, /^\s*(?:def|class|module)\s+([A-Za-z_][\w:.]*)/gm],
];

/** Exported names in a file, cheaply: a regex per language, not a parser. */
export function symbolsOf(path: string, src: string): string[] {
  const re = SYMBOL_RES.find(([ext]) => ext.test(path))?.[1];
  if (!re) return [];
  const out = new Set<string>();
  for (const m of src.matchAll(re)) { out.add(m[1]!); if (out.size >= 8) break; }
  return [...out];
}

const pathTokens = (p: string) => tokens(p.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[/._-]+/g, " "));

/** Per-file counts from earlier runs in this project: how often each file was used, and kitted but not used. */
export function usefulness(ledger: Ledger, project: string): Map<string, { used: number; unused: number }> {
  const out = new Map<string, { used: number; unused: number }>();
  const bump = (f: string, k: "used" | "unused") => { const x = out.get(f) ?? { used: 0, unused: 0 }; x[k]++; out.set(f, x); };
  for (const e of ledger.eventsOfType(["kit.usage"], "1970-01-01")) {
    if (e.data.project !== project) continue;
    for (const f of e.data.used ?? []) bump(f, "used");
    for (const f of e.data.unused ?? []) bump(f, "unused");
  }
  return out;
}

export async function buildRepoMap(o: {
  repo: string; goal: string; scope: string[]; budgetTokens: number; indexTokens?: number;
  history?: Map<string, { used: number; unused: number }>;
}): Promise<RepoMap & { ranked: MapItem[] }> {
  const ls = await git(["ls-files"], o.repo);
  const all = ls.code === 0 ? ls.stdout.split("\n").filter(Boolean) : [];
  const scoped = o.scope.filter((p) => p && p !== ".").map((p) => p.replace(/^\.\//, "").replace(/\/$/, ""));
  const inScope = (f: string) => !scoped.length || scoped.some((p) => f === p || f.startsWith(`${p}/`));
  const files = all.filter((f) => !SKIP.test(f) && !f.endsWith("AGENTS.md"));

  const docs: string[][] = [];
  const syms: string[][] = [];
  for (const f of files) {
    let src = "";
    try { if (statSync(join(o.repo, f)).size < 200_000) src = readFileSync(join(o.repo, f), "utf8"); } catch { /* deleted or unreadable */ }
    const s = symbolsOf(f, src);
    syms.push(s);
    const head = src.slice(0, 400).split("\n").filter((l) => /^\s*(\/\/|#|\/?\*|""")/.test(l)).join(" ");
    docs.push([...pathTokens(f), ...s.flatMap((x) => pathTokens(x)), ...tokens(head)]);
  }
  const rel = bm25(tokens(o.goal), docs);
  const top = Math.max(0, ...rel);
  const ranked: MapItem[] = files.map((path, i) => {
    const h = o.history?.get(path);
    const use = h ? (1 + 0.5 * Math.min(3, h.used)) * (h.unused >= 3 && !h.used ? 0.7 : 1) : 1;
    const prox = inScope(path) ? 1 : 0.4;
    return { path, symbols: syms[i]!, score: Math.round((0.05 + (top ? rel[i]! / top : 0)) * prox * use * 1000) / 1000 };
  }).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  const lines: string[] = [];
  const items: string[] = [];
  let used = 0;
  for (const it of ranked) {
    const line = `- ${it.path}${it.symbols.length ? `: ${it.symbols.join(", ")}` : ""}`;
    const cost = Math.ceil(line.length / 4);
    if (used + cost > o.budgetTokens) break;
    lines.push(line);
    items.push(it.path);
    used += cost;
  }
  const rest = ranked.slice(items.length).map((x) => x.path);
  let index = "";
  let indexed = 0;
  const indexBudget = (o.indexTokens ?? 400) * 4;
  for (const p of rest) {
    if (index.length + p.length + 2 > indexBudget) break;
    index += (index ? ", " : "") + p;
    indexed++;
  }
  const more = rest.length - indexed;
  const text = lines.length
    ? `${lines.join("\n")}${rest.length ? `\nOther files: ${index}${more ? ` (+${more} more)` : ""}` : ""}`
    : "";
  return { text, items, indexed, tokens: Math.ceil(text.length / 4), ranked };
}

/** What the agents actually used, against what the kit offered. */
export function kitUsage(items: string[], used: string[]) {
  const kit = new Set(items), u = new Set(used);
  const hit = [...u].filter((f) => kit.has(f));
  return {
    used: [...u].sort(),
    missed: [...u].filter((f) => !kit.has(f)).sort(),
    unused: items.filter((f) => !u.has(f)),
    precision: items.length ? Math.round((hit.length / items.length) * 1000) / 1000 : null,
    recall: u.size ? Math.round((hit.length / u.size) * 1000) / 1000 : null,
  };
}
