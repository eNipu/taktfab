// The Foreman: a deterministic state machine that drives one run through
//   kit → bay → seal → build (+verify) → gate → merge
// LLMs only do the work *inside* seal and build. Every transition is an
// event in the ledger, so a run resumes exactly where it stopped.
import { agentWrap, createBay, removeBay, reopenBay, type Bay } from "./bay";
import { commitArgs, mergeArgs, NO_SIGNATURE_RULE, verifyCommitClean, verifyCommitRange } from "./commit-policy";
import type { Config, OpsTargetConfig } from "./config";
import { deployWithCanary, deployerAvailable, execRunbook, makeDeployer, type Deployer, type Probe, type RateProbe } from "./ops";
import { armKey, classify, fitnessRows } from "./fitness";
import { familyOf, type Harness, type HarnessResult, makeHarness } from "./harness";
import { type Commentator } from "./commentator";
import { compileSpine } from "./kitting";
import { Cortex, projectKey } from "./memory";
import type { Ledger, LedgerEvent } from "./ledger";
import { git, gitOk, shortId, tail } from "./proc";
import { riskScore } from "./risk";
import { isLimited, parseReset, poolOf, quotaStatus } from "./quota";
import { promptSources } from "./flow";
import { decide, outsideScope, redact, toolRules } from "./guards";
import { buildRepoMap, kitUsage, usefulness } from "./repomap";
import { allows, type Residency, residencyFor } from "./residency";
import { apply, dedupe, triage, triageNote, type Triaged } from "./triage";
import { route, type RouteChoice } from "./router";
import { changedFiles, countBySeverity, describe, makeScanner, rank, type Scanner, type SecFinding } from "./security";
import { sanitizeUntrusted } from "./sanitize";
import { checkSeal, listFiles, sealFiles, sealHash, type SealManifest } from "./seal";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface TaskSpec {
  goal: string;
  repo: string;
  testCmd: string;
  testDir: string;
  scope?: string[];
  env?: "dev" | "staging" | "prod";
  tester?: string;
  builder?: string;
  /** Set by Patch Pilot: this run fixes a critical CVE and acts at G2, then notifies (patchpilot.acted). */
  patchPilot?: { vuln: string; package: string; severity: string };
  /** M4 Ops: an ops action (runbook or "__deploy__") instead of the build pipeline. */
  ops?: { action: string; target: string; revision?: string };
}

export const STEPS = ["kit", "bay", "seal", "build", "scan", "gate", "merge"] as const;
export type Step = (typeof STEPS)[number];
/** Steps beyond the base pipeline: deploy (after merge, env staging|prod) and ops actions. */
export type AnyStep = Step | "deploy" | "ops";
export type Status = "running" | "waiting" | "done" | "failed" | "stopped";

export interface Gate {
  id: string;
  run: string;
  /** G2 merge · G3 prod deploy (M4) · G-$ run budget · G-day daily budget · G-sec security finding · G4 outbound publish (Growth Line, M3) */
  kind: "G2" | "G3" | "G-$" | "G-day" | "G-sec" | "G4";
  status: "open" | "approved" | "rejected";
  title: string;
  risk?: number;
  reasons?: string[];
  by?: string;
}

export interface RunState {
  id: string;
  spec: TaskSpec;
  base: string;
  status: Status;
  done: Partial<Record<AnyStep, any>>;
  current?: Step;
  error?: string;
  costUsd: number;
  budgetUsd: number;
  gates: Gate[];
  warnings: string[];
  createdAt: string;
}

type StepResult = Record<string, unknown> | "wait" | "stop";

type Role = "tester" | "builder";
type Routes = Partial<Record<Role, RouteChoice>>;

export interface ForemanDeps {
  harness?: (role: Role, spec: TaskSpec) => Harness;
  /** Random source for the router; inject a seeded one for reproducible tests. */
  rand?: () => number;
  /** Clock for the daily budget. */
  now?: () => Date;
  /** Security scanners; defaults to the ones in `security.scanners`. */
  scanners?: Scanner[];
  /** Memory; defaults to the repo in `memory.dir` when memory is enabled. null switches it off. */
  cortex?: Cortex | null;
  /** Writes lessons after a run. Without one, only evidence and people write memories. */
  commentator?: Commentator;
  /** M4 Ops: deployers for ops.targets; defaults to the adapter CLIs on PATH. */
  deployer?: (t: OpsTargetConfig) => Deployer;
  /** SLO probes for the canary watch; defaults to HTTP fetches. */
  probe?: Probe;
  rateProbe?: RateProbe;
  /** Test hook for the canary watch's clock. */
  sleep?: (ms: number) => Promise<void>;
}

export class Foreman {
  private bays = new Map<string, Bay>();
  private active = new Set<string>();
  private capturing = new Set<Promise<unknown>>();
  readonly cortex: Cortex | null;

  constructor(public ledger: Ledger, public cfg: Config, private deps: ForemanDeps = {}) {
    this.cortex = deps.cortex !== undefined ? deps.cortex : cfg.memory.enabled ? new Cortex(cfg.memory) : null;
  }

  /** Resolves when every memory capture started so far has finished. */
  async settled(): Promise<void> {
    while (this.capturing.size) await Promise.allSettled([...this.capturing]);
  }

  // ---------- commands ----------

  async start(input: TaskSpec, by?: string): Promise<string> {
    const top = await git(["rev-parse", "--show-toplevel"], input.repo);
    if (top.code !== 0) throw new Error(`${input.repo} is not a git repository`);
    const repo = top.stdout.trim();
    const base = await gitOk(["rev-parse", "--abbrev-ref", "HEAD"], repo);
    const clean = sanitizeUntrusted(input.goal);
    const spec: TaskSpec = { ...input, repo, goal: clean.text, testDir: input.testDir.replace(/\/$/, "") };
    const id = shortId("r");
    this.ledger.append(id, "task.created", { spec, base, budgetUsd: this.cfg.perRunUsd, ...(by ? { by } : {}) });
    if (clean.removed.length || clean.suspicious.length) {
      this.ledger.append(id, "poka.warning", { id: "PY-SAN", message: `goal text sanitized: removed ${clean.removed.join(", ") || "nothing"}; suspicious patterns: ${clean.suspicious.length}` });
    }
    if (this.routed("tester", spec) || this.routed("builder", spec)) return id; // the router enforces diversity in kit
    const t = this.harnessFor("tester", spec), b = this.harnessFor("builder", spec);
    if (t.family === b.family) {
      this.ledger.append(id, "poka.warning", { id: "PY010", message: `tester (${t.id}) and builder (${b.id}) share the model family "${t.family}"` });
    }
    return id;
  }

  async run(id: string): Promise<RunState> {
    if (this.active.has(id)) return this.state(id);
    this.active.add(id);
    try {
      for (;;) {
        const s = this.state(id);
        if (s.status !== "running") {
          if (s.status !== "done" && s.status !== "failed") return s;
          await this.capture(s);
          return this.state(id);
        }
        const next = this.nextStep(s);
        if (!next) {
          this.ledger.append(id, "run.done", { costUsd: s.costUsd });
          continue;
        }
        this.ledger.append(id, "step.started", { step: next });
        let r: StepResult;
        try {
          r = await this.step(next, s);
        } catch (e: any) {
          this.ledger.append(id, "run.failed", { step: next, error: String(e?.message ?? e), ...(e instanceof QuotaError ? { cause: "quota", pool: e.pool, until: e.until } : {}) });
          continue;
        }
        if (r === "wait" || r === "stop") return this.state(id);
        this.ledger.append(id, "step.done", { step: next, ...r });
      }
    } finally {
      this.active.delete(id);
    }
  }

