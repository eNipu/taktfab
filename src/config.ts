// factory.yaml → a small, normalised config. Unknown keys are kept in `raw`
// so later milestones can read them without breaking M0.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { PartialDispatchTiers } from "./dispatcher";
import type { MemoryConfig } from "./memory";
import type { Upstream } from "./mcp-gateway";
import type { PoolConfig } from "./quota";
import type { Objective, Strategy } from "./router";
import { SCANNERS, type Severity, SEVERITIES } from "./security";

export type Driver = "local" | "docker" | "apple-container" | "smolvm" | "kata";
export const DRIVERS: Driver[] = ["local", "docker", "apple-container", "smolvm", "kata"];

export type AuthMode = "subscription" | "api_key" | "enterprise_seat";
const AUTH_MODES: readonly AuthMode[] = ["subscription", "api_key", "enterprise_seat"];

export interface RoleConfig {
  /** A harness spec, or "ledger" to let the router pick from `candidates`. */
  harness: string;
  model?: string;
  /** Explicit auth mode for commercial compliance (PY015). */
  authMode?: AuthMode;
  /** Arms the router may pick for this role: "claude-code", "claude-code@sonnet", "opencode:ollama/qwen3-coder". */
  candidates: string[];
  tools: string[];
}

export interface Routing {
  strategy: Strategy;
  objective: Objective;
  /** After a failed attempt, give the next one to another routed candidate. */
  cascade: boolean;
}

export interface SecurityConfig {
  scanners: string[];
  /** Findings at or above this severity open the G-sec gate. */
  blockAt: Severity;
  semgrepConfig: string;
  /** What the local model's triage may do: annotate (default) or filter likely false positives. */
  triage: "annotate" | "filter" | "off";
}

// ---------- M4: Ops (W8) ----------

/** One deploy target (ops.targets.<env>): where a merged run is shipped. */
export interface OpsTargetConfig {
  name: string;
  /** kamal | fly | coolify | railway | webhook */
  adapter: string;
  /** kamal: --destination; fly: --app; railway: --service; coolify: app uuid; webhook: POST url. */
  destination?: string;
  app?: string;
  service?: string;
  uuid?: string;
  /** HTTP adapters (coolify) and webhooks: API base / hook URL. */
  url?: string;
  apiKey?: string;
  /** Extra argv appended to the adapter CLI (kamal/fly/railway). */
  args: string[];
  /** Extra env for the adapter CLI; values "env:NAME" are resolved at run time, never stored. */
  env: Record<string, string>;
  /** SLO probes for the canary watch: health must answer 2xx; error-rate JSON must stay under max_error_rate. */
  healthUrl?: string;
  errorRateUrl?: string;
  maxErrorRate: number;
}

/** A named runbook action (ops.runbooks): the ONLY way anything writes to prod (W8 8.3). */
export interface RunbookConfig {
  name: string;
  /** Which target this acts on (ops.targets.<name>); defaults to the target named like the runbook env. */
  target?: string;
  /** Shell command; {{run}} and {{target}} are substituted. Secrets go in env values, not here. */
  command: string;
  description?: string;
  /** "human" (default for prod targets) gates the action at G3; "auto" runs it immediately. */
  gate?: "human" | "auto";
  /** Keywords that make `tfab incident` propose this runbook. */
  on: string[];
}

export interface OpsConfig {
  targets: Record<string, OpsTargetConfig>;
  runbooks: Record<string, RunbookConfig>;
  canary: { stages: number[]; watchMs: number; intervalMs: number; maxFailures: number };
}

// ---------- M4: enterprise hardening (W10 remainder) ----------

export interface ScimConfig {
  /** Bearer token the IdP uses against /scim/v2 (env:NAME resolved). */
  bearer: string;
  /** Issue a personal cockpit bearer token per provisioned user (returned once, on create). */
  issueTokens: boolean;
  roleClaim: string;
  roleMap: Record<string, "viewer" | "approver" | "admin">;
}

export interface SamlConfig {
  entityId: string;
  acsUrl: string;
  idpSsoUrl: string;
  idpEntityId: string;
  /** IdP signing certificate, PEM (env:NAME resolved). */
  certificate: string;
  roleAttribute: string;
  roleMap: Record<string, "viewer" | "approver" | "admin">;
}

