import type { LedgerEvent } from "./ledger";
import { dashboardProviderUsage } from "./provider-usage";
// Minimal live cockpit for M0: runs, Jidoka gates, Andon, live ledger events.
// Binds to 127.0.0.1 by default (configurable via --host or server.host).
// POSTs require an `X-Taktfab: 1` header, which a cross-site form cannot send,
// so other websites cannot approve gates.
// M4 "Harden": SCIM 2.0 provisioning, a SAML 2.0 SP, and audit export on top.
import { isAbsolute, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { Commentator } from "./commentator";
import type { Config } from "./config";
import { statusLine } from "./commentator";
import type { GrowthLine } from "./growth";
import { lintConfig } from "./lint";
import { authorizeUrl, discover, exchangeCode, pkce, roleFromClaims, signSession, verifyIdToken, verifySession } from "./oidc";
import { buildAuditBundle, exportAudit, verifyAudit } from "./audit";
import { benchTable } from "./bench";
import { fitnessRows, summarize } from "./fitness";
import { dataFlow } from "./flow";
import { STEPS, type Foreman } from "./foreman";
import { doraMetrics } from "./ops";
import { projectBrain, ledgerOnly, type BrainRoute } from "./brain";
import { computeCallCost, summarizePlatformCosts } from "./pricing";
import { quotaStatus } from "./quota";
import { parseArm } from "./harness";
import { groupToScim, listResponse, ScimProvisioner, userToScim } from "./scim";
import { assertSamlAllowed, loginRedirect, spMetadata, verifySamlResponse } from "./saml";

function activitySummary(e: LedgerEvent, routes: Map<number, BrainRoute>) {
  return { seq: e.seq, ts: e.ts, run: e.run, type: e.type, slice: e.data?.slice, route: routes.get(e.seq) ?? ledgerOnly };
}

export function activityMatrix(events: LedgerEvent[], now = Date.now(), routes = new Map<number, BrainRoute>()) {
  const groups = new Map<string, { source: string; brain: number; hour: number; day: number; total: number; latest: string; type: string; run: string }>();
  let lastHour = 0;
  let gates = 0;
  let passed = 0;
  for (const event of events) {
    const source = event.type.split(".")[0] || event.type;
    const group = groups.get(source) ?? { source, brain: 0, hour: 0, day: 0, total: 0, latest: "", type: "", run: "" };
    const age = now - Date.parse(event.ts);
    if (age >= 0 && age < 3600000) { group.hour++; lastHour++; }
    if (age >= 0 && age < 86400000) group.day++;
    if (event.type === "slice.gate" && typeof event.data?.passed === "boolean") {
      gates++;
      if (event.data.passed) passed++;
    }
    if (routes.has(event.seq)) group.brain++;
    group.total++;
    group.latest = event.ts;
    group.type = event.type;
    group.run = event.run;
    groups.set(source, group);
  }
  return { lastHour, gates, passed, sources: [...groups.values()].sort((a, b) => b.latest.localeCompare(a.latest)) };
}

/** Project `tfab drive` slice-factory jobs with full stage separation (Plan → Build → Gate → Review → Merge),
 *  accurate per-slice tokens, token-equivalent USD, actual billed USD, and live stage elapsed/timeout timestamps. */
export function driveJobs(ledger: Foreman["ledger"], cfg: Config) {
  interface SliceStageState {
    id: string;
    tier: number;
    status: "building" | "gating" | "reviewing" | "passed" | "needs-human";
    builder: string;
    reviewer: string;
    escalations: number;
    escalationHistory: Array<{ to: string; reason: string; ts: string }>;
    buildTries: number;
    gateTries: number;
    lastGate?: { passed: boolean; lines: number; failures: string[]; ts: string };
    reviewTries: number;
    lastReview?: { verdict: string; next: string; reviewer: string; risks: string[]; ts: string };
    tokensIn: number;
    tokensOut: number;
    tokensCached: number;
    tokenCostUsd: number;
    actualCostUsd: number;
    ms: number;
    startedAt: string;
    stageStartedAt: string;
    updatedAt: string;
  }
  interface DriveJobView {
    id: string;
    status: "running" | "merged" | "needs-human";
    currentStage: "plan" | "build" | "gate" | "review" | "merge" | "done" | "needs-human";
    slice?: string;
    tier?: number;
    builder?: string;
    reviewer?: string;
    plan: { status: "pending" | "running" | "done" | "failed"; planner?: string; ms: number; tokenCostUsd: number; actualCostUsd: number; tokensIn: number; tokensOut: number; startedAt?: string };
    slices: SliceStageState[];
    slicesDone: string[];
    merge: { status: "pending" | "merged"; commit?: string; ts?: string };
    escalations: number;
    tokensIn: number;
    tokensOut: number;
    tokensCached: number;
    totalTokens: number;
    tokenCostUsd: number;
    actualCostUsd: number;
    costUsd: number;
    timeoutSec: number;
    stageStartedAt: string;
    lastEvent: string;
    updatedAt: string;
    decision?: string;
  }

  const byJob = new Map<string, DriveJobView>();
  const sliceMap = new Map<string, Map<string, SliceStageState>>();

  const getJob = (id: string, ts: string): DriveJobView => {
    let j = byJob.get(id);
    if (!j) {
      j = {
        id, status: "running", currentStage: "plan",
        plan: { status: "pending", ms: 0, tokenCostUsd: 0, actualCostUsd: 0, tokensIn: 0, tokensOut: 0 },
        slices: [], slicesDone: [],
        merge: { status: "pending" },
        escalations: 0,
        tokensIn: 0, tokensOut: 0, tokensCached: 0, totalTokens: 0,
        tokenCostUsd: 0, actualCostUsd: 0, costUsd: 0,
        timeoutSec: cfg.timeoutSec,
        stageStartedAt: ts, lastEvent: "", updatedAt: ts,
      };
      byJob.set(id, j);
      sliceMap.set(id, new Map());
    }
    return j;
  };

  const getSlice = (job: DriveJobView, sliceId: string, ts: string): SliceStageState => {
    const sm = sliceMap.get(job.id)!;
    let s = sm.get(sliceId);
    if (!s) {
      s = {
        id: sliceId, tier: job.tier ?? 1, status: "building",
        builder: job.builder ?? "", reviewer: job.reviewer ?? "",
        escalations: 0, escalationHistory: [], buildTries: 0, gateTries: 0, reviewTries: 0,
        tokensIn: 0, tokensOut: 0, tokensCached: 0, tokenCostUsd: 0, actualCostUsd: 0,
        ms: 0, startedAt: ts, stageStartedAt: ts, updatedAt: ts,
      };
      sm.set(sliceId, s);
      job.slices.push(s);
    }
    return s;
  };

  const evs = ledger.events();
  const hasPlannerHR = new Set<string>();
  const hasReviewerHR = new Set<string>();
  for (const e of evs) {
    if (e.type !== "harness.result") continue;
    if (e.data?.role === "planner") hasPlannerHR.add(`${e.run}:${e.ts.slice(0, 16)}`);
    if (e.data?.role === "reviewer") hasReviewerHR.add(`${e.run}:${e.data.slice ?? ""}:${e.data.attempt ?? ""}`);
  }

  for (const e of evs) {
    const d = e.data ?? {};
    const isDriveEv = e.type.startsWith("slice.") || e.type.startsWith("job.") || (e.type === "harness.result" && byJob.has(e.run));
    if (!isDriveEv) continue;
    const id = String(d.jobId ?? e.run);
    const cur = getJob(id, e.ts);
    cur.updatedAt = e.ts;
    if (e.type !== "harness.result") cur.lastEvent = e.type;
    if (typeof d.timeoutMs === "number" && d.timeoutMs > 0) cur.timeoutSec = Math.round(d.timeoutMs / 1000);

    if (e.type === "slice.plan.started") {
      cur.status = "running";
      cur.currentStage = "plan";
      cur.stageStartedAt = e.ts;
      cur.builder = String(d.planner ?? "");
      cur.plan.status = "running";
      cur.plan.planner = String(d.planner ?? "");
      cur.plan.startedAt = e.ts;
    } else if (e.type === "slice.plan.done") {
      cur.plan.status = d.ok ? "done" : "failed";
      cur.plan.ms += Number(d.ms ?? 0);
      if (!hasPlannerHR.has(`${e.run}:${e.ts.slice(0, 16)}`) && cur.plan.planner) {
        const parsed = parseArm(cur.plan.planner);
        const c = computeCallCost({ harness: parsed.harness, model: parsed.model, tokensIn: d.tokensIn, tokensOut: d.tokensOut, tokensCached: d.tokensCached, reportedCostUsd: d.costUsd }, cfg);
        cur.plan.tokenCostUsd += c.tokenCostUsd;
        cur.plan.actualCostUsd += c.actualCostUsd;
        cur.plan.tokensIn += Number(d.tokensIn ?? 0);
        cur.plan.tokensOut += Number(d.tokensOut ?? 0);
        cur.tokenCostUsd += c.tokenCostUsd;
        cur.actualCostUsd += c.actualCostUsd;
        cur.costUsd = cur.actualCostUsd;
        cur.tokensIn += Number(d.tokensIn ?? 0);
        cur.tokensOut += Number(d.tokensOut ?? 0);
        cur.tokensCached += Number(d.tokensCached ?? 0);
        cur.totalTokens = cur.tokensIn + cur.tokensOut;
      }
    } else if (e.type === "slice.dispatched") {
      const sid = String(d.slice ?? "");
      cur.status = "running";
      cur.currentStage = "build";
      cur.stageStartedAt = e.ts;
      cur.slice = sid;
      cur.tier = Number(d.tier ?? 0);
      cur.builder = String(d.builder ?? "");
      cur.reviewer = String(d.reviewer ?? "");
      cur.decision = undefined;
      if (sid) {
        const s = getSlice(cur, sid, e.ts);
        s.tier = cur.tier;
        s.status = "building";
        s.builder = cur.builder;
        s.reviewer = cur.reviewer;
        s.stageStartedAt = e.ts;
        s.updatedAt = e.ts;
      }
    } else if (e.type === "harness.result") {
      const c = computeCallCost({
        harness: String(d.harness ?? "unknown"),
        model: d.model ? String(d.model) : undefined,
        apiKeyMode: !!d.apiKeyMode,
        tokensIn: d.tokensIn, tokensOut: d.tokensOut, tokensCached: d.tokensCached,
        reportedCostUsd: d.costUsd,
      }, cfg);
      const tIn = Math.max(0, Number(d.tokensIn ?? 0));
      const tOut = Math.max(0, Number(d.tokensOut ?? 0));
      const tCached = Math.max(0, Math.min(tIn, Number(d.tokensCached ?? 0)));
      cur.tokensIn += tIn; cur.tokensOut += tOut; cur.tokensCached += tCached;
      cur.totalTokens = cur.tokensIn + cur.tokensOut;
      cur.tokenCostUsd += c.tokenCostUsd;
      cur.actualCostUsd += c.actualCostUsd;
      cur.costUsd = cur.actualCostUsd;
      if (d.role === "planner") {
        cur.plan.tokensIn += tIn; cur.plan.tokensOut += tOut;
        cur.plan.tokenCostUsd += c.tokenCostUsd; cur.plan.actualCostUsd += c.actualCostUsd;
      } else if (d.slice) {
        const s = getSlice(cur, String(d.slice), e.ts);
        if (d.role === "builder") {
          s.buildTries++;
          s.status = "gating";
          cur.currentStage = "gate";
          cur.stageStartedAt = e.ts;
          s.stageStartedAt = e.ts;
        }
        s.tokensIn += tIn; s.tokensOut += tOut; s.tokensCached += tCached;
        s.tokenCostUsd += c.tokenCostUsd; s.actualCostUsd += c.actualCostUsd;
        s.ms += Number(d.ms ?? 0);
        s.updatedAt = e.ts;
      }
    } else if (e.type === "slice.gate") {
      const sid = String(d.slice ?? cur.slice ?? "");
      if (sid) {
        const s = getSlice(cur, sid, e.ts);
        s.gateTries++;
        s.lastGate = { passed: !!d.passed, lines: Number(d.lines ?? 0), failures: Array.isArray(d.failures) ? d.failures.map(String) : [], ts: e.ts };
        s.status = d.passed ? "reviewing" : "building";
        s.stageStartedAt = e.ts;
        s.updatedAt = e.ts;
        cur.currentStage = d.passed ? "review" : "build";
        cur.stageStartedAt = e.ts;
      }
    } else if (e.type === "slice.escalated") {
      cur.escalations++;
      if (d.builder) cur.builder = String(d.builder);
      cur.currentStage = "build";
      cur.stageStartedAt = e.ts;
      const sid = String(d.slice ?? cur.slice ?? "");
      if (sid) {
        const s = getSlice(cur, sid, e.ts);
        s.escalations++;
        if (d.builder) s.builder = String(d.builder);
        s.escalationHistory.push({ to: String(d.builder ?? ""), reason: String(d.reason ?? ""), ts: e.ts });
        s.status = "building";
        s.stageStartedAt = e.ts;
        s.updatedAt = e.ts;
      }
    } else if (e.type === "slice.review") {
      const sid = String(d.slice ?? cur.slice ?? "");
      if (sid) {
        const s = getSlice(cur, sid, e.ts);
        s.reviewTries++;
        s.lastReview = {
          verdict: String(d.verdict ?? "UNKNOWN"),
          next: String(d.next ?? "unknown"),
          reviewer: String(d.reviewer ?? s.reviewer),
          risks: Array.isArray(d.risks) ? d.risks.map(String) : [],
          ts: e.ts,
        };
        s.ms += Number(d.ms ?? 0);
        if (!hasReviewerHR.has(`${e.run}:${sid}:${d.round ?? ""}`) && d.reviewer) {
          const parsed = parseArm(String(d.reviewer));
          const c = computeCallCost({ harness: parsed.harness, model: parsed.model, tokensIn: d.tokensIn, tokensOut: d.tokensOut, tokensCached: d.tokensCached, reportedCostUsd: d.costUsd }, cfg);
          s.tokenCostUsd += c.tokenCostUsd; s.actualCostUsd += c.actualCostUsd;
          cur.tokenCostUsd += c.tokenCostUsd; cur.actualCostUsd += c.actualCostUsd;
          cur.costUsd = cur.actualCostUsd;
        }
        s.status = d.verdict === "PASS" ? "passed" : "building";
        s.stageStartedAt = e.ts;
        s.updatedAt = e.ts;
        cur.currentStage = d.verdict === "PASS" ? "merge" : "build";
        cur.stageStartedAt = e.ts;
      }
    } else if (e.type === "slice.done") {
      const sid = String(d.slice ?? "");
      if (sid) {
        if (!cur.slicesDone.includes(sid)) cur.slicesDone.push(sid);
        const s = getSlice(cur, sid, e.ts);
        s.status = "passed";
        s.updatedAt = e.ts;
      }
    } else if (e.type === "job.needs_human") {
      cur.status = "needs-human";
      cur.currentStage = "needs-human";
      cur.decision = String(d.decision ?? "");
      const sid = String(d.slice ?? cur.slice ?? "");
      if (sid) {
        const s = getSlice(cur, sid, e.ts);
        s.status = "needs-human";
        s.updatedAt = e.ts;
      }
    } else if (e.type === "job.merged") {
      cur.status = "merged";
      cur.currentStage = "done";
      cur.decision = undefined;
      cur.merge = { status: "merged", commit: d.mergeCommit ? String(d.mergeCommit) : undefined, ts: e.ts };
    }
  }
  return [...byJob.values()].reverse();
}

/** The Gemba floor: the whole line at a glance — every run at its step, what is
 *  waiting, what the line spent today, which agent is winning, the bench, Kaizen. */
export function floorData(foreman: Foreman, cfg: Config, growth: GrowthLine | null = null) {
  const runs = foreman.runs();
  const drives = driveJobs(foreman.ledger, cfg);
  const costs = summarizePlatformCosts(foreman.ledger, cfg);
  const byStatus: Record<string, number> = {};
  for (const r of runs) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  for (const d of drives) byStatus[d.status] = (byStatus[d.status] ?? 0) + 1;
  // deploy/ops columns appear only when the factory is configured to operate
  const opsOn = Object.keys(cfg.ops.targets).length > 0 || Object.keys(cfg.ops.runbooks).length > 0;
  const steps = [...STEPS, ...(opsOn ? (["deploy", "ops"] as const) : [])].map((step) => ({
    step, runs: runs.filter((r) => r.current === step && (r.status === "running" || r.status === "waiting")).map((r) => ({ id: r.id, goal: r.spec.goal, status: r.status })),
  }));
  return {
    steps,
    drives,
    costs,
    byStatus,
    gates: foreman.openGates(),
    andon: runs.some((r) => r.status === "stopped"),
    daily: foreman.daily(),
    quota: quotaStatus(foreman.ledger, cfg.quotas).filter((q) => q.pool !== "local" && q.pool !== "api"),
    fitness: summarize(fitnessRows(foreman.ledger)),
    bench: benchTable(foreman.ledger),
    kaizen: foreman.ledger.eventsOfType(["kaizen.applied"]).at(-1)?.data ?? null,
    patchpilot: foreman.ledger.eventsOfType(["patchpilot.acted"]).slice(-5).map((e) => ({ run: e.run, ...e.data })),
    growth: growth ? { drafts: growth.drafts(), outbound: growth.outbound() } : null,
    ops: {
      dora: doraMetrics(foreman.ledger, 30),
      targets: Object.values(cfg.ops.targets).map((t) => ({ name: t.name, adapter: t.adapter })),
      runbooks: Object.values(cfg.ops.runbooks).map((r) => ({ name: r.name, target: r.target ?? null, description: r.description ?? null, on: r.on })),
      lastDeploys: foreman.ledger.eventsOfType(["ops.deployed"]).slice(-5).map((e) => ({ run: e.run, ...e.data })),
      lastRollbacks: foreman.ledger.eventsOfType(["ops.rollback"]).slice(-5).map((e) => ({ run: e.run, ...e.data })),
    },
  };
}

type Role = "viewer" | "approver" | "admin";
const ROLE_RANK: Record<Role, number> = { viewer: 1, approver: 2, admin: 3 };

/** Bearer-token auth with roles (M3 "Scales"). With no auth.tokens configured the
 *  cockpit stays open on loopback (the M0 default); once tokens exist, everything
 *  is fail-closed. The SSE stream takes the token as ?token= (EventSource cannot
 *  set headers). The X-Taktfab header stays as the CSRF layer for browser POSTs. */
function authz(cfg: Config, req: Request, min: Role, scim?: ScimProvisioner | null): { ok: boolean; by?: string } {
  const tokens = cfg.auth.tokens;
  const oidc = cfg.auth.oidc;
  if (!tokens.length && !oidc && !cfg.auth.scim && !cfg.auth.saml) return { ok: true }; // M0 default: open on loopback
  const h = req.headers.get("authorization") ?? "";
  const tok = h.startsWith("Bearer ") ? h.slice(7).trim() : new URL(req.url).searchParams.get("token") ?? "";
  const t = tokens.find((x) => x.token === tok);
  if (t && ROLE_RANK[t.role] >= ROLE_RANK[min]) return { ok: true, by: t.name };
  // SCIM-issued personal tokens (M4)
  if (scim && tok) {
    const u = scim.tokenLookup(tok);
    if (u && ROLE_RANK[u.role] >= ROLE_RANK[min]) return { ok: true, by: u.name };
  }
  // SSO session cookie (set by /callback after OIDC login, or /saml/acs after SAML)
  const m = /tfab_session=([^;]+)/.exec(req.headers.get("cookie") ?? "");
  if (m) {
    const p = verifySession(m[1]!, cfg.auth.sessionSecret);
    if (p && ROLE_RANK[p.role as Role] >= ROLE_RANK[min]) return { ok: true, by: String(p.sub ?? "sso") };
  }
  return { ok: false };
}

/** True when a bind host is loopback-only (safe for unauthenticated local dev mode). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h.startsWith("127.");
}

function hasCockpitAuth(cfg: Config): boolean {
  return Boolean(cfg.auth.tokens.length || cfg.auth.oidc || cfg.auth.scim || cfg.auth.saml);
}

/** Build the Set-Cookie header for tfab_session, adding Secure on HTTPS / TLS-terminated proxies. */
export function sessionCookie(session: string, req: Request): string {
  const xfProto = (req.headers.get("x-forwarded-proto") ?? "").split(",")[0]?.trim().toLowerCase();
  const secure = /^https:\/\//i.test(req.url) || xfProto === "https";
  return `tfab_session=${session}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** Build the cockpit route map (exported for pure in-process unit tests without binding a socket). */
export function createRoutes(foreman: Foreman, cfg: Config, commentator = new Commentator(), growth: GrowthLine | null = null) {
  if (cfg.auth.saml) assertSamlAllowed();
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const guarded = (req: Request) => req.headers.get("x-taktfab") === "1";
  const denied = () => json({ error: "unauthorized: Bearer token from auth.tokens, a SCIM-issued token, or sign in via /login (auth.oidc) or /saml/login (auth.saml)" }, 401);
  // OIDC login state: state → PKCE verifier (10 min TTL), single process
  const pending = new Map<string, { verifier: string; at: number }>();
  // M4: SCIM provisioner (auth.scim) — one JSON store in the state dir
  const scim = cfg.auth.scim ? new ScimProvisioner(cfg, join(cfg.stateDir, "scim.json")) : null;
  const scimBearer = (req: Request) => {
    const h = req.headers.get("authorization") ?? "";
    return cfg.auth.scim && h === `Bearer ${cfg.auth.scim.bearer}`;
  };
  const A = (req: Request, min: Role) => authz(cfg, req, min, scim);

  return {
      "/": () => new Response(PAGE.replace("{{NAME}}", escapeHtml(cfg.name)).replace("{{SSO}}", [
        cfg.auth.oidc ? '<a href="/login" style="color:inherit">Sign in with SSO (OIDC)</a>' : "",
        cfg.auth.saml ? '<a href="/saml/login" style="color:inherit">Sign in with SSO (SAML)</a>' : "",
      ].filter(Boolean).join(" · ")), { headers: { "content-type": "text/html; charset=utf-8" } }),
      "/login": async () => {
        const o = cfg.auth.oidc;
        if (!o) return json({ error: "auth.oidc is not configured" }, 400);
        try {
          const disc = await discover(o.issuer);
          const state = crypto.randomUUID();
          const { verifier, challenge } = pkce();
          pending.set(state, { verifier, at: Date.now() });
          return new Response(null, { status: 302, headers: { location: authorizeUrl(disc, { clientId: o.clientId, redirectUri: o.redirectUri, state, challenge }) } });
        } catch (e: any) { return json({ error: String(e?.message ?? e) }, 502); }
      },
      "/callback": async (req) => {
        const o = cfg.auth.oidc;
        if (!o) return json({ error: "auth.oidc is not configured" }, 400);
        const q = new URL(req.url).searchParams;
        const state = q.get("state") ?? "";
        const p = pending.get(state);
        if (!p || Date.now() - p.at > 600_000) return json({ error: "bad or expired state" }, 400);
        pending.delete(state);
        try {
          const disc = await discover(o.issuer);
          const tok = await exchangeCode(disc, { code: q.get("code") ?? "", redirectUri: o.redirectUri, clientId: o.clientId, clientSecret: o.clientSecret, verifier: p.verifier });
          const claims = await verifyIdToken(disc, tok.id_token, { clientId: o.clientId });
          const role = roleFromClaims(claims, o);
          const session = signSession({ sub: claims.sub, name: claims.name ?? claims.preferred_username ?? claims.sub, role, exp: Math.floor(Date.now() / 1000) + 8 * 3600 }, cfg.auth.sessionSecret);
          return new Response(null, { status: 302, headers: { location: "/", "set-cookie": sessionCookie(session, req) } });
        } catch (e: any) { return json({ error: String(e?.message ?? e) }, 401); }
      },
      "/api/state": async (req) => {
        if (!A(req, "viewer").ok) return denied();
        const runs = foreman.runs().reverse().map((r) => ({
          id: r.id, goal: r.spec.goal, status: r.status, step: r.current, costUsd: r.costUsd, budgetUsd: r.budgetUsd,
          attempts: r.done.build?.attempts ?? null, warnings: r.warnings, error: r.error, driver: r.done.bay?.driver ?? cfg.driver,
          line: r.status === "running" || r.status === "waiting" ? commentator.quick(r, foreman.ledger.events(r.id)) : statusLine(r, foreman.ledger.events(r.id)),
        }));
        const memory = foreman.cortex
          ? { count: foreman.cortex.all().length, dir: foreman.cortex.cfg.dir, pending: (await foreman.cortex.pending()).map((p) => ({ id: p.id, scope: p.memory.scope, role: p.memory.role, text: p.memory.text, why: p.why, by: p.memory.provenance.by, run: p.memory.provenance.run })) }
          : null;
        const events = foreman.ledger.events();
        const routes = new Map<number, BrainRoute>();
        const brain = projectBrain(foreman.ledger, cfg, { events, routes });
        const after = new URL(req.url).searchParams.get("after");
        const updates = after !== null && /^\d+$/.test(after) ? events.filter(e => e.seq > Number(after)) : [];
        return json({
          name: cfg.name,
          activity: activityMatrix(events, Date.now(), routes),
          cursor: events.at(-1)?.seq ?? 0,
          updates: updates.map(e => activitySummary(e, routes)),
          runs,
          drives: driveJobs(foreman.ledger, cfg),
          costs: summarizePlatformCosts(foreman.ledger, cfg),
          brain,
          timeoutSec: cfg.timeoutSec,
          gates: foreman.openGates(),
          audit: foreman.ledger.verify(),
          daily: foreman.daily(),
          quota: quotaStatus(foreman.ledger, cfg.quotas).filter((q) => q.pool !== "local" && q.pool !== "api"),
          flow: dataFlow(foreman.ledger),
          fitness: summarize(fitnessRows(foreman.ledger)),
          memory,
          events: events.slice(-40).reverse().map(e => ({ ...e, route: routes.get(e.seq) ?? ledgerOnly })),
        });
      },
      "/api/activity": (req) => {
        if (!A(req, "viewer").ok) return denied();
        const run = new URL(req.url).searchParams.get("run");
        if (!run) return json({ error: "run required" }, 400);
        const events = foreman.ledger.events(run);
        const routes = new Map<number, BrainRoute>();
        projectBrain(foreman.ledger, cfg, { events, routes });
        return json(events.map(e => activitySummary(e, routes)));
      },
      "/api/provider-usage": async (req) => A(req, "viewer").ok ? json(await dashboardProviderUsage()) : denied(),
      "/api/brain": (req) => {
        if (!A(req, "viewer").ok) return denied();
        return json(projectBrain(foreman.ledger, cfg));
      },
      "/api/memory/:id/:action": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const a = A(req, "approver");
          if (!a.ok) return denied();
          if (!foreman.cortex) return json({ error: "memory is off" }, 400);
          const { id, action } = req.params;
          const actor = a.by ?? "cockpit";
          try {
            if (action === "accept") return json(await foreman.cortex.accept(id, actor));
            if (action === "reject") { await foreman.cortex.reject(id); return json({ ok: true }); }
            return json({ error: `unknown action ${action}` }, 404);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
        },
      },
      "/api/events": (req) => {
        if (!A(req, "viewer").ok) return denied();
        let last = foreman.ledger.events().at(-1)?.seq ?? 0;
        let timer: ReturnType<typeof setInterval>;
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(`retry: 2000\n\n`);
            timer = setInterval(() => {
              const evs = foreman.ledger.events(undefined, last);
              for (const e of evs) { last = e.seq; ctrl.enqueue(`data: ${JSON.stringify({ seq: e.seq, run: e.run, type: e.type })}\n\n`); }
            }, 1000);
            req.signal.addEventListener("abort", () => { clearInterval(timer); try { ctrl.close(); } catch { /* closed */ } });
          },
          cancel() { clearInterval(timer); },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
      },
      "/api/tasks": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const a = A(req, "approver");
          if (!a.ok) return denied();
          const errs = lintConfig(cfg).filter((f) => f.level === "error");
          if (errs.length) return json({ error: `factory.yaml has ${errs.length} lint error(s)`, findings: errs }, 400);
          const body: any = await req.json().catch(() => null);
          const goal = typeof body?.goal === "string" ? body.goal.trim() : "";
          const repoIn = typeof body?.repo === "string" ? body.repo.trim() : "";
          const testCmd = typeof body?.testCmd === "string" ? body.testCmd.trim() : "";
          const testDir = typeof body?.testDir === "string" ? body.testDir.trim() : "";
          if (!goal || !repoIn || !testCmd || !testDir) {
            return json({ error: "missing required fields: goal, repo, testCmd, testDir" }, 400);
          }
          if (isAbsolute(testDir) || testDir === "." || testDir.split(/[\\/]/).some((seg) => seg === "..")) {
            return json({ error: "testDir must be a relative path inside the repository (no '.', '..', or absolute paths)" }, 400);
          }
          if (body.env !== undefined && body.env !== "dev" && body.env !== "staging" && body.env !== "prod") {
            return json({ error: `invalid env "${String(body.env)}" (expected dev, staging, or prod)` }, 400);
          }
          if (body.scope !== undefined && (!Array.isArray(body.scope) || !body.scope.every((x: unknown) => typeof x === "string"))) {
            return json({ error: "scope must be an array of strings" }, 400);
          }
          const base = resolve(cfg.baseDir);
          const repo = resolve(base, repoIn);
          if (repo !== base && !repo.startsWith(base + "/")) {
            return json({ error: `repo "${repoIn}" escapes factory baseDir` }, 403);
          }
          const env: "dev" | "staging" | "prod" = body.env ?? "dev";
          const scope = body.scope ? (body.scope as string[]).map((s) => s.trim()).filter(Boolean) : undefined;
          const actor = a.by ?? "cockpit";
          try {
            const id = await foreman.start({
              goal, repo, testCmd, testDir, env,
              ...(scope?.length ? { scope } : {}),
              ...(typeof body.tester === "string" && body.tester ? { tester: body.tester } : {}),
              ...(typeof body.builder === "string" && body.builder ? { builder: body.builder } : {}),
            }, actor);
            foreman.run(id).catch((e) => console.error(e));
            return json({ id, status: "running", by: actor }, 202);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
        },
      },
      "/api/gates/:id/:action": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const a = A(req, "approver");
          if (!a.ok) return denied();
          const { id, action } = req.params;
          const actor = a.by ?? "cockpit";
          const body: any = await req.json().catch(() => ({}));
          try {
            if (action === "approve") { foreman.approve(id, actor).catch((e) => console.error(e)); return json({ ok: true, by: actor }, 202); }
            if (action === "reject") { foreman.reject(id, actor, typeof body?.reason === "string" ? body.reason : ""); return json({ ok: true, by: actor }); }
            return json({ error: "unknown action" }, 404);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
        },
      },
      "/api/floor": (req) => (A(req, "viewer").ok ? json(floorData(foreman, cfg, growth)) : denied()),
      "/api/andon": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const a = A(req, "approver");
          if (!a.ok) return denied();
          const actor = a.by ?? "cockpit";
          const body: any = await req.json().catch(() => ({}));
          if (body.release) {
            foreman.release(body.run, actor);
            for (const r of foreman.runs()) if (r.status === "running") foreman.run(r.id).catch((e) => console.error(e));
          } else foreman.andon(body.run, actor);
          return json({ ok: true, by: actor });
        },
      },

      // ---------- M4 Ops: run a runbook / deploy from the cockpit (G3-gated on prod) ----------
      "/api/ops": (req) => A(req, "viewer").ok ? json(floorData(foreman, cfg, growth).ops) : denied(),
      "/api/ops/run/:name": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const a = A(req, "approver");
          if (!a.ok) return denied();
          const actor = a.by ?? "cockpit";
          const name = req.params.name;
          const body: any = await req.json().catch(() => ({}));
          const target = String(body.target ?? "prod");
          if (name !== "__deploy__" && !cfg.ops.runbooks[name]) return json({ error: `unknown runbook "${name}"` }, 400);
          if (name === "__deploy__" && !cfg.ops.targets[target]) return json({ error: `no ops.targets.${target}` }, 400);
          try {
            const id = await foreman.start({
              goal: `${name === "__deploy__" ? "deploy" : `runbook ${name}`} on ${target} (${actor})`,
              repo: body.repo ? String(body.repo) : cfg.baseDir, testCmd: "true", testDir: ".",
              env: target === "prod" ? "prod" : target === "staging" ? "staging" : "dev",
              ops: { action: name, target, revision: body.revision ? String(body.revision) : undefined },
            }, actor);
            foreman.run(id).catch((e) => console.error(e));
            const st = foreman.state(id);
            const gate = st.gates.find((g) => g.status === "open");
            return json({ run: id, gate: gate?.id ?? null, kind: gate?.kind ?? null, title: gate?.title ?? null }, 202);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
        },
      },

      // ---------- M4 audit export (admin) ----------
      "/api/audit/export": {
        GET: (req) => {
          if (!A(req, "admin").ok) return denied();
          const { manifest, lines } = buildAuditBundle(foreman.ledger, { signingKey: cfg.audit.signingKey });
          return json({ manifest, events: lines.map((l) => JSON.parse(l)) });
        },
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          if (!A(req, "admin").ok) return denied();
          const r = exportAudit(foreman.ledger, cfg);
          return json({ ok: true, ...r, verify: verifyAudit(r.dir, cfg.audit.signingKey) }, 201);
        },
      },
      "/api/audit/verify": (req) => {
        if (!A(req, "viewer").ok) return denied();
        const ledger = foreman.ledger.verify();
        const exp = existsSync(cfg.audit.outDir) ? verifyAudit(cfg.audit.outDir, cfg.audit.signingKey) : null;
        return json({ ledger, export: exp });
      },

      // ---------- M4 SAML 2.0 SP (auth.saml) ----------
      "/saml/metadata": () => cfg.auth.saml
        ? new Response(spMetadata(cfg.auth.saml), { headers: { "content-type": "application/samlmetadata+xml" } })
        : json({ error: "auth.saml is not configured" }, 400),
      "/saml/login": async (req) => {
        const s = cfg.auth.saml;
        if (!s) return json({ error: "auth.saml is not configured" }, 400);
        const relay = new URL(req.url).searchParams.get("relayState") ?? "/";
        return new Response(null, { status: 302, headers: { location: await loginRedirect(s, relay) } });
      },
      "/saml/acs": {
        POST: async (req) => {
          const s = cfg.auth.saml;
          if (!s) return json({ error: "auth.saml is not configured" }, 400);
          const form = await req.formData();
          const response = String(form.get("SAMLResponse") ?? "");
          const relay = String(form.get("RelayState") ?? "/");
          if (!response) return json({ error: "no SAMLResponse" }, 400);
          try {
            const claims = await verifySamlResponse(response, s);
            const session = signSession({ sub: claims.nameId, name: claims.nameId, role: claims.role, exp: Math.floor(Date.now() / 1000) + 8 * 3600 }, cfg.auth.sessionSecret);
            return new Response(null, { status: 302, headers: { location: relay.startsWith("/") ? relay : "/", "set-cookie": sessionCookie(session, req) } });
          } catch (e: any) {
            return json({ error: String(e?.message ?? e) }, 401);
          }
        },
      },

      // ---------- M4 SCIM 2.0 (auth.scim): Users + Groups, bearer = auth.scim.bearer_token ----------
      "/scim/v2/Users": {
        GET: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          const f = new URL(req.url).searchParams.get("filter") ?? undefined;
          const { total, items } = scim.listUsers(f);
          return json({ ...listResponse(items.map((u) => userToScim(u))), totalResults: total });
        },
        POST: async (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try {
            const body = await req.json();
            const { user, token } = scim.createUser(body);
            return json(userToScim(user, token), 201);
          } catch (e: any) { return json({ schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: "409", detail: String(e?.message ?? e) }, 409); }
        },
      },
      "/scim/v2/Users/:id": {
        GET: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          const u = scim.getUser(req.params.id);
          return u ? json(userToScim(u)) : json({ error: "not found" }, 404);
        },
        PUT: async (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try { return json(userToScim(scim.updateUser(req.params.id, await req.json(), false))); }
          catch (e: any) { return json({ error: String(e?.message ?? e) }, 404); }
        },
        PATCH: async (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try { return json(userToScim(scim.updateUser(req.params.id, await req.json(), true))); }
          catch (e: any) { return json({ error: String(e?.message ?? e) }, 404); }
        },
        DELETE: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try { scim.deleteUser(req.params.id); return new Response(null, { status: 204 }); }
          catch (e: any) { return json({ error: String(e?.message ?? e) }, 404); }
        },
      },
      "/scim/v2/Groups": {
        GET: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          return json(listResponse(scim.listGroups().map(groupToScim)));
        },
        POST: async (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try {
            const body = await req.json();
            return json(groupToScim(scim.createGroup(String(body?.displayName ?? ""))), 201);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 409); }
        },
      },
      "/scim/v2/Groups/:id": {
        GET: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          const g = scim.getGroup(req.params.id);
          return g ? json(groupToScim(g)) : json({ error: "not found" }, 404);
        },
        PATCH: async (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try { return json(groupToScim(scim.patchGroup(req.params.id, await req.json()))); }
          catch (e: any) { return json({ error: String(e?.message ?? e) }, 404); }
        },
        DELETE: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try { scim.deleteGroup(req.params.id); return new Response(null, { status: 204 }); }
          catch (e: any) { return json({ error: String(e?.message ?? e) }, 404); }
        },
      },
  };
}

export function serve(
  foreman: Foreman,
  cfg: Config,
  port = cfg.server.port,
  commentator = new Commentator(),
  growth: GrowthLine | null = null,
  host = cfg.server.host,
) {
  if (!isLoopbackHost(host) && !hasCockpitAuth(cfg)) {
    throw new Error(`refusing to bind cockpit to non-loopback host "${host}" without authentication configured (set auth.tokens or auth.oidc)`);
  }
  const routes = createRoutes(foreman, cfg, commentator, growth);
  return Bun.serve({
    hostname: host,
    port,
    idleTimeout: 0,
    routes,
    fetch: () => new Response("not found", { status: 404 }),
  });
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Taktfab cockpit</title>
<style>
:root{--paper:#F4F2ED;--panel:#FFFFFF;--panel2:#F9F8F5;--ink:#141414;--ink2:#3D3B37;--muted:#6B675E;--rule:#E2DDD4;--signal:#D1431B;--on-signal:#fff;--ok:#15803D;--ok-bg:#DCFCE7;--warn:#B45309;--warn-bg:#FEF3C7;--bad:#B91C1C;--bad-bg:#FEE2E2;--info:#1D4ED8;--info-bg:#DBEAFE;color-scheme:light}
@media (prefers-color-scheme: dark){:root{--paper:#121210;--panel:#1A1916;--panel2:#22201C;--ink:#F2EFE9;--ink2:#CFCAC0;--muted:#9A9488;--rule:#2E2C26;--signal:#FF6B3D;--on-signal:#141411;--ok:#4ADE80;--ok-bg:#143321;--warn:#FBBF24;--warn-bg:#38280E;--bad:#F87171;--bad-bg:#3B1717;--info:#60A5FA;--info-bg:#162642;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:1280px;margin:0 auto;padding:20px 24px 48px}
header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;border-bottom:1px solid var(--rule);padding:4px 0 16px;margin-bottom:20px}
h1{font-size:20px;font-weight:700;letter-spacing:-.01em;margin:0}
h2{font:600 11px/1 ui-monospace,SFMono-Regular,monospace;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);margin:28px 0 12px;display:flex;align-items:center;gap:10px}
h2::after{content:"";flex:1;height:1px;background:var(--rule)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;font-variant-numeric:tabular-nums}.muted{color:var(--muted)}
.card{background:var(--panel);border:1px solid var(--rule);border-radius:10px;padding:16px 18px;margin-bottom:14px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-bottom:18px}
.kpi{background:var(--panel);border:1px solid var(--rule);border-radius:10px;padding:14px 16px}
.kpi-label{font:600 11px/1 ui-monospace,monospace;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.kpi-val{font-size:24px;font-weight:700;letter-spacing:-.02em;margin:6px 0 2px;font-variant-numeric:tabular-nums}
.kpi-sub{font-size:12px;color:var(--muted)}
.row{display:flex;flex-wrap:wrap;gap:8px 16px;padding:10px 0;border-bottom:1px solid var(--rule);align-items:center}
.row:last-child{border-bottom:none}
button{font:inherit;min-height:36px;padding:0 14px;border-radius:6px;border:1px solid var(--rule);background:var(--panel2);color:var(--ink);cursor:pointer;font-weight:500}
button:hover{border-color:var(--ink)}
button.primary{background:var(--ink);color:var(--paper);border-color:var(--ink)}
button.andon{border-color:var(--signal);color:var(--signal);background:transparent;font-weight:600}
button.andon.on{background:var(--signal);color:var(--on-signal)}
.pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font:600 11px/1.4 ui-monospace,monospace;text-transform:uppercase;letter-spacing:.04em}
.p-ok{background:var(--ok-bg);color:var(--ok)}.p-warn{background:var(--warn-bg);color:var(--warn)}.p-bad{background:var(--bad-bg);color:var(--bad)}.p-info{background:var(--info-bg);color:var(--info)}.p-muted{background:var(--panel2);color:var(--muted);border:1px solid var(--rule)}
.stepper{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:12px 0 14px}
.step-node{display:flex;align-items:center;gap:6px;padding:5px 10px;border-radius:6px;border:1px solid var(--rule);background:var(--panel2);font:600 11px/1 ui-monospace,monospace;text-transform:uppercase;color:var(--muted)}
.step-node.done{border-color:var(--ok);color:var(--ok);background:var(--ok-bg)}
.step-node.active{border-color:var(--info);color:var(--info);background:var(--info-bg)}
.step-node.fail{border-color:var(--bad);color:var(--bad);background:var(--bad-bg)}
.step-arrow{color:var(--muted);font-size:12px}
.slice-card{background:var(--panel2);border:1px solid var(--rule);border-radius:8px;padding:12px 14px;margin-top:10px}
.slice-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;padding-bottom:8px;border-bottom:1px solid var(--rule);margin-bottom:10px}
.stage-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px}
.stage-box{background:var(--panel);border:1px solid var(--rule);border-radius:6px;padding:10px 12px}
.stage-title{font:600 11px/1 ui-monospace,monospace;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font:600 11px/1 ui-monospace,monospace;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);padding:8px 10px;border-bottom:1px solid var(--rule)}
td{padding:10px;border-bottom:1px solid var(--rule);vertical-align:middle}
tr:last-child td{border-bottom:none}
.num{text-align:right;font-family:ui-monospace,SFMono-Regular,monospace;font-size:12px;font-variant-numeric:tabular-nums}
.bar{display:inline-block;width:110px;height:7px;border-radius:4px;background:var(--panel2);border:1px solid var(--rule);overflow:hidden;vertical-align:middle}
.bar>span{display:block;height:100%}
.status{font-family:ui-monospace,monospace;font-size:12px}.s-waiting,.s-failed,.s-stopped{color:var(--signal)}
.grow{flex:1 1 280px;min-width:0}.empty{padding:10px 0;color:var(--muted)}
.network{position:relative;background-color:#111610;background-image:radial-gradient(#354035 .8px,transparent .8px);background-size:16px 16px;border:1px solid #344335;border-radius:12px;color:#e6eddf;overflow:hidden;margin-bottom:16px}
details{border-top:1px solid var(--rule)}summary{padding:14px 0;cursor:pointer;font-weight:550}
.network-head{display:flex;align-items:baseline;justify-content:space-between;padding:22px 24px 0;gap:10px}
.network h2{font:500 clamp(22px,4vw,42px)/1.1 "Helvetica Neue",system-ui,sans-serif;letter-spacing:-.055em;text-transform:none;color:inherit;margin:0}
.network h2::after{display:none}
.network svg{display:block;width:100%;height:auto;max-height:290px;font:16px ui-monospace,monospace;fill:#e6eddf}
.wire,.pulse{fill:none;stroke:#485a44;stroke-width:1.5}.pulse{stroke:#befd87;stroke-dasharray:7 220;animation:packet 4s linear infinite}
.rotor{transform-box:fill-box;transform-origin:center;animation:orbit 20s linear infinite}
@keyframes packet{to{stroke-dashoffset:-227}}@keyframes orbit{to{transform:rotate(360deg)}}
.model-ring{transform-box:fill-box;transform-origin:center;animation:orbit 8s linear infinite}
.network.paused *{animation-play-state:paused}
@media(prefers-reduced-motion:reduce){.network *{animation:none!important}}
@media(max-width:600px){main{padding:12px}.network-head{padding:14px 12px 0}.network svg{font-size:21px}.network-head .mono{font-size:10px}}
[hidden]{display:none!important}
:root{color-scheme:dark;--paper:#101313;--panel:#191e1d;--panel2:#202624;--ink:#eef1eb;--ink2:#d8ded7;--muted:#a1ada5;--rule:#343c37;--signal:#ff9771;--ok:#c6ec98;--ok-bg:#293822;--info:#baddc6;--info-bg:#28372f;--warn:#ffd28a;--warn-bg:#3a3221;--bad:#ffaaaa;--bad-bg:#412825}
main{max-width:none;padding:0}header{height:64px;margin:0;padding:0 22px;flex-wrap:nowrap;background:#151918}.brand{display:flex;align-items:center;gap:12px;width:178px}.brand strong{font:650 22px/1 system-ui;letter-spacing:-.06em}.brand small{display:block;color:var(--muted);font:10px monospace;letter-spacing:.08em;margin-top:4px}.pen{width:33px;height:33px;color:#c7f29e}.writing .pen{animation:write .65s ease-in-out}@keyframes write{30%{transform:translate(2px,-2px) rotate(-6deg)}65%{transform:translate(-1px,1px) rotate(3deg)}}
.spacer{flex:1}.factory-name,#connection,.section-label,label,.audit{font:12px/1.4 ui-monospace,monospace}#connection{color:var(--ok)}.shell{height:calc(100dvh - 64px);display:grid;grid-template-columns:194px minmax(0,1fr)}nav{display:flex;flex-direction:column;gap:5px;border-right:1px solid var(--rule);padding:24px 10px;background:#151918}nav button{text-align:left;border:0;background:none;color:var(--muted);padding:11px 15px}nav button[aria-current=page]{background:#283328;color:#d5f2ad;box-shadow:inset 2px 0 #bde886}.audit{margin-top:auto;padding:10px;color:var(--muted)}.audit a{display:block;color:var(--ink);margin-top:10px}
article{min-width:0;min-height:0;display:flex;flex-direction:column;padding:20px clamp(12px,2vw,32px);gap:14px}.mast{display:flex;align-items:center;justify-content:space-between;gap:12px}h1{font:550 clamp(28px,3vw,44px)/1.05 system-ui;letter-spacing:-.06em}.view{overflow:auto;min-height:0}.work-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(220px,29%);gap:14px;height:100%}#view-work{flex:1}.job-pane,aside{border:1px solid var(--rule);background:var(--panel);border-radius:8px;overflow:auto;padding:16px}.section-label{text-transform:uppercase;letter-spacing:.11em;color:#c2d5b3;font-size:11px;margin-bottom:12px}.job-pane label{display:flex;align-items:center;gap:12px;color:var(--muted);margin-bottom:12px}select{min-width:0;max-width:100%;color:var(--ink);background:var(--panel2);border:1px solid var(--rule);border-radius:5px;padding:7px;font:inherit}.card,.slice-card,.stage-box{border-radius:5px}.stage-grid{grid-template-columns:repeat(auto-fit,minmax(130px,1fr))}.stage-title{flex-wrap:wrap;gap:4px}.stage-box{overflow-wrap:anywhere}.activity{border-top:1px solid var(--rule);padding:10px 0}.activity time,.activity small{display:block;color:var(--muted);font:11px/1.5 monospace;overflow-wrap:anywhere}.activity b{display:block;font-weight:550}.line{display:flex;gap:14px;flex-wrap:wrap;align-items:center;font:12px ui-monospace,monospace;border-block:1px solid var(--rule);padding:10px 0}.line strong{color:var(--ok)}.phase-tabs{display:flex;gap:3px;border-bottom:1px solid var(--rule);margin-top:12px}.phase-tabs button{border:0;border-radius:0;background:none;text-transform:capitalize;min-height:32px;padding:0 8px;color:var(--muted)}.phase-tabs button[aria-pressed=true]{color:#ddf9b7;border-bottom:2px solid #c4ea92}.stage-grid{display:block}#runs[data-phase=build] .stage-box:not(:nth-child(1)),#runs[data-phase=gate] .stage-box:not(:nth-child(2)),#runs[data-phase=review] .stage-box:not(:nth-child(3)){display:none}.stage-box{border:0;padding:8px 0}.job-pane .slice-head{gap:4px}.card{padding:12px}#runs .stepper{margin:4px 0}.network .rotor{display:none}
@media(max-width:900px){.shell{grid-template-columns:150px minmax(0,1fr)}.brand{width:auto}.work-grid{grid-template-columns:minmax(0,1fr) 210px}}
@media(max-width:700px){header{height:56px;padding:0 10px;gap:8px}.brand small,.factory-name,.audit{display:none}.shell{display:flex;flex-direction:column;height:calc(100dvh - 56px)}nav{flex:none;flex-direction:row;overflow-x:auto;padding:4px;border:0;border-bottom:1px solid var(--rule)}nav button{white-space:nowrap;padding:6px;font-size:12px}article{flex:1;padding:10px;gap:7px}.work-grid{grid-template-columns:1fr;grid-template-rows:minmax(175px,1fr) minmax(100px,32%);gap:6px}.job-pane,aside{padding:10px}.mast{flex-wrap:wrap}.line{gap:7px;padding:6px}.stage-grid{grid-template-columns:1fr}.andon{font-size:11px}}
@media(prefers-reduced-motion:reduce){.writing .pen{animation:none}}
.workspace-tabs{position:sticky;top:0;z-index:2;display:flex;gap:6px;overflow-x:auto;background:var(--paper);border-bottom:1px solid var(--rule);margin:0 0 16px}.workspace-tabs button{border:0;border-radius:0;background:transparent;color:var(--muted);white-space:nowrap}.workspace-tabs [aria-selected=true]{color:var(--ok);box-shadow:inset 0 -2px var(--ok)}.brain-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:12px}.brain-stats .kpi-val{font-size:clamp(22px,2.3vw,36px)}.brain-grid{display:grid;grid-template-columns:minmax(0,1.8fr) minmax(200px,1fr);gap:12px;align-items:start}.brain-grid h2{margin:4px 0 14px}.brain-grid aside{max-height:52vh}.matrix-scroll{overflow:auto}.brain-grid td small{display:block;color:var(--muted)}@media(max-width:850px){.brain-grid{grid-template-columns:1fr}.brain-stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
#activity-popup{position:fixed;right:18px;bottom:18px;width:min(350px,calc(100vw - 36px));z-index:8;padding:14px;background:var(--panel);border:1px solid var(--ok);border-radius:8px;box-shadow:0 8px 35px #0008}.toast-head{display:flex;align-items:center;justify-content:space-between;color:var(--ok)}.event-link{display:block;width:100%;background:transparent;color:inherit;border:0;border-top:1px solid var(--rule);text-align:left;border-radius:0;font:inherit;padding:8px 0}.event-link:hover{background:var(--panel2)}.activity .route{display:inline-block;margin-top:4px;color:var(--ok);font:11px monospace}.activity .route.ledger{color:var(--muted)}dialog{background:var(--panel);color:var(--ink);border:1px solid var(--rule);width:min(650px,94vw);max-height:78vh;border-radius:8px}dialog::backdrop{background:#0009}dialog form{float:right}.trace-selected{border-left:3px solid var(--ok);padding-left:10px}
</style></head><body><main>
<header><div class="brand"><svg viewBox="0 0 40 40" class="pen" aria-hidden="true"><path d="M6 33l4-12L27 4l9 9-17 17z" fill="none" stroke="currentColor" stroke-width="2"/><path d="m10 21 9 9m-5-5 15-15M5 35h24" stroke="currentColor" fill="none"/></svg><div><strong>Taktfab</strong><small>Factory console</small></div></div><div class="factory-name">{{NAME}}</div><div class="spacer"></div><span id="connection" role="status">Connecting</span>{{SSO}}<button class="andon" id="andon" onclick="andon()">Stop the line</button></header><div class="shell"><nav aria-label="Workspace"><button data-view="work">Workstation</button><button data-view="review">Approvals</button><button data-view="models">Factory brain</button><button data-view="cost">Usage & costs</button><button data-view="opsview">Operations</button><div class="audit"><span id="audit"></span><a href="/api/audit/export">Export audit ↗</a></div></nav><article><div class="mast"><h1 id="view-title">Workstation</h1><div id="last-event" class="mono muted"></div></div><div id="line-summary"></div><section class="view" id="view-work" ><div class="work-grid"><div class="job-pane"><div class="section-label">Job inspector</div><label>Job<select id="job-choice"></select></label><label id="slice-label">Slice<select id="slice-choice"></select></label><div id="runs"></div></div><aside><div class="section-label">Activity stream</div><div id="events"></div></aside></div></section><section class="view" id="view-review" hidden><h2>Jidoka · waiting on you</h2><div class="card"><div id="gates"></div></div>
</section><section class="view" id="view-models" hidden><div class="workspace-tabs" role="tablist" aria-label="brain views"><button role="tab" id="brain-overview-tab" aria-controls="brain-overview" aria-selected="true" tabindex="0">Overview</button><button role="tab" id="brain-models-tab" aria-controls="brain-models" aria-selected="false" tabindex="-1">Models & routing</button></div><section role="tabpanel" id="brain-overview" aria-labelledby="brain-overview-tab" ><div class="brain-stats" id="brain-stats"></div><div class="brain-grid"><section class="card"><h2>Activity by source</h2><div class="matrix-scroll"><table><thead><tr><th>Source</th><th>1h</th><th>24h</th><th>All time</th><th>Brain</th><th>Ledger only</th><th>Latest event</th></tr></thead><tbody id="source-matrix"></tbody></table></div></section><aside><h2>Recent activity</h2><div id="brain-stream"></div></aside></div></section><section role="tabpanel" id="brain-models" aria-labelledby="brain-models-tab" hidden><section class="network" aria-label="Factory brain routing diagram">
<div class="network-head"><h2>Factory brain</h2><button type="button" class="mono" id="motion" aria-pressed="false" onclick="const paused=this.closest('section').classList.toggle('paused');this.setAttribute('aria-pressed',paused);this.textContent=paused?'Resume motion':'Pause motion'">Pause motion</button></div>
<svg viewBox="0 0 920 220" role="img" aria-label="Gate outcomes, model runs and duels feed the factory brain. Observed model arms appear on the right.">
<defs><path id="routes" d="M200 45 C320 45 310 110 413 110 M200 110 H413 M200 175 C320 175 310 110 413 110 M507 110 C600 110 605 45 705 45 M507 110 H705 M507 110 C600 110 605 175 705 175"/></defs>
<use href="#routes" class="wire"/><use href="#routes" class="pulse"/>
<g text-anchor="end"><text x="190" y="51">Gate outcomes</text><text x="190" y="116">Model runs</text><text x="190" y="181">Duels</text></g>
<path d="M421 118l10-25 40-40 18 18-40 40z M431 93l18 18" transform="translate(5 12)" fill="#263324" stroke="#c6ff91" stroke-width="2"/>
<circle class="rotor" cx="460" cy="110" r="42" fill="none" stroke="#c6ff91" stroke-width="3" stroke-dasharray="53 13"/>
<text x="460" y="156" text-anchor="middle">Brain</text>
<g id="model-nodes"></g></svg></section>
<h2>Factory Brain · Model Intelligence & Arena</h2><div class="card" style="padding:4px 12px;overflow-x:auto"><div id="brain"></div></div>
<h2>Fitness ledger · which agent wins which task</h2><div class="card"><div class="mono muted" id="daily" style="margin-bottom:8px"></div><div id="fitness"></div></div>
</section></section><section class="view" id="view-cost" hidden><section class="kpis" id="kpis"></section><h2>Platforms · Tokens, Actual Cost & Quotas</h2><div class="card" style="padding:4px 12px;overflow-x:auto"><div id="platforms"></div></div>
</section><section class="view" id="view-opsview" hidden><div class="workspace-tabs" role="tablist" aria-label="operations views"><button role="tab" id="operations-floor-tab" aria-controls="operations-floor" aria-selected="true" tabindex="0">Floor</button><button role="tab" id="operations-deploy-tab" aria-controls="operations-deploy" aria-selected="false" tabindex="-1">Deploys & runbooks</button><button role="tab" id="operations-growth-tab" aria-controls="operations-growth" aria-selected="false" tabindex="-1">Growth</button><button role="tab" id="operations-memory-tab" aria-controls="operations-memory" aria-selected="false" tabindex="-1">Memory</button><button role="tab" id="operations-flow-tab" aria-controls="operations-flow" aria-selected="false" tabindex="-1">Data flow</button></div><section role="tabpanel" id="operations-floor" aria-labelledby="operations-floor-tab" ><h2>Gemba · the floor</h2><div class="card"><div class="mono muted" id="floorline" style="margin-bottom:8px"></div><div id="floor"></div></div>
</section><section role="tabpanel" id="operations-deploy" aria-labelledby="operations-deploy-tab" hidden><div class="card"><div class="mono muted" id="opsline" style="margin-bottom:8px"></div><div id="ops"></div></div></section><section role="tabpanel" id="operations-growth" aria-labelledby="operations-growth-tab" hidden><div class="card"><div id="growth"></div></div></section><section role="tabpanel" id="operations-memory" aria-labelledby="operations-memory-tab" hidden><div class="card"><div class="mono muted" id="memcount" style="margin-bottom:8px"></div><div id="memory"></div></div></section><section role="tabpanel" id="operations-flow" aria-labelledby="operations-flow-tab" hidden><div class="card"><div class="mono muted" id="flowsum" style="margin-bottom:8px"></div><div id="flow"></div></div></section></section></article></div></main>
<section id="activity-popup" hidden aria-label="New activity"><div class="toast-head"><strong>Incoming activity</strong><button id="dismiss-event" aria-label="Dismiss notification">×</button></div><div id="toast-event" role="status"></div></section>
<dialog id="pipeline-dialog" aria-labelledby="trace-title"><form method="dialog"><button>Close</button></form><h3 id="trace-title">Run timeline</h3><div id="trace-events"></div></dialog>
<script>
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const fmtTok = n => { n = Number(n || 0); if (n >= 1e6) return (n / 1e6).toFixed(2) + "M"; if (n >= 1e3) return (n / 1e3).toFixed(1) + "k"; return String(Math.round(n)); };
const fmtUsd = n => "$" + Number(n || 0).toFixed(2);
const fmtDur = ms => { const s = Math.max(0, Math.round(Number(ms || 0) / 1000)); const m = Math.floor(s / 60), r = s % 60; return m >= 60 ? Math.floor(m / 60) + "h " + (m % 60) + "m" : m > 0 ? m + "m " + String(r).padStart(2, "0") + "s" : r + "s"; };
const fmtDate = iso => { if (!iso) return ""; const d = new Date(iso); return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); };
const pill = (text, cls) => '<span class="pill ' + cls + '">' + esc(text) + '</span>';
let stopped = false;
const tok = () => sessionStorage.getItem("tfab_token") || "";
if (location.hash.indexOf("#token=") === 0) { sessionStorage.setItem("tfab_token", decodeURIComponent(location.hash.slice(7))); history.replaceState(null, "", location.pathname); }
const H = () => (tok() ? { "authorization": "Bearer " + tok() } : {});
async function jfetch(url, init) {
  init = init || {};
  const r = await fetch(url, Object.assign({}, init, { headers: Object.assign({}, H(), init.headers || {}) }));
  if (r.status === 401 && !init._retry) { const t = prompt("Cockpit token (auth.tokens in factory.yaml):"); if (t) { sessionStorage.setItem("tfab_token", t); return jfetch(url, Object.assign({}, init, { _retry: true })); } }
  return r;
}

let phase="build";
function renderDriveJob(d) {
  const stageOrder = ["plan", "build", "gate", "review", "merge"];
  const curIdx = d.currentStage === "done" ? 5 : stageOrder.indexOf(d.currentStage);
  const stepper = stageOrder.map((st, idx) => {
    let cls = "";
    if (d.status === "merged" || idx < curIdx) cls = "done";
    else if (d.status === "needs-human" && idx === Math.max(0, curIdx)) cls = "fail";
    else if (idx === curIdx && d.status === "running") cls = "active";
    const arrow = idx < stageOrder.length - 1 ? '<span class="step-arrow">→</span>' : '';
    return '<span class="step-node ' + cls + '">' + esc(st) + '</span>' + arrow;
  }).join("");

  const stale = d.status === "running" && Date.now()-Date.parse(d.updatedAt)>(d.timeoutSec || 2700)*1000;
  const statusPill = stale ? pill("last reported · "+d.currentStage,"p-warn") : d.status === "merged" ? pill("merged", "p-ok") : d.status === "needs-human" ? pill("needs human", "p-bad") : pill("running · " + d.currentStage, "p-info");
  const elapsedMs = d.status === "running" && d.stageStartedAt ? Math.max(0, Date.now() - Date.parse(d.stageStartedAt)) : 0;
  const timeoutMs = (d.timeoutSec || 2700) * 1000;
  const timerHtml = stale ? '<span class="mono muted">Last update '+esc(fmtDate(d.updatedAt))+'</span>' : d.status === "running"
    ? '<span class="mono live-timer" data-start="' + esc(d.stageStartedAt) + '" data-timeout="' + timeoutMs + '">stage elapsed ' + fmtDur(elapsedMs) + ' / ' + fmtDur(timeoutMs) + ' timeout</span>'
    : '<span class="mono muted">timeout cap ' + fmtDur(timeoutMs) + '</span>';

  const planHtml = d.plan && d.plan.status !== "pending"
    ? '<div class="slice-card"><div class="slice-head"><span class="mono"><strong>Stage 1 · Plan</strong></span>'
      + (d.plan.status === "done" ? pill("done", "p-ok") : d.plan.status === "failed" ? pill("failed", "p-bad") : pill("planning", "p-info"))
      + '</div><div class="mono muted">planner: ' + esc(d.plan.planner || "—")
      + ' · time ' + fmtDur(d.plan.ms)
      + ' · token cost ' + fmtUsd(d.plan.tokenCostUsd)
      + ' · actual ' + fmtUsd(d.plan.actualCostUsd) + '</div></div>'
    : '';

  const slicesHtml = (d.slices || []).map(sl => {
    const slPill = sl.status === "passed" ? pill("passed", "p-ok") : sl.status === "needs-human" ? pill("needs human", "p-bad") : pill(sl.status, "p-info");
    const gateBadge = !sl.lastGate ? pill("pending", "p-muted") : sl.lastGate.passed ? pill("PASS · " + sl.lastGate.lines + " lines", "p-ok") : pill("FAIL · " + sl.lastGate.lines + " lines", "p-bad");
    const revBadge = !sl.lastReview ? pill("pending", "p-muted") : sl.lastReview.verdict === "PASS" ? pill("PASS", "p-ok") : pill(sl.lastReview.verdict + " → " + sl.lastReview.next, "p-warn");
    const buildBadge = sl.status === "building" ? pill("running", "p-info") : sl.buildTries > 0 ? pill(sl.buildTries + " run(s)", "p-ok") : pill("reused", "p-muted");
    const escNote = sl.escalations ? '<div class="mono" style="color:var(--warn);margin-top:4px">' + sl.escalations + ' escalation(s) → ' + esc(sl.builder) + '</div>' : '';
    const gateFail = sl.lastGate && !sl.lastGate.passed && sl.lastGate.failures.length ? '<div class="mono" style="color:var(--bad);margin-top:4px">' + esc(sl.lastGate.failures.join("; ").slice(0, 140)) + '</div>' : '';
    const revRisk = sl.lastReview && sl.lastReview.risks.length ? '<div class="muted" style="font-size:12px;margin-top:4px">' + esc(sl.lastReview.risks[0].slice(0, 160)) + '</div>' : '';
    return '<div class="slice-card">'
      + '<div class="slice-head">'
      + '<div><span class="mono"><strong>Slice ' + esc(sl.id) + '</strong> · T' + sl.tier + '</span> ' + slPill + '</div>'
      + '<div class="mono muted">' + fmtTok(sl.tokensIn + sl.tokensOut) + ' tok · token cost ' + fmtUsd(sl.tokenCostUsd) + ' · API cost ' + fmtUsd(sl.actualCostUsd) + ' · ' + fmtDur(sl.ms) + '</div>'
      + '</div>'
      + '<div class="stage-grid">'
      + '<div class="stage-box"><div class="stage-title"><span>Build</span>' + buildBadge + '</div><div class="mono">' + esc(sl.builder || "—") + '</div>' + escNote + '</div>'
      + '<div class="stage-box"><div class="stage-title"><span>Gate (verify.py)</span>' + gateBadge + '</div><div class="mono muted">tries: ' + sl.gateTries + '</div>' + gateFail + '</div>'
      + '<div class="stage-box"><div class="stage-title"><span>Cross-Family Review</span>' + revBadge + '</div><div class="mono">' + esc(sl.lastReview ? sl.lastReview.reviewer : (sl.reviewer || "—")) + '</div>' + revRisk + '</div>'
      + '</div></div>';
  }).join("");

  const mergeHtml = d.merge && d.merge.status === "merged"
    ? '<div class="slice-card"><div class="slice-head"><span class="mono"><strong>Final Stage · Merge</strong></span>' + pill("merged " + (d.merge.commit || "").slice(0, 10), "p-ok") + '</div></div>'
    : '';

  return '<div class="card">'
    + '<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px">'
    + '<div><span class="mono" style="font-size:14px;font-weight:700">' + esc(d.id) + '</span> ' + statusPill + '</div>'
    + '<div class="mono muted">' + fmtTok(d.totalTokens) + ' tok (in ' + fmtTok(d.tokensIn) + ' / out ' + fmtTok(d.tokensOut) + (d.tokensCached ? ' / cached ' + fmtTok(d.tokensCached) : '') + ') · token cost ' + fmtUsd(d.tokenCostUsd) + ' · <strong>API cost ' + fmtUsd(d.actualCostUsd) + '</strong></div>'
    + '</div>'
    + '<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-top:4px">'
    + '<div class="stepper">' + stepper + '</div>' + timerHtml + '</div>'
    + (d.decision ? '<div class="mono" style="color:var(--bad);margin:6px 0">needs-human: ' + esc(d.decision) + '</div>' : '')
    + '<div class="phase-tabs" aria-label="Inspect phase">' + stageOrder.map(st=>'<button data-phase="'+st+'" aria-pressed="'+(st===phase)+'">'+esc(st)+'</button>').join("")+'</div>'
    + (phase==="plan" ? planHtml || '<p class="empty">No plan recorded.</p>' : phase==="merge" ? mergeHtml || '<p class="empty">No merge recorded.</p>' : slicesHtml || '<p class="empty">No slice recorded.</p>')
    + '</div>';
}

function renderBrain(brain) {
  const rows = (brain && brain.profiles) || [];
  if (!rows.length) return '<div class="empty">No brain observations yet — run tfab drive or tfab eval --arms A,B.</div>';
  const tbl = '<table><thead><tr>'
    + '<th>Model Arm</th><th>Family</th><th class="num">Elo</th><th class="num">Runs</th><th class="num">Pass</th><th class="num">1st-Shot</th>'
    + '<th class="num">Quant (0–100)</th><th class="num">Duels W-L-T</th><th class="num">Avg API Cost</th><th class="num">Avg Time</th><th>Top Failure Modes</th>'
    + '</tr></thead><tbody>'
    + rows.map(p => {
      const fms = Object.entries(p.failureModes || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => k + ":" + v).join(", ") || "none";
      const eloCls = p.elo >= 1520 ? "p-ok" : p.elo <= 1480 ? "p-warn" : "p-muted";
      return '<tr>'
        + '<td class="mono"><strong>' + esc(p.arm) + '</strong></td>'
        + '<td class="mono muted">' + esc(p.family) + '</td>'
        + '<td class="num">' + pill(p.elo.toFixed(0), eloCls) + '</td>'
        + '<td class="num">' + p.runs + '</td>'
        + '<td class="num">' + Math.round(p.passRate * 100) + '%</td>'
        + '<td class="num">' + Math.round(p.firstShotRate * 100) + '%</td>'
        + '<td class="num"><strong>' + p.avgQuantScore.toFixed(1) + '</strong></td>'
        + '<td class="num">' + p.duelWins + '-' + p.duelLosses + '-' + p.duelTies + '</td>'
        + '<td class="num">' + fmtUsd(p.avgActualCostUsd) + '</td>'
        + '<td class="num">' + (p.runs ? fmtDur(p.avgMs) : '—') + '</td>'
        + '<td class="mono muted">' + esc(fms) + '</td>'
        + '</tr>';
    }).join("")
    + '</tbody></table>';
  const duels = (brain.recentDuels || []).slice(0, 5);
  const duelHtml = duels.length
    ? '<div style="padding:10px;border-top:1px solid var(--rule)"><div class="mono muted" style="margin-bottom:6px">RECENT HEAD-TO-HEAD & ESCALATION DUELS (' + brain.totalDuels + ' total)</div>'
      + duels.map(d => {
        const win = d.winner === "A" ? d.armA : d.winner === "B" ? d.armB : "tie";
        return '<div class="mono" style="padding:3px 0">' + pill(d.kind, d.kind === "implicit-escalation" ? "p-muted" : "p-info")
          + ' <strong>' + esc(d.taskId) + '</strong> · ' + esc(d.armA) + ' (' + d.finalScoreA.toFixed(1) + ') vs ' + esc(d.armB) + ' (' + d.finalScoreB.toFixed(1) + ') → ' + pill("winner: " + win, "p-ok")
          + (d.judge ? ' <span class="muted">· judge: ' + esc(d.judge.judgeArm) + '</span>' : '') + '</div>';
      }).join("") + '</div>'
    : '';
  return tbl + duelHtml;
}

function renderProviderUsage(data) {
  const rows = data.windows || [];
  if (!rows.length) return '<div class="empty">Provider quota unavailable.</div>';
  return '<table><thead><tr><th>Provider quota</th><th>Window</th><th>Remaining</th><th>Provider reset</th></tr></thead><tbody>'
    + rows.map(r => '<tr><td>' + esc(r.pool) + '</td><td>' + esc(r.window) + '</td><td>'
      + Math.round(r.remaining * 100) + '%</td><td>' + (r.resetsAt ? esc(fmtDate(r.resetsAt)) : '—') + '</td></tr>').join("")
    + '</tbody></table><div class="mono muted" style="padding:8px 10px">Live Codex and Antigravity quota · checked ' + esc(fmtDate(data.checkedAt)) + '</div>';
}

function renderPlatforms(costs, quotas, perAgent = false) {
  const qMap = {};
  for (const q of quotas || []) qMap[q.pool] = q;
  const rows = (costs && (perAgent ? costs.byAgent : costs.byPlatform)) || [];
  if (!rows.length) return '<div class="empty">No platform usage recorded yet.</div>';
  const billPill = b => b === "api" ? pill("API", "p-warn") : b === "subscription" ? pill("SUB", "p-info") : pill(b, "p-ok");
  return '<table><thead><tr>'
    + '<th>' + (perAgent ? 'Agent / model' : 'Platform') + '</th><th>Billing</th><th class="num">Calls</th><th class="num">Input</th><th class="num">Output</th><th class="num">Cached</th>'
    + '<th class="num">Token Cost</th><th class="num">API Cost</th><th class="num">Avg Time</th><th>Quota / Reset</th>'
    + '</tr></thead><tbody>'
    + rows.map(r => {
      const q = qMap[r.platform];
      let qCell = '<span class="muted">—</span>';
      if (q) {
        if (q.limitedUntil) {
          qCell = '<span class="bar"><span style="width:100%;background:var(--bad)"></span></span> <span class="mono" style="color:var(--bad)">limited until ' + esc(fmtDate(q.limitedUntil)) + ' (' + esc(q.limitSource || "TFAB") + ')' + '</span>';
        } else if (q.remaining !== undefined) {
          const pct = Math.round((1 - q.remaining) * 100);
          qCell = '<span class="bar"><span style="width:' + pct + '%;background:var(--ok)"></span></span> <span class="mono">' + Math.round(q.remaining * 100) + '% left' + (q.resetsAt ? ' · estimated window end ' + esc(fmtDate(q.resetsAt)) : '') + '</span>';
        } else if (q.used && q.used.runs > 0) {
          qCell = '<span class="mono muted">' + q.used.runs + ' in window' + (q.resetsAt ? ' · estimated window end ' + esc(fmtDate(q.resetsAt)) : '') + '</span>';
        } else {
          qCell = '<span class="mono muted">No observed window</span>';
        }
      }
      const miss = r.hasMissingTokens ? ' <span class="muted" title="One or more CLI calls did not report token counts">*</span>' : '';
      return '<tr>'
        + '<td><strong>' + esc(r.label) + '</strong><div class="mono muted">' + esc(r.platform) + '</div></td>'
        + '<td>' + billPill(r.billing) + '</td>'
        + '<td class="num">' + r.calls + '</td>'
        + '<td class="num">' + fmtTok(r.tokensIn) + miss + '</td>'
        + '<td class="num">' + fmtTok(r.tokensOut) + '</td>'
        + '<td class="num">' + fmtTok(r.tokensCached) + '</td>'
        + '<td class="num">' + fmtUsd(r.tokenCostUsd) + '</td>'
        + '<td class="num"><strong>' + fmtUsd(r.actualCostUsd) + '</strong></td>'
        + '<td class="num">' + (r.calls ? fmtDur(r.avgMs) : '—') + '</td>'
        + '<td>' + qCell + '</td>'
        + '</tr>';
    }).join("")
    + '</tbody></table>'
    + '<div class="mono muted" style="padding:8px 10px;border-top:1px solid var(--rule)">Token Cost = API-equivalent value across all tokens · API cost includes estimates when the tool did not report a charge. Subscription fees are excluded. * = one or more calls had missing token counters.</div>';
}

function tickTimers() {
  document.querySelectorAll(".live-timer").forEach(el => {
    const start = Date.parse(el.getAttribute("data-start") || "");
    const to = Number(el.getAttribute("data-timeout") || 0);
    if (!isNaN(start)) {
      const elapsed = Math.max(0, Date.now() - start);
      el.textContent = "stage elapsed " + fmtDur(elapsed) + " / " + fmtDur(to) + " timeout";
      if (to > 0 && elapsed > to * 0.8) el.style.color = "var(--bad)";
    }
  });
}

async function refreshSnapshot() {
  const s = await (await jfetch("/api/state"+(activityCursor===null?"":"?after="+activityCursor))).json();
  document.getElementById("audit").textContent = "audit chain: " + (s.audit.ok ? "verified · " + s.audit.count + " events" : "BROKEN at " + s.audit.brokenAt);
  const fl = await (await jfetch("/api/floor")).json();

  const c = s.costs || { totals: { calls: 0, tokensIn: 0, tokensOut: 0, tokensCached: 0, totalTokens: 0, tokenCostUsd: 0, actualCostUsd: 0 }, byPlatform: [], timeoutSec: s.timeoutSec || 2700 };
  const activeDrive = (s.drives || []).find(d => d.status === "running");
  document.getElementById("kpis").innerHTML =
    '<div class="kpi"><div class="kpi-label">Recorded TFAB Tokens</div><div class="kpi-val">' + fmtTok(c.totals.totalTokens) + '</div><div class="kpi-sub mono">in ' + fmtTok(c.totals.tokensIn) + ' · out ' + fmtTok(c.totals.tokensOut) + ' · cached ' + fmtTok(c.totals.tokensCached) + '</div></div>'
    + '<div class="kpi"><div class="kpi-label">Total Token Cost (Equiv)</div><div class="kpi-val">' + fmtUsd(c.totals.tokenCostUsd) + '</div><div class="kpi-sub mono">' + c.totals.calls + ' total agent call(s) across all platforms</div></div>'
    + '<div class="kpi"><div class="kpi-label">TFAB API Cost</div><div class="kpi-val">' + fmtUsd(c.totals.actualCostUsd) + '</div><div class="kpi-sub mono">Reported charges and estimates</div></div>'
    + '<div class="kpi"><div class="kpi-label">Stage Timeout</div><div class="kpi-val">' + fmtDur((s.timeoutSec || 2700) * 1000) + '</div><div class="kpi-sub mono">' + (activeDrive ? 'active: ' + esc(activeDrive.id) + '/' + esc(activeDrive.slice || activeDrive.currentStage) : 'no stage running') + '</div></div>';

  const modelNodes = document.getElementById("model-nodes");
  const profiles = (s.brain?.profiles || []).slice(0,3);
  modelNodes.innerHTML = profiles.length ? profiles.map((p,i) => {
    const label = String(p.arm);
    return '<g><title>' + esc(label) + '</title><circle cx="705" cy="' + (45+i*65) + '" class="model-ring" r="8" stroke="#c6ff91" stroke-dasharray="10 3" fill="#182316"/><text x="720" y="' + (51+i*65) + '">' + esc(label.length > 15 ? label.slice(0,14) + '…' : label) + '</text></g>';
  }).join('') : '<text x="715" y="116">Awaiting runs</text>';
  document.getElementById("brain").innerHTML = renderBrain(s.brain);
  document.getElementById("platforms").innerHTML = renderPlatforms(c, s.quota) + renderPlatforms(c, [], true);
  jfetch("/api/provider-usage").then(r => r.json()).then(data => {
    document.getElementById("platforms").innerHTML = renderProviderUsage(data) + renderPlatforms(c, s.quota) + renderPlatforms(c, [], true);
  }).catch(() => {});

  document.getElementById("floorline").textContent = "today " + fl.daily.day + ": TFAB ledger API cost " + fmtUsd(c.totals.actualCostUsd) + " · token equiv " + fmtUsd(c.totals.tokenCostUsd) + " (daily cap $" + fl.daily.limitUsd.toFixed(2) + ")"
    + (Object.keys(fl.byStatus).length ? " · " + Object.entries(fl.byStatus).map(([k, v]) => v + " " + k).join(", ") : "") + (fl.andon ? " · ANDON PULLED" : "")
    + (fl.bench.length ? " · bench champion: " + fl.bench[0].arm + " (" + Math.round(fl.bench[0].passRate * 100) + "%)" : "")
    + (fl.kaizen ? " · last kaizen: " + fl.kaizen.forgotten + " forgotten, " + fl.kaizen.skills.length + " skill PR(s)" : "");
  document.getElementById("floor").innerHTML = fl.steps.map(st => '<div class="row"><span class="mono">' + esc(st.step) + ' (' + st.runs.length + ')</span><span class="grow">' + (st.runs.map(r => esc(r.id) + " " + esc(r.goal.slice(0, 60))).join(" · ") || '<span class="muted">idle</span>') + '</span></div>').join("")
    + (fl.patchpilot.length ? '<div class="row"><span class="mono" style="color:var(--signal)">patch pilot acted</span><span class="grow">' + fl.patchpilot.map(p => esc(p.run) + ": " + esc(p.vuln) + " in " + esc(p.package) + " (risk " + p.risk + ")").join(" · ") + '</span></div>' : "");
  stopped = s.runs.some(r => r.status === "stopped");
  const a = document.getElementById("andon"); a.classList.toggle("on", stopped); a.textContent = stopped ? "Resume the line" : "Andon · stop the line";
  document.getElementById("gates").innerHTML = s.gates.length ? s.gates.map(g => '<div class="row"><span class="mono">' + esc(g.kind) + ' · risk ' + esc(g.risk ?? "—") + '</span><span class="grow">' + esc(g.title) + (g.reasons?.length ? '<br><span class="muted">' + esc(g.reasons.join(" · ")) + '</span>' : '') + '</span><button class="primary" onclick="act(\\'' + g.id + '\\',\\'approve\\')">Approve</button><button onclick="act(\\'' + g.id + '\\',\\'reject\\')">Reject</button></div>').join("") : '<div class="empty">Nothing is waiting on you.</div>';
  const gr = fl.growth;
  document.getElementById("growth").innerHTML = gr ? (gr.drafts.map(d => '<div class="row"><span class="mono">kit ' + esc(d.run) + '</span><span class="grow">' + esc(d.kit.changelog) + '<br><span class="muted">' + esc(d.kit.launchPost.split("\\n")[0]) + '</span></span><span class="muted">' + esc(d.status) + '</span></div>').join("")
    + gr.outbound.map(o => '<div class="row"><span class="mono" style="' + (o.status === "sent" ? "" : "color:var(--signal)") + '">' + esc(o.status) + '</span><span class="grow">' + esc(o.channel) + " · " + esc(o.title) + '</span><span class="muted">' + esc(o.gate ?? "") + '</span></div>').join("")
    || '<div class="empty">No drafts yet — one appears per merged run.</div>') : '<div class="empty">Growth Line off (no growth: section / G4_external in factory.yaml).</div>';
  const ops = fl.ops;
  if (ops) {
    const d = ops.dora;
    document.getElementById("opsline").textContent = "last " + d.windowDays + "d: " + d.deploys + " deploys (" + d.deployFrequencyPerWeek + "/wk) · CFR " + (d.changeFailureRate === null ? "—" : Math.round(d.changeFailureRate * 100) + "%") + " · lead p50 " + (d.leadTimeP50Min === null ? "—" : d.leadTimeP50Min + "m") + " · MTTR p50 " + (d.mttrP50Min === null ? "—" : d.mttrP50Min + "m") + (d.rollbacks ? " · " + d.rollbacks + " rollback(s)" : "");
    document.getElementById("ops").innerHTML =
      (ops.targets.map(t => '<div class="row"><span class="mono">target ' + esc(t.name) + '</span><span class="grow muted">' + esc(t.adapter) + '</span><button onclick="opsrun(\\'__deploy__\\',\\'' + esc(t.name) + '\\')">Deploy</button></div>').join("")
      + ops.runbooks.map(r => '<div class="row"><span class="mono">runbook ' + esc(r.name) + '</span><span class="grow">' + esc(r.description ?? "") + '</span><button onclick="opsrun(\\'' + esc(r.name) + '\\',\\'' + esc(r.target ?? "prod") + '\\')">Run</button></div>').join("")
      + ops.lastDeploys.map(x => '<div class="row"><span class="mono" style="color:var(--signal)">deployed</span><span class="grow">' + esc(x.env) + " · " + esc(String(x.revision ?? "").slice(0, 10)) + ' · ' + esc(x.stages?.join("→") ?? "") + '%</span><span class="muted">' + esc(x.run) + '</span></div>').join("")
      + ops.lastRollbacks.map(x => '<div class="row"><span class="mono" style="color:var(--signal)">rollback</span><span class="grow">' + esc(String(x.detail ?? "").slice(0, 90)) + '</span><span class="muted">' + esc(x.run) + '</span></div>').join("")
      || '<div class="empty">No ops.targets / runbooks configured.</div>');
  }
  const m=s.activity;
  const stats=[
    ["Events · last hour",m.lastHour,s.audit.count+" recorded overall"],
    ["Slice gates passed",m.gates?Math.round(100*m.passed/m.gates)+"%":"—",m.passed+" of "+m.gates+" checks · all time"],
    ["Pending approvals",s.gates.length,"Open gates now"],
    ["Recorded tokens",fmtTok(c.totals.totalTokens),c.totals.calls+" harness calls · all time"]
  ];
  document.getElementById("brain-stats").innerHTML=stats.map(([label,value,detail])=>'<div class="kpi"><div class="kpi-label">'+esc(label)+'</div><div class="kpi-val">'+esc(value)+'</div><div class="kpi-sub">'+esc(detail)+'</div></div>').join("");
  document.getElementById("source-matrix").innerHTML=m.sources.map(row=>'<tr><td>'+esc(row.source)+'</td><td>'+row.hour+'</td><td>'+row.day+'</td><td>'+row.total+'</td><td>'+row.brain+'</td><td>'+(row.total-row.brain)+'</td><td>'+esc(row.type)+'<small>'+esc(fmtDate(row.latest))+'</small></td></tr>').join("") || '<tr><td colspan="7">No events recorded.</td></tr>';
  if(!ops)document.getElementById("ops").textContent="No operations targets configured.";
  snapshot = s;
  renderSelection();
  const running = [...s.runs,...s.drives].filter(r=>r.status==="running").length;
  document.getElementById("line-summary").innerHTML='<div class="line"><strong>'+running+' marked running</strong><span>'+s.gates.length+' pending approvals</span><span>'+s.drives.length+' drive jobs</span></div>';
  document.getElementById("last-event").textContent=s.events[0]?'Last event · '+fmtDate(s.events[0].ts):'No events recorded';
  document.getElementById("daily").textContent = "today " + s.daily.day + ": TFAB ledger API cost " + fmtUsd(c.totals.actualCostUsd) + " · token cost " + fmtUsd(c.totals.tokenCostUsd) + " · budget cap $" + s.daily.limitUsd.toFixed(2);
  document.getElementById("fitness").innerHTML = s.fitness.length ? s.fitness.map(a => '<div class="row mono"><span>' + esc(a.role) + '</span><span>' + esc(a.bucket) + '</span><span class="grow">' + esc(a.arm) + '</span><span>reward ' + (a.n ? a.meanReward.toFixed(2) : "—") + ' over ' + a.n + (a.pending ? ' (+' + a.pending + ' pending)' : '') + '</span><span class="muted">$' + a.costPerTask.toFixed(2) + '/task</span></div>').join("") : '<div class="empty">No tfab task fitness rows yet (slice-factory metrics are shown in the Platforms table above).</div>';
  document.getElementById("memcount").textContent = s.memory ? s.memory.count + " memories in " + s.memory.dir + (s.memory.pending.length ? " · " + s.memory.pending.length + " memory PR(s) waiting" : "") : "memory is off";
  document.getElementById("memory").innerHTML = s.memory && s.memory.pending.length ? s.memory.pending.map(m => '<div class="row"><span class="mono">' + esc(m.scope + (m.role ? ":" + m.role : "")) + '</span><span class="grow">' + esc(m.text) + '<br><span class="muted">' + esc(m.why + " · " + m.by + (m.run ? " · " + m.run : "")) + '</span></span><button class="primary" onclick="mem(\\'' + m.id + '\\',\\'accept\\')">Keep</button><button onclick="mem(\\'' + m.id + '\\',\\'reject\\')">Discard</button></div>').join("") : "";
  document.getElementById("flowsum").textContent = s.flow.calls ? s.flow.calls + " agent calls · " + Math.round(s.flow.totalBytes / 1024) + " KB sent · labelled links in signal colour" : "";
  document.getElementById("flow").innerHTML = sankey(s.flow);
  document.getElementById("events").innerHTML=s.events.map(eventLink).join("") || '<div class="empty">Waiting for the first ledger event.</div>';
  document.getElementById("brain-stream").innerHTML=document.getElementById("events").innerHTML;
  for(const e of s.updates) notificationQueue.push(e);
  activityCursor=s.cursor;
  showNotification();
  if(document.getElementById("pipeline-dialog").open && s.updates.some(e=>e.run===traceRun)) refreshTrace();
  tickTimers();
}
function sankey(fl) {
  if (!fl.calls) return '<div class="empty">No agent calls yet.</div>';
  const W = 760, H = 260, NW = 10, PAD = 8, LABEL = 250; // the right column's labels sit outside it
  const agents = new Set(fl.links.filter(l => ["task","instructions","repo map","memory"].includes(l.from)).map(l => l.to));
  const col = n => ["task","instructions","repo map","memory"].includes(n) ? 0 : agents.has(n) ? 1 : 2;
  const nodes = {}; for (const l of fl.links) for (const n of [l.from, l.to]) nodes[n] = nodes[n] || { n, c: col(n), in: 0, out: 0 };
  for (const l of fl.links) { nodes[l.from].out += l.bytes; nodes[l.to].in += l.bytes; }
  const cols = [0,1,2].map(c => Object.values(nodes).filter(x => x.c === c).sort((a,b) => Math.max(b.in,b.out) - Math.max(a.in,a.out)));
  const scale = Math.min(...cols.filter(c => c.length).map(c => (H - PAD * (c.length - 1)) / c.reduce((a,x) => a + Math.max(x.in, x.out), 0)));
  const X = [0, (W - LABEL - NW) / 2, W - LABEL - NW];
  cols.forEach((c, i) => { let y = 0; for (const x of c) { x.x = X[i]; x.y = y; x.h = Math.max(2, Math.max(x.in, x.out) * scale); x.oy = y; x.iy = y; y += x.h + PAD; } });
  let svg = '<svg viewBox="-4 -4 ' + (W + 8) + ' ' + (H + 8) + '" style="width:100%;max-width:' + W + 'px;height:auto;overflow:visible" role="img" aria-label="data flow">';
  for (const l of fl.links) {
    const a = nodes[l.from], b = nodes[l.to], w = Math.max(1, l.bytes * scale);
    const y0 = a.oy + w / 2, y1 = b.iy + w / 2; a.oy += w; b.iy += w;
    const x0 = a.x + NW, x1 = b.x, mx = (x0 + x1) / 2;
    const hot = l.labels.some(x => x !== "code");
    svg += '<path d="M' + x0 + ',' + y0 + ' C' + mx + ',' + y0 + ' ' + mx + ',' + y1 + ' ' + x1 + ',' + y1 + '" fill="none" stroke="' + (hot ? 'var(--signal)' : 'currentColor') + '" stroke-opacity="' + (hot ? 0.55 : 0.18) + '" stroke-width="' + w + '"><title>' + esc(l.from + ' → ' + l.to + ': ' + l.bytes + ' bytes, ' + l.calls + ' calls' + (hot ? ' · ' + l.labels.join(', ') : '')) + '</title></path>';
  }
  for (const x of Object.values(nodes)) {
    svg += '<rect x="' + x.x + '" y="' + x.y + '" width="' + NW + '" height="' + x.h + '" fill="currentColor"/>';
    svg += '<text x="' + (x.x + NW + 6) + '" y="' + (x.y + x.h / 2 + 4) + '" font-size="11" font-family="ui-monospace,monospace" fill="currentColor" stroke="var(--paper)" stroke-width="3" paint-order="stroke">' + esc(x.n.length > 40 ? x.n.slice(0, 39) + '…' : x.n) + '</text>';
  }
  return svg + '</svg>';
}
async function mem(id, action) { await jfetch("/api/memory/" + id + "/" + action, { method: "POST", headers: { "X-Taktfab": "1" } }); load(); }
async function act(id, action) { await jfetch("/api/gates/" + id + "/" + action, { method: "POST", headers: { "X-Taktfab": "1" } }); setTimeout(load, 300); }
async function andon() { await jfetch("/api/andon", { method: "POST", headers: { "X-Taktfab": "1", "content-type": "application/json" }, body: JSON.stringify({ release: stopped }) }); load(); }
async function opsrun(name, target) { const r = await jfetch("/api/ops/run/" + encodeURIComponent(name), { method: "POST", headers: { "X-Taktfab": "1", "content-type": "application/json" }, body: JSON.stringify({ target }) }); const j = await r.json(); alert(j.gate ? ("waiting at " + j.kind + " gate " + j.gate + " — approve it above") : ("started run " + j.run)); load(); }
let activityCursor=null, notificationTimer, traceRun="", traceSeq=0, traceRequest=0;
const notificationQueue=[];
const routeNames={context:"Brain context",observation:"Brain observation",ledger:"Ledger only"};
function eventLink(e){
  const slice=e.slice ?? e.data?.slice;
  return '<button class="activity event-link" data-run="'+esc(e.run)+'" data-seq="'+esc(e.seq)+'"><time>'+esc(fmtDate(e.ts))+' · #'+esc(e.seq)+'</time><b>'+esc(e.type)+'</b><small>'+esc(e.run)+(slice?' / '+esc(slice):'')+'</small><span class="route '+esc(e.route.kind)+'">'+esc(routeNames[e.route.kind])+'</span></button>';
}
function showNotification(){
  const popup=document.getElementById("activity-popup");
  if(!popup.hidden || !notificationQueue.length)return;
  popup.hidden=false;
  document.getElementById("toast-event").innerHTML=eventLink(notificationQueue.shift());
  notificationTimer=setTimeout(dismissNotification,4000);
}
function dismissNotification(){
  clearTimeout(notificationTimer);
  document.getElementById("activity-popup").hidden=true;
  showNotification();
}
document.getElementById("dismiss-event").onclick=dismissNotification;
async function refreshTrace(){
  const request=++traceRequest;
  const target=document.getElementById("trace-events");
  try{
    const response=await jfetch("/api/activity?run="+encodeURIComponent(traceRun));
    if(!response.ok)throw new Error();
    const events=await response.json();
    if(request!==traceRequest)return;
    target.innerHTML=events.map(e=>'<div class="activity '+(e.seq===traceSeq?'trace-selected':'')+'"><time>'+esc(fmtDate(e.ts))+' · #'+esc(e.seq)+'</time><b>'+esc(e.type)+'</b><small>'+esc(e.slice || "")+'</small><span class="route '+esc(e.route.kind)+'">'+esc(routeNames[e.route.kind])+'</span> · '+esc(e.route.reason)+'</div>').join("");
    if(target.dataset.focus==="yes"){target.querySelector(".trace-selected")?.scrollIntoView({block:"center"});target.dataset.focus=""}
  }catch{if(request===traceRequest)target.textContent="Timeline unavailable."}
}
document.addEventListener("click",e=>{
  const link=e.target.closest(".event-link");
  if(!link)return;
  traceRun=link.dataset.run;traceSeq=Number(link.dataset.seq);
  document.getElementById("trace-title").textContent="Run timeline · "+traceRun;
  const timeline=document.getElementById("trace-events");
  timeline.textContent="Loading timeline…";timeline.dataset.focus="yes";
  document.getElementById("pipeline-dialog").showModal();
  refreshTrace();
});
let snapshot;
const jobChoice=document.getElementById("job-choice"), sliceChoice=document.getElementById("slice-choice");
function selectOptions(el,rows,preferred){
  const value=el.value;
  const options=rows.map(r=>'<option value="'+esc(r.id)+'">'+esc(r.label || r.id)+'</option>').join("");
  if(el.dataset.options!==options){el.innerHTML=options;el.dataset.options=options}
  el.value=rows.some(r=>r.id===value)?value:(preferred || rows[0]?.id || "");
}
function renderSelection(){
  const s=snapshot;
  const recentDrives=[...s.drives].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
  const choices=[...recentDrives.map(d=>({id:"drive/"+d.id,label:d.id+" · "+d.status})),...s.runs.map(r=>({id:"task/"+r.id,label:r.id+" · "+r.status}))];
  selectOptions(jobChoice,choices);
  const drive=s.drives.find(d=>"drive/"+d.id===jobChoice.value);
  document.getElementById("slice-label").hidden=!drive?.slices?.length;
  if(drive){
    selectOptions(sliceChoice,drive.slices,drive.slice);
    if(jobChoice.dataset.inspected!==drive.id){
      jobChoice.dataset.inspected=drive.id;
      phase=["plan","build","gate","review","merge"].includes(drive.currentStage)?drive.currentStage:"merge";
    }
    const slice=drive.slices.find(sl=>sl.id===sliceChoice.value);
    document.getElementById("runs").dataset.phase=phase;
    document.getElementById("runs").innerHTML=renderDriveJob({...drive,slices:slice?[slice]:[]});
  }else{
    const r=s.runs.find(r=>"task/"+r.id===jobChoice.value);
    document.getElementById("runs").innerHTML=r?'<div class="card"><h3>'+esc(r.goal)+'</h3>'+pill(r.status,"p-info")+' '+esc(r.step || "")+'<p>'+esc(r.error || r.line || "")+'</p>'+esc((r.warnings||[]).join(" · "))+'<p class="mono">'+fmtUsd(r.costUsd)+' / '+fmtUsd(r.budgetUsd)+' · '+esc(r.driver)+'</p></div>':'<div class="empty">No jobs in this ledger.</div>';
  }
}
document.getElementById("runs").onclick=e=>{
  const tab=e.target.closest("[data-phase]");
  if(tab?.tagName==="BUTTON"){phase=tab.dataset.phase;renderSelection();document.querySelector('button[data-phase="'+phase+'"]').focus()}
};
jobChoice.onchange=()=>{sliceChoice.selectedIndex=-1;renderSelection()};sliceChoice.onchange=renderSelection;
document.querySelectorAll('[role="tablist"]').forEach(list=>{
  const tabs=[...list.querySelectorAll('[role="tab"]')];
  function activate(tab){
    for(const item of tabs){
      const active=item===tab;
      item.setAttribute("aria-selected",String(active));item.tabIndex=active?0:-1;
      document.getElementById(item.getAttribute("aria-controls")).hidden=!active;
    }
  }
  tabs.forEach((tab,i)=>{
    tab.onclick=()=>activate(tab);
    tab.onkeydown=e=>{
      const index={ArrowLeft:(i+tabs.length-1)%tabs.length,ArrowRight:(i+1)%tabs.length,Home:0,End:tabs.length-1}[e.key];
      if(index===undefined)return;
      e.preventDefault();activate(tabs[index]);tabs[index].focus();
    };
  });
});
function showView(id){
  const controls=[...document.querySelectorAll("nav button")];
  const current=controls.find(b=>b.dataset.view===id)||controls[0];
  controls.forEach(b=>{const on=b===current;b.setAttribute("aria-current",on?"page":"false");document.getElementById("view-"+b.dataset.view).hidden=!on});
  document.getElementById("view-title").textContent=current.textContent;
  sessionStorage.setItem("factory-view",current.dataset.view);
}
document.querySelectorAll("nav button").forEach(b=>b.onclick=()=>showView(b.dataset.view));
showView(sessionStorage.getItem("factory-view"));
let refreshing=false, pending=false;
async function load(){
  pending=true;
  if(refreshing)return;
  refreshing=true;
  try{while(pending){pending=false;await refreshSnapshot()}}
  catch{document.getElementById("last-event").textContent="Snapshot unavailable · retrying"}
  finally{refreshing=false}
}
function connect(){
  const stream=new EventSource("/api/events"+(tok()?"?token="+encodeURIComponent(tok()):""));
  const indicator=document.getElementById("connection");
  stream.onopen=()=>{indicator.textContent="● Connected";load()};
  stream.onerror=()=>indicator.textContent="○ Reconnecting";
  let timer;
  stream.onmessage=()=>{
    const header=document.querySelector("header");
    header.classList.remove("writing");void header.offsetWidth;header.classList.add("writing");
    if(!timer)timer=setTimeout(()=>{timer=null;load()},120);
  };
}
setInterval(tickTimers,1000);
setInterval(load,60000);
load().then(connect);
</script></body></html>`;