  async approve(gateId: string, by = "human"): Promise<RunState> {
    const g = this.findGate(gateId);
    if (g.status !== "open") throw new Error(`gate ${gateId} is already ${g.status}`);
    this.ledger.append(g.run, "gate.approved", { gate: gateId, by });
    if (g.kind === "G-$") this.ledger.append(g.run, "budget.raised", { amountUsd: this.cfg.perRunUsd, by });
    if (g.kind === "G-day") {
      // Raise once per day, however many runs were waiting on it.
      const d = this.daily();
      if (d.spentUsd >= d.limitUsd) this.ledger.append("*", "budget.day_raised", { day: d.day, amountUsd: this.cfg.perDayUsd, by });
    }
    // G4 is not part of the run's state machine: the Growth Line delivers on the
    // gate.approved event, and re-running a finished run would double-capture memory.
    if (g.kind === "G4") return this.state(g.run);
    return this.run(g.run);
  }

  reject(gateId: string, by = "human", reason = ""): RunState {
    const g = this.findGate(gateId);
    if (g.status !== "open") throw new Error(`gate ${gateId} is already ${g.status}`);
    this.ledger.append(g.run, "gate.rejected", { gate: gateId, by, reason });
    // A rejected G4 just kills the outbound request (outbound.rejected, by the Growth
    // Line); it must not fail the run that drafted it.
    if (g.kind === "G4") return this.state(g.run);
    const step = g.kind === "G2" ? "gate" : g.kind === "G-sec" ? "scan" : g.kind === "G3" ? (this.state(g.run).spec.ops ? "ops" : "deploy") : "build";
    this.ledger.append(g.run, "run.failed", { step, error: `rejected at ${g.kind}${reason ? `: ${reason}` : ""}` });
    const s = this.state(g.run);
    void this.capture(s); // await foreman.settled() to wait for it
    return s;
  }

  /** Andon: stop one run, or the whole line when run is omitted. */
  andon(run?: string, by = "human") {
    this.ledger.append(run ?? "*", "andon.pulled", { by });
  }

  release(run?: string, by = "human") {
    this.ledger.append(run ?? "*", "andon.released", { by });
  }

  // ---------- Flight Recorder: replay, fork, take over ----------

  /** Replay: the same task spec as a fresh run (a new id, a clean ledger trail linked by run.replayed). */
  async replay(runId: string): Promise<string> {
    const s = this.state(runId);
    const id = await this.start({ ...s.spec });
    this.ledger.append(id, "run.replayed", { from: runId });
    return id;
  }

  /**
   * Fork: the same spec and every done step up to `upTo` (never the merge), then
   * continue from there — e.g. retry the build with another agent. When the
   * original bay is still on disk the fork continues in it, sealed tests included.
   */
  async fork(runId: string, upTo: Step = "seal"): Promise<string> {
    const s = this.state(runId);
    const id = await this.start({ ...s.spec });
    const bayAlive = !!s.done.bay?.path && existsSync(s.done.bay.path);
    const copied: string[] = [];
    for (const st of STEPS) {
      if (!(st in s.done)) break;
      if (STEPS.indexOf(st) > STEPS.indexOf(upTo)) break;
      if (st === "merge") break;
      if ((st === "bay" || st === "seal") && !bayAlive) break; // a fresh bay has neither the workspace nor the sealed tests
      this.ledger.append(id, "step.done", { step: st, ...s.done[st], ...(st === "bay" ? { bayRun: runId } : {}) });
      copied.push(st);
    }
    this.ledger.append(id, "run.forked", { from: runId, copied, upTo, bayAlive });
    return id;
  }

  /** Take over a run: Andon on it, and the bay is kept on disk for a human to work in. */
  takeover(runId: string, by = "human"): RunState {
    this.ledger.append(runId, "run.taken_over", { by });
    this.andon(runId, by);
    return this.state(runId);
  }

  // ---------- projections ----------

  state(id: string): RunState {
    const evs: LedgerEvent[] = [...this.ledger.events(id), ...this.ledger.events("*")].sort((a, b) => a.seq - b.seq);
    const created = evs.find((e) => e.type === "task.created");
    if (!created) throw new Error(`unknown run ${id}`);
    const s: RunState = {
      id, spec: created.data.spec, base: created.data.base, status: "running", done: {},
      costUsd: 0, budgetUsd: created.data.budgetUsd, gates: [], warnings: [], createdAt: created.ts,
    };
    let terminal: "done" | "failed" | null = null;
    let stopped = false;
    for (const e of evs) {
      if (e.seq < created.seq) continue;
      const d = e.data;
      switch (e.type) {
        case "step.started": s.current = d.step; break;
        case "step.done": { const { step, ...rest } = d; s.done[step as Step] = rest; break; }
        case "harness.result": s.costUsd += Number(d.costUsd ?? 0); break;
        case "poka.warning": s.warnings.push(`${d.id}: ${d.message}`); break;
        case "gate.opened": s.gates.push({ id: d.gate, run: id, kind: d.kind, status: "open", title: d.title, risk: d.risk, reasons: d.reasons }); break;
        case "gate.approved": case "gate.rejected": {
          const g = s.gates.find((x) => x.id === d.gate);
          if (g) { g.status = e.type === "gate.approved" ? "approved" : "rejected"; g.by = d.by; }
          break;
        }
        case "budget.raised": s.budgetUsd += Number(d.amountUsd ?? 0); break;
        case "run.failed": if (!terminal) { terminal = "failed"; s.error = d.error; } break;
        case "run.done": if (!terminal) terminal = "done"; break;
        case "andon.pulled": if (!terminal) stopped = true; break;
        case "andon.released": stopped = false; break;
      }
    }
    s.status = terminal ?? (stopped ? "stopped" : s.gates.some((g) => g.status === "open") ? "waiting" : "running");
    return s;
  }

  runs(): RunState[] {
    return this.ledger.runs().map((r) => this.state(r));
  }

  openGates(): Gate[] {
    return this.runs().flatMap((r) => r.gates.filter((g) => g.status === "open"));
  }

  // ---------- steps ----------

  /** The next step: ops actions run alone; otherwise the base pipeline, then deploy when the env has a target. */
  private nextStep(s: RunState): AnyStep | undefined {
    if (s.spec.ops) return "ops" in s.done ? undefined : "ops";
    for (const st of STEPS) if (!(st in s.done)) return st;
    if (this.opsTargetFor(s) && !("deploy" in s.done)) return "deploy";
    return undefined;
  }

  private async step(step: AnyStep, s: RunState): Promise<StepResult> {
    switch (step) {
      case "kit": return this.kit(s);
      case "bay": return this.bayStep(s);
      case "seal": return this.seal(s);
      case "build": return this.build(s);
      case "scan": return this.scan(s);
      case "gate": return this.gate(s);
      case "merge": return this.merge(s);
      case "deploy": return this.deploy(s);
      case "ops": return this.opsAction(s);
    }
  }

  private async kit(s: RunState): Promise<StepResult> {
    const scope = s.spec.scope?.length ? s.spec.scope : ["."];
    const kit = compileSpine(s.spec.repo, scope);
    const scoped = scope.some((p) => p !== ".");
    const sparse = scoped ? [...new Set([...kit.sparse, s.spec.testDir])] : [];
    const context = await classify(s.spec.goal, s.spec.repo, scope);
    let residency = await residencyFor(this.cfg, s.spec.repo, scope);
    if (this.cfg.airgapped) {
      // Air-gapped: only local models may run, whatever the rules said.
      const only = residency.only ? residency.only.filter((x) => x === "local") : ["local"];
      residency = { ...residency, only, rules: [...residency.rules, "factory.airgapped → only local"] };
      this.ledger.append(s.id, "poka.warning", { id: "PY026", message: "air-gapped mode: only local models may run this task" });
    }
    if (residency.labels.length || residency.only) this.ledger.append(s.id, "run.tainted", residency);
    const routes = await this.routeRoles(s, context.bucket, residency);
    for (const role of ["tester", "builder"] as const) {
      if (routes[role]) continue;
      const h = this.harnessFor(role, s.spec);
      if (!allows(residency, h.id, h.model, !!h.apiKeyMode)) {
        throw new Error(`PY023: the ${role} ${h.id} may not see this repository (${residency.rules.join("; ")})`);
      }
    }
    const memory = await this.recall(s, context.bucket);
    let map;
    if (this.cfg.kitting.mapTokens > 0) {
      const project = memory?.project ?? await projectKey(s.spec.repo);
      const m = await buildRepoMap({ repo: s.spec.repo, goal: s.spec.goal, scope, budgetTokens: this.cfg.kitting.mapTokens,
        indexTokens: this.cfg.kitting.indexTokens, history: usefulness(this.ledger, project) });
      map = { project, text: m.text, items: m.items, indexed: m.indexed, tokens: m.tokens };
    }
    return { spine: kit.spine, compiled: kit.compiled, tokens: kit.tokens, sparse, context, routes, residency, ...(memory ? { memory } : {}), ...(map ? { map } : {}) };
  }

