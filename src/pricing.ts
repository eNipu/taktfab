// Transparent token & dollar cost accounting across platforms (API, subscription, free, local).
//
// Distinguishes two numbers that users need side by side:
//   1. tokenCostUsd  — API-equivalent dollar value of the tokens consumed (input, cached input, output)
//   2. actualCostUsd — actual out-of-pocket dollar cost billed for the call:
//        - API platforms (Mistral Vibe paid API, `api:` keys, paid OpenCode API): vendor cost or tokenCostUsd
//        - Subscription platforms (Claude, ChatGPT/Codex, Antigravity, OpenCode Go): $0.00 marginal per call
//        - Free / local platforms (OpenCode free, Vibe free, Ollama/MLX): $0.00
import type { Config } from "./config";
import { parseArm, splitModelEffort, stripApiPrefix } from "./harness";
import type { Ledger } from "./ledger";
import { poolOf } from "./quota";

export type BillingMode = "api" | "subscription" | "free" | "local";

export interface ModelRate {
  /** USD per 1M uncached input tokens. */
  inputPerM: number;
  /** USD per 1M output tokens. */
  outputPerM: number;
  /** USD per 1M cached input read tokens (defaults to 10% of inputPerM when omitted). */
  cachedInputPerM?: number;
}

export interface PlatformCostRow {
  platform: string;
  label: string;
  billing: BillingMode;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  totalTokens: number;
  /** API-equivalent value of all tokens used on this platform. */
  tokenCostUsd: number;
  /** Actual out-of-pocket USD billed on this platform ($0.00 for subscription/free/local). */
  actualCostUsd: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
  /** True when at least one call on this platform lacked vendor token counts. */
  hasMissingTokens: boolean;
}

export interface CostSummary {
  totals: {
    calls: number;
    tokensIn: number;
    tokensOut: number;
    tokensCached: number;
    totalTokens: number;
    tokenCostUsd: number;
    actualCostUsd: number;
    totalMs: number;
  };
  byPlatform: PlatformCostRow[];
  byAgent: PlatformCostRow[];
  timeoutSec: number;
}

const PLATFORM_LABELS: Record<string, string> = {
  claude: "Anthropic (Claude)",
  chatgpt: "OpenAI (Codex)",
  droid: "Factory Droid",
  "droid-core": "Factory Droid Core",
  "antigravity-claude-gpt": "Antigravity (Claude / GPT)",
  antigravity: "Google (Antigravity)",
  gemini: "Google (Gemini CLI)",
  "mistral-vibe": "Mistral Vibe (included allowance)",
  "mistral-api": "Mistral API (separate allowance)",
  "vibe-free": "Mistral Vibe (Free)",
  "opencode-go": "OpenCode Go",
  "opencode-free": "OpenCode (Free)",
  "opencode-api": "OpenCode API",
  api: "Paid API",
  local: "Local Model",
};

