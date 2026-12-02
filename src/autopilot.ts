// Autopilot outer loop (Heijunka + Foreman + 3-layer zero-signature commits):
// Drains a structured JSON backlog for ANY git repository (`--repo ../AegisTara`),
// scores each task's complexity via the Central Dispatcher, routes easy tasks to
// cheap models and complex/security tasks to Sonnet/Opus, cascades upward on failure,
// enforces unsigned/trailer-free commits, checkpoints state after every task, and
// trips a circuit breaker after consecutive failures.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { verifyCommitClean } from "./commit-policy";
import type { Config } from "./config";
import { type ComplexityTier, type DispatchDecision, dispatchTask } from "./dispatcher";
import { fitnessRows } from "./fitness";
import type { Foreman, RunState } from "./foreman";
import type { Ledger } from "./ledger";

export type BacklogTaskStatus = "pending" | "done" | "failed" | "waiting" | "escalated" | "skipped";

export interface BacklogTask {
  id: string;
  goal: string;
  scope?: string[];
  testCmd?: string;
  testDir?: string;
  env?: "dev" | "staging" | "prod";
  dependsOn?: string[];
  forceTier?: ComplexityTier;
  status?: BacklogTaskStatus;
  runId?: string;
  commit?: string;
  tier?: ComplexityTier;
  score?: number;
  costUsd?: number;
  error?: string;
}

export interface BacklogFile {
  version: number;
  defaults?: {
    testCmd?: string;
    testDir?: string;
    env?: "dev" | "staging" | "prod";
    noSignature?: boolean;
  };
  tasks: BacklogTask[];
}

export interface AutopilotOptions {
  repo: string;
  backlogPath: string;
  maxTasks?: number;
  maxConsecutiveFailures?: number;
  dryRun?: boolean;
  /** Default true: enforce unsigned, model-signature-free commits on every task. */
  noSignature?: boolean;
  /** Optional custom task runner (defaults to Foreman with upward tier cascade). */
  runTask?: (task: BacklogTask, decision: DispatchDecision, attemptTierIndex: number) => Promise<RunState>;
}

export interface AutopilotTaskResult {
  id: string;
  status: BacklogTaskStatus;
  tier: ComplexityTier;
  score: number;
  builder: string;
  tester: string;
  verifier: string;
  escalations: number;
  runId?: string;
  commit?: string;
  commitClean?: boolean;
  error?: string;
}

export interface AutopilotReport {
  repo: string;
  backlogPath: string;
  dryRun: boolean;
  processed: AutopilotTaskResult[];
  haltedByCircuitBreaker: boolean;
  haltedByAndon: boolean;
  remainingPending: number;
}

export function loadBacklog(path: string): BacklogFile {
  const full = resolve(path);
  if (!existsSync(full)) throw new Error(`backlog file not found: ${full}`);
  const parsed = JSON.parse(readFileSync(full, "utf8")) as BacklogFile;
  if (!parsed || !Array.isArray(parsed.tasks)) throw new Error(`invalid backlog JSON in ${full}: expected { tasks: [...] }`);
  return parsed;
}

export function saveBacklog(path: string, backlog: BacklogFile): void {
  const full = resolve(path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, JSON.stringify(backlog, null, 2) + "\n");
}

/** Return the next pending task whose dependencies are all `done` (or null if none ready). */
export function nextReadyTask(backlog: BacklogFile): BacklogTask | null {
  const doneIds = new Set(backlog.tasks.filter((t) => t.status === "done").map((t) => t.id));
  for (const t of backlog.tasks) {
    const st = t.status ?? "pending";
    if (st !== "pending") continue;
    const deps = t.dependsOn ?? [];
    if (deps.every((d) => doneIds.has(d))) return t;
  }
  return null;
}

/**
 * Run the autonomous backlog loop against `opts.repo`.
 * - Central Dispatcher scores complexity and assigns Tier 0/1/2 models.
 * - On failure, cascades upward along `decision.escalationChain` (Tier 0 -> 1 -> 2) with fresh Foreman runs.
 * - Verifies every merged commit is unsigned and free of AI/model signatures when `noSignature` is enabled.
 * - Checkpoints `backlogPath` after every task and trips a circuit breaker after consecutive failures.
 */