export interface AuditConfig {
  outDir: string;
  /** HMAC key for the export manifest (env:NAME resolved); exports are signed when set. */
  signingKey?: string;
}

export interface Config {
  name: string;
  commercial: boolean;
  baseDir: string;
  stateDir: string;
  /** Raw state.store: sqlite://… (default) or postgres://… for the swarm ledger. */
  storeUrl: string;
  ledgerPath: string;
  driver: Driver;
  image: string;
  network: string;
  /** runtime.defaults.egress_allow: hostnames a bay on network "egress-allowlist" may reach. */
  egressAllow: string[];
  timeoutSec: number;
  perRunUsd: number;
  perDayUsd: number;
  /** What happens when the daily budget is spent: open a gate, or fail the run. */
  onExceed: "gate" | "stop";
  timezone: string;
  routing: Routing;
  security: SecurityConfig;
  memory: MemoryConfig;
  /** Agent CLIs in their own container or microVM (any driver but local), not on the host. */
  agents: { inBay: boolean; image: string; network: string; mounts: string[]; env: string[]; allowHosts: string[] };
  /** The repo map in each prompt: tokens for ranked files, and for the index of the rest. 0 switches it off. */
  kitting: { mapTokens: number; indexTokens: number; requestContext: boolean };
  /** MCP servers the gateway may offer, with the roles allowed to use them. */
  mcpServers: Array<Upstream & { roles: string[] }>;
  /** Per-pool quota windows and limits: claude, chatgpt, gemini. */
  quotas: Record<string, Partial<PoolConfig>>;
  g1: "human" | "auto";
  /** Merge without asking when the risk score is below this. 0 = always ask. */
  g2AutoBelow: number;
  /** Prod deploy (G3) without asking below this risk. 0 = always ask. Staging deploys are L3: automatic. */
  g3AutoBelow: number;
  /** M4 "Harden": air-gapped mode — no public hosts anywhere, bays forced to network none, routing local-only. */
  airgapped: boolean;
  /** Compliance packs linted with every `tfab lint` (soc2, iso27001, hipaa). */
  policyPacks: string[];
  /** M4 Ops: deploy targets, runbooks, canary/SLO watch. */
  ops: OpsConfig;
  /** M4 audit export (W10): where `tfab audit export` writes, and the manifest signing key. */
  audit: AuditConfig;
  /** Growth Line (W9, M3): launch-kit drafts on feature.shipped; every outbound send waits at G4. */
  growth: {
    enabled: boolean; channels: string[]; postizUrl?: string; postizApiKey?: string; postizIntegrations: Record<string, string>;
    /** Outbound rate limits (9.5): max publish requests per rolling window, counting requests not just sends. */
    rateLimits: { perHour: number; perDay: number };
    /** Brand voice (9.5): deterministic pre-G4 check — off-brand/spammy output is never even queued. */
    brandVoice: { banned: string[]; maxChars: number; minChars: number };
    /** 9.3: landing page generated from docs + launch kits; PostHog for the A/B flag. */
    landing: { outDir: string; baseUrl?: string };
    posthog?: { host: string; key: string };
    /** 9.5 eval layer: model rubric eval of drafts/outbound (endpoint = local OpenAI-compatible). */
    eval: { minScore: number; endpoint?: string; model?: string };
    /** Twenty CRM (9.4): feedback → CRM task; shipped issue → follow-up drafts (still G4-gated). */
    twentyUrl?: string; twentyApiKey?: string;
  };
  /** Approval push (gates.channels: mobile_push): ntfy topic gates are announced on. */
  notify: { ntfy?: { url: string; topic: string; token?: string; click?: string } };
  /** Cockpit auth (M3 "Scales"): bearer tokens with roles. Empty = open on loopback (the M0 default).
   *  OIDC/SSO on swarm builds on these roles. */
  auth: {
    tokens: Array<{ name: string; token: string; role: "viewer" | "approver" | "admin" }>;
    /** OIDC/SSO (M3): authorization-code + PKCE against the issuer; claims map to roles. */
    oidc?: {
      issuer: string; clientId: string; clientSecret?: string;
      redirectUri: string; roleClaim: string;
      roleMap: Record<string, "viewer" | "approver" | "admin">;
    };
    /** SCIM 2.0 provisioning (M4): /scim/v2 Users+Groups on the cockpit, mapped to roles. */
    scim?: ScimConfig;
    /** SAML 2.0 SP (M4): /saml/metadata, /saml/login, /saml/acs on the cockpit. */
    saml?: SamlConfig;
    /** HMAC key for the cockpit session cookie (env:TFAB_SESSION_SECRET); random per boot if unset. */
    sessionSecret: string;
  };
  /** Work queue (M3 swarm): inproc on one node, NATS for a swarm of `tfab worker`s. */
  queue: { driver: "inproc" | "nats"; url: string };
  /** Cockpit HTTP server bind address. */
  server: { host: string; port: number };
  /** Commit policy: when noSignature is true, enforce unsigned commits with zero AI/model trailers. */
  commits: { noSignature: boolean };
  /** Autopilot outer loop: complexity tier routing table + circuit breaker threshold. */
  autopilot: { maxConsecutiveFailures: number; tiers?: PartialDispatchTiers };
  retries: number;
  roles: Record<string, RoleConfig>;
  reactions: Array<{ when: string; where?: string; do: string; locked?: boolean }>;
  raw: any;
}