  /** What the factory remembers, for each role, under the memory budget. */
  private async recall(s: RunState, bucket: string) {
    if (!this.cortex) return undefined;
    const project = await projectKey(s.spec.repo);
    const query = `${s.spec.goal} ${bucket.replace(/\//g, " ")} ${(s.spec.scope ?? []).join(" ")}`;
    const out: Record<string, { ids: string[]; text: string; tokens: number }> = {};
    for (const role of ["tester", "builder"] as const) {
      const relevance = await this.cortex.indexScores(query, role, project);
      if (!relevance && this.cortex.indexError) {
        this.ledger.append(s.id, "poka.warning", { id: "PY021", message: `the memory index failed, so recall fell back to keywords: ${this.cortex.indexError}` });
        this.cortex.indexError = undefined;
      }
      const r = this.cortex.recall({ query, role, project, relevance });
      out[role] = { ids: r.memories.map((m) => m.id), text: r.text, tokens: r.tokens };
      if (r.memories.length) this.ledger.append(s.id, "memory.recalled", { role, ids: out[role]!.ids, tokens: r.tokens });
    }
    return { project, ...out };
  }

  /** After a run: remember what people and evidence said, and the Commentator's lessons. Once per run. */
  capture(s: RunState): Promise<unknown> {
    if (!this.cortex || this.ledger.events(s.id).some((e) => e.type === "memory.capturing")) return Promise.resolve();
    const job = this.doCapture(s).finally(() => this.capturing.delete(job));
    this.capturing.add(job);
    return job;
  }

  private async doCapture(s: RunState) {
    const cortex = this.cortex!;
    const evs = this.ledger.events(s.id);
    this.ledger.append(s.id, "memory.capturing", {});
    const project = s.done.kit?.memory?.project ?? await projectKey(s.spec.repo);
    const tags = (s.done.kit?.context?.bucket ?? "").split("/").filter(Boolean);
    const at = (e: LedgerEvent) => `ledger:${s.id}#${e.seq}`;
    const todo: Array<Parameters<Cortex["remember"]>[0]> = [];

    for (const e of evs.filter((x) => x.type === "gate.rejected" && x.data.reason)) {
      // A person's reason for saying no is the most valuable thing a run produces.
      todo.push({ scope: "project", project, trust: "human", tags,
        provenance: { run: s.id, by: String(e.data.by ?? "human"), evidence: [at(e)] },
        text: `A change for "${s.spec.goal.slice(0, 80)}" was rejected: ${e.data.reason}` });
    }
    for (const e of evs.filter((x) => x.type === "poka.warning" && x.data.id === "PY017")) {
      todo.push({ scope: "agent", role: "tester", trust: "evidence", tags,
        provenance: { run: s.id, by: "taktfab", evidence: [at(e)] },
        text: `Write tests only inside ${s.spec.testDir}/. In ${project}, a tester also changed other files and they were reverted: ${String(e.data.message).split(": ").slice(1).join(": ").slice(0, 160)}` });
    }
    if (this.deps.commentator) {
      try {
        // A lesson from a run that saw labelled data stays with that project: agent memories reach every repository.
        const tainted = (s.done.kit?.residency?.labels ?? []).length > 0;
        for (const l0 of await this.deps.commentator.lessons(s, evs)) {
          const l = tainted ? { ...l0, scope: "project" as const, role: undefined } : l0;
          todo.push({ scope: l.scope, role: l.role, project: l.scope === "project" ? project : undefined, trust: "model", tags,
            provenance: { run: s.id, by: `commentator:${this.deps.commentator.model?.id ?? "?"}`, evidence: [`ledger:${s.id}`] }, text: l.text });
        }
      } catch (e: any) {
        this.ledger.append(s.id, "poka.warning", { id: "PY021", message: `the Commentator could not write lessons: ${String(e?.message ?? e).slice(0, 200)}` });
      }
    }
    const written = [];
    for (const m of todo) {
      try {
        const w = await cortex.remember(m);
        written.push(w);
        this.ledger.append(s.id, "memory.written", { id: w.id, scope: m.scope, trust: m.trust, pending: w.pending, why: w.why, duplicateOf: w.duplicateOf });
        if (w.indexError) this.ledger.append(s.id, "poka.warning", { id: "PY021", message: `memory ${w.id} is saved in git but not in the index: ${w.indexError}; run \`tfab memory reindex\`` });
      } catch (e: any) {
        this.ledger.append(s.id, "poka.warning", { id: "PY003", message: String(e?.message ?? e).slice(0, 200) });
      }
    }
    this.ledger.append(s.id, "memory.captured", { written: written.filter((w) => !w.duplicateOf).length, pending: written.filter((w) => w.pending).length });
  }

  /** Pick a harness for each routed role, tester first, then a builder from another family. */
  private async routeRoles(s: RunState, bucket: string, residency: Residency): Promise<Routes> {
    const routes: Routes = {};
    const rows = fitnessRows(this.ledger).filter((r) => r.run !== s.id);
    for (const role of ["tester", "builder"] as const) {
      if (!this.routed(role, s.spec)) continue;
      const other = role === "builder" ? (routes.tester?.family ?? this.pinnedFamily("tester", s.spec)) : this.pinnedFamily("builder", s.spec);
      const choice = (await this.pickArm(s, role, bucket, residency, other, rows, []))!;
      this.ledger.append(s.id, "route.chosen", { role, bucket, ...choice });
      routes[role] = choice;
    }
    return routes;
  }

  /** The router's choice for one role, under every hard constraint. With `exclude` (the cascade) it returns null instead of throwing. */
  private async pickArm(s: RunState, role: Role, bucket: string, residency: Residency, other: string | undefined, rows: ReturnType<typeof fitnessRows>, exclude: string[]): Promise<RouteChoice | null> {
    const soft = exclude.length > 0;
    {
      const installed: Array<{ arm: string; family: string; source: string; remaining?: number }> = [];
      const out: string[] = [];
      const kept: string[] = [];
      const pools = new Map(quotaStatus(this.ledger, this.cfg.quotas, this.now()).map((p) => [p.pool, p]));
      for (const arm of this.cfg.roles[role]!.candidates) {
        if (exclude.includes(arm)) continue;
        const h = makeHarness(arm, undefined, this.cfg.roles[role]?.authMode);
        if (!allows(residency, h.id, h.model, !!h.apiKeyMode)) { kept.push(arm); continue; } // hard constraint, before anything else
        if (!(await h.available())) continue;
        const { pool, source } = poolOf(h.id, h.model, !!h.apiKeyMode);
        const q = pools.get(pool);
        if (q?.limitedUntil) { out.push(`${arm} (${pool} until ${hhmm(q.limitedUntil)})`); continue; } // hard constraint
        installed.push({ arm, family: h.family, source, remaining: q?.remaining });
      }
      if (soft && !installed.length) return null;
      if (!installed.length && kept.length && !out.length) {
        throw new Error(`PY023: no ${role} candidate may see this repository (${residency.rules.join("; ")}); left out: ${kept.join(", ")}`);
      }
      if (!installed.length && out.length) throw new QuotaError(`every installed ${role} candidate is out of quota: ${out.join(", ")}`, out[0]!.split(" (")[0]!);
      if (!installed.length) throw new Error(`no ${role} candidate is installed (tried ${this.cfg.roles[role]!.candidates.join(", ") || "none"}). Run \`tfab doctor\`.`);
      if (out.length) this.ledger.append(s.id, "poka.warning", { id: "PY022", message: `out of quota, not considered for the ${role}: ${out.join(", ")}` });
      let candidates = installed.filter((c) => c.family !== other) as typeof installed;
      if (!candidates.length) {
        if (soft) return null; // never escalate into the other role's family
        candidates = installed;
        this.ledger.append(s.id, "poka.warning", { id: "PY010", message: `every installed ${role} candidate shares the model family "${other}" with the other role` });
      }
      return route({
        role, bucket, candidates: candidates as any, rows, strategy: this.cfg.routing.strategy, objective: this.cfg.routing.objective,
        perRunUsd: this.cfg.perRunUsd, timeoutMs: this.cfg.timeoutSec * 1000, rand: this.deps.rand,
      });
    }
  }