/** Default USD per 1M tokens (pattern matched against lowercase model name). */
const DEFAULT_RATES: Array<[RegExp, ModelRate]> = [
  [/zai-glm-5-[34](?::|$)/, { inputPerM: 1.4, outputPerM: 4.4, cachedInputPerM: 0.14 }],
  // Anthropic / Claude
  [/opus/, { inputPerM: 15.0, outputPerM: 75.0, cachedInputPerM: 1.5 }],
  [/sonnet|fable/, { inputPerM: 3.0, outputPerM: 15.0, cachedInputPerM: 0.3 }],
  [/haiku/, { inputPerM: 0.8, outputPerM: 4.0, cachedInputPerM: 0.08 }],
  // OpenAI / Codex
  [/gpt-6\.[0-9]-sol|gpt-6-sol|gpt-6\.[0-9]-astra|gpt-6-astra/, { inputPerM: 2.5, outputPerM: 15.0, cachedInputPerM: 0.25 }],
  [/gpt-6-luna|gpt-5\.6-luna/, { inputPerM: 0.6, outputPerM: 2.4, cachedInputPerM: 0.06 }],
  [/gpt-5\.[0-9]-mini|gpt-5-mini|gpt-5-nano/, { inputPerM: 0.25, outputPerM: 2.0, cachedInputPerM: 0.025 }],
  [/gpt-5|codex/, { inputPerM: 2.5, outputPerM: 10.0, cachedInputPerM: 0.25 }],
  // Google / Gemini / Antigravity
  [/gemini-4-neon|orchestrator-neon/, { inputPerM: 2.0, outputPerM: 12.0, cachedInputPerM: 0.2 }],
  [/gemini-4-carbon|gemini-2\.5-pro|gemini-3(\.1)?-pro/, { inputPerM: 1.25, outputPerM: 10.0, cachedInputPerM: 0.125 }],
  [/gemini-4-hydrogen|gemini-4-argon|gemini-3\.[0-9]-flash|gemini-2\.5-flash/, { inputPerM: 0.3, outputPerM: 2.5, cachedInputPerM: 0.03 }],
  [/flash-lite/, { inputPerM: 0.1, outputPerM: 0.4, cachedInputPerM: 0.01 }],
  // Mistral Vibe & Mistral-hosted models
  [/mistral-large/, { inputPerM: 2.0, outputPerM: 6.0, cachedInputPerM: 0.2 }],
  [/mistral-medium|mistral-vibe/, { inputPerM: 0.4, outputPerM: 2.0, cachedInputPerM: 0.04 }],
  [/glm-5(\.3|-3)-flash/, { inputPerM: 0.1, outputPerM: 0.4, cachedInputPerM: 0.01 }],
  [/glm-5/, { inputPerM: 0.6, outputPerM: 2.2, cachedInputPerM: 0.06 }],
  // DeepSeek / Qwen / Kimi / OpenCode Go
  [/deepseek-v4(\.1|-1)-flash/, { inputPerM: 0.14, outputPerM: 0.28, cachedInputPerM: 0.014 }],
  [/deepseek-v4-pro|deepseek/, { inputPerM: 0.55, outputPerM: 2.19, cachedInputPerM: 0.055 }],
  [/qwen4-max|qwen3\.8-max/, { inputPerM: 1.2, outputPerM: 4.8, cachedInputPerM: 0.12 }],
  [/qwen3\.[0-9]-(plus|flash)|qwen/, { inputPerM: 0.3, outputPerM: 1.2, cachedInputPerM: 0.03 }],
  [/kimi/, { inputPerM: 0.6, outputPerM: 2.5, cachedInputPerM: 0.06 }],
];

const FALLBACK_RATE: ModelRate = { inputPerM: 1.0, outputPerM: 4.0, cachedInputPerM: 0.1 };

export function cleanModelName(harness: string, model?: string): string {
  const fromHarness = harness.includes(":") ? harness.split(":").slice(1).join(":") : undefined;
  const raw = stripApiPrefix(model ?? fromHarness).model ?? "";
  return (splitModelEffort(raw).model ?? raw).toLowerCase();
}

export function rateForModel(harness: string, model?: string, cfg?: Config): ModelRate {
  const clean = cleanModelName(harness, model);
  if (/^(ollama|lmstudio|mlx|vllm)\//.test(clean) || harness.startsWith("scripted:") || harness.startsWith("native:")) {
    return { inputPerM: 0, outputPerM: 0, cachedInputPerM: 0 };
  }
  const overrides = cfg?.raw?.pricing?.models;
  if (overrides && typeof overrides === "object") {
    for (const [k, v] of Object.entries<any>(overrides)) {
      if (v && (clean === k.toLowerCase() || clean.includes(k.toLowerCase()))) {
        return {
          inputPerM: Number(v.input_per_m ?? v.inputPerM ?? 0),
          outputPerM: Number(v.output_per_m ?? v.outputPerM ?? 0),
          ...(v.cached_input_per_m !== undefined || v.cachedInputPerM !== undefined
            ? { cachedInputPerM: Number(v.cached_input_per_m ?? v.cachedInputPerM) }
            : {}),
        };
      }
    }
  }
  for (const [re, rate] of DEFAULT_RATES) {
    if (re.test(clean)) return rate;
  }
  if (harness === "claude-code" || harness === "claude-acp") return { inputPerM: 3.0, outputPerM: 15.0, cachedInputPerM: 0.3 };
  if (harness === "codex" || harness === "codex-acp") return { inputPerM: 2.5, outputPerM: 15.0, cachedInputPerM: 0.25 };
  if (harness === "agy-acp" || harness === "gemini-cli") return { inputPerM: 2.0, outputPerM: 12.0, cachedInputPerM: 0.2 };
  if (harness === "vibe" || harness === "vibe-acp") return { inputPerM: 2.0, outputPerM: 6.0, cachedInputPerM: 0.2 };
  return FALLBACK_RATE;
}