const DEFAULT_ROLES: Record<string, RoleConfig> = {
  tester: { harness: "codex", candidates: [], tools: ["bay.full"] },
  builder: { harness: "claude-code", candidates: [], tools: ["bay.full"] },
};

export function normalize(raw: any, baseDir: string): Config {
  raw = raw ?? {};
  const store: string = raw.state?.store ?? "sqlite://./.taktfab/ledger.db";
  const m = /^sqlite:\/\/(.+)$/.exec(store);
  const ledgerPath = resolve(baseDir, m ? m[1] : "./.taktfab/ledger.db");

  const g2 = raw.gates?.G2_merge ?? {};
  let g2AutoBelow = 30;
  if (typeof g2.when === "string") {
    const mm = /risk\s*<\s*(\d+)/.exec(g2.when);
    if (mm) g2AutoBelow = Number(mm[1]);
  } else if (g2.approve === "human") g2AutoBelow = 0;
  if (typeof g2.auto_below_risk === "number") g2AutoBelow = g2.auto_below_risk;

  const roles: Record<string, RoleConfig> = { ...DEFAULT_ROLES };
  for (const [name, r] of Object.entries<any>(raw.roles ?? {})) {
    const candidates: string[] = Array.isArray(r?.candidates) ? r.candidates.map(String) : [];
    const prefersLedger = Array.isArray(r?.models?.prefer) && r.models.prefer.includes("ledger");
    const authMode = AUTH_MODES.includes(r?.auth_mode) ? (r.auth_mode as AuthMode) : undefined;
    roles[name] = {
      harness: r?.harness ?? (prefersLedger && candidates.length ? "ledger" : DEFAULT_ROLES[name]?.harness ?? "claude-code"),
      model: r?.model,
      ...(authMode ? { authMode } : {}),
      candidates,
      tools: Array.isArray(r?.tools) ? r.tools : [],
    };
  }

  const driver = (raw.runtime?.driver ?? "local") as Driver;
  const airgapped = !!(raw.factory?.airgapped ?? raw.airgapped);
  return {
    name: raw.factory?.name ?? "factory",
    commercial: !!raw.factory?.commercial,
    airgapped,
    policyPacks: Array.isArray(raw.policy_packs) ? raw.policy_packs.map(String) : [],
    baseDir,
    stateDir: dirname(ledgerPath),
    storeUrl: store,
    ledgerPath,
    driver: DRIVERS.includes(driver) ? driver : "local",
    image: raw.runtime?.image ?? "oven/bun:1",
    // air-gapped: bays never get a network, whatever was configured
    network: airgapped ? "none" : (raw.runtime?.defaults?.network ?? "none"),
    egressAllow: Array.isArray(raw.runtime?.defaults?.egress_allow) ? raw.runtime.defaults.egress_allow.map(String) : [],
    timeoutSec: parseDuration(raw.runtime?.defaults?.timeout ?? "45m"),
    perRunUsd: Number(raw.budgets?.per_run_usd ?? 3),
    perDayUsd: Number(raw.budgets?.per_day_usd ?? 25),
    onExceed: raw.budgets?.on_exceed === "stop" ? "stop" : "gate",
    timezone: raw.factory?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    routing: {
      strategy: (["bandit", "best", "static"].includes(raw.routing?.strategy) ? raw.routing.strategy : "bandit") as Strategy,
      objective: { quality: 1, cost: 0.3, latency: 0.1, quota: 0.3, ...(raw.routing?.objective ?? {}) },
      cascade: raw.routing?.cascade !== false,
    },
    security: securityConfig(raw),
    memory: memoryConfig(raw, baseDir, dirname(ledgerPath)),
    agents: {
      inBay: !!raw.runtime?.agents?.in_bay,
      image: String(raw.runtime?.agents?.image ?? "taktfab/agents:local"),
      network: String(raw.runtime?.agents?.network ?? "bridge"),
      mounts: Array.isArray(raw.runtime?.agents?.mounts) ? raw.runtime.agents.mounts.map(String) : [],
      env: Array.isArray(raw.runtime?.agents?.env) ? raw.runtime.agents.env.map(String) : [],
      // smolvm only: the hosts an agent may reach (its vendor's API); empty means open egress.
      allowHosts: Array.isArray(raw.runtime?.agents?.allow_hosts) ? raw.runtime.agents.allow_hosts.map(String) : [],
    },
    mcpServers: Object.entries<any>(raw.mcp?.servers ?? {}).filter(([, v]) => v?.command).map(([name, v]) => ({
      name, command: String(v.command), args: Array.isArray(v.args) ? v.args.map(String) : [], env: v.env, pin: v.pin,
      tools: Array.isArray(v.tools) ? v.tools.map(String) : undefined, roles: Array.isArray(v.roles) ? v.roles.map(String) : [],
    })),
    kitting: { mapTokens: Number(raw.kitting?.map_tokens ?? 1500), indexTokens: Number(raw.kitting?.index_tokens ?? 400), requestContext: raw.kitting?.request_context !== false },
    quotas: Object.fromEntries(Object.entries<any>(raw.quotas ?? {}).map(([k, v]) => [k, {
      ...(v?.window ? { windowMs: parseDuration(v.window) * 1000 } : {}),
      ...(v?.tokens ? { tokens: Number(v.tokens) } : {}),
      ...(v?.runs ? { runs: Number(v.runs) } : {}),
    }])),
    g1: raw.gates?.G1_design?.approve === "auto" ? "auto" : "human",
    g2AutoBelow,
    g3AutoBelow: g3AutoBelow(raw),
    ops: opsConfig(raw),
    audit: auditConfig(raw, dirname(ledgerPath)),
    growth: growthConfig(raw),
    notify: notifyConfig(raw),
    auth: authConfig(raw),
    queue: queueConfig(raw),
    server: { host: String(raw.server?.host ?? "127.0.0.1"), port: Number(raw.server?.port ?? 7070) },
    commits: { noSignature: raw.commits?.no_signature === true },
    autopilot: autopilotConfig(raw),
    retries: Number(raw.verify?.retries ?? 2),
    roles,
    reactions: Array.isArray(raw.reactions) ? raw.reactions : [],
    raw,
  };
}

