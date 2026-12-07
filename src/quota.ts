// The quota tracker (W3 3.7–3.8). Subscriptions are flat-rate with rolling
// windows; the vendors don't publish how much is left, so Taktfab estimates it
// from what it sees:
//   - every harness.result counts towards its pool's current window;
//   - a run that fails with a usage-limit message records `quota.limited`,
//     with the reset time when the message gives one;
//   - the tokens used in a window up to such a limit become the learned
//     limit for that pool (the median, when there are several).
// A window opens at the first use after the previous one ended (the way
// Claude and ChatGPT session windows work). The router treats a limited pool
// as a hard constraint and drains subscriptions first, then local, then API.
import type { Ledger, LedgerEvent } from "./ledger";
import { costSource, type CostSource } from "./fitness";

export interface PoolConfig { windowMs: number; tokens?: number; runs?: number }

/** Which pool a harness draws from: one per subscription account, plus local, free-tier, and API pools. */
export function poolOf(harness: string, model?: string, apiKeyMode = false): { pool: string; source: CostSource } {
  const source = costSource(harness, model, apiKeyMode);
  const m = model ?? (harness.includes(":") ? harness.split(":").slice(1).join(":") : "");
  if (harness === "vibe-api-acp") return { pool: "mistral-api", source };
  if (harness === "vibe" || harness === "vibe-acp") {
    return { pool: /-free$/i.test(m) ? "vibe-free" : source === "api" ? "mistral-api" : "mistral-vibe", source };
  }
  if (harness === "opencode" || harness.startsWith("opencode:")) {
    if (/-free$/i.test(m)) return { pool: "opencode-free", source };
    if (/^opencode-go\//i.test(m)) return { pool: "opencode-go", source };
  }
  if (harness === "droid") return { pool: /^(?:glm-5(?:[.:]|$)|glm-4\.7|kimi-k2|deepseek-v4-pro|minimax-m2)/i.test(m) ? "droid-core" : "droid", source };
  if (source !== "subscription") return { pool: source, source };
  if (harness === "claude-code" || harness === "claude-acp") return { pool: "claude", source };
  if (harness === "codex" || harness === "codex-acp") return { pool: "chatgpt", source };
  if (harness === "gemini-cli") return { pool: "gemini", source };
  if (harness === "agy-acp") return { pool: /claude|gpt|openai/i.test(m) ? "antigravity-claude-gpt" : "antigravity", source };
  return { pool: harness, source };
}

export const DEFAULT_WINDOWS: Record<string, number> = {
  claude: 5 * 3600_000,
  chatgpt: 5 * 3600_000,
  gemini: 24 * 3600_000,
  antigravity: 5 * 3600_000,
  "mistral-vibe": 5 * 3600_000,
  "vibe-free": 1 * 3600_000,
  "opencode-go": 5 * 3600_000,
  "opencode-free": 1 * 3600_000,
};

const LIMITED = /usage limit|rate[- ]limit|quota (exceeded|exhausted|reached)|exceeded (your|the) quota|too many requests|\b429\b|limit reached|reached your .{0,20}limit|hit your .{0,20}limit|out of (credits|messages)/i;

/** Is this failure a usage limit rather than a real error? */
export function isLimited(text: string): boolean {
  return LIMITED.test(text);
}

/** The reset time a usage-limit message gives, if any. */
export function parseReset(text: string, now: Date): Date | undefined {
  // Claude Code: "Claude AI usage limit reached|1795872000"
  const epoch = /limit reached\|(\d{10})\b/i.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000);
  const iso = /\b(20\d\d-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)/.exec(text);
  if (iso) { const d = new Date(iso[1]!); if (!isNaN(+d)) return d; }
  const rel = /\b(?:in|after)\s+((?:\d+\s*(?:d|h|m|s|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)\s*,?\s*(?:and\s+)?)+)/i.exec(text);
  if (rel) {
    let ms = 0;
    for (const [, n, u] of rel[1]!.matchAll(/(\d+)\s*(d|h|m|s|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)/gi)) {
      const unit = u!.toLowerCase()[0];
      ms += Number(n) * (unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1000);
    }
    if (ms) return new Date(now.getTime() + ms);
  }
  const at = /\b(?:resets?|reset at|try again at|available at|until)\s+(?:at\s+)?(\d{1,2})(?::(\d\d))?\s*(am|pm)?\b/i.exec(text);
  if (at) {
    let h = Number(at[1]);
    const m = Number(at[2] ?? 0), ap = at[3]?.toLowerCase();
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    if (h > 23 || m > 59) return undefined;
    const d = new Date(now);
    d.setHours(h, m, 0, 0);
    if (d <= now) d.setDate(d.getDate() + 1);
    return d;
  }
  return undefined;
}

export interface PoolStatus {
  pool: string;
  source: CostSource;
  windowMs: number;
  /** When the current window opened; undefined when no window is open. */
  windowStart?: string;
  resetsAt?: string;
  used: { runs: number; tokens: number };
  /** Configured, or learned from observed limits. */
  limit: { runs?: number; tokens?: number; learnedFrom?: number };
  /** 0..1 when a limit is known. */
  remaining?: number;
  limitedUntil?: string;
  limitSource?: "provider response" | "live account" | "manual" | "TFAB estimate";
}

interface Use { t: number; tokens: number }

