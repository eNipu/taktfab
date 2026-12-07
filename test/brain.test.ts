import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyFailureModes,
  combineDuelScores,
  judgeDuel,
  pickBlindJudgeArm,
  projectBrain,
  rankCandidatesWithBrain,
  runSyntheticEval,
  scoreJudgeRubric,
  scoreQuantitative,
  SYNTHETIC_TASKS,
} from "../src/brain";
import { familyOf, type Harness, parseArm } from "../src/harness";
import { Ledger } from "../src/ledger";
import { testConfig } from "./helpers";

describe("Factory Brain quantitative evaluation, Elo, blind AI judge, and routing", () => {
  test("classifies failure modes and scores quantitative metrics deterministically", () => {
    expect(classifyFailureModes(["too big to review: 436 changed lines, cap 365"])).toEqual(["line_cap"]);
    expect(classifyFailureModes(["error[E0308]: mismatched types", "aegis-client clippy"])).toEqual(["clippy", "compile_error"]);

    const perfect = scoreQuantitative({
      gatePassed: true, firstShotPass: true, reviewPassed: true,
      lines: 120, maxLines: 200, tokensIn: 10000, tokensOut: 2000, tokensCached: 0,
      tokenCostUsd: 0.05, actualCostUsd: 0, ms: 30_000, timeoutMs: 900_000, failureModes: [],
    });
    const slowPaidFail = scoreQuantitative({
      gatePassed: false, firstShotPass: false, reviewPassed: false,
      lines: 400, maxLines: 200, tokensIn: 500_000, tokensOut: 20_000, tokensCached: 0,
      tokenCostUsd: 2.0, actualCostUsd: 2.0, ms: 800_000, timeoutMs: 900_000, failureModes: ["line_cap"],
    });
    expect(perfect).toBeGreaterThan(95);
    expect(slowPaidFail).toBeLessThan(10);
  });

  test("blind 3rd-family AI judge un-swaps anonymized candidates and combines deterministically", async () => {
    const cfg = testConfig();
    const judgeArm = pickBlindJudgeArm("codex@gpt-6.2-sol:medium", "vibe-acp@mistral-large-4-0:high", cfg);
    expect(familyOf(parseArm(judgeArm).harness, parseArm(judgeArm).model)).not.toBe("openai");
    expect(familyOf(parseArm(judgeArm).harness, parseArm(judgeArm).model)).not.toBe("mistral");

    const baseMetrics = {
      gatePassed: true, firstShotPass: true, lines: 20, maxLines: 60,
      tokensIn: 1000, tokensOut: 200, tokensCached: 0, tokenCostUsd: 0.01, actualCostUsd: 0,
      ms: 5000, timeoutMs: 60_000, failureModes: [] as any[],
    };
    const fakeJudge = (_arm: string): Harness => ({
      id: "agy-acp", family: "google", available: async () => true,
      run: async (t) => {
        // Pick whichever candidate's diff contains "clean_impl"
        const c1IsClean = t.prompt.split("## Candidate 2 Diff")[0]!.includes("clean_impl");
        const payload = c1IsClean
          ? { c1: { correctness: 10, edgeCases: 9, maintainability: 9, scopeDiscipline: 10 }, c2: { correctness: 7, edgeCases: 6, maintainability: 6, scopeDiscipline: 7 }, winner: "1", confidence: 0.9, rationale: "Candidate 1 handles edges cleanly" }
          : { c1: { correctness: 7, edgeCases: 6, maintainability: 6, scopeDiscipline: 7 }, c2: { correctness: 10, edgeCases: 9, maintainability: 9, scopeDiscipline: 10 }, winner: "2", confidence: 0.9, rationale: "Candidate 2 handles edges cleanly" };
        return { ok: true, summary: JSON.stringify(payload), costUsd: 0, destination: "fake", ms: 50 };
      },
    });
    const verdict = await judgeDuel({
      goal: "Merge intervals",
      diffA: "+export function clean_impl() { return 1; }",
      diffB: "+export function messy() { return 1; }\n+console.log(1);",
      metricsA: baseMetrics,
      metricsB: baseMetrics,
      judgeArm,
      workdir: process.cwd(),
      makeHarness: fakeJudge,
    });
    expect(verdict).toBeDefined();
    expect(verdict!.winner).toBe("A");
    expect(verdict!.dualPass).toBe(true);
    expect(verdict!.positionConsistent).toBe(true);
    expect(verdict!.judgeScoreA).toBe(scoreJudgeRubric({ correctness: 10, edgeCases: 9, maintainability: 9, scopeDiscipline: 10 }));
    expect(verdict!.judgeScoreA).toBeGreaterThan(verdict!.judgeScoreB);

    // Position-biased judge (always favors Candidate 1 regardless of code) is neutralized by 2-pass swap!
    const biasedJudge = (_arm: string): Harness => ({
      id: "agy-acp", family: "google", available: async () => true,
      run: async () => ({
        ok: true,
        summary: JSON.stringify({
          c1: { correctness: 9, edgeCases: 9, maintainability: 9, scopeDiscipline: 9 },
          c2: { correctness: 6, edgeCases: 6, maintainability: 6, scopeDiscipline: 6 },
          winner: "1", confidence: 0.9, rationale: "Always prefers first",
        }),
        costUsd: 0, destination: "fake", ms: 20,
      }),
    });
    const neutralized = await judgeDuel({
      goal: "Merge intervals",
      diffA: "+const a = 1;",
      diffB: "+const b = 2;",
      metricsA: baseMetrics,
      metricsB: baseMetrics,
      judgeArm,
      workdir: process.cwd(),
      makeHarness: biasedJudge,
    });
    expect(neutralized).toBeDefined();
    expect(neutralized!.positionConsistent).toBe(false);
    expect(neutralized!.winner).toBe("tie");
    expect(neutralized!.judgeScoreA).toBe(neutralized!.judgeScoreB);
    expect(neutralized!.confidence).toBeLessThanOrEqual(0.45);

    const combined = combineDuelScores(88, 88, verdict);
    expect(combined.winner).toBe("A");
    expect(combined.finalA).toBeGreaterThan(combined.finalB);
  });

  test("projectBrain prevents warm-start escalation Elo bias AND cross-tier difficulty confounding (easy T0 vs hard T2)", () => {
    const cfg = testConfig();
    const ledger = new Ledger(":memory:");
    // 1. Simulate 4 slices where Model A fails gate #1 cold and Model B rescues the warm worktree on escalation
    for (let i = 1; i <= 4; i++) {
      const s = `10${i}a`;
      ledger.append("job1", "slice.dispatched", { jobId: "job1", slice: s, tier: 2, builder: "codex@gpt-6.2-sol:medium", reviewer: "agy-acp@gemini-4-neon-medium" });
      ledger.append("job1", "harness.result", { role: "builder", slice: s, harness: "codex", model: "gpt-6.2-sol:medium", arm: "codex@gpt-6.2-sol:medium", ok: true, ms: 60_000, costUsd: 0 });
      ledger.append("job1", "slice.gate", { jobId: "job1", slice: s, try: 1, passed: false, lines: 400, failures: ["too big to review: 400 changed lines, cap 300"] });
      ledger.append("job1", "harness.result", { role: "builder", slice: s, harness: "opencode:opencode-go/qwen4-max", arm: "opencode:opencode-go/qwen4-max", ok: true, ms: 40_000, costUsd: 0 });
      ledger.append("job1", "slice.gate", { jobId: "job1", slice: s, try: 2, passed: true, lines: 250, failures: [] });
    }
    // 2. Simulate GLM 5.3 Flash crushing 5 EASY Tier 0 tasks (high raw quant score ~95)
    for (let i = 1; i <= 5; i++) {
      const s = `t0_${i}`;
      ledger.append("job0", "slice.dispatched", { jobId: "job0", slice: s, tier: 0, builder: "vibe-acp@zai-glm-5-3-flash-vibe-free", reviewer: "agy-acp@gemini-4-neon-medium" });
      ledger.append("job0", "harness.result", { role: "builder", slice: s, harness: "vibe-acp", model: "zai-glm-5-3-flash-vibe-free", arm: "vibe-acp@zai-glm-5-3-flash-vibe-free", ok: true, ms: 10_000, costUsd: 0 });
      ledger.append("job0", "slice.gate", { jobId: "job0", slice: s, try: 1, passed: true, lines: 20, failures: [] });
    }
    const brain = projectBrain(ledger, cfg);
    expect(brain.totalObservations).toBe(13);
    expect(brain.totalDuels).toBe(4);
    expect(brain.totalFairDuels).toBe(0);
    const qwen = brain.profiles.find((p) => p.arm === "opencode:opencode-go/qwen4-max")!;
    const codex = brain.profiles.find((p) => p.arm === "codex@gpt-6.2-sol:medium")!;
    const glm = brain.profiles.find((p) => p.arm === "vibe-acp@zai-glm-5-3-flash-vibe-free")!;
    // Warm-start escalation rescues are tracked diagnostically, NOT as unfair Elo losses!
    expect(qwen.rescues).toBe(4);
    expect(codex.handedOff).toBe(4);
    expect(codex.elo).toBe(1500);
    expect(qwen.elo).toBe(1500);
    expect(codex.failureModes.line_cap).toBe(4);
    // GLM's easy-T0 wins have delta = 0 vs the easy-T0 baseline (not inflated against hard T2!)
    expect(glm.avgQuantDelta).toBe(0);

    // Within slice/T2, qwen beats codex AND GLM's easy-T0 score NEVER bleeds into hard slice/T2!
    const ranked = rankCandidatesWithBrain(
      ["codex@gpt-6.2-sol:medium", "vibe-acp@zai-glm-5-3-flash-vibe-free", "opencode:opencode-go/qwen4-max"],
      "slice/T2",
      brain,
      cfg,
    );
    expect(ranked.ordered[0]).toBe("opencode:opencode-go/qwen4-max");
    expect(ranked.reason).toContain("brain:");

    // Unmeasured arms & auth-failing arms must NEVER leapfrog a proven passing model
    ledger.append("job2", "slice.dispatched", { jobId: "job2", slice: "200a", tier: 2, builder: "gemini-cli", reviewer: "codex@gpt-6.2-sol:medium" });
    ledger.append("job2", "harness.result", { role: "builder", slice: "200a", harness: "gemini-cli", arm: "gemini-cli", ok: false, ms: 1000, costUsd: 0, summary: "gemini could not authenticate" });
    ledger.append("job2", "slice.escalated", { jobId: "job2", slice: "200a", from: 2, to: 2, reason: "builder failed: gemini could not authenticate" });
    const brainWithAuthFail = projectBrain(ledger, cfg);
    const rankedWithUnmeasured = rankCandidatesWithBrain(
      ["codex-acp@gpt-5.4", "gemini-cli", "opencode:opencode-go/qwen4-max"],
      "slice/T2",
      brainWithAuthFail,
      cfg,
    );
    expect(rankedWithUnmeasured.ordered[0]).toBe("opencode:opencode-go/qwen4-max");
    expect(rankedWithUnmeasured.ordered.at(-1)).toBe("gemini-cli");
  });

  test("runSyntheticEval runs two models head-to-head on synthetic tasks and persists brain.duel", async () => {
    const cfg = testConfig();
    const ledger = new Ledger(":memory:");
    const fakeHarness = (arm: string): Harness => ({
      id: parseArm(arm).harness,
      family: familyOf(parseArm(arm).harness, parseArm(arm).model),
      available: async () => true,
      run: async (t) => {
        if (arm.includes("winner")) {
          writeFileSync(join(t.workdir, "src/intervals.ts"), `export type Interval = [number, number];
export function mergeIntervals(input: Interval[]): Interval[] {
  for (const [a, b] of input) if (Number.isNaN(a) || Number.isNaN(b) || a > b) throw new RangeError("bad");
  const sorted = [...input].map(([a, b]): Interval => [a, b]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: Interval[] = [];
  for (const cur of sorted) {
    const prev = out.at(-1);
    if (prev && cur[0] <= prev[1]) prev[1] = Math.max(prev[1], cur[1]);
    else out.push([cur[0], cur[1]]);
  }
  return out;
}\n`);
          return { ok: true, summary: "implemented", costUsd: 0, tokensIn: 1200, tokensOut: 300, destination: "fake", ms: 400 };
        }
        // Loser breaks tests
        writeFileSync(join(t.workdir, "src/intervals.ts"), `export type Interval = [number, number];\nexport function mergeIntervals(input: Interval[]): Interval[] { return []; }\n`);
        return { ok: true, summary: "broken", costUsd: 0, tokensIn: 1500, tokensOut: 100, destination: "fake", ms: 900 };
      },
    });
    const out = await runSyntheticEval(ledger, cfg, {
      arms: ["codex@winner", "vibe-acp@loser"],
      tasks: [SYNTHETIC_TASKS[0]!],
      makeHarness: fakeHarness,
    });
    expect(out.duels.length).toBe(1);
    expect(out.duels[0]!.winner).toBe("A");
    expect(out.duels[0]!.metricsA.gatePassed).toBe(true);
    expect(out.duels[0]!.metricsB.gatePassed).toBe(false);
    const identical = await runSyntheticEval(ledger, cfg, {
      arms: ["codex@winner", "vibe-acp@winner"],
      tasks: [SYNTHETIC_TASKS[0]!],
      makeHarness: arm => {
        if (!arm.includes("winner")) throw new Error("unexpected judge");
        return fakeHarness(arm);
      },
    });
    expect(identical.duels[0]!.metricsB.gatePassed).toBe(true);
    expect(identical.duels[0]!.judge).toBeUndefined();
    expect(out.brain.profiles.find((p) => p.arm === "codex@winner")!.elo).toBeGreaterThan(1500);
  });
});

test("activity routing follows the projection's actual slice and builder matches", () => {
  const ledger = new Ledger(":memory:");
  try {
    ledger.append("run", "slice.gate", { slice: "s", passed: true });
    ledger.append("run", "slice.dispatched", { slice: "s", builder: "codex" });
    ledger.append("run", "harness.result", { slice: "s", role: "reviewer", harness: "codex" });
    ledger.append("run", "harness.result", { slice: "s", role: "builder", harness: "codex", ok: true });
    ledger.append("run", "slice.gate", { slice: "s", passed: true });
    ledger.append("run", "slice.gate", { slice: "s", passed: true });
    const events = ledger.events();
    const routes = new Map<number, import("../src/brain").BrainRoute>();
    const result = projectBrain(ledger, testConfig(), { events, routes });
    expect(result.totalObservations).toBe(1);
    expect(events.map(e => routes.get(e.seq)?.kind ?? "ledger")).toEqual([
      "ledger", "context", "ledger", "context", "observation", "ledger",
    ]);
  } finally {
    ledger.close();
  }
});