export function loadConfig(path = "factory.yaml"): Config {
  const full = resolve(path);
  const baseDir = dirname(full);
  if (!existsSync(full)) return normalize({}, baseDir);
  const raw = Bun.YAML.parse(readFileSync(full, "utf8"));
  return normalize(raw, baseDir);
}

/** growth: the Growth Line plugin (D9). On when the section exists or G4_external is declared. */
function growthConfig(raw: any): Config["growth"] {
  const g = raw.growth ?? {};
  const secret = (v: unknown) => (typeof v === "string" && v.startsWith("env:") ? process.env[v.slice(4)] : v === undefined ? undefined : String(v));
  return {
    enabled: g.enabled ?? !!raw.gates?.G4_external,
    channels: Array.isArray(g.channels) ? g.channels.map(String) : ["social", "email"],
    postizUrl: g.postiz?.url ? String(g.postiz.url) : undefined,
    postizApiKey: secret(g.postiz?.api_key),
    postizIntegrations: Object.fromEntries(Object.entries<any>(g.postiz?.integrations ?? {}).map(([k, v]) => [k, String(v)])),
    rateLimits: { perHour: Number(g.rate_limits?.per_hour ?? 5), perDay: Number(g.rate_limits?.per_day ?? 20) },
    brandVoice: {
      banned: Array.isArray(g.brand_voice?.banned) ? g.brand_voice.banned.map(String) : [],
      maxChars: Number(g.brand_voice?.max_chars ?? 4000),
      minChars: Number(g.brand_voice?.min_chars ?? 10),
    },
    landing: { outDir: String(g.landing?.out ?? "site"), baseUrl: g.landing?.base_url ? String(g.landing.base_url) : undefined },
    posthog: g.posthog?.host && g.posthog?.key ? { host: String(g.posthog.host), key: secret(g.posthog.key) } : undefined,
    eval: {
      minScore: Number(g.eval?.min_score ?? 0.7),
      endpoint: g.eval?.endpoint ? String(g.eval.endpoint) : undefined,
      model: g.eval?.model ? String(g.eval.model) : undefined,
    },
    twentyUrl: g.twenty?.url ? String(g.twenty.url) : undefined,
    twentyApiKey: secret(g.twenty?.api_key),
  };
}

