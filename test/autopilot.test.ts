import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addBacklogTask, importMarkdownBacklog, loadBacklog, nextReadyTask, runAutopilot, saveBacklog, type BacklogFile } from "../src/autopilot";
import { commitArgs, findCommitMessageViolations, installRepoGuard, mergeArgs, NO_SIGNATURE_MARKER, sanitizeCommitMessage, verifyCommitClean, verifyCommitRange } from "../src/commit-policy";
import { normalize } from "../src/config";
import { assessComplexity, dispatchTask } from "../src/dispatcher";
import { Foreman } from "../src/foreman";
import { familyOf, parseArm, Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { gitOk } from "../src/proc";
import { ADD_TEST, demoRepo, testConfig, tmp, write } from "./helpers";

describe("3-layer zero-signature commit policy", () => {
  test("sanitizeCommitMessage and findCommitMessageViolations catch and strip AI/model trailers", () => {
    const dirty = [
      "feat: add complexity dispatcher",
      "",
      "Routes tasks by complexity score.",
      "",
      "Generated with Claude Code",
      "Co-Authored-By: Claude Opus 4 <noreply@anthropic.com>",
      "Signed-off-by: Bot <codex@openai.com>",
    ].join("\n");
    const v = findCommitMessageViolations(dirty);
    expect(v.length).toBe(3);
    const clean = sanitizeCommitMessage(dirty);
    expect(clean).toBe("feat: add complexity dispatcher\n\nRoutes tasks by complexity score.");
    expect(findCommitMessageViolations(clean)).toEqual([]);
    expect(commitArgs(dirty, true)).toEqual(["-c", "commit.gpgsign=false", "commit", "--no-gpg-sign", "-m", clean]);
    expect(mergeArgs(dirty, "taktfab/r-1", true)).toEqual(["-c", "commit.gpgsign=false", "merge", "--no-ff", "--no-gpg-sign", "-m", clean, "taktfab/r-1"]);
  });

  test("installRepoGuard installs working .githooks/commit-msg, AGENTS.md rule (idempotent), and backlog scaffold", async () => {
    const repo = await demoRepo();
    const res1 = await installRepoGuard(repo);
    expect(res1.agentsUpdated).toBe(true);
    expect(existsSync(res1.hookFile)).toBe(true);
    expect(existsSync(res1.backlogFile!)).toBe(true);
    expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toContain(NO_SIGNATURE_MARKER);
    expect(await gitOk(["config", "core.hooksPath"], repo)).toBe(".githooks");
    expect(await gitOk(["config", "commit.gpgsign"], repo)).toBe("false");

    // Idempotent second install does not duplicate AGENTS.md section
    const res2 = await installRepoGuard(repo);
    expect(res2.agentsUpdated).toBe(false);
    const agentsText = readFileSync(join(repo, "AGENTS.md"), "utf8");
    expect(agentsText.split(NO_SIGNATURE_MARKER).length - 1).toBe(1);

    // Real commit through the installed hook strips 🤖 emoji footers, Claude-Session, Generated-with, & Co-Authored-By
    write(repo, { "README.md": "# Demo\n" });
    await gitOk(["add", "README.md"], repo);
    await gitOk(["commit", "-m", "docs: add readme\n\nClaude-Session: abc123\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nGenerated-with: Cursor\nCo-Authored-By: Claude Sonnet <noreply@anthropic.com>"], repo);
    const check = await verifyCommitClean(repo, "HEAD");
    expect(check.ok).toBe(true);
    expect(check.sigStatus).toBe("N");
    expect(check.violations).toEqual([]);
    const rawMsg = await gitOk(["log", "-1", "--format=%B"], repo);
    expect(rawMsg.trim()).toBe("docs: add readme");

    // Hook also refuses AI/bot GIT_AUTHOR_IDENT / GIT_COMMITTER_IDENT (adopted from AegisTARA)
    write(repo, { "README.md": "# Bot test\n" });
    await gitOk(["add", "README.md"], repo);
    const { git } = await import("../src/proc");
    const botCommit = await git(["-c", "user.name=Claude Code", "-c", "user.email=claude@anthropic.com", "commit", "--no-gpg-sign", "-m", "docs: bot author"], repo);
    expect(botCommit.code).not.toBe(0);
    expect(botCommit.stderr).toContain("no AI agent or tool");
    await gitOk(["checkout", "--", "README.md"], repo);

    // Refuses to silently clobber a pre-existing custom core.hooksPath (e.g. .husky) unless force: true
    await gitOk(["config", "--local", "core.hooksPath", ".husky"], repo);
    await expect(installRepoGuard(repo)).rejects.toThrow(/refusing to overwrite existing local core\.hooksPath/);
    await installRepoGuard(repo, { force: true });
    expect(await gitOk(["config", "core.hooksPath"], repo)).toBe(".githooks");

    // Bypassing the hook with --no-verify is caught by Layer 3 verifyCommitClean() and verifyCommitRange()
    const before = await gitOk(["rev-parse", "HEAD"], repo);
    write(repo, { "README.md": "# Demo 2\n" });
    await gitOk(["add", "README.md"], repo);
    await gitOk(["commit", "--no-verify", "--no-gpg-sign", "-m", "docs: sneaky\n\nCo-Authored-By: Claude <noreply@anthropic.com>"], repo);
    const bad = await verifyCommitClean(repo, "HEAD");
    expect(bad.ok).toBe(false);
    expect(bad.violations.some((x) => x.includes("banned trailer"))).toBe(true);
    const badRange = await verifyCommitRange(repo, `${before}..HEAD`);
    expect(badRange.ok).toBe(false);
    expect(badRange.checked).toBe(1);
  });
});

describe("Central Complexity Dispatcher (Heijunka)", () => {
  test("routes easy tasks to Tier 0 (cheap), standard tasks to Tier 1 (Sonnet), complex/security tasks to Tier 2 (Opus)", () => {
    const easy = dispatchTask({ goal: "Fix typo in README", scope: ["README.md"], testCmd: "bun test", testDir: "tests" });
    expect(easy.assessment.tier).toBe(0);
    expect(easy.assessment.label).toBe("easy");
    expect(easy.builder).toBe("claude-code@haiku");
    expect(easy.escalationChain.map((e) => e.tier)).toEqual([0, 1, 2]);
    expect(easy.maxTargetFiles).toBe(2);

    const std = dispatchTask({
      goal: "Add cursor pagination and filter query parameters to list items",
      scope: ["src/items.ts", "src/routes.ts", "src/types.ts"],
      testCmd: "bun test tests",
      testDir: "tests",
    });
    expect(std.assessment.tier).toBe(1);
    expect(std.assessment.label).toBe("standard");
    expect(std.builder).toBe("claude-code@sonnet");
    expect(std.verifier).toBe("claude-code@opus");
    expect(std.escalationChain.map((e) => e.tier)).toEqual([1, 2]);

    const complex = dispatchTask({
      goal: "Audit and refactor SAML/OIDC auth crypto verification and distributed Postgres locking protocol",
      scope: ["src/auth/saml.ts", "src/auth/oidc.ts", "src/pg.ts", "src/ledger.ts", "src/server.ts"],
      testCmd: "bun test",
      testDir: "test",
      env: "prod",
    });
    expect(complex.assessment.tier).toBe(2);
    expect(complex.assessment.label).toBe("complex");
    expect(complex.planner).toBe("claude-code@opus");
    expect(complex.builder).toBe("claude-code@opus");
    expect(complex.escalationChain.map((e) => e.tier)).toEqual([2]);
  });

  test("enforces cross-family tester/builder diversity, commercial api: mode, and historical failure boosting", () => {
    // Custom tier where tester and builder share family -> fallbackTester kicks in
    const d = dispatchTask({
      goal: "Fix typo in comment",
      testCmd: "bun test",
      testDir: "tests",
      commercial: true,
      tiers: {
        0: { tester: "claude-code@haiku", builder: "claude-code@haiku", verifier: "claude-code@sonnet", fallbackTester: "codex@gpt-5-mini" },
      },
    });
    const tb = parseArm(d.builder);
    const tt = parseArm(d.tester);
    expect(familyOf(tb.harness, tb.model)).not.toBe(familyOf(tt.harness, tt.model));
    expect(d.builder).toBe("claude-code@api:haiku");
    expect(d.tester).toBe("codex@api:gpt-5-mini");

    // Low historical accept rate bumps complexity score
    const base = assessComplexity({ goal: "Fix date formatting bug", scope: ["src/date.ts"], testCmd: "bun test", testDir: "tests" });
    const badHistory = Array.from({ length: 4 }, (_, i) => ({
      run: `r-${i}`, role: "builder", taskType: "bugfix", language: "typescript", size: "s" as const, bucket: base.bucket,
      arm: "claude-code@haiku", harness: "claude-code", family: "anthropic",
      outcome: { testsPassed: false, sealIntact: true, accepted: false, humanEditRatio: null, reverted7d: null },
      reward: 0, costUsd: 0.02, costSource: "api" as const, tokensIn: 100, tokensOut: 50, ms: 500, attempts: 1,
    }));
    const boosted = assessComplexity({ goal: "Fix date formatting bug", scope: ["src/date.ts"], testCmd: "bun test", testDir: "tests", history: badHistory });
    expect(boosted.signals.historicalRisk).toBe(20);
    expect(boosted.score).toBe(base.score + 20);
  });
});

describe("Autopilot outer loop (DAG, escalation cascade, zero-signature verify, circuit breaker)", () => {
  test("drains DAG tasks end-to-end through Foreman with unsigned verified commits and checkpoints backlog", async () => {
    const repo = await demoRepo();
    await installRepoGuard(repo, { createBacklog: false });
    await gitOk(["add", ".githooks", "AGENTS.md", ".gitignore"], repo);
    await gitOk(["commit", "--no-gpg-sign", "-m", "chore: install taktfab autopilot guard"], repo);
    const cfg = normalize({
      factory: { name: "auto-test" },
      state: { store: `sqlite://${repo}/.taktfab/ledger.db` },
      runtime: { driver: "local" },
      commits: { no_signature: true },
      gates: { G2_merge: { when: "risk < 50", approve: "auto" } },
      roles: { builder: { harness: "claude-code", tools: ["bay.full"] }, tester: { harness: "codex", tools: ["bay.full"] } },
    }, repo);
    const ledger = new Ledger(":memory:");
    const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
    const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }));
    const foreman = new Foreman(ledger, cfg, { harness: (r) => (r === "tester" ? tester : builder) });

    const backlogPath = join(repo, ".taktfab", "autopilot.json");
    const backlog: BacklogFile = {
      version: 1,
      defaults: { testCmd: "bun test tests", testDir: "tests", noSignature: true },
      tasks: [
        { id: "T2", goal: "Add comment to src/math.js", scope: ["src/math.js"], dependsOn: ["T1"], status: "pending" },
        { id: "T1", goal: "Make add() return the sum of two numbers", scope: ["src/math.js"], status: "pending" },
      ],
    };
    saveBacklog(backlogPath, backlog);
    expect(nextReadyTask(backlog)?.id).toBe("T1"); // respects dependsOn

    // Dry run inspects routing without mutating disk OR polluting the ledger
    const beforeEvs = ledger.events().length;
    const dry = await runAutopilot(foreman, ledger, cfg, { repo, backlogPath, dryRun: true, maxTasks: 1 });
    expect(dry.processed.map((p) => p.id)).toEqual(["T1"]);
    expect(dry.remainingPending).toBe(1);
    expect(ledger.events().length).toBe(beforeEvs);
    expect(loadBacklog(backlogPath).tasks.every((t) => t.status === "pending")).toBe(true);

    // Real execution of T1
    const report = await runAutopilot(foreman, ledger, cfg, { repo, backlogPath, maxTasks: 1 });
    expect(report.haltedByCircuitBreaker).toBe(false);
    expect(report.haltedByAndon).toBe(false);
    expect(report.processed.length).toBe(1);
    const t1 = report.processed[0]!;
    expect(t1.id).toBe("T1");
    if (t1.status !== "done") throw new Error(`T1 unexpected status=${t1.status} error=${t1.error}`);
    expect(t1.status).toBe("done");
    expect(t1.commitClean).toBe(true);
    expect(t1.commit).toBeTruthy();

    // Verify commit in target repo is unsigned and clean, with exactly ONE commit.verified event (no duplicate)
    const check = await verifyCommitClean(repo, t1.commit!);
    expect(check.ok).toBe(true);
    expect(check.sigStatus).toBe("N");
    expect(ledger.eventsOfType(["commit.verified"]).filter((e) => e.run === t1.runId).length).toBe(1);

    // Verify checkpoint persisted to disk and ledger logged dispatch + commit verification
    const saved = loadBacklog(backlogPath);
    expect(saved.tasks.find((t) => t.id === "T1")?.status).toBe("done");
    expect(saved.tasks.find((t) => t.id === "T2")?.status).toBe("pending");
    expect(ledger.eventsOfType(["dispatch.decided"]).length).toBe(1);
  });

  test("escalates upward across tiers on failure and trips circuit breaker after consecutive failures", async () => {
    const dir = tmp();
    const cfg = testConfig({ autopilot: { max_consecutive_failures: 2 } });
    const ledger = new Ledger(":memory:");
    const foreman = new Foreman(ledger, cfg);
    const backlogPath = join(dir, "autopilot.json");
    saveBacklog(backlogPath, {
      version: 1,
      defaults: { testCmd: "bun test", testDir: "tests", noSignature: false },
      tasks: [
        { id: "E1", goal: "Fix typo in docs", scope: ["README.md"], status: "pending" },
        { id: "F1", goal: "Always fails 1", scope: ["a.ts"], status: "pending" },
        { id: "F2", goal: "Always fails 2", scope: ["b.ts"], status: "pending" },
        { id: "F3", goal: "Should stay pending after breaker trips", scope: ["c.ts"], status: "pending" },
      ],
    });

    const seenTiers: Record<string, number[]> = {};
    const report = await runAutopilot(foreman, ledger, cfg, {
      repo: dir,
      backlogPath,
      noSignature: false,
      runTask: async (task, decision, idx) => {
        const tier = decision.escalationChain[idx]!.tier;
        (seenTiers[task.id] ??= []).push(tier);
        // E1 fails at Tier 0, succeeds after escalating to Tier 1
        const ok = task.id === "E1" && idx >= 1;
        return {
          id: `r-${task.id}-${idx}`,
          spec: { goal: task.goal, repo: dir, testCmd: "bun test", testDir: "tests" },
          base: "main",
          status: ok ? "done" : "failed",
          done: ok ? { merge: { commit: "abc123" } } : {},
          error: ok ? undefined : `failed at tier ${tier}`,
          costUsd: 0.05,
          budgetUsd: 3,
          gates: [],
          warnings: [],
          createdAt: new Date().toISOString(),
        };
      },
    });

    expect(seenTiers.E1).toEqual([0, 1]); // escalated from Tier 0 -> Tier 1!
    expect(report.processed.find((p) => p.id === "E1")?.status).toBe("done");
    expect(report.processed.find((p) => p.id === "E1")?.escalations).toBe(1);
    expect(report.haltedByCircuitBreaker).toBe(true);
    expect(report.processed.map((p) => p.id)).toEqual(["E1", "F1", "F2"]); // F3 never ran
    expect(report.remainingPending).toBe(1);
    expect(loadBacklog(backlogPath).tasks.find((t) => t.id === "F3")?.status).toBe("pending");
    expect(ledger.eventsOfType(["dispatch.escalated"]).length).toBeGreaterThanOrEqual(1);
    expect(ledger.eventsOfType(["autopilot.halted"]).length).toBe(1);
  });

  test("Andon halts autopilot immediately without marking task failed, and waiting tasks reconcile when approved", async () => {
    const dir = tmp();
    const cfg = testConfig({ autopilot: { max_consecutive_failures: "not-a-number" } });
    expect(cfg.autopilot.maxConsecutiveFailures).toBe(2); // NaN fallback works
    const ledger = new Ledger(":memory:");
    const foreman = new Foreman(ledger, cfg);
    // Simulate a previously waiting task whose run is now done in the ledger
    ledger.append("r-done-wait", "task.created", { spec: { goal: "g0", repo: dir, testCmd: "bun test", testDir: "tests" }, base: "main", budgetUsd: 3 });
    ledger.append("r-done-wait", "step.done", { step: "merge", commit: "deadbeef", branch: "taktfab/r-done-wait" });
    ledger.append("r-done-wait", "run.done", { commit: "deadbeef", costUsd: 0.12 });

    const backlogPath = join(dir, "autopilot.json");
    saveBacklog(backlogPath, {
      version: 1,
      defaults: { testCmd: "bun test", testDir: "tests", noSignature: false },
      tasks: [
        { id: "W1", goal: "Previously waiting", status: "waiting", runId: "r-done-wait" },
        { id: "A1", goal: "Hit Andon", dependsOn: ["W1"], status: "pending" },
        { id: "A2", goal: "Must not start after Andon", status: "pending" },
      ],
    });

    const report = await runAutopilot(foreman, ledger, cfg, {
      repo: dir,
      backlogPath,
      noSignature: false,
      runTask: async (task) => ({
        id: `r-${task.id}`,
        spec: { goal: task.goal, repo: dir, testCmd: "bun test", testDir: "tests" },
        base: "main",
        status: "stopped",
        done: {},
        costUsd: 0.01,
        budgetUsd: 3,
        gates: [],
        warnings: [],
        createdAt: new Date().toISOString(),
      }),
    });

    expect(report.haltedByAndon).toBe(true);
    expect(report.haltedByCircuitBreaker).toBe(false);
    expect(report.processed.map((p) => p.id)).toEqual(["A1"]); // W1 reconciled to done -> unblocked A1 -> Andon stopped before A2!
    const saved = loadBacklog(backlogPath);
    expect(saved.tasks.find((t) => t.id === "W1")?.status).toBe("done");
    expect(saved.tasks.find((t) => t.id === "A1")?.status).toBe("pending"); // NOT failed
    expect(saved.tasks.find((t) => t.id === "A2")?.status).toBe("pending");
  });

  test("addBacklogTask and importMarkdownBacklog populate .taktfab/autopilot.json cleanly without duplicates", async () => {
    const repo = await demoRepo();
    const backlogPath = join(repo, ".taktfab", "autopilot.json");
    const t1 = addBacklogTask(backlogPath, repo, { goal: "Fix typo in README", scope: ["README.md"] });
    expect(t1.id).toBe("T1");
    expect(t1.status).toBe("pending");

    const mdPath = join(repo, "BACKLOG.md");
    write(repo, {
      "BACKLOG.md": [
        "# Backlog",
        "- [x] Already finished item",
        "- [ ] Fix typo in README",
        "- [ ] **B1:** Add pagination endpoint",
        "| ID | Task | Status |",
        "|---|---|---|",
        "| **T0.1** | Done task | **DONE** |",
        "| **T1.1** | **GitHub PR loop**: push branch and open PR | pending |",
      ].join("\n"),
    });
    const imp = importMarkdownBacklog(mdPath, backlogPath, repo);
    expect(imp.added.map((t) => t.id)).toEqual(["B1", "T1.1"]);
    expect(imp.skipped).toBe(2); // duplicate "Fix typo in README" + DONE row T0.1
    const all = loadBacklog(backlogPath);
    expect(all.tasks.map((t) => t.id)).toEqual(["T1", "B1", "T1.1"]);
  });
});