export function platformOfCall(harness: string, model?: string, apiKeyMode = false, cfg?: Config): { platform: string; label: string; billing: BillingMode } {
  const clean = cleanModelName(harness, model);
  if (harness.startsWith("scripted:") || harness.startsWith("native:") || /^(ollama|lmstudio|mlx|vllm)\//.test(clean)) {
    return { platform: "local", label: PLATFORM_LABELS.local!, billing: "local" };
  }
  const { pool, source } = poolOf(harness, model, apiKeyMode);
  let platform = pool;
  if ((harness === "opencode" || harness.startsWith("opencode:")) && pool === "api") {
    platform = "opencode-api";
  }
  let billing: BillingMode =
    platform === "opencode-free" || platform === "vibe-free"
      ? "free"
      : source === "api" || platform === "opencode-api"
        ? "api"
        : source === "local"
          ? "local"
          : "subscription";
  const override = cfg?.raw?.pricing?.platforms?.[platform]?.billing;
  if (override === "api" || override === "subscription" || override === "free" || override === "local") {
    billing = override;
  }
  return { platform, label: PLATFORM_LABELS[platform] ?? platform, billing };
}

/** Calculate token-equivalent USD cost and actual billed USD cost for a single agent call. */
export function computeCallCost(input: {
  harness: string;
  model?: string;
  apiKeyMode?: boolean;
  tokensIn?: number;
  tokensOut?: number;
  tokensCached?: number;
  reportedCostUsd?: number;
}, cfg?: Config): { tokenCostUsd: number; actualCostUsd: number; platform: string; label: string; billing: BillingMode } {
  const { platform, label, billing } = platformOfCall(input.harness, input.model, !!input.apiKeyMode, cfg);
  const rate = rateForModel(input.harness, input.model, cfg);
  const tIn = Math.max(0, Number(input.tokensIn ?? 0));
  const tOut = Math.max(0, Number(input.tokensOut ?? 0));
  const tCached = Math.max(0, Math.min(tIn, Number(input.tokensCached ?? 0)));
  const uncachedIn = Math.max(0, tIn - tCached);
  const cachedRate = rate.cachedInputPerM ?? rate.inputPerM * 0.1;

  const computedFromTokens = (uncachedIn * rate.inputPerM + tCached * cachedRate + tOut * rate.outputPerM) / 1_000_000;
  const reported = Math.max(0, Number(input.reportedCostUsd ?? 0));
  // Prefer vendor-reported cost when tokens are missing or vendor explicitly reported a higher precision figure (e.g. Claude CLI)
  const tokenCostUsd = reported > 0 && computedFromTokens === 0
    ? reported
    : reported > 0 && (input.harness === "claude-code" || input.harness === "claude-acp")
      ? reported
      : computedFromTokens;

  const actualCostUsd = billing === "api" ? (reported > 0 ? reported : tokenCostUsd) : 0;
  return { tokenCostUsd, actualCostUsd, platform, label, billing };
}