/** gates.G3_prod: prod deploys auto-approve below this risk (0 = always ask; staging is always L3-auto). */
function g3AutoBelow(raw: any): number {
  const g3 = raw.gates?.G3_prod ?? {};
  if (g3.approve === "auto" && typeof g3.auto_below_risk !== "number") return 100;
  if (typeof g3.auto_below_risk === "number") return g3.auto_below_risk;
  const mm = /risk\s*<\s*(\d+)/.exec(String(g3.when ?? ""));
  return mm ? Number(mm[1]) : 0;
}

const secret = (v: unknown) => (typeof v === "string" && v.startsWith("env:") ? process.env[v.slice(4)] : v === undefined ? undefined : String(v));

/** ops: deploy targets, runbooks, canary/SLO. Targets are keyed by env name (staging, prod). */
function opsConfig(raw: any): OpsConfig {
  const o = raw.ops ?? {};
  const targets: Record<string, OpsTargetConfig> = {};
  for (const [name, t] of Object.entries<any>(o.targets ?? {})) {
    if (!t?.adapter) continue;
    targets[name] = {
      name,
      adapter: String(t.adapter),
      destination: t.destination ? String(t.destination) : undefined,
      app: t.app ? String(t.app) : undefined,
      service: t.service ? String(t.service) : undefined,
      uuid: t.uuid ? String(t.uuid) : undefined,
      url: t.url ? String(t.url) : undefined,
      apiKey: secret(t.api_key),
      args: Array.isArray(t.args) ? t.args.map(String) : [],
      env: Object.fromEntries(Object.entries<any>(t.env ?? {}).map(([k, v]) => [k, String(v)])),
      healthUrl: t.health_url ? String(t.health_url) : undefined,
      errorRateUrl: t.error_rate_url ? String(t.error_rate_url) : undefined,
      maxErrorRate: Number(t.max_error_rate ?? 0.01),
    };
  }
  const runbooks: Record<string, RunbookConfig> = {};
  for (const [name, r] of Object.entries<any>(o.runbooks ?? {})) {
    if (!r?.command) continue;
    runbooks[name] = {
      name,
      target: r.target ? String(r.target) : undefined,
      command: String(r.command),
      description: r.description ? String(r.description) : undefined,
      gate: r.gate === "auto" ? "auto" : "human",
      on: Array.isArray(r.on) ? r.on.map(String) : [],
    };
  }
  const c = o.canary ?? {};
  return {
    targets,
    runbooks,
    canary: {
      stages: Array.isArray(c.stages) && c.stages.length ? c.stages.map(Number) : [5, 25, 100],
      watchMs: parseDuration(c.watch ?? "60s") * 1000,
      intervalMs: parseDuration(c.interval ?? "5s") * 1000,
      maxFailures: Number(c.max_failures ?? 2),
    },
  };
}

