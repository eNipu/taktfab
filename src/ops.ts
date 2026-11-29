// Ops / SRE (W8, M4 "Operate"): the deploy loop after merge, runbook-only prod
// writes, the canary + SLO watch with auto-rollback, incident triage, and the
// DORA metrics — all projections of the ledger, all shell-outs through proc.ts
// so tests can fake the CLIs on PATH.
//
//   merge → deploy step (env staging|prod + ops.targets.<env>)
//     staging: L3, deploys automatically
//     prod:    stops at the G3 gate unless risk < gates.G3_prod.auto_below_risk
//     canary stages (ops.canary.stages, default [5, 25, 100]) with an SLO watch
//     between stages; a burn rolls back automatically (ops.rollback) and fails the run
import type { OpsConfig, OpsTargetConfig, RunbookConfig } from "./config";
import { isPublicUrl } from "./airgap";
import { sh, tail, type ExecResult } from "./proc";
import type { LedgerEvent } from "./ledger";

// ---------- deployers ----------

export interface DeployOpts {
  revision: string;
  canaryPercent?: number;
}

export interface DeployResult {
  ok: boolean;
  detail: string;
  ms: number;
  code?: number;
}

export interface Deployer {
  id: string;
  available(t: OpsTargetConfig): Promise<boolean>;
  deploy(t: OpsTargetConfig, o: DeployOpts): Promise<DeployResult>;
  rollback(t: OpsTargetConfig, o: { revision?: string }): Promise<DeployResult>;
}

/** "env:NAME" values resolve at run time; nothing secret is stored in the config object. */
export function resolveEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) out[k] = v.startsWith("env:") ? (process.env[v.slice(4)] ?? "") : v;
  return out;
}

const cliDeployer = (
  id: string,
  versionCmd: string[],
  deployArgs: (t: OpsTargetConfig) => string[],
  rollbackArgs: (t: OpsTargetConfig, revision?: string) => string[],
): Deployer => ({
  id,
  available: async () => (await sh(versionCmd)).code === 0,
  deploy: async (t, o) => {
    const r = await sh([...deployArgs(t)], { env: { ...resolveEnv(t.env), TAKTFAB_REVISION: o.revision, CANARY_PERCENT: String(o.canaryPercent ?? 100) } });
    return { ok: r.code === 0, detail: tail(r.stdout + r.stderr, 400), ms: r.ms, code: r.code };
  },
  rollback: async (t, o) => {
    const r = await sh(rollbackArgs(t, o.revision), { env: resolveEnv(t.env) });
    return { ok: r.code === 0, detail: tail(r.stdout + r.stderr, 400), ms: r.ms, code: r.code };
  },
});