/** Aggregate total tokens, token-value USD, and actual billed USD per platform from the ledger. */
export function summarizePlatformCosts(ledger: Ledger, cfg: Config): CostSummary {
  const map = new Map<string, PlatformCostRow>();
  const agents = new Map<string, PlatformCostRow>();
  const ensure = (rows: Map<string, PlatformCostRow>, key: string, platform: string, label: string, billing: BillingMode): PlatformCostRow => {
    let row = rows.get(key);
    if (!row) {
      row = {
        platform, label, billing, calls: 0,
        tokensIn: 0, tokensOut: 0, tokensCached: 0, totalTokens: 0,
        tokenCostUsd: 0, actualCostUsd: 0, totalMs: 0, avgMs: 0, maxMs: 0, hasMissingTokens: false,
      };
      rows.set(key, row);
    }
    return row;
  };

  const evs = ledger.events();
  // Track planner/reviewer calls that already have a paired `harness.result` so we never double-count.
  const hasPlannerHarnessResult = new Set<string>();
  const hasReviewerHarnessResult = new Set<string>();
  for (const e of evs) {
    if (e.type !== "harness.result") continue;
    if (e.data?.role === "planner") hasPlannerHarnessResult.add(`${e.run}:${e.ts.slice(0, 16)}`);
    if (e.data?.role === "reviewer") hasReviewerHarnessResult.add(`${e.run}:${e.data.slice ?? ""}:${e.data.attempt ?? ""}`);
  }

  // Remember planner arm from slice.plan.started for legacy slice.plan.done events without harness.result
  const lastPlannerArm = new Map<string, string>();
  const addCall = (p: {
    harness: string;
    model?: string;
    apiKeyMode?: boolean;
    tokensIn?: number;
    tokensOut?: number;
    tokensCached?: number;
    reportedCostUsd?: number;
    ms?: number;
  }) => {
    const c = computeCallCost(p, cfg);
    const agent = p.model && !p.harness.endsWith(`:${p.model}`) ? `${p.harness}@${p.model}` : p.harness;
    const rows = [
      ensure(map, c.platform, c.platform, c.label, c.billing),
      ensure(agents, agent, c.platform, agent, c.billing),
    ];
    const tIn = Math.max(0, Number(p.tokensIn ?? 0));
    const tOut = Math.max(0, Number(p.tokensOut ?? 0));
    const tCached = Math.max(0, Math.min(tIn, Number(p.tokensCached ?? 0)));
    const ms = Math.max(0, Number(p.ms ?? 0));
    for (const row of rows) {
      row.calls++;
      row.tokensIn += tIn;
      row.tokensOut += tOut;
      row.tokensCached += tCached;
      row.totalTokens += tIn + tOut;
      if (p.tokensIn === undefined || p.tokensOut === undefined) row.hasMissingTokens = true;
      row.tokenCostUsd += c.tokenCostUsd;
      row.actualCostUsd += c.actualCostUsd;
      row.totalMs += ms;
      row.maxMs = Math.max(row.maxMs, ms);
    }
  };

  for (const e of evs) {
    const d = e.data ?? {};
    if (e.type === "harness.result") {
      addCall({
        harness: String(d.harness ?? "unknown"),
        model: d.model ? String(d.model) : undefined,
        apiKeyMode: !!d.apiKeyMode,
        tokensIn: d.tokensIn,
        tokensOut: d.tokensOut,
        tokensCached: d.tokensCached,
        reportedCostUsd: d.costUsd,
        ms: d.ms,
      });
    } else if (e.type === "slice.plan.started") {
      lastPlannerArm.set(e.run, String(d.planner ?? ""));
    } else if (e.type === "slice.plan.done" && !hasPlannerHarnessResult.has(`${e.run}:${e.ts.slice(0, 16)}`)) {
      const arm = lastPlannerArm.get(e.run);
      if (arm) {
        const parsed = parseArm(arm);
        addCall({
          harness: parsed.harness,
          model: parsed.model,
          apiKeyMode: parsed.model?.startsWith("api:"),
          tokensIn: d.tokensIn,
          tokensOut: d.tokensOut,
          tokensCached: d.tokensCached,
          reportedCostUsd: d.costUsd,
          ms: d.ms,
        });
      }
    } else if (e.type === "slice.review" && !hasReviewerHarnessResult.has(`${e.run}:${d.slice ?? ""}:${d.round ?? ""}`)) {
      const arm = String(d.reviewer ?? "");
      if (arm) {
        const parsed = parseArm(arm);
        addCall({
          harness: parsed.harness,
          model: parsed.model,
          apiKeyMode: parsed.model?.startsWith("api:"),
          tokensIn: d.tokensIn,
          tokensOut: d.tokensOut,
          tokensCached: d.tokensCached,
          reportedCostUsd: d.costUsd,
          ms: d.ms,
        });
      }
    }
  }

  // Ensure configured quota pools appear even at 0 calls so the platform table matches the quota view.
  for (const pool of Object.keys(cfg.quotas)) {
    const billing: BillingMode =
      pool === "opencode-free" || pool === "vibe-free"
        ? "free"
        : pool === "mistral-api" || pool === "opencode-api"
          ? "api"
          : "subscription";
    ensure(map, pool, pool, PLATFORM_LABELS[pool] ?? pool, billing);
  }

  const sorted = (rows: Map<string, PlatformCostRow>) => [...rows.values()].map((r) => ({
    ...r,
    avgMs: r.calls ? Math.round(r.totalMs / r.calls) : 0,
  })).sort((a, b) => (b.calls - a.calls) || (b.tokenCostUsd - a.tokenCostUsd) || a.platform.localeCompare(b.platform));

  const byPlatform = sorted(map);
  const totals = byPlatform.reduce(
    (acc, r) => ({
      calls: acc.calls + r.calls,
      tokensIn: acc.tokensIn + r.tokensIn,
      tokensOut: acc.tokensOut + r.tokensOut,
      tokensCached: acc.tokensCached + r.tokensCached,
      totalTokens: acc.totalTokens + r.totalTokens,
      tokenCostUsd: acc.tokenCostUsd + r.tokenCostUsd,
      actualCostUsd: acc.actualCostUsd + r.actualCostUsd,
      totalMs: acc.totalMs + r.totalMs,
    }),
    { calls: 0, tokensIn: 0, tokensOut: 0, tokensCached: 0, totalTokens: 0, tokenCostUsd: 0, actualCostUsd: 0, totalMs: 0 },
  );

  return { totals, byPlatform, byAgent: sorted(agents), timeoutSec: cfg.timeoutSec };
}