/** audit: export directory + optional manifest signing key. */
function auditConfig(raw: any, stateDir: string): AuditConfig {
  const a = raw.audit ?? {};
  return { outDir: resolve(stateDir, String(a.out ?? "audit")), signingKey: secret(a.signing_key) || undefined };
}

/** queue.driver: "inproc" (default) or "nats://host:4222" — the swarm work queue. */
function queueConfig(raw: any): Config["queue"] {
  const d = String(raw.queue?.driver ?? "inproc");
  if (d === "inproc") return { driver: "inproc", url: "" };
  return { driver: "nats", url: d.includes("://") ? d : `nats://${d}` };
}

/** auth.tokens: { name: { token: env:…, role: viewer|approver|admin } } — bearer tokens for the cockpit API. */
function authConfig(raw: any): Config["auth"] {
  const secret = (v: unknown) => (typeof v === "string" && v.startsWith("env:") ? process.env[v.slice(4)] : v === undefined ? "" : String(v));
  const roles = ["viewer", "approver", "admin"];
  const tokens = Object.entries<any>(raw.auth?.tokens ?? {})
    .map(([name, t]) => ({ name, token: secret(t?.token), role: (roles.includes(t?.role) ? t.role : "viewer") as "viewer" | "approver" | "admin" }))
    .filter((t) => t.token);
  const o = raw.auth?.oidc;
  const oidc = o?.issuer && o?.client_id
    ? {
        issuer: String(o.issuer).replace(/\/$/, ""),
        clientId: String(o.client_id),
        clientSecret: secret(o.client_secret) || undefined,
        redirectUri: String(o.redirect_uri ?? "http://127.0.0.1:7070/callback"),
        roleClaim: String(o.role_claim ?? "groups"),
        roleMap: Object.fromEntries(Object.entries<any>(o.role_map ?? {}).filter(([_, r]) => roles.includes(r)).map(([k, r]) => [k, r])) as Record<string, "viewer" | "approver" | "admin">,
      }
    : undefined;
  const s = raw.auth?.scim;
  const scim = s?.bearer_token
    ? {
        bearer: secret(s.bearer_token) ?? "",
        issueTokens: s.issue_tokens === true,
        roleClaim: String(s.role_claim ?? "groups"),
        roleMap: Object.fromEntries(Object.entries<any>(s.role_map ?? {}).filter(([_, r]) => roles.includes(r)).map(([k, r]) => [k, r])) as Record<string, "viewer" | "approver" | "admin">,
      }
    : undefined;
  const sa = raw.auth?.saml;
  const saml = sa?.entity_id && sa?.acs_url && sa?.idp?.sso_url && sa?.idp?.certificate
    ? {
        entityId: String(sa.entity_id),
        acsUrl: String(sa.acs_url),
        idpSsoUrl: String(sa.idp.sso_url),
        idpEntityId: sa.idp.entity_id ? String(sa.idp.entity_id) : String(sa.idp.sso_url),
        certificate: secret(sa.idp.certificate) ?? "",
        roleAttribute: String(sa.role_attribute ?? "groups"),
        roleMap: Object.fromEntries(Object.entries<any>(sa.role_map ?? {}).filter(([_, r]) => roles.includes(r)).map(([k, r]) => [k, r])) as Record<string, "viewer" | "approver" | "admin">,
      }
    : undefined;
  return { tokens, oidc, scim, saml, sessionSecret: secret(raw.auth?.session_secret) || crypto.randomUUID() };
}

/** notify.ntfy: { url, topic, token: env:… (protected topics), click } — the mobile-approval push. */
function notifyConfig(raw: any): Config["notify"] {
  const n = raw.notify?.ntfy;
  if (!n?.topic) return {};
  const secret = (v: unknown) => (typeof v === "string" && v.startsWith("env:") ? process.env[v.slice(4)] : v === undefined ? undefined : String(v));
  return {
    ntfy: {
      url: String(n.url ?? "https://ntfy.sh"),
      topic: String(n.topic),
      token: secret(n.token),
      click: n.click ? String(n.click) : undefined,
    },
  };
}