/** Coolify over its HTTP API; webhook for anything with a deploy hook. */
class Coolify implements Deployer {
  readonly id = "coolify";
  private async call(t: OpsTargetConfig, path: string, body: unknown): Promise<DeployResult> {
    const t0 = performance.now();
    try {
      const r = await fetch(`${t.url!.replace(/\/$/, "")}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(t.apiKey ? { authorization: `Bearer ${t.apiKey}` } : {}) },
        body: JSON.stringify(body),
      });
      return { ok: r.ok, detail: `${r.status} ${(await r.text()).slice(0, 300)}`, ms: Math.round(performance.now() - t0), code: r.status };
    } catch (e: any) {
      return { ok: false, detail: String(e?.message ?? e), ms: Math.round(performance.now() - t0) };
    }
  }
  async available(t: OpsTargetConfig) {
    if (!t.url) return false;
    try {
      const r = await fetch(`${t.url.replace(/\/$/, "")}/api/v1/health`, { headers: t.apiKey ? { authorization: `Bearer ${t.apiKey}` } : {} });
      return r.ok;
    } catch {
      return false;
    }
  }
  async deploy(t: OpsTargetConfig, o: DeployOpts) {
    return this.call(t, `/api/v1/deploy?uuid=${encodeURIComponent(t.uuid ?? t.app ?? t.name)}`, { revision: o.revision, canary_percent: o.canaryPercent ?? 100 });
  }
  async rollback(t: OpsTargetConfig, o: { revision?: string }) {
    return this.call(t, `/api/v1/applications/${encodeURIComponent(t.uuid ?? t.app ?? t.name)}/rollback`, { revision: o.revision });
  }
}

class Webhook implements Deployer {
  readonly id = "webhook";
  private async call(t: OpsTargetConfig, event: string, o: DeployOpts | { revision?: string }) {
    const t0 = performance.now();
    try {
      const r = await fetch(t.url!, {
        method: "POST",
        headers: { "content-type": "application/json", ...(t.apiKey ? { "x-taktfab-secret": t.apiKey } : {}) },
        body: JSON.stringify({ event, target: t.name, ...o }),
      });
      return { ok: r.ok, detail: `${r.status} ${(await r.text()).slice(0, 300)}`, ms: Math.round(performance.now() - t0), code: r.status };
    } catch (e: any) {
      return { ok: false, detail: String(e?.message ?? e), ms: Math.round(performance.now() - t0) };
    }
  }
  available(t: OpsTargetConfig) { return Promise.resolve(!!t.url); }
  deploy(t: OpsTargetConfig, o: DeployOpts) { return this.call(t, "deploy", o); }
  rollback(t: OpsTargetConfig, o: { revision?: string }) { return this.call(t, "rollback", o); }
}

export function makeDeployer(adapter: string): Deployer {
  switch (adapter) {
    case "kamal":
      return cliDeployer("kamal", ["kamal", "version"],
        (t) => ["kamal", "deploy", ...(t.destination ? ["--destination", t.destination] : []), ...(t.app ? ["--app", t.app] : []), ...t.args],
        (t, rev) => ["kamal", "rollback", ...(rev ? [rev] : []), ...(t.destination ? ["--destination", t.destination] : []), ...t.args]);
    case "fly":
      return cliDeployer("fly", ["flyctl", "version"],
        (t) => ["flyctl", "deploy", ...(t.app ? ["--app", t.app] : []), "--remote-only", ...t.args],
        (t, rev) => ["flyctl", "rollback", ...(t.app ? ["--app", t.app] : []), ...(rev ? [rev] : []), ...t.args]);
    case "railway":
      return cliDeployer("railway", ["railway", "--version"],
        (t) => ["railway", "up", ...(t.service ? ["--service", t.service] : []), "--detach", ...t.args],
        (t, rev) => ["railway", "rollback", ...(t.service ? ["--service", t.service] : []), ...(rev ? [rev] : []), ...t.args]);
    case "coolify":
      return new Coolify();
    case "webhook":
      return new Webhook();
    default:
      throw new Error(`unknown deploy adapter "${adapter}" (kamal | fly | railway | coolify | webhook)`);
  }
}

/** The adapter CLI must exist; HTTP adapters must answer. Air-gapped: the target's URLs stay on loopback/LAN. */
export async function deployerAvailable(t: OpsTargetConfig, airgapped = false): Promise<{ ok: boolean; detail: string }> {
  if (airgapped && (isPublicUrl(t.url) || isPublicUrl(t.healthUrl) || isPublicUrl(t.errorRateUrl))) {
    return { ok: false, detail: `air-gapped mode: ops.targets.${t.name} points at a public host` };
  }
  const d = makeDeployer(t.adapter);
  if (t.adapter === "webhook" && t.url && t.healthUrl) {
    const ok = await defaultProbe(t.healthUrl);
    return { ok, detail: `${t.healthUrl} → ${ok ? "2xx" : "down"}` };
  }
  const ok = await d.available(t);
  return { ok, detail: t.adapter === "webhook" ? (t.url ?? "no url") : t.adapter === "coolify" ? `${t.url}/api/v1/health` : `${d.id} CLI on PATH` };
}

// ---------- canary + SLO watch ----------

export type Probe = (url: string) => Promise<boolean>;
export type RateProbe = (url: string) => Promise<number | undefined>;

export const defaultProbe: Probe = async (url) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return r.ok;
  } catch {
    return false;
  }
};

export const defaultRateProbe: RateProbe = async (url) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return undefined;
    const j: any = await r.json();
    const v = Number(j?.error_rate ?? j?.errorRate ?? j?.errors ?? NaN);
    return Number.isFinite(v) ? v : undefined;
  } catch {
    return undefined;
  }
};

export interface CanaryResult {
  ok: boolean;
  stages: number[];
  burnedAt?: number;
  detail: string;
  ms: number;
}

/**
 * Deploy stage by stage (ops.canary.stages, default 5 → 25 → 100). Between
 * stages, watch the target's SLO probes for ops.canary.watch; max_failures
 * consecutive failures is a burn → automatic rollback. The last stage (100%)
 * is not watched.
 */
export async function deployWithCanary(
  target: OpsTargetConfig,
  deployer: Deployer,
  revision: string,
  canary: OpsConfig["canary"],
  opts: { probe?: Probe; rateProbe?: RateProbe; sleep?: (ms: number) => Promise<void> } = {},
): Promise<CanaryResult> {
  const probe = opts.probe ?? defaultProbe;
  const rateProbe = opts.rateProbe ?? defaultRateProbe;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const t0 = performance.now();
  const stages = canary.stages.length ? canary.stages : [100];
  const done: number[] = [];
  for (const pct of stages) {
    const d = await deployer.deploy(target, { revision, canaryPercent: pct });
    if (!d.ok) return { ok: false, stages: done, detail: `deploy at ${pct}% failed (${d.code ?? "?"}): ${d.detail}`, ms: Math.round(performance.now() - t0) };
    done.push(pct);
    if (pct >= 100) break;
    const burn = await watch(target, canary, probe, rateProbe, sleep);
    if (burn) {
      const rb = await deployer.rollback(target, { revision });
      return {
        ok: false, stages: done, burnedAt: pct, ms: Math.round(performance.now() - t0),
        detail: `SLO burn at ${pct}% (${burn}) — rollback ${rb.ok ? "done" : `FAILED: ${rb.detail}`}`,
      };
    }
  }
  return { ok: true, stages: done, detail: `deployed ${revision} through ${done.join("% → ")}%`, ms: Math.round(performance.now() - t0) };
}

async function watch(
  target: OpsTargetConfig,
  canary: OpsConfig["canary"],
  probe: Probe,
  rateProbe: RateProbe,
  sleep: (ms: number) => Promise<void>,
): Promise<string | null> {
  if (!target.healthUrl && !target.errorRateUrl) return null; // nothing to watch
  const deadline = performance.now() + canary.watchMs;
  let failures = 0;
  while (performance.now() < deadline) {
    let bad = false;
    if (target.healthUrl && !(await probe(target.healthUrl).catch(() => false))) bad = true;
    if (target.errorRateUrl) {
      const rate = await rateProbe(target.errorRateUrl).catch(() => undefined);
      if (rate !== undefined && rate > target.maxErrorRate) bad = true;
    }
    failures = bad ? failures + 1 : 0;
    if (failures >= canary.maxFailures) return `${failures} consecutive SLO probe failure(s) within ${canary.watchMs} ms`;
    await sleep(canary.intervalMs);
  }
  return null;
}

// ---------- runbooks ----------

/** The runbook command with substitutions; secrets live in the target env, never here. */
export function runbookCommand(rb: RunbookConfig, run: string, target: string): string {
  return rb.command.replaceAll("{{run}}", run).replaceAll("{{target}}", target);
}

export async function execRunbook(rb: RunbookConfig, targetName: string, run: string, target: OpsTargetConfig | undefined, timeoutMs: number): Promise<ExecResult> {
  return sh(["sh", "-c", runbookCommand(rb, run, targetName)], {
    env: { ...(target ? resolveEnv(target.env) : {}), TAKTFAB_RUN: run, TAKTFAB_TARGET: targetName },
    timeoutMs,
  });
}

// ---------- incident triage (8.4): read-only, proposes a runbook ----------

export interface IncidentReport {
  sinceHours: number;
  total: number;
  byType: Record<string, number>;
  recent: LedgerEvent[];
  proposed?: string;
  summary: string[];
}

const INCIDENT_EVENTS = ["run.failed", "ops.rollback", "ops.deploy_failed", "quota.limited", "poka.violation", "gate.rejected", "seal.broken"];

/** Read the ledger, summarize what went wrong, and propose a runbook whose `on` keywords match. */
export function triageIncident(ledger: { events(run?: string): LedgerEvent[] }, cfg: { ops: OpsConfig }, sinceHours = 24): IncidentReport {
  const since = new Date(Date.now() - sinceHours * 3600_000).toISOString();
  const hits = ledger.events().filter((e) => e.ts >= since && INCIDENT_EVENTS.includes(e.type));
  const byType: Record<string, number> = {};
  for (const e of hits) byType[e.type] = (byType[e.type] ?? 0) + 1;
  const haystack = hits.map((e) => `${e.type} ${e.run} ${JSON.stringify(e.data)}`.toLowerCase()).join("\n");
  const proposed = Object.values(cfg.ops.runbooks).find((rb) => rb.on.some((k) => haystack.includes(k.toLowerCase())))?.name;
  const summary: string[] = [];
  summary.push(`${hits.length} incident event(s) in the last ${sinceHours}h`);
  for (const [t, n] of Object.entries(byType).sort((a, b) => b[1] - a[1])) summary.push(`  ${t} ×${n}`);
  for (const e of hits.slice(-5)) summary.push(`  ${e.ts.slice(11, 19)} ${e.run} ${e.type}: ${JSON.stringify(e.data).slice(0, 120)}`);
  if (proposed) summary.push(`  proposed runbook: "${proposed}" — run it behind G3 with: tfab ops run ${proposed}`);
  return { sinceHours, total: hits.length, byType, recent: hits.slice(-10), proposed, summary };
}

// ---------- DORA metrics (W8): computed from the ledger ----------

export interface DoraMetrics {
  windowDays: number;
  deploys: number;
  rollbacks: number;
  deployFrequencyPerWeek: number;
  /** rollbacks / deploys, or null when nothing deployed. */
  changeFailureRate: number | null;
  leadTimeP50Min: number | null;
  mttrP50Min: number | null;
  lastDeploys: Array<{ run: string; env: string; revision: string; ts: string }>;
  lastRollbacks: Array<{ run: string; ts: string; detail: string }>;
}

const p50 = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.floor(s.length / 2)]! * 100) / 100;
};

export function doraMetrics(ledger: { events(run?: string): LedgerEvent[]; runs(): string[] }, days = 30): DoraMetrics {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const evs = ledger.events().filter((e) => e.ts >= since);
  const deploys = evs.filter((e) => e.type === "ops.deployed");
  const rollbacks = evs.filter((e) => e.type === "ops.rollback");
  const lead: number[] = [];
  const mttr: number[] = [];
  for (const r of ledger.runs()) {
    const ev = ledger.events(r);
    const created = ev.find((e) => e.type === "task.created");
    if (!created) continue;
    const merged = ev.filter((e) => e.type === "step.done" && e.data.step === "merge").at(-1);
    if (merged) lead.push((new Date(merged.ts).getTime() - new Date(created.ts).getTime()) / 60_000);
    if (created.data?.spec?.ops) {
      const done = ev.find((e) => e.type === "run.done" || e.type === "run.failed");
      if (done) mttr.push((new Date(done.ts).getTime() - new Date(created.ts).getTime()) / 60_000);
    }
  }
  return {
    windowDays: days,
    deploys: deploys.length,
    rollbacks: rollbacks.length,
    deployFrequencyPerWeek: Math.round((deploys.length / (days / 7)) * 100) / 100,
    changeFailureRate: deploys.length ? Math.round((rollbacks.length / deploys.length) * 100) / 100 : null,
    leadTimeP50Min: p50(lead),
    mttrP50Min: p50(mttr),
    lastDeploys: deploys.slice(-5).map((e) => ({ run: e.run, env: String(e.data.env ?? "?"), revision: String(e.data.revision ?? "").slice(0, 10), ts: e.ts })),
    lastRollbacks: rollbacks.slice(-5).map((e) => ({ run: e.run, ts: e.ts, detail: String(e.data.detail ?? "").slice(0, 120) })),
  };
}
