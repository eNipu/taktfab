// factory.yaml → a small, normalised config. Unknown keys are kept in `raw`
// so later milestones can read them without breaking M0.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { MemoryConfig } from "./memory";
import type { Upstream } from "./mcp-gateway";
import type { PoolConfig } from "./quota";
import type { Objective, Strategy } from "./router";
import { SCANNERS, type Severity, SEVERITIES } from "./security";

export type Driver = "local" | "docker" | "apple-container" | "smolvm";
export const DRIVERS: Driver[] = ["local", "docker", "apple-container", "smolvm"];

export interface RoleConfig {
  /** A harness spec, or "ledger" to let the router pick from `candidates`. */
  harness: string;
  model?: string;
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

export interface Config {
  name: string;
  commercial: boolean;
  baseDir: string;
  stateDir: string;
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
    roles[name] = {
      harness: r?.harness ?? (prefersLedger && candidates.length ? "ledger" : DEFAULT_ROLES[name]?.harness ?? "claude-code"),
      model: r?.model,
      candidates,
      tools: Array.isArray(r?.tools) ? r.tools : [],
    };
  }

  const driver = (raw.runtime?.driver ?? "local") as Driver;
  return {
    name: raw.factory?.name ?? "factory",
    commercial: !!raw.factory?.commercial,
    baseDir,
    stateDir: dirname(ledgerPath),
    ledgerPath,
    driver: DRIVERS.includes(driver) ? driver : "local",
    image: raw.runtime?.image ?? "oven/bun:1",
    network: raw.runtime?.defaults?.network ?? "none",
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

function parseDuration(s: string | number): number {
  if (typeof s === "number") return s;
  const m = /^(\d+)\s*(s|m|h)?$/.exec(String(s).trim());
  if (!m) return 2700;
  const n = Number(m[1]);
  return m[2] === "h" ? n * 3600 : m[2] === "m" ? n * 60 : n;
}