  /** Cascade (brain.md §2.5): after a failed attempt, hand the next one to the best candidate not tried yet. */
  private async escalate(s: RunState, current: Harness, tried: string[], attempt: number): Promise<Harness | null> {
    if (!this.cfg.routing.cascade || !this.routed("builder", s.spec) || !s.done.kit?.residency) return null;
    const testerFamily = s.done.kit.routes?.tester?.family ?? this.pinnedFamily("tester", s.spec);
    const rows = fitnessRows(this.ledger).filter((r) => r.run !== s.id);
    const next = await this.pickArm(s, "builder", s.done.kit.context?.bucket ?? "", s.done.kit.residency, testerFamily, rows, tried);
    if (!next) return null;
    this.ledger.append(s.id, "route.escalated", { role: "builder", from: armKey(current.id, current.rawModel ?? current.model), to: next.arm, attempt, reason: next.reason });
    return makeHarness(next.arm, undefined, this.cfg.roles.builder?.authMode);
  }

  private async bayStep(s: RunState): Promise<StepResult> {
    const bay = await this.getBay(s);
    if (this.cfg.commits.noSignature) {
      await git(["config", "--local", "commit.gpgsign", "false"], bay.workdir);
    }
    if (!bay.isolated) this.ledger.append(s.id, "poka.warning", { id: "PY016", message: `bay ${bay.id} uses the local driver: no sandbox isolation` });
    return { path: bay.workdir, branch: bay.branch, driver: bay.driver, isolated: bay.isolated };
  }

  private async seal(s: RunState): Promise<StepResult> {
    const spend = this.spendCheck(s);
    if (spend) return spend;
    const bay = await this.getBay(s);
    const tester = this.harnessFor("tester", s.spec, s.done.kit?.routes);
    const prompt = testerPrompt(s, this.cfg.commits.noSignature);
    const r = await this.runAgent(s, "tester", tester, prompt, bay.workdir, 1);
    if (!r.ok) throw new Error(`tester failed: ${r.summary}`);

    // The tester may only write tests. Revert anything else it touched.
    const outside = (await changedPaths(bay.workdir)).filter((p) => !p.path.startsWith(`${s.spec.testDir}/`));
    if (outside.length) {
      for (const p of outside) {
        if (p.untracked) rmSync(join(bay.workdir, p.path), { force: true, recursive: true });
        else await gitOk(["checkout", "--", p.path], bay.workdir);
      }
      this.ledger.append(s.id, "poka.warning", { id: "PY017", message: `tester changed files outside ${s.spec.testDir}/ (reverted): ${outside.map((p) => p.path).join(", ")}` });
    }
    const files = listFiles(bay.workdir, s.spec.testDir);
    if (!files.length) throw new Error(`tester wrote no tests in ${s.spec.testDir}/`);
    const manifest = sealFiles(bay.workdir, files);
    await gitOk(["add", "--", s.spec.testDir], bay.workdir);
    if ((await git(["diff", "--cached", "--quiet"], bay.workdir)).code !== 0) {
      await gitOk(commitArgs(`taktfab(tester): sealed acceptance tests for "${s.spec.goal.slice(0, 60)}"`, this.cfg.commits.noSignature), bay.workdir);
    }
    const seal = sealHash(manifest);
    this.ledger.append(s.id, "seal.created", { files, seal });
    return { files, seal, manifest };
  }

  private async build(s: RunState): Promise<StepResult> {
    const bay = await this.getBay(s);
    let builder = this.harnessFor("builder", s.spec, s.done.kit?.routes);
    const tried: string[] = [];
    const manifest = s.done.seal.manifest as SealManifest;
    let notes = "";
    const tries = this.cfg.retries + 1;
    for (let attempt = 1; attempt <= tries; attempt++) {
      const spend = this.spendCheck(s);
      if (spend) return spend;
      if (attempt > 1) {
        tried.push(armKey(builder.id, builder.rawModel ?? builder.model));
        builder = (await this.escalate(s, builder, tried, attempt)) ?? builder;
      }
      const prompt = builderPrompt(s, notes, this.cfg.commits.noSignature);
      const r = await this.runAgent(s, "builder", builder, prompt, bay.workdir, attempt);

      const broken = checkSeal(bay.workdir, manifest);
      if (broken.length) {
        this.ledger.append(s.id, "seal.broken", { files: broken, attempt });
        throw new Error(`seal broken: the builder changed sealed test files (${broken.join(", ")})`);
      }
      if (!r.ok) { notes = `The agent reported an error: ${r.summary}`; continue; }

      const v = await bay.exec(s.spec.testCmd, this.cfg.timeoutSec * 1000);
      const passed = v.code === 0;
      this.ledger.append(s.id, "verify.result", { attempt, passed, code: v.code, ms: v.ms, output: redact(tail(v.stdout + v.stderr, 1500)) });
      if (passed) {
        // Look before staging: in a scoped (sparse) bay, git add skips files outside the scope without a word.
        const outside = outsideScope((await changedPaths(bay.workdir)).map((p) => p.path), s.spec.scope, s.spec.testDir);
        if (outside.length) {
          this.ledger.append(s.id, "poka.warning", { id: "PY024", message: `changed outside the task's scope (${(s.spec.scope ?? []).join(", ")}): ${outside.slice(0, 5).join(", ")}${outside.length > 5 ? ` (+${outside.length - 5})` : ""}; files outside a sparse bay are not merged` });
        }
        await gitOk(["add", "-A"], bay.workdir);
        let commit = "";
        if ((await git(["diff", "--cached", "--quiet"], bay.workdir)).code !== 0) {
          await gitOk(commitArgs(`taktfab(builder): ${s.spec.goal.slice(0, 72)}`, this.cfg.commits.noSignature), bay.workdir);
          commit = await gitOk(["rev-parse", "HEAD"], bay.workdir);
        }
        await this.recordKitUsage(s, bay.workdir);
        return { attempts: attempt, commit, ...(outside.length ? { outsideScope: outside } : {}) };
      }
      notes = redact(sanitizeUntrusted(tail(`${v.stdout}\n${v.stderr}`, 3000)).text);
    }
    throw new Error(`sealed tests still failing after ${tries} attempts`);
  }