const usesOf = (evs: LedgerEvent[]) => {
  const byPool = new Map<string, Use[]>();
  const limits = new Map<string, Array<{ t: number; until?: number; manual?: boolean }>>();
  for (const e of evs) {
    if (e.type === "harness.result") {
      const { pool } = poolOf(e.data.harness, e.data.model, !!e.data.apiKeyMode);
      // The window opens when the run started, not when it ended.
      const t = new Date(e.ts).getTime() - Number(e.data.ms ?? 0);
      (byPool.get(pool) ?? byPool.set(pool, []).get(pool)!).push({ t, tokens: Number(e.data.tokensIn ?? 0) + Number(e.data.tokensOut ?? 0) });
    } else if (e.type === "quota.limited") {
      (limits.get(e.data.pool) ?? limits.set(e.data.pool, []).get(e.data.pool)!).push({ t: new Date(e.ts).getTime(), manual: e.data.manual, until: e.data.resetsAt ? new Date(e.data.resetsAt).getTime() : undefined });
    }
  }
  for (const xs of byPool.values()) xs.sort((a, b) => a.t - b.t);
  return { byPool, limits };
};

/** Split a pool's uses into windows: each opens at the first use after the last one closed. */
function windows(uses: Use[], w: number): Array<{ start: number; uses: Use[] }> {
  const out: Array<{ start: number; uses: Use[] }> = [];
  for (const u of uses) {
    const cur = out.at(-1);
    if (cur && u.t < cur.start + w) cur.uses.push(u);
    else out.push({ start: u.t, uses: [u] });
  }
  return out;
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)]! : undefined; };

export function quotaStatus(ledger: Ledger, pools: Record<string, Partial<PoolConfig>>, now = new Date()): PoolStatus[] {
  // Two weeks back is plenty to learn from; the ledger index makes this cheap.
  const since = new Date(now.getTime() - 14 * 86_400_000).toISOString();
  const { byPool, limits } = usesOf(ledger.eventsOfType(["harness.result", "quota.limited"], since));
  const latestWindows = new Map<string, { remaining?: number; resetsAt?: string }>();
  for (const e of ledger.eventsOfType(["quota.provider_usage"], since)) {
    if (!Array.isArray(e.data.windows)) continue;
    for (const w of e.data.windows) latestWindows.set(`${w.pool}:${w.window}`, w);
  }
  const names = new Set([...byPool.keys(), ...limits.keys(), ...Object.keys(pools)]);
  const liveBlocks = new Map<string, number>();
  for (const [key, w] of latestWindows) {
    const pool = key.split(":")[0]!;
    names.add(pool);
    const until = Date.parse(w.resetsAt ?? "");
    if (w.remaining === 0 && until > now.getTime()) liveBlocks.set(pool, Math.max(until, liveBlocks.get(pool) ?? 0));
  }
  const t = now.getTime();
  const out: PoolStatus[] = [];
  for (const pool of names) {
    const source: CostSource = pool === "mistral-api" ? "api" : pool === "local" || pool === "api" ? pool : "subscription";
    const cfg = pools[pool] ?? {};
    const w = cfg.windowMs ?? DEFAULT_WINDOWS[pool] ?? 5 * 3600_000;
    const ws = windows(byPool.get(pool) ?? [], w);
    const cur = ws.at(-1) && t < ws.at(-1)!.start + w ? ws.at(-1) : undefined;
    const used = { runs: cur?.uses.length ?? 0, tokens: cur?.uses.reduce((a, u) => a + u.tokens, 0) ?? 0 };

    // Learn the limit: tokens used in the window up to each observed limit.
    const lims = limits.get(pool) ?? [];
    const learned = lims.map((l) => {
      const win = ws.find((x) => l.t >= x.start && l.t < x.start + w);
      return win ? win.uses.filter((u) => u.t <= l.t).reduce((a, u) => a + u.tokens, 0) : 0;
    }).filter((x) => x > 0);
    const limit = { runs: cfg.runs, tokens: cfg.tokens ?? median(learned), learnedFrom: cfg.tokens ? undefined : learned.length || undefined };

    let limitedUntil = liveBlocks.get(pool);
    let limitSource: PoolStatus["limitSource"] = limitedUntil ? "live account" : undefined;
    for (const l of lims) {
      const win = ws.find((x) => l.t >= x.start && l.t < x.start + w);
      const until = l.until ?? (win ? win.start + w : l.t + w);
      if (until > t && until > (limitedUntil ?? 0)) {
        limitedUntil = until;
        limitSource = l.manual ? "manual" : l.until ? "provider response" : "TFAB estimate";
      }
    }
    if (cfg.runs && used.runs >= cfg.runs && cur) limitedUntil = Math.max(limitedUntil ?? 0, cur.start + w);

    const fr = [limit.tokens ? 1 - used.tokens / limit.tokens : undefined, limit.runs ? 1 - used.runs / limit.runs : undefined].filter((x) => x !== undefined) as number[];
    out.push({
      pool, source, windowMs: w, used, limit,
      windowStart: cur ? new Date(cur.start).toISOString() : undefined,
      resetsAt: cur ? new Date(cur.start + w).toISOString() : undefined,
      remaining: fr.length ? Math.max(0, Math.min(...fr)) : undefined,
      limitSource: limitedUntil ? limitSource ?? "TFAB estimate" : undefined,
      limitedUntil: limitedUntil ? new Date(limitedUntil).toISOString() : undefined,
    });
  }
  return out.sort((a, b) => a.pool.localeCompare(b.pool));
}

/** Spend order: subscription windows first, then local, then paid API. */
export const SPEND_RANK: Record<CostSource, number> = { subscription: 0, local: 1, api: 2 };
