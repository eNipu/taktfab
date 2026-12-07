import { describe, expect, test } from "bun:test";
import { Ledger } from "../src/ledger";
import { computeCallCost, summarizePlatformCosts } from "../src/pricing";
import { driveJobs } from "../src/server";
import { testConfig } from "./helpers";

describe("pricing and per-platform cost accounting", () => {
  test("computes token-equivalent cost vs actual billed cost across API, subscription, and free platforms", () => {
    const cfg = testConfig();
    // An explicitly API-backed Vibe call uses token rates, including the cached read discount.
    const vibe = computeCallCost({
      harness: "vibe-acp",
      apiKeyMode: true,
      model: "mistral-large-4-0:high",
      tokensIn: 1_000_000,
      tokensCached: 500_000,
      tokensOut: 100_000,
    }, cfg);
    expect(vibe.platform).toBe("mistral-api");
    expect(vibe.billing).toBe("api");
    // 0.5M uncached * $2 + 0.5M cached * $0.20 + 0.1M out * $6 = $1.00 + $0.10 + $0.60 = $1.70
    expect(vibe.tokenCostUsd).toBeCloseTo(1.7, 4);
    expect(vibe.actualCostUsd).toBeCloseTo(1.7, 4);

    // Claude subscription: tokenCostUsd shows API-equivalent value, actualCostUsd is $0.00
    const claudeSub = computeCallCost({
      harness: "claude-code",
      model: "opus",
      tokensIn: 100_000,
      tokensOut: 10_000,
      reportedCostUsd: 4.2,
    }, cfg);
    expect(claudeSub.platform).toBe("claude");
    expect(claudeSub.billing).toBe("subscription");
    expect(claudeSub.tokenCostUsd).toBeCloseTo(4.2, 4);
    expect(claudeSub.actualCostUsd).toBe(0);

    // Claude API key mode: actualCostUsd equals reported API spend
    const claudeApi = computeCallCost({
      harness: "claude-code",
      model: "api:opus",
      apiKeyMode: true,
      reportedCostUsd: 4.2,
    }, cfg);
    expect(claudeApi.billing).toBe("api");
    expect(claudeApi.actualCostUsd).toBeCloseTo(4.2, 4);

    // OpenCode free tier: actualCostUsd is $0.00, tokenCostUsd shows equiv value
    const ocFree = computeCallCost({
      harness: "opencode:opencode/deepseek-v4.1-flash-free",
      tokensIn: 500_000,
      tokensOut: 50_000,
    }, cfg);
    expect(ocFree.platform).toBe("opencode-free");
    expect(ocFree.billing).toBe("free");
    expect(ocFree.tokenCostUsd).toBeGreaterThan(0);
    expect(ocFree.actualCostUsd).toBe(0);
  });

  test("summarizePlatformCosts and driveJobs project distinct stages and accurate totals without double-counting", () => {
    const cfg = testConfig({ runtime: { defaults: { timeout: "45m" } } });
    const ledger = new Ledger(":memory:");
    ledger.append("227-job", "slice.plan.started", { jobId: "227-job", planner: "claude-code@opus", timeoutMs: 2_700_000 });
    ledger.append("227-job", "slice.plan.done", { jobId: "227-job", ok: true, costUsd: 4.2, ms: 600_000 });
    ledger.append("227-job", "slice.dispatched", { jobId: "227-job", slice: "227a", tier: 2, builder: "vibe-acp@mistral-large-4-0:high", reviewer: "agy-acp@gemini-4-neon-medium", timeoutMs: 2_700_000 });
    ledger.append("227-job", "harness.result", { role: "builder", slice: "227a", harness: "vibe-acp", model: "mistral-large-4-0:high", tokensIn: 1_000_000, tokensOut: 50_000, ms: 120_000, ok: true, costUsd: 0 });
    ledger.append("227-job", "slice.gate", { jobId: "227-job", slice: "227a", try: 1, passed: true, lines: 180, failures: [] });
    ledger.append("227-job", "harness.result", { role: "reviewer", slice: "227a", harness: "agy-acp", model: "gemini-4-neon-medium", attempt: 1, tokensIn: 200_000, tokensOut: 4_000, ms: 40_000, ok: true, costUsd: 0 });
    ledger.append("227-job", "slice.review", { jobId: "227-job", slice: "227a", round: 1, reviewer: "agy-acp@gemini-4-neon-medium", verdict: "PASS", next: "human", risks: [], costUsd: 0, ms: 40_000 });
    ledger.append("227-job", "slice.done", { jobId: "227-job", slice: "227a", model: "mistral-large-4-0-high", tier: 2, lines: 180, gateTries: 1, reviewTries: 1, escalations: 0, costUsd: 0 });

    const summary = summarizePlatformCosts(ledger, cfg);
    expect(summary.totals.calls).toBe(3); // planner + builder + reviewer (no double-count of reviewer!)
    const vibe = summary.byPlatform.find((p) => p.platform === "mistral-vibe")!;
    const claude = summary.byPlatform.find((p) => p.platform === "claude")!;
    const agy = summary.byPlatform.find((p) => p.platform === "antigravity")!;
    // Included Vibe: $2.30 API-equivalent value and no separate API charge.
    expect(vibe.actualCostUsd).toBe(0);
    expect(vibe.tokenCostUsd).toBeCloseTo(2.3, 4);
    // Claude sub: $4.20 token cost, $0.00 actual
    expect(claude.tokenCostUsd).toBeCloseTo(4.2, 4);
    expect(claude.actualCostUsd).toBe(0);
    // Antigravity sub: 0.2M * $2 + 0.004M * $12 = $0.448 token cost, $0.00 actual
    expect(agy.tokenCostUsd).toBeCloseTo(0.448, 4);
    expect(agy.actualCostUsd).toBe(0);
    expect(summary.totals.actualCostUsd).toBe(0);
    expect(summary.totals.tokenCostUsd).toBeCloseTo(6.948, 4);

    const jobs = driveJobs(ledger, cfg);
    expect(jobs.length).toBe(1);
    expect(jobs[0]!.plan.status).toBe("done");
    expect(jobs[0]!.slices.length).toBe(1);
    expect(jobs[0]!.slices[0]!.lastGate?.passed).toBe(true);
    expect(jobs[0]!.slices[0]!.lastReview?.verdict).toBe("PASS");
    expect(jobs[0]!.timeoutSec).toBe(2700);
  });
});