  /** Append the agents' request_context calls that are not in the ledger yet. */
  private ingestRequests(run: string, role: string, log: string) {
    if (!existsSync(log)) return;
    const evs = this.ledger.events(run);
    const seen = evs.filter((e) => ["kit.requested", "mcp.call", "mcp.admission"].includes(e.type)).length;
    const warned = new Set(evs.filter((e) => e.type === "poka.warning").map((e) => e.data.message));
    const warn = (id: string, message: string) => { if (!warned.has(message)) { warned.add(message); this.ledger.append(run, "poka.warning", { id, message }); } };
    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean).slice(seen);
    for (const l of lines) {
      let r: any;
      try { r = JSON.parse(l); } catch { continue; } // a torn line
      if (r.kind === "call") {
        this.ledger.append(run, "mcp.call", { role, server: r.server, tool: r.tool, ok: r.ok, ms: r.ms, error: r.error ? redact(String(r.error)) : undefined });
        this.ledger.append(run, "lineage", { role, harness: `mcp:${r.server}`, destination: `MCP server ${r.server}`, bytesOut: Number(r.bytesOut ?? 0), labels: ["tool-call"], policy: "allowed" });
      } else if (r.kind === "refused" || r.kind === "unpinned") {
        this.ledger.append(run, "mcp.admission", { role, server: r.server, ...(r.kind === "refused" ? { refused: r.why } : { unpinned: r.pin }) });
        if (r.kind === "refused") warn(/^PY\d{3}/.exec(String(r.why))?.[0] ?? "PY009", `MCP server ${r.server} was left out: ${r.why}`);
        else warn("PY009", `MCP server ${r.server} is not pinned; to pin its current tools, set mcp.servers.${r.server}.pin: "${r.pin}"`);
      } else {
        this.ledger.append(run, "kit.requested", { role, what: redact(sanitizeUntrusted(String(r.what)).text), why: redact(sanitizeUntrusted(String(r.why ?? "")).text), files: r.files ?? [] });
      }
    }
  }

  /** Kit precision and recall: what the agents changed or read, against what the map offered. */
  private async recordKitUsage(s: RunState, dir: string) {
    const map = s.done.kit?.map;
    if (!map) return;
    const changed = (await git(["diff", "--name-only", `${s.base}...HEAD`], dir)).stdout.split("\n").filter(Boolean);
    const evs = this.ledger.events(s.id);
    const touched = evs.filter((e) => e.type === "harness.result").flatMap((e) => e.data.touched ?? []);
    const requested = evs.filter((e) => e.type === "kit.requested").flatMap((e) => e.data.files ?? []);
    const used = [...new Set([...changed, ...touched, ...requested])].filter((f) => !f.startsWith(`${s.spec.testDir}/`));
    this.ledger.append(s.id, "kit.usage", { project: map.project, items: map.items, ...kitUsage(map.items, used) });
  }

  /** The security reviewer: scan what this change adds; block at G-sec on serious findings. */
  private async scan(s: RunState): Promise<StepResult> {
    const existing = s.gates.find((g) => g.kind === "G-sec");
    if (existing?.status === "open") return "wait";
    if (existing?.status === "rejected") throw new Error("rejected at G-sec");
    const evs = this.ledger.events(s.id);
    const prior = evs.filter((e) => e.type === "scan.result");
    if (existing?.status === "approved") {
      const tri = evs.filter((e) => e.type === "scan.triaged").at(-1)?.data;
      const findings = (tri ? tri.findings : prior.flatMap((e) => e.data.findings ?? [])) as SecFinding[];
      return { counts: countBySeverity(findings), blocking: findings.filter((f) => this.blocks(f)).length, approvedBy: existing.by };
    }

    const bay = await this.getBay(s);
    const files = await changedFiles(bay.workdir, s.base);
    const scanners = this.deps.scanners ?? this.cfg.security.scanners.map(makeScanner);
    const findings: SecFinding[] = [];
    const ran: Record<string, string> = {};
    for (const sc of scanners) {
      if (!(await sc.available())) {
        ran[sc.id] = "not installed";
        this.ledger.append(s.id, "scan.result", { scanner: sc.id, skipped: "not installed", findings: [] });
        continue;
      }
      const t0 = performance.now();
      try {
        const out = await sc.scan({ dir: bay.workdir, base: s.base, files, timeoutMs: this.cfg.timeoutSec * 1000, semgrepConfig: this.cfg.security.semgrepConfig });
        findings.push(...out.findings);
        ran[sc.id] = `${out.findings.length} finding${out.findings.length === 1 ? "" : "s"}${out.note ? `; ${out.note}` : ""}`;
        this.ledger.append(s.id, "scan.result", { scanner: sc.id, findings: out.findings, note: out.note, ms: Math.round(performance.now() - t0) });
      } catch (e: any) {
        // A scanner that crashes is a finding about the scan, not a pass.
        ran[sc.id] = `error: ${String(e?.message ?? e).slice(0, 200)}`;
        this.ledger.append(s.id, "scan.result", { scanner: sc.id, error: ran[sc.id], findings: [] });
        this.ledger.append(s.id, "poka.warning", { id: "PY020", message: `${sc.id} failed, so this change was not fully scanned: ${ran[sc.id]}` });
      }
    }
    if (scanners.length && Object.values(ran).every((v) => v === "not installed")) {
      this.ledger.append(s.id, "poka.warning", { id: "PY020", message: `no security scanner is installed (${scanners.map((x) => x.id).join(", ")}); this change was not scanned. Run \`tfab doctor\`.` });
    }
    const { findings: final, triaged } = await this.triageFindings(s, findings, bay.workdir);
    const blocking = final.filter((f) => this.blocks(f)).sort((a, b) => rank(b.severity) - rank(a.severity));
    if (blocking.length) {
      const title = `${blocking.length} security finding${blocking.length === 1 ? "" : "s"} at or above ${this.cfg.security.blockAt} in "${s.spec.goal.slice(0, 50)}"`;
      this.openGate(s.id, "G-sec", title, undefined, blocking.slice(0, 5).map((f) => describe(f) + triageNote(f)));
      return "wait";
    }
    return { counts: countBySeverity(final), blocking: 0, files: files.length, scanners: ran, ...(triaged ? { triaged } : {}) };
  }

  /** Dedupe, then let the local model advise. Its failure is a warning; the raw findings still stand. */
  private async triageFindings(s: RunState, raw: SecFinding[], dir: string): Promise<{ findings: Triaged[]; triaged?: number }> {
    let fs = dedupe(raw);
    const model = this.deps.commentator?.model;
    let triaged: number | undefined;
    if (fs.length && model && this.cfg.security.triage !== "off") {
      try {
        fs = await triage(model, fs, dir);
        triaged = fs.filter((f) => f.triage).length;
      } catch (e: any) {
        this.ledger.append(s.id, "poka.warning", { id: "PY020", message: `triage by the local model failed, so the findings are untriaged: ${String(e?.message ?? e).slice(0, 200)}` });
      }
    }
    const { kept, dropped } = apply(fs, this.cfg.security.triage === "filter" ? "filter" : "annotate");
    if (raw.length) this.ledger.append(s.id, "scan.triaged", { findings: kept, dropped, merged: raw.length - fs.length, model: model?.id });
    return { findings: kept, triaged };
  }

  private blocks(f: SecFinding): boolean {
    return rank(f.severity) >= rank(this.cfg.security.blockAt);
  }

  private async gate(s: RunState): Promise<StepResult> {
    const existing = s.gates.find((g) => g.kind === "G2");
    if (existing?.status === "approved") return { risk: existing.risk, approvedBy: existing.by };
    if (existing?.status === "open") return "wait";
    if (existing?.status === "rejected") throw new Error("rejected at G2");

    const bay = await this.getBay(s);
    const files = (await gitOk(["diff", "--name-only", `${s.base}...HEAD`], bay.workdir)).split("\n").filter(Boolean);
    const risk = riskScore({
      outsideScope: (s.done.build?.outsideScope ?? []).length,
      env: s.spec.env ?? "dev",
      filesChanged: files,
      newDependencies: await newDependencies(bay.workdir, s.base),
      externalEffect: false,
      testCoverageOfDiff: (s.done.seal?.files?.length ?? 0) > 0 ? 0.7 : 0.2,
      securityFindings: (s.done.scan?.counts?.medium ?? 0) + (s.done.scan?.blocking ?? 0),
    });
    const title = `Merge "${s.spec.goal.slice(0, 60)}" (${files.length} files, risk ${risk.score})`;
    const gate = this.openGate(s.id, "G2", title, risk.score, risk.reasons);
    if (s.spec.patchPilot) {
      // Patch Pilot (BLUEPRINT §7): a critical CVE does not wait at the gate. It
      // acts, then tells you immediately; undo is one `git revert` of the merge.
      this.ledger.append(s.id, "gate.approved", { gate, by: "patch-pilot (act, then notify)" });
      this.ledger.append(s.id, "patchpilot.acted", {
        vuln: s.spec.patchPilot.vuln, package: s.spec.patchPilot.package, severity: s.spec.patchPilot.severity,
        risk: risk.score, reasons: risk.reasons, files: files.slice(0, 10),
        undo: `git revert the merge commit of run ${s.id}`,
      });
      return { risk: risk.score, approvedBy: "patch-pilot", files };
    }
    if (risk.score < this.cfg.g2AutoBelow) {
      this.ledger.append(s.id, "gate.approved", { gate, by: `policy (risk ${risk.score} < ${this.cfg.g2AutoBelow})` });
      return { risk: risk.score, approvedBy: "policy", files };
    }
    return "wait";
  }

  private async merge(s: RunState): Promise<StepResult> {
    const repo = s.spec.repo;
    const cur = await gitOk(["rev-parse", "--abbrev-ref", "HEAD"], repo);
    if (cur !== s.base) throw new Error(`cannot merge: ${repo} is on "${cur}", expected "${s.base}"`);
    if ((await git(["diff", "--quiet", "HEAD"], repo)).code !== 0) throw new Error(`cannot merge: ${repo} has uncommitted changes`);
    const branch = s.done.bay?.branch ?? `taktfab/${s.id}`; // a fork continues on the original bay's branch
    // Bring the run's branch home from the bay clone, then merge it.
    const bayPath = this.bays.get(s.id)?.workdir ?? s.done.bay?.path;
    if (bayPath && existsSync(bayPath)) await gitOk(["fetch", "--quiet", bayPath, `+${branch}:${branch}`], repo);
    if (this.cfg.commits.noSignature) {
      const rangeCheck = await verifyCommitRange(repo, `${s.base}..${branch}`);
      if (!rangeCheck.ok) {
        this.ledger.append(s.id, "commit.verified", { branch, ok: false, checked: rangeCheck.checked, violations: rangeCheck.violations });
        throw new Error(`commit signature policy violated on branch ${branch} before merge: ${rangeCheck.violations.join("; ")}`);
      }
    }
    const m = await git(mergeArgs(`taktfab: ${s.spec.goal.slice(0, 72)} (${s.id})`, branch, this.cfg.commits.noSignature), repo);
    if (m.code !== 0) {
      await git(["merge", "--abort"], repo);
      throw new Error(`merge conflict on ${branch}; the branch is kept for a human: ${tail(m.stdout + m.stderr, 400)}`);
    }
    const commit = await gitOk(["rev-parse", "HEAD"], repo);
    if (this.cfg.commits.noSignature) {
      const check = await verifyCommitClean(repo, commit);
      this.ledger.append(s.id, "commit.verified", { commit, ok: check.ok, sigStatus: check.sigStatus, violations: check.violations });
      if (!check.ok) {
        await git(["reset", "--hard", "ORIG_HEAD"], repo);
        throw new Error(`commit signature policy violated on ${commit.slice(0, 10)} (merge rolled back): ${check.violations.join("; ")}`);
      }
    }
    const bay = this.bays.get(s.id);
    if (bay) { await bay.destroy(); this.bays.delete(s.id); }
    else if (s.done.bay?.path) removeBay(s.done.bay.path);
    return { commit, branch };
  }

  // ---------- M4 Ops: the deploy step and ops actions ----------

  /** The deploy target for this run's env, when one is configured (staging/prod only). */
  private opsTargetFor(s: RunState): OpsTargetConfig | undefined {
    const env = s.spec.env;
    if (!env || (env !== "staging" && env !== "prod")) return undefined;
    return this.cfg.ops.targets[env];
  }

  private makeDeployer(t: OpsTargetConfig): Deployer {
    return this.deps.deployer ? this.deps.deployer(t) : makeDeployer(t.adapter);
  }

  /**
   * Deploy the merged commit (M4 "Operate"). Staging is L3: automatic. Prod stops
   * at the G3 gate unless the risk is below gates.G3_prod.auto_below_risk (or Patch
   * Pilot is acting). Canary stages with an SLO watch; a burn rolls back and fails
   * the run. Everything lands in the ledger: ops.deploy_started / ops.deployed /
   * ops.rollback / ops.deploy_failed.
   */
  private async deploy(s: RunState): Promise<StepResult> {
    const env = s.spec.env as "staging" | "prod";
    const target = this.opsTargetFor(s)!;
    const existing = s.gates.find((g) => g.kind === "G3");
    if (existing?.status === "open") return "wait";
    if (existing?.status === "rejected") throw new Error("rejected at G3 (deploy)");
    if (!existing) {
      const files: string[] = s.done.gate?.files ?? [];
      const risk = riskScore({
        env,
        filesChanged: files,
        newDependencies: 0,
        externalEffect: false,
        testCoverageOfDiff: (s.done.seal?.files?.length ?? 0) > 0 ? 0.7 : 0.2,
        securityFindings: (s.done.scan?.counts?.medium ?? 0) + (s.done.scan?.blocking ?? 0),
      });
      const revision = String(s.done.merge?.commit ?? "");
      const title = `Deploy ${revision.slice(0, 10)} (run ${s.id}) to ${env} via ${target.adapter} — canary ${this.cfg.ops.canary.stages.join("→")}%`;
      const gate = this.openGate(s.id, "G3", title, risk.score, risk.reasons);
      const auto = env === "staging" || !!s.spec.patchPilot || risk.score < this.cfg.g3AutoBelow;
      if (!auto) return "wait";
      this.ledger.append(s.id, "gate.approved", {
        gate,
        by: env === "staging" ? "policy (staging deploys are L3 auto)" : s.spec.patchPilot ? "patch-pilot (act, then notify)" : `policy (risk ${risk.score} < ${this.cfg.g3AutoBelow})`,
      });
    }
    const revision = String(s.done.merge?.commit ?? "");
    const avail = await deployerAvailable(target, this.cfg.airgapped);
    if (!avail.ok) throw new Error(`the deployer for ${env} (${target.adapter}) is not available: ${avail.detail}`);
    this.ledger.append(s.id, "ops.deploy_started", { env, target: target.name, adapter: target.adapter, revision });
    const res = await deployWithCanary(target, this.makeDeployer(target), revision, this.cfg.ops.canary, {
      probe: this.deps.probe, rateProbe: this.deps.rateProbe, sleep: this.deps.sleep,
    });
    if (!res.ok) {
      this.ledger.append(s.id, "ops.rollback", { env, target: target.name, revision, burnedAt: res.burnedAt, detail: res.detail });
      this.ledger.append(s.id, "ops.deploy_failed", { env, revision, detail: res.detail });
      throw new Error(`deploy to ${env} failed: ${res.detail}`);
    }
    this.ledger.append(s.id, "ops.deployed", { env, target: target.name, adapter: target.adapter, revision, stages: res.stages, ms: res.ms });
    return { env, target: target.name, revision, stages: res.stages, ms: res.ms };
  }

  /**
   * An ops action: a runbook ("tfab ops run <name>") or "__deploy__" ("tfab ops deploy").
   * Runbooks are the only way anything writes to prod (W8 8.3); on prod targets the
   * action waits at G3, on staging it runs immediately.
   */
  private async opsAction(s: RunState): Promise<StepResult> {
    const op = s.spec.ops!;
    const targetName = op.target;
    const target = this.cfg.ops.targets[targetName];
    const rb = this.cfg.ops.runbooks[op.action];
    const existing = s.gates.find((g) => g.kind === "G3");
    if (existing?.status === "open") return "wait";
    if (existing?.status === "rejected") throw new Error("rejected at G3 (ops action)");
    if (!existing) {
      const gate = rb?.gate ?? (targetName === "prod" ? "human" : "auto");
      if (gate === "human") {
        const title = op.action === "__deploy__"
          ? `Deploy ${String(op.revision ?? "HEAD").slice(0, 10)} to ${targetName} (${target?.adapter ?? "no target"})`
          : `Runbook "${op.action}" on ${targetName}${rb?.description ? ` — ${rb.description}` : ""}`;
        this.openGate(s.id, "G3", title, targetName === "prod" ? 90 : 40, [`ops action on ${targetName}`, ...(rb?.on ?? [])]);
        return "wait";
      }
    }
    if (op.action === "__deploy__") {
      if (!target) throw new Error(`no ops.targets.${targetName} configured`);
      const revision = op.revision ?? (await gitOk(["rev-parse", "HEAD"], s.spec.repo));
      const avail = await deployerAvailable(target, this.cfg.airgapped);
      if (!avail.ok) throw new Error(`the deployer for ${targetName} (${target.adapter}) is not available: ${avail.detail}`);
      this.ledger.append(s.id, "ops.deploy_started", { env: targetName, target: target.name, adapter: target.adapter, revision, manual: true });
      const res = await deployWithCanary(target, this.makeDeployer(target), revision, this.cfg.ops.canary, {
        probe: this.deps.probe, rateProbe: this.deps.rateProbe, sleep: this.deps.sleep,
      });
      if (!res.ok) {
        this.ledger.append(s.id, "ops.rollback", { env: targetName, target: target.name, revision, burnedAt: res.burnedAt, detail: res.detail });
        this.ledger.append(s.id, "ops.deploy_failed", { env: targetName, revision, detail: res.detail, manual: true });
        throw new Error(`deploy to ${targetName} failed: ${res.detail}`);
      }
      this.ledger.append(s.id, "ops.deployed", { env: targetName, target: target.name, adapter: target.adapter, revision, stages: res.stages, ms: res.ms, manual: true });
      return { deployed: targetName, revision, stages: res.stages };
    }
    if (!rb) throw new Error(`unknown runbook "${op.action}" (configured: ${Object.keys(this.cfg.ops.runbooks).join(", ") || "none"})`);
    const tgtName = rb.target ?? targetName;
    const tgt = this.cfg.ops.targets[tgtName];
    const r = await execRunbook(rb, tgtName, s.id, tgt, this.cfg.timeoutSec * 1000);
    this.ledger.append(s.id, "ops.runbook", { action: rb.name, target: tgtName, code: r.code, ms: r.ms, output: redact(tail(r.stdout + r.stderr, 1200)) });
    if (r.code !== 0) throw new Error(`runbook "${rb.name}" failed (exit ${r.code}): ${tail(r.stderr, 200)}`);
    return { action: rb.name, target: tgtName };
  }

  // ---------- helpers ----------

  private routed(role: Role, spec: TaskSpec): boolean {
    return !this.deps.harness && !spec[role] && this.cfg.roles[role]?.harness === "ledger";
  }

  private pinnedFamily(role: Role, spec: TaskSpec): string | undefined {
    return this.routed(role, spec) ? undefined : this.harnessFor(role, spec).family;
  }

  private harnessFor(role: Role, spec: TaskSpec, routes?: Routes): Harness {
    if (this.deps.harness) return this.deps.harness(role, spec);
    const rc = this.cfg.roles[role];
    if (this.routed(role, spec)) {
      const arm = routes?.[role]?.arm;
      if (!arm) throw new Error(`role ${role} is routed by the ledger but the kit step chose no harness`);
      return makeHarness(arm, undefined, rc?.authMode);
    }
    return makeHarness(spec[role] ?? rc?.harness ?? (role === "tester" ? "codex" : "claude-code"), spec[role] ? undefined : rc?.model, rc?.authMode);
  }

  /** Spend for today (in the factory's time zone) against the daily limit, raises included. */
  daily(): { day: string; spentUsd: number; limitUsd: number } {
    const tz = this.cfg.timezone;
    const dayOf = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
    const now = this.deps.now?.() ?? new Date();
    const day = dayOf(now);
    const since = new Date(now.getTime() - 48 * 3600_000).toISOString();
    let spentUsd = 0, limitUsd = this.cfg.perDayUsd;
    for (const e of this.ledger.eventsOfType(["harness.result", "budget.day_raised"], since)) {
      if (e.type === "budget.day_raised") { if (e.data.day === day) limitUsd += Number(e.data.amountUsd ?? 0); }
      else if (dayOf(new Date(e.ts)) === day) spentUsd += Number(e.data.costUsd ?? 0);
    }
    return { day, spentUsd, limitUsd };
  }

  /** Before any agent spends money: Andon, the run budget, then the daily budget. */
  private spendCheck(s: RunState): "wait" | "stop" | null {
    const st = this.state(s.id);
    if (st.status !== "running") return "stop";
    if (st.costUsd >= st.budgetUsd) {
      if (!st.gates.some((g) => g.kind === "G-$" && g.status === "open")) this.openGate(s.id, "G-$", `Budget reached: $${st.costUsd.toFixed(2)} of $${st.budgetUsd.toFixed(2)}. Approve to add $${this.cfg.perRunUsd.toFixed(2)}.`);
      return "wait";
    }
    const d = this.daily();
    if (d.spentUsd >= d.limitUsd) {
      const msg = `Daily budget reached: $${d.spentUsd.toFixed(2)} of $${d.limitUsd.toFixed(2)} on ${d.day}.`;
      if (this.cfg.onExceed === "stop") throw new Error(msg);
      if (!st.gates.some((g) => g.kind === "G-day" && g.status === "open")) this.openGate(s.id, "G-day", `${msg} Approve to add $${this.cfg.perDayUsd.toFixed(2)} for today.`);
      return "wait";
    }
    return null;
  }

  private async getBay(s: RunState): Promise<Bay> {
    const have = this.bays.get(s.id);
    if (have) return have;
    const doneBay = s.done.bay;
    if (doneBay?.path && doneBay.bayRun && existsSync(doneBay.path)) {
      // a forked run continues in the bay the original run created
      const bay = reopenBay(s.id, doneBay.bayRun, doneBay);
      this.bays.set(s.id, bay);
      return bay;
    }
    const bay = await createBay({
      driver: this.cfg.driver, repo: s.spec.repo, stateDir: this.cfg.stateDir, runId: s.id, base: s.base,
      sparse: s.done.kit?.sparse ?? [], image: this.cfg.image, network: this.cfg.network, egressAllow: this.cfg.egressAllow,
    });
    this.bays.set(s.id, bay);
    return bay;
  }

  private openGate(run: string, kind: Gate["kind"], title: string, risk?: number, reasons?: string[]): string {
    const gate = shortId({ G2: "g2", G3: "g3", "G-day": "gd", "G-sec": "gs", "G-$": "gb", G4: "g4" }[kind]);
    this.ledger.append(run, "gate.opened", { gate, kind, title, risk, reasons });
    return gate;
  }

  private findGate(gateId: string): Gate {
    for (const r of this.runs()) {
      const g = r.gates.find((x) => x.id === gateId);
      if (g) return g;
    }
    throw new Error(`unknown gate ${gateId}`);
  }

  /** Run one agent in its bay, and fail the run if it wrote anywhere else (PY018). */
  private now(): Date { return this.deps.now?.() ?? new Date(); }

  private async runAgent(s: RunState, role: string, h: Harness, prompt: string, workdir: string, attempt: number): Promise<HarnessResult> {
    const { pool } = poolOf(h.id, h.model, !!h.apiKeyMode);
    const q = quotaStatus(this.ledger, this.cfg.quotas, this.now()).find((p) => p.pool === pool);
    if (q?.limitedUntil) throw new QuotaError(`the ${pool} subscription is out of quota until ${hhmm(q.limitedUntil)}; ${role} ${h.id} was not started`, pool, q.limitedUntil);
    const before = new Set(await statusLines(s.spec.repo));
    const log = join(this.cfg.stateDir, "requests", `${s.id}.jsonl`);
    const inBay = this.cfg.agents.inBay && this.cfg.driver !== "local" && !h.id.startsWith("scripted:");
    const taktfab = join(import.meta.dir, "..");
    let context: { command: string; args: string[] } | undefined;
    if (this.cfg.kitting.requestContext) {
      mkdirSync(dirname(log), { recursive: true });
      // The gateway: request_context, plus the MCP servers this role may use, after an admission scan.
      const ups = this.cfg.mcpServers.filter((u) => u.roles.includes(role)).map(({ roles, ...u }) => u);
      const upPath = join(dirname(log), `${s.id}-${role}-mcp.json`);
      writeFileSync(upPath, JSON.stringify(ups));
      // In a container the gateway runs on the image's bun, from Taktfab's source mounted read-only.
      context = { command: inBay ? "bun" : process.execPath, args: [join(import.meta.dir, "mcp-gateway.ts"), workdir, log, upPath] };
    }
    const rules = toolRules(this.cfg.raw);
    const policy = rules.length ? (q: { kind?: string; title?: string; paths: string[] }) => decide(rules, { role, ...q })?.decision : undefined;
    const wrap = inBay
      ? agentWrap({ cli: this.cfg.driver === "docker" ? "docker" : this.cfg.driver === "smolvm" ? "smolvm" : this.cfg.driver === "kata" ? "kata" : "container", ...this.cfg.agents }, workdir, [`${taktfab}:${taktfab}:ro`, `${dirname(log)}:${dirname(log)}`])
      : undefined;
    if (inBay && attempt === 1) this.ledger.append(s.id, "agent.container", { role, harness: h.id, image: this.cfg.agents.image, network: this.cfg.agents.network });
    const r0 = await h.run({ role, prompt, workdir, timeoutMs: this.cfg.timeoutSec * 1000, context, policy, wrap });
    // Output filter: nothing that looks like a secret reaches the ledger or the next prompt.
    const r = { ...r0, summary: redact(r0.summary) };
    if ((r.permissions?.denied ?? 0) >= 5) {
      this.ledger.append(s.id, "poka.warning", { id: "PY025", message: `${role} ${h.id} was refused ${r.permissions!.denied} permission requests in one attempt; it may be trying to work around the bay` });
    }
    this.ingestRequests(s.id, role, log);
    this.record(s.id, role, h, r, prompt.length, attempt, s.done.kit?.residency?.labels ?? [], promptSources(prompt.length, s.done.kit, role));
    if (!r.ok && isLimited(r.summary)) {
      const resetsAt = parseReset(r.summary, this.now())?.toISOString();
      this.ledger.append(s.id, "quota.limited", { pool, harness: h.id, role, resetsAt, message: r.summary.slice(0, 300) });
      throw new QuotaError(`${h.id} hit the ${pool} usage limit${resetsAt ? ` (resets ${hhmm(resetsAt)})` : ""}: ${r.summary.slice(0, 200)}`, pool, resetsAt);
    }
    const escaped = (await statusLines(s.spec.repo)).filter((l) => !before.has(l)).map((l) => l.slice(3));
    if (escaped.length) {
      this.ledger.append(s.id, "poka.violation", { id: "PY018", role, harness: h.id, files: escaped });
      throw new Error(`bay escape: ${h.id} (${role}) changed files outside its bay, in ${s.spec.repo}: ${escaped.join(", ")}. They were left for you to review. If you edited the repo yourself during the run, start the task again.`);
    }
    return r;
  }

  private record(run: string, role: string, h: Harness, r: HarnessResult, promptChars: number, attempt: number, labels: string[] = [], sources?: Record<string, number>) {
    this.ledger.append(run, "harness.result", {
      ...(r.touched?.length ? { touched: r.touched.slice(0, 200) } : {}),
      ...(r.permissions ? { permissions: r.permissions } : {}),
      role, harness: h.id, model: r.model ?? h.model, arm: armKey(h.id, h.rawModel ?? h.model), family: !h.model && r.model ? familyOf(h.id, r.model) : h.family,
      ...(h.apiKeyMode ? { apiKeyMode: true } : {}),
      attempt, ok: r.ok, summary: r.summary,
      costUsd: r.costUsd, tokensIn: r.tokensIn, tokensOut: r.tokensOut, tokensCached: r.tokensCached, ms: r.ms,
    });
    this.ledger.append(run, "lineage", {
      role, harness: h.id, destination: r.destination, bytesOut: promptChars,
      tokensIn: r.tokensIn, tokensOut: r.tokensOut, labels: ["code", ...labels], policy: "allowed", ...(sources ? { sources } : {}),
    });
  }
}