function securityConfig(raw: any): SecurityConfig {
  const known = (xs: unknown) => (Array.isArray(xs) ? xs.map(String).filter((x) => (SCANNERS as readonly string[]).includes(x)) : undefined);
  const scanners = Array.isArray(raw.security?.scanners)
    ? known(raw.security.scanners)!
    : known(raw.roles?.security?.tools) ?? [...SCANNERS];
  const fromGate = /severity\s*>=\s*(\w+)/.exec(String(raw.gates?.G_sec?.when ?? ""))?.[1];
  const b = String(raw.security?.block_at ?? fromGate ?? "high").toLowerCase() as Severity;
  return { scanners, blockAt: SEVERITIES.includes(b) ? b : "high", semgrepConfig: raw.security?.semgrep_config ?? "p/default",
    triage: raw.security?.triage === "filter" ? "filter" : raw.security?.triage === "off" ? "off" : "annotate" };
}

function memoryConfig(raw: any, baseDir: string, stateDir: string): MemoryConfig {
  const m = raw.memory ?? {};
  // git://./memory → <factory dir>/memory. Without a memory section it stays in the state directory.
  const src = typeof m.source_of_truth === "string" ? m.source_of_truth.replace(/^git:\/\//, "") : undefined;
  return {
    enabled: m.enabled !== false,
    dir: src ? resolve(baseDir, src) : resolve(stateDir, "memory"),
    budgetTokens: Number(m.budget_tokens ?? 1200),
    untrustedWrites: m.untrusted_writes === "allow" ? "allow" : "review",
    ...memoryIndex(m),
  };
}

/** memory.index: { kind: cognee | mem0, url, api_key | user + password }. */
function memoryIndex(m: any): { index?: MemoryConfig["index"] } {
  const kind = m.index?.kind ?? (m.indexes?.agent === "mem0" && m.mem0?.url ? "mem0" : undefined);
  if (kind !== "mem0" && kind !== "cognee") return {};
  const url = String(m.index?.url ?? m.mem0?.url ?? (kind === "cognee" ? "http://127.0.0.1:8000" : "http://127.0.0.1:8888"));
  const secret = (v: unknown) => (typeof v === "string" && v.startsWith("env:") ? process.env[v.slice(4)] : v === undefined ? undefined : String(v));
  return { index: { kind, url, apiKey: secret(m.index?.api_key ?? m.mem0?.api_key), user: m.index?.user, password: secret(m.index?.password) } };
}

function autopilotConfig(raw: any): Config["autopilot"] {
  const a = raw.autopilot ?? {};
  const tiers: PartialDispatchTiers = {};
  for (const k of [0, 1, 2] as const) {
    const t = a.tiers?.[k] ?? a.tiers?.[String(k)] ?? a.tiers?.[k === 0 ? "easy" : k === 1 ? "standard" : "complex"];
    if (t && typeof t === "object") {
      tiers[k] = {
        ...(t.planner ? { planner: String(t.planner) } : {}),
        ...(t.tester ? { tester: String(t.tester) } : {}),
        ...(t.builder ? { builder: String(t.builder) } : {}),
        ...(t.verifier ? { verifier: String(t.verifier) } : {}),
        ...(t.fallback_tester || t.fallbackTester ? { fallbackTester: String(t.fallback_tester ?? t.fallbackTester) } : {}),
        ...(Array.isArray(t.candidates) ? { candidates: t.candidates.map(String) } : {}),
        ...(Array.isArray(t.reviewer_candidates ?? t.reviewerCandidates) ? { reviewerCandidates: (t.reviewer_candidates ?? t.reviewerCandidates).map(String) } : {}),
      };
    }
  }
  const n = Number(a.max_consecutive_failures ?? 2);
  return {
    maxConsecutiveFailures: Number.isFinite(n) && n >= 1 ? Math.floor(n) : 2,
    ...(Object.keys(tiers).length ? { tiers } : {}),
  };
}

function parseDuration(s: string | number): number {
  if (typeof s === "number") return s;
  const m = /^(\d+)\s*(ms|s|m|h)?$/.exec(String(s).trim());
  if (!m) return 2700;
  const n = Number(m[1]);
  return m[2] === "h" ? n * 3600 : m[2] === "m" ? n * 60 : m[2] === "ms" ? n / 1000 : n;
}
