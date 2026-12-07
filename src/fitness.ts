// The Fitness Ledger (W3 3.4–3.5): one row per (run, role), projected from the
// event ledger, so every run since M0 is training data. Outcomes that arrive
// later (a revert, human edits within 7 days) are observed from git and
// appended as `outcome.observed` events.
//
// Reward = accepted × (1 − human_edit_ratio) × (1 − reverted_7d), in [0, 1].
// A row whose outcome is not known yet, or was not the agent's doing, has
// reward null and does not train the router.
import { existsSync } from "node:fs";
import type { Ledger, LedgerEvent } from "./ledger";
import { git } from "./proc";

export type CostSource = "subscription" | "local" | "api";

export interface TaskContext {
  taskType: string;
  language: string;
  size: "s" | "m" | "l";
  bucket: string;
}

export interface FitnessRow {
  run: string;
  role: string;
  taskType: string;
  language: string;
  size: string;
  bucket: string;
  arm: string;
  harness: string;
  model?: string;
  family: string;
  outcome: {
    testsPassed: boolean;
    sealIntact: boolean;
    accepted: boolean | null;
    humanEditRatio: number | null;
    reverted7d: boolean | null;
  };
  reward: number | null;
  costUsd: number;
  costSource: CostSource;
  tokensIn: number;
  tokensOut: number;
  ms: number;
  attempts: number;
}

/** The key the router learns on: the harness id, plus the model when the id does not already name it. */
export function armKey(harness: string, model?: string): string {
  return model && !harness.endsWith(model) ? `${harness}@${model}` : harness;
}