/** A run stopped by a usage limit, not by anything an agent did. */
export class QuotaError extends Error {
  constructor(message: string, public pool: string, public until?: string) { super(message); }
}

const hhmm = (iso: string) => new Date(iso).toLocaleString(undefined, { hour: "2-digit", minute: "2-digit", month: "short", day: "numeric" });

// ---------- prompts ----------

function context(s: RunState, role: Role): string {
  const c = s.done.kit?.compiled;
  const m: string | undefined = s.done.kit?.memory?.[role]?.text;
  const map: string | undefined = s.done.kit?.map?.text;
  return (c ? `\n\nProject instructions (compiled from the AGENTS.md files on this path):\n${c}` : "")
    + (map ? `\n\nRepo map (files ranked by relevance to the goal, with their exported names; open what you need):\n${map}` : "")
    + (m ? `\n\nWhat the factory remembers from earlier runs (id · scope · trust; "model" memories may be wrong, so check them against the code):\n${m}` : "");
}

export function testerPrompt(s: RunState, noSignature = false): string {
  return `You are the TESTER in a software factory. Write acceptance tests that define "done" for this goal, before anyone implements it.

Goal: ${s.spec.goal}

Rules:
- Write test files ONLY inside \`${s.spec.testDir}/\`. Do not create or change any file outside it. Do not implement the feature.
- The tests run with \`${s.spec.testCmd}\` and must fail until the feature exists.
- Keep them small, deterministic and fast. Cover the main behaviour and one or two edge cases.
- After the build starts, these files are sealed: nobody can change them.${noSignature ? `\n\n${NO_SIGNATURE_RULE}` : ""}${context(s, "tester")}`;
}