export async function runAutopilot(
  foreman: Foreman,
  ledger: Ledger,
  cfg: Config,
  opts: AutopilotOptions,
): Promise<AutopilotReport> {
  const repo = resolve(opts.repo);
  const backlog = loadBacklog(opts.backlogPath);
  const maxTasks = opts.maxTasks ?? backlog.tasks.length;
  const maxFailures = opts.maxConsecutiveFailures ?? cfg.autopilot.maxConsecutiveFailures;
  const noSig = opts.noSignature ?? backlog.defaults?.noSignature ?? (cfg.commits.noSignature || true);
  const prevNoSig = cfg.commits.noSignature;
  cfg.commits.noSignature = noSig;

  // Reconcile previously "waiting" tasks whose gates have since been approved/rejected in the ledger
  let reconciled = false;
  for (const t of backlog.tasks) {
    if (t.status !== "waiting" || !t.runId) continue;
    try {
      const st = foreman.state(t.runId);
      if (st.status === "done") {
        t.status = "done";
        t.commit = typeof st.done.merge?.commit === "string" ? st.done.merge.commit : t.commit;
        t.costUsd = st.costUsd;
        t.error = undefined;
        reconciled = true;
      } else if (st.status === "failed") {
        t.status = "failed";
        t.error = st.error ?? "run failed after gate";
        reconciled = true;
      }
    } catch { /* run not in this ledger */ }
  }
  if (reconciled && !opts.dryRun) saveBacklog(opts.backlogPath, backlog);

  const processed: AutopilotTaskResult[] = [];
  let consecutiveFailures = 0;
  let haltedByCircuitBreaker = false;
  let haltedByAndon = false;
  const drySimulatedDone = new Set<string>();

  try {
    for (let count = 0; count < maxTasks; count++) {
      const task = nextReadyTask(backlog);
      if (!task) break;

      const testCmd = task.testCmd ?? backlog.defaults?.testCmd ?? "";
      const testDir = task.testDir ?? backlog.defaults?.testDir ?? "";
      const env = task.env ?? backlog.defaults?.env ?? "dev";

      const decision = dispatchTask({
        goal: task.goal,
        scope: task.scope,
        testCmd,
        testDir,
        env,
        forceTier: task.forceTier,
        history: fitnessRows(ledger),
        tiers: cfg.autopilot.tiers,
        commercial: cfg.commercial,
      });

      if (opts.dryRun) {
        processed.push({
          id: task.id,
          status: !testCmd || !testDir ? "failed" : "pending",
          tier: decision.assessment.tier,
          score: decision.assessment.score,
          builder: decision.builder,
          tester: decision.tester,
          verifier: decision.verifier,
          escalations: 0,
          ...(!testCmd || !testDir ? { error: "task is missing testCmd or testDir (set on task or backlog.defaults)" } : {}),
        });
        drySimulatedDone.add(task.id);
        task.status = "done";
        continue;
      }

      ledger.append("*", "dispatch.decided", {
        taskId: task.id,
        repo,
        score: decision.assessment.score,
        tier: decision.assessment.tier,
        label: decision.assessment.label,
        reasons: decision.assessment.reasons,
        tester: decision.tester,
        builder: decision.builder,
        verifier: decision.verifier,
        escalationChain: decision.escalationChain.map((e) => e.builder),
      });

      if (!testCmd || !testDir) {
        task.status = "failed";
        task.error = "task is missing testCmd or testDir (set on task or backlog.defaults)";
        task.tier = decision.assessment.tier;
        task.score = decision.assessment.score;
        saveBacklog(opts.backlogPath, backlog);
        processed.push({
          id: task.id,
          status: "failed",
          tier: decision.assessment.tier,
          score: decision.assessment.score,
          builder: decision.builder,
          tester: decision.tester,
          verifier: decision.verifier,
          escalations: 0,
          error: task.error,
        });
        consecutiveFailures++;
        if (consecutiveFailures >= maxFailures) {
          haltedByCircuitBreaker = true;
          ledger.append("*", "autopilot.halted", { reason: "circuit_breaker", consecutiveFailures, lastTask: task.id });
          break;
        }
        continue;
      }

      // Execute with upward tier cascade: Tier 0 -> Tier 1 -> Tier 2 (fresh run per tier, never retrying the same cheap model)
      let finalRun: RunState | null = null;
      let usedStep = decision.escalationChain[0]!;
      let escalations = 0;
      let totalCostUsd = 0;
      let lastErr: string | undefined;

      for (let i = 0; i < decision.escalationChain.length; i++) {
        usedStep = decision.escalationChain[i]!;
        if (i > 0) {
          escalations++;
          ledger.append("*", "dispatch.escalated", {
            taskId: task.id,
            fromTier: decision.escalationChain[i - 1]!.tier,
            toTier: usedStep.tier,
            builder: usedStep.builder,
            reason: lastErr ?? "previous tier failed",
          });
        }
        try {
          const run = opts.runTask
            ? await opts.runTask(task, decision, i)
            : await (async () => {
                const runId = await foreman.start({
                  goal: task.goal,
                  repo,
                  testCmd,
                  testDir,
                  scope: task.scope,
                  env,
                  tester: usedStep.tester,
                  builder: usedStep.builder,
                }, "autopilot");
                return foreman.run(runId);
              })();
          finalRun = run;
          totalCostUsd += Number(run.costUsd ?? 0);
          if (run.status === "done" || run.status === "waiting" || run.status === "stopped") break;
          lastErr = run.error ?? `run ${run.id} ended with status ${run.status}`;
        } catch (e: any) {
          finalRun = null;
          lastErr = String(e?.message ?? e);
        }
      }

      if (finalRun?.status === "stopped") {
        haltedByAndon = true;
        task.status = "pending";
        task.runId = finalRun.id;
        task.costUsd = totalCostUsd;
        saveBacklog(opts.backlogPath, backlog);
        ledger.append(finalRun.id, "autopilot.halted", { reason: "andon", taskId: task.id });
        processed.push({
          id: task.id,
          status: "pending",
          tier: usedStep.tier,
          score: decision.assessment.score,
          builder: usedStep.builder,
          tester: usedStep.tester,
          verifier: usedStep.verifier,
          escalations,
          runId: finalRun.id,
          error: "stopped by Andon",
        });
        break;
      }

      let status: BacklogTaskStatus = "failed";
      let commit: string | undefined;
      let commitClean: boolean | undefined;
      let error = lastErr;

      if (finalRun?.status === "done") {
        commit = typeof finalRun.done.merge?.commit === "string" ? finalRun.done.merge.commit : undefined;
        if (noSig && commit) {
          const already = ledger.events(finalRun.id).find((e) => e.type === "commit.verified" && e.data?.commit === commit);
          if (already) {
            commitClean = !!already.data.ok;
            status = commitClean ? "done" : "failed";
            error = commitClean ? undefined : `commit signature policy violated: ${(already.data.violations ?? []).join("; ")}`;
          } else {
            const check = await verifyCommitClean(repo, commit);
            commitClean = check.ok;
            ledger.append(finalRun.id, "commit.verified", { commit, ok: check.ok, sigStatus: check.sigStatus, violations: check.violations });
            if (!check.ok) {
              status = "failed";
              error = `commit signature policy violated: ${check.violations.join("; ")}`;
            } else {
              status = "done";
              error = undefined;
            }
          }
        } else {
          status = "done";
          error = undefined;
        }
      } else if (finalRun?.status === "waiting") {
        status = "waiting";
        error = "waiting on human gate";
      } else if (escalations > 0) {
        status = "escalated";
      }

      task.status = status;
      task.tier = usedStep.tier;
      task.score = decision.assessment.score;
      task.runId = finalRun?.id;
      task.commit = commit;
      task.costUsd = totalCostUsd;
      task.error = error;
      saveBacklog(opts.backlogPath, backlog);

      ledger.append(finalRun?.id ?? "*", "autopilot.task.finished", {
        taskId: task.id,
        status,
        tier: usedStep.tier,
        score: decision.assessment.score,
        escalations,
        commit,
        commitClean,
        error,
      });

      processed.push({
        id: task.id,
        status,
        tier: usedStep.tier,
        score: decision.assessment.score,
        builder: usedStep.builder,
        tester: usedStep.tester,
        verifier: usedStep.verifier,
        escalations,
        runId: finalRun?.id,
        commit,
        commitClean,
        error,
      });

      if (status === "done") {
        consecutiveFailures = 0;
      } else if (status === "failed" || status === "escalated") {
        consecutiveFailures++;
        if (consecutiveFailures >= maxFailures) {
          haltedByCircuitBreaker = true;
          ledger.append("*", "autopilot.halted", { reason: "circuit_breaker", consecutiveFailures, lastTask: task.id });
          break;
        }
      }
    }
  } finally {
    cfg.commits.noSignature = prevNoSig;
  }

  const remainingPending = backlog.tasks.filter((t) => (t.status ?? "pending") === "pending" && !drySimulatedDone.has(t.id)).length;

  return {
    repo,
    backlogPath: resolve(opts.backlogPath),
    dryRun: !!opts.dryRun,
    processed,
    haltedByCircuitBreaker,
    haltedByAndon,
    remainingPending,
  };
}
