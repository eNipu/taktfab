// factory.yaml → a small, normalised config. Unknown keys are kept in `raw`
// so later milestones can read them without breaking M0.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type Driver = "local" | "docker" | "apple-container";

export interface RoleConfig {
  harness: string;
  model?: string;
  tools: string[];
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
  timeoutSec: number;
  perRunUsd: number;
  perDayUsd: number;
  g1: "human" | "auto";
  /** Merge without asking when the risk score is below this. 0 = always ask. */
  g2AutoBelow: number;
  retries: number;
  roles: Record<string, RoleConfig>;
  reactions: Array<{ when: string; where?: string; do: string; locked?: boolean }>;
  raw: any;
}

const DEFAULT_ROLES: Record<string, RoleConfig> = {
  tester: { harness: "codex", tools: ["bay.full"] },
  builder: { harness: "claude-code", tools: ["bay.full"] },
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
    roles[name] = {
      harness: r?.harness ?? DEFAULT_ROLES[name]?.harness ?? "claude-code",
      model: r?.model,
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
    driver: ["local", "docker", "apple-container"].includes(driver) ? driver : "local",
    image: raw.runtime?.image ?? "oven/bun:1",
    network: raw.runtime?.defaults?.network ?? "none",
    timeoutSec: parseDuration(raw.runtime?.defaults?.timeout ?? "45m"),
    perRunUsd: Number(raw.budgets?.per_run_usd ?? 3),
    perDayUsd: Number(raw.budgets?.per_day_usd ?? 25),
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

function parseDuration(s: string | number): number {
  if (typeof s === "number") return s;
  const m = /^(\d+)\s*(s|m|h)?$/.exec(String(s).trim());
  if (!m) return 2700;
  const n = Number(m[1]);
  return m[2] === "h" ? n * 3600 : m[2] === "m" ? n * 60 : n;
}