export function costSource(harness: string, model?: string, apiKeyMode = false): CostSource {
  if (harness.startsWith("scripted:")) return "local";
  if (["claude-code", "claude-acp", "codex", "codex-acp", "gemini-cli", "agy-acp", "droid"].includes(harness)) {
    return apiKeyMode || model?.startsWith("api:") ? "api" : "subscription";
  }
  const m = model ?? harness.split(":").slice(1).join(":");
  if (harness === "vibe-api-acp") return "api";
  if (harness === "vibe" || harness === "vibe-acp") {
    return /-free$/i.test(m) ? "local" : apiKeyMode || m.startsWith("api:") ? "api" : "subscription";
  }
  if (/^opencode-go\//i.test(m)) return "subscription";
  if (/-free$/i.test(m)) return "local";
  return /^(ollama|lmstudio|mlx|vllm)\//.test(m) ? "local" : "api";
}

// ---------- task classifier (heuristics; a local model can replace it) ----------

const TYPES: Array<[string, RegExp]> = [
  ["security", /\b(cve|vuln\w*|security|xss|csrf|injection|sanitiz\w*)\b/i],
  ["bugfix", /\b(fix\w*|bug\w*|broken|crash\w*|regress\w*|wrong|incorrect)\b/i],
  ["test", /\b(tests?|coverage|spec)\b/i],
  ["refactor", /\b(refactor\w*|rename\w*|clean ?up|simplif\w*|extract\w*)\b/i],
  ["docs", /\b(docs?|documentation|readme|comments?)\b/i],
];

const LANGS: Record<string, string> = {
  ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", go: "go", rs: "rust", java: "java", kt: "kotlin", swift: "swift", rb: "ruby", php: "php",
  cs: "csharp", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp", scala: "scala", ex: "elixir", exs: "elixir",
  sh: "shell", sql: "sql", tf: "terraform", vue: "javascript", svelte: "javascript",
};

export async function classify(goal: string, repo: string, scope: string[]): Promise<TaskContext> {
  const taskType = TYPES.find(([, re]) => re.test(goal))?.[0] ?? "feature";
  const paths = scope.filter((p) => p && p !== ".");
  const r = await git(["ls-files", "--", ...(paths.length ? paths : ["."])], repo);
  const files = r.code === 0 ? r.stdout.split("\n").filter(Boolean) : [];
  const counts = new Map<string, number>();
  for (const f of files) {
    const lang = LANGS[f.split(".").pop()?.toLowerCase() ?? ""];
    if (lang) counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  const language = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "other";
  const size = files.length <= 10 ? "s" : files.length <= 200 ? "m" : "l";
  return { taskType, language, size, bucket: `${taskType}/${language}/${size}` };
}

// ---------- projection ----------

export function fitnessRows(ledger: Ledger): FitnessRow[] {
  const byRun = new Map<string, LedgerEvent[]>();
  for (const e of ledger.events()) {
    if (e.run === "*") continue;
    (byRun.get(e.run) ?? byRun.set(e.run, []).get(e.run)!).push(e);
  }
  return [...byRun.values()].flatMap(rowsForRun);
}

function rowsForRun(evs: LedgerEvent[]): FitnessRow[] {
  if (!evs.some((e) => e.type === "task.created")) return [];
  const ctx: TaskContext = evs.find((e) => e.type === "step.done" && e.data.step === "kit")?.data.context
    ?? { taskType: "unknown", language: "unknown", size: "m", bucket: "unknown/unknown/m" };
  const failed = evs.find((e) => e.type === "run.failed")?.data;
  const done = !failed && evs.some((e) => e.type === "run.done");
  const obs = evs.filter((e) => e.type === "outcome.observed").at(-1)?.data;
  const testsPassed = evs.some((e) => e.type === "verify.result" && e.data.passed);
  const sealIntact = !evs.some((e) => e.type === "seal.broken");

  // One row per role and agent: a run the cascade handed on has a row for each agent that tried.
  const groups = new Map<string, LedgerEvent[]>();
  const lastArm = new Map<string, string>();
  for (const e of evs) {
    if (e.type !== "harness.result") continue;
    const arm = e.data.arm ?? armKey(e.data.harness, e.data.model);
    const k = `${e.data.role}\t${arm}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(e);
    lastArm.set(e.data.role, arm);
  }

  const rows: FitnessRow[] = [];
  for (const [k, rs] of groups) {
    const [role, arm] = k.split("\t") as [string, string];
    const last = rs.at(-1)!.data;
    const replaced = lastArm.get(role) !== arm; // it failed, and another agent took over
    // A usage limit is nobody's fault: the row waits for a run that finishes.
    const accepted = replaced ? false : done ? true : failed && failed.cause !== "quota" ? (blame(failed.step) === role ? false : null) : null;
    const her = obs ? Number(obs.humanEditRatio ?? 0) : done ? 0 : null;
    const rev = obs ? !!obs.reverted : done ? false : null;
    let reward: number | null = null;
    if (accepted === false) reward = 0;
    else if (accepted === true) reward = (1 - (her ?? 0)) * (rev ? 0 : 1);
    rows.push({
      run: evs[0]!.run, role, ...ctx,
      arm: last.arm ?? armKey(last.harness, last.model), harness: last.harness, model: last.model, family: last.family,
      outcome: { testsPassed, sealIntact, accepted, humanEditRatio: done ? her : null, reverted7d: done ? rev : null },
      reward,
      costUsd: rs.reduce((a, e) => a + Number(e.data.costUsd ?? 0), 0),
      costSource: costSource(last.harness, last.model, !!last.apiKeyMode),
      tokensIn: rs.reduce((a, e) => a + Number(e.data.tokensIn ?? 0), 0),
      tokensOut: rs.reduce((a, e) => a + Number(e.data.tokensOut ?? 0), 0),
      ms: rs.reduce((a, e) => a + Number(e.data.ms ?? 0), 0),
      attempts: rs.length,
    });
  }
  return rows;
}

/** Which role a failure at this step is charged to. Kit, bay and merge failures are nobody's (null).
 *  A change blocked by the security reviewer is the builder's. */
function blame(step: string): string | null {
  if (step === "seal") return "tester";
  if (step === "build" || step === "scan" || step === "gate") return "builder";
  return null;
}

// ---------- late outcomes (reverts and human edits within 7 days) ----------

const WEEK_S = 7 * 24 * 3600;

export interface Observed { run: string; reverted: boolean; humanEditRatio: number; final: boolean }

/** Look at what happened in git since each merge, and append what changed. */
export async function observeOutcomes(ledger: Ledger, now = Date.now()): Promise<Observed[]> {
  const out: Observed[] = [];
  for (const run of ledger.runs()) {
    const evs = ledger.events(run);
    const merge = evs.find((e) => e.type === "step.done" && e.data.step === "merge");
    const repo: string | undefined = evs.find((e) => e.type === "task.created")?.data.spec?.repo;
    if (!merge?.data.commit || !repo || !existsSync(repo)) continue;
    const prev = evs.filter((e) => e.type === "outcome.observed").at(-1)?.data;
    if (prev?.final) continue;
    const o = await observeOne(repo, merge.data.commit, evs.find((e) => e.type === "step.done" && e.data.step === "build")?.data.commit);
    if (!o) continue;
    const final = now / 1000 - o.mergedAt >= WEEK_S;
    const row = { run, reverted: o.reverted, humanEditRatio: o.humanEditRatio, final };
    if (!prev || prev.reverted !== row.reverted || prev.humanEditRatio !== row.humanEditRatio || final) {
      ledger.append(run, "outcome.observed", { reverted: row.reverted, humanEditRatio: row.humanEditRatio, final, humanLines: o.humanLines, agentLines: o.agentLines });
      out.push(row);
    }
  }
  return out;
}

async function observeOne(repo: string, merge: string, buildCommit?: string) {
  const ct = await git(["show", "-s", "--format=%ct", merge], repo);
  if (ct.code !== 0) return null; // merge commit gone (rewritten history)
  const mergedAt = Number(ct.stdout.trim());
  const until = `--before=${mergedAt + WEEK_S}`;

  const numstat = (s: string) => s.split("\n").filter(Boolean).reduce((a, l) => {
    const [add, del] = l.split("\t");
    return a + (Number(add) || 0) + (Number(del) || 0);
  }, 0);
  const agent = await git(["diff", "--numstat", `${merge}^1`, merge], repo);
  const files = agent.stdout.split("\n").filter(Boolean).map((l) => l.split("\t")[2]!).filter(Boolean);
  const agentLines = numstat(agent.stdout);

  const log = await git(["log", until, "--format=%H%x09%an%x09%B%x00", `${merge}..HEAD`], repo);
  const commits = log.stdout.split("\0").map((c) => c.trim()).filter(Boolean).map((c) => {
    const [sha, author, ...body] = c.split("\t");
    return { sha: sha!, author: author!, body: body.join("\t") };
  });
  const shas = [merge, buildCommit].filter(Boolean) as string[];
  const reverted = commits.some((c) => shas.some((s) => c.body.includes(`This reverts commit ${s}`)));

  let humanLines = 0;
  if (files.length) {
    for (const c of commits.filter((c) => c.author !== "Taktfab")) {
      const r = await git(["show", "--numstat", "--format=", c.sha, "--", ...files], repo);
      humanLines += numstat(r.stdout);
    }
  }
  const humanEditRatio = agentLines ? Math.min(1, Math.round((humanLines / agentLines) * 1000) / 1000) : 0;
  return { mergedAt, reverted, humanEditRatio, humanLines, agentLines };
}

// ---------- summary (the `tfab fitness` table) ----------

export interface ArmSummary { role: string; bucket: string; arm: string; n: number; meanReward: number; costPerTask: number; msPerTask: number; pending: number }

export function summarize(rows: FitnessRow[]): ArmSummary[] {
  const groups = new Map<string, FitnessRow[]>();
  for (const r of rows) {
    const k = `${r.role}\t${r.bucket}\t${r.arm}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
  }
  return [...groups].map(([k, rs]) => {
    const [role, bucket, arm] = k.split("\t") as [string, string, string];
    const scored = rs.filter((r) => r.reward !== null);
    return {
      role, bucket, arm, n: scored.length, pending: rs.length - scored.length,
      meanReward: scored.length ? scored.reduce((a, r) => a + r.reward!, 0) / scored.length : 0,
      costPerTask: rs.reduce((a, r) => a + r.costUsd, 0) / rs.length,
      msPerTask: rs.reduce((a, r) => a + r.ms, 0) / rs.length,
    };
  }).sort((a, b) => a.role.localeCompare(b.role) || a.bucket.localeCompare(b.bucket) || b.meanReward - a.meanReward);
}
