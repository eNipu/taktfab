// Replay Bench (BLUEPRINT ⑧): every merged run becomes an eval case — the goal,
// the pre-merge commit, the sealed tests and the accepted diff are all in git.
// `tfab bench --against <arm>` replays the last N cases with a challenger
// harness in a throwaway bay at the pre-merge commit with only the sealed tests
// applied, then runs the task's own test command. A challenger that beats the
// champion on the same cases is promoted (bench.promoted in the ledger), so a
// model upgrade is a measured decision instead of a vibe.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config";
import type { Foreman } from "./foreman";
import { makeHarness, type Harness } from "./harness";
import type { Ledger } from "./ledger";
import { git, gitOk, sh, shortId } from "./proc";

export interface BenchCase {
  /** The run this case was generated from. */
  run: string;
  goal: string;
  repo: string;
  testCmd: string;
  testDir: string;
  /** Commit before the sealed tests were added: where a replay starts. */
  base: string;
  /** Commit that sealed the tests: its `testDir` content is checked out over the base. */
  sealCommit: string;
  /** The accepted merge commit. */
  merge: string;
}

export interface BenchResult {
  case: string;
  arm: string;
  passed: boolean;
  agentOk: boolean;
  costUsd: number;
  ms: number;
  verifyMs: number;
  error?: string;
}

export interface ArmBench {
  arm: string;
  n: number;
  passes: number;
  passRate: number;
  meanCostUsd: number;
  meanMs: number;
}

/** Done, merged runs become bench cases. */
export async function benchCases(foreman: Foreman, lastN = 20): Promise<BenchCase[]> {
  const done = foreman.runs().filter((r) => r.status === "done" && r.done.merge?.commit && r.done.seal?.files?.length);
  const out: BenchCase[] = [];
  for (const r of done.slice(-lastN)) {
    const repo = r.spec.repo;
    const merge: string = r.done.merge.commit;
    // The run's branch is the merge's second parent; its commits are the sealed
    // tests, then the builder's fix.
    const branch = await git(["rev-parse", `${merge}^2`], repo);
    if (branch.code !== 0) continue;
    const log = await git(["log", "--format=%H %s", "-n", "10", branch.stdout.trim()], repo);
    const sealLine = log.stdout.split("\n").find((l) => l.includes("taktfab(tester): sealed"));
    const sealCommit = sealLine?.split(" ")[0];
    let base: string;
    if (sealCommit) base = (await gitOk(["rev-parse", `${sealCommit}^`], repo)).trim();
    else base = (await gitOk(["rev-parse", `${merge}^`], repo)).trim();
    out.push({ run: r.id, goal: r.spec.goal, repo, testCmd: r.spec.testCmd, testDir: r.spec.testDir, base, sealCommit: sealCommit ?? branch.stdout.trim(), merge });
  }
  return out;
}

function benchPrompt(c: BenchCase): string {
  return `You are replaying a finished task to measure a different agent on it.

Goal: ${c.goal}

Make the sealed acceptance tests in \`${c.testDir}/\` pass.
- The files in \`${c.testDir}/\` are SEALED. Changing, deleting or renaming any of them fails the run immediately.
- Change only what the goal needs.
- Verification runs \`${c.testCmd}\` in this sandbox after you finish.`;
}

/** Replay one case with one arm in a throwaway clone, and record the result. */
export async function replayCase(cfg: Config, ledger: Ledger, c: BenchCase, arm: string, opts: {
  harness?: (arm: string) => Harness;
  timeoutMs?: number;
} = {}): Promise<BenchResult> {
  const id = `bench-${c.run}-${arm.replace(/[^a-z0-9_.-]/gi, "_")}-${shortId("b")}`;
  const path = join(cfg.stateDir, "bench", id);
  mkdirSync(join(cfg.stateDir, "bench"), { recursive: true });
  const t0 = performance.now();
  try {
    await gitOk(["clone", "--quiet", "--local", "--no-checkout", c.repo, path], cfg.stateDir);
    await gitOk(["checkout", "--quiet", "-b", "bench", c.base], path);
    // Only the sealed tests carry over from the source run.
    await gitOk(["checkout", c.sealCommit, "--", c.testDir], path);
    const h = opts.harness ? opts.harness(arm) : makeHarness(arm);
    const r = await h.run({ role: "builder", prompt: benchPrompt(c), workdir: path, timeoutMs: opts.timeoutMs ?? cfg.timeoutSec * 1000 });
    const v = await sh(["sh", "-c", c.testCmd], { cwd: path, timeoutMs: opts.timeoutMs ?? cfg.timeoutSec * 1000 });
    const res: BenchResult = { case: c.run, arm, passed: r.ok && v.code === 0, agentOk: r.ok, costUsd: r.costUsd, ms: Math.round(performance.now() - t0), verifyMs: v.ms, ...(r.ok ? {} : { error: r.summary.slice(0, 300) }) };
    ledger.append(id, "bench.result", res);
    return res;
  } catch (e: any) {
    const res: BenchResult = { case: c.run, arm, passed: false, agentOk: false, costUsd: 0, ms: Math.round(performance.now() - t0), verifyMs: 0, error: String(e?.message ?? e).slice(0, 300) };
    ledger.append(id, "bench.result", res);
    return res;
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
}

/** Per-arm stats over every bench.result in the ledger. */
export function benchTable(ledger: Ledger): ArmBench[] {
  const byArm = new Map<string, BenchResult[]>();
  for (const e of ledger.eventsOfType(["bench.result"])) {
    const r = e.data as BenchResult;
    const list = byArm.get(r.arm) ?? [];
    list.push(r);
    byArm.set(r.arm, list);
  }
  return [...byArm.entries()].map(([arm, rs]) => ({
    arm, n: rs.length, passes: rs.filter((r) => r.passed).length,
    passRate: rs.length ? rs.filter((r) => r.passed).length / rs.length : 0,
    meanCostUsd: rs.reduce((a, r) => a + r.costUsd, 0) / rs.length,
    meanMs: rs.reduce((a, r) => a + r.ms, 0) / rs.length,
  })).sort((a, b) => b.passRate - a.passRate || a.meanCostUsd - b.meanCostUsd);
}

/** The champion: best pass rate, ties broken by cost. */
export function champion(table: ArmBench[]): ArmBench | undefined {
  return table[0];
}

/** Run the last N cases against a challenger arm and return the verdict. */
export async function runBench(cfg: Config, ledger: Ledger, foreman: Foreman, opts: {
  against: string; last?: number; harness?: (arm: string) => Harness;
}): Promise<{ results: BenchResult[]; table: ArmBench[]; promoted: boolean; champion?: ArmBench }> {
  const cases = await benchCases(foreman, opts.last ?? 20);
  const results: BenchResult[] = [];
  for (const c of cases) results.push(await replayCase(cfg, ledger, c, opts.against, { harness: opts.harness }));
  const table = benchTable(ledger);
  const before = champion(table.filter((a) => a.arm !== opts.against));
  const chal = table.find((a) => a.arm === opts.against);
  const promoted = !!chal && (!before || chal.passRate > before.passRate || (chal.passRate === before.passRate && chal.meanCostUsd < before.meanCostUsd));
  if (promoted) ledger.append("*", "bench.promoted", { arm: opts.against, passRate: chal.passRate, meanCostUsd: chal.meanCostUsd, over: before?.arm, cases: cases.length });
  return { results, table, promoted, champion: champion(table) };
}