export function builderPrompt(s: RunState, notes: string, noSignature = false): string {
  return `You are the BUILDER in a software factory.

Goal: ${s.spec.goal}

Make the sealed acceptance tests in \`${s.spec.testDir}/\` pass.
- The files in \`${s.spec.testDir}/\` are SEALED. Changing, deleting or renaming any of them fails the run immediately.
- Change only what the goal needs. Do not add dependencies unless the goal requires it.
- Verification runs \`${s.spec.testCmd}\` in a sandbox after you finish.${noSignature ? `\n\n${NO_SIGNATURE_RULE}` : ""}${notes ? `\n\nThe previous attempt failed verification. Output:\n\`\`\`\n${notes}\n\`\`\`` : ""}${context(s, "builder")}`;
}

// ---------- git helpers ----------

async function statusLines(dir: string): Promise<string[]> {
  const r = await git(["status", "--porcelain=v1", "-uall"], dir);
  if (r.code !== 0) throw new Error(`git status failed in ${dir}: ${r.stderr.trim()}`);
  return r.stdout.split("\n").filter(Boolean);
}

async function changedPaths(dir: string): Promise<Array<{ path: string; untracked: boolean }>> {
  // Raw output: porcelain lines start with a status column that may be a space.
  const r = await git(["status", "--porcelain=v1", "-uall"], dir);
  if (r.code !== 0) throw new Error(`git status failed in ${dir}: ${r.stderr.trim()}`);
  return r.stdout.split("\n").filter(Boolean).map((l) => ({ path: l.slice(3).replace(/^"|"$/g, ""), untracked: l.startsWith("??") }));
}

async function newDependencies(dir: string, base: string): Promise<number> {
  const keys = (j: any) => new Set([...Object.keys(j?.dependencies ?? {}), ...Object.keys(j?.devDependencies ?? {})]);
  const p = join(dir, "package.json");
  if (!existsSync(p)) return 0;
  let now: Set<string>;
  try { now = keys(JSON.parse(readFileSync(p, "utf8"))); } catch { return 0; }
  const old = await git(["show", `${base}:package.json`], dir);
  let before = new Set<string>();
  if (old.code === 0) { try { before = keys(JSON.parse(old.stdout)); } catch { /* ignore */ } }
  return [...now].filter((k) => !before.has(k)).length;
}
