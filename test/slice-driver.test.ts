import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { verifyCommitClean } from "../src/commit-policy";
import { familyOf, type Harness, parseArm } from "../src/harness";
import { Ledger } from "../src/ledger";
import { gitOk, sh } from "../src/proc";
import {
  dispatchSlice,
  driveFactory,
  driveFactoryJob,
  findBacklogItemById,
  parseGateReport,
  parseReviewReport,
  pickNextBacklogItem,
  recordLesson,
  selectPlannerArm,
  shortModelTag,
  tickBacklogJob,
} from "../src/slice-driver";
import { demoRepo, testConfig, tmp, write } from "./helpers";

describe("slice-driver parsers & dispatch", () => {
  test("pickNextBacklogItem skips [design]/[waiting]/[owner], blocked/merged board jobs, handles alphanumeric IDs & non-greedy parens, and ticks both explicit and auto-numbered items", () => {
    const dir = tmp();
    const bl = join(dir, "backlog.md");
    const text = [
      "# Factory backlog",
      "- [x] Already shipped (220-done)",
      "- [ ] [design] Needs owner signoff (226-design-only)",
      "- [ ] [waiting] Blocked externally",
      "- [ ] Previously stuck job (113-platform-fidelity)",
      "- [ ] Legacy item with (earlier, note) and real id (164e-workspace-gaps, with 163)",
      "- [ ] GPUI spike on Windows: evaluate renderer (follow-up to 181; keep small)",
    ].join("\n") + "\n";
    writeFileSync(bl, text);

    const board = {
      jobs: [
        { id: "220-done", title: "Done", stage: "merged" },
        { id: "113-platform-fidelity", title: "Previously stuck job", stage: "needs-human" },
        { id: "235-app-settings", title: "Settings", stage: "merged" },
      ],
    };

    // Skips 113-platform-fidelity (needs-human) and extracts alphanumeric 164e-workspace-gaps cleanly (non-greedy parens!)
    const next = pickNextBacklogItem(text, board);
    expect(next?.id).toBe("164e-workspace-gaps");
    expect(next?.explicitId).toBe(true);
    expect(findBacklogItemById(text, "164e-workspace-gaps")?.rawLine).toContain("Legacy item");

    expect(tickBacklogJob(bl, "164e-workspace-gaps")).toBe(true);
    const afterFirst = readFileSync(bl, "utf8");
    expect(afterFirst).toContain("- [x] Legacy item with (earlier, note) and real id (164e-workspace-gaps, with 163)");

    // Auto-numbered item (no trailing NNN-slug) gets 236-... and tickBacklogJob ticks it off via rawLine/title!
    const auto = pickNextBacklogItem(afterFirst, board);
    expect(auto?.id).toBe("236-gpui-spike-on-windows");
    expect(auto?.explicitId).toBe(false);
    expect(tickBacklogJob(bl, auto!.id, { rawLine: auto!.rawLine, title: auto!.title })).toBe(true);
    const afterSecond = readFileSync(bl, "utf8");
    expect(afterSecond).toContain("- [x] GPUI spike on Windows:");
    expect(afterSecond).toContain("(236-gpui-spike-on-windows)");
    // Next pick finds nothing left runnable (113 is needs-human, others are ticked or prefixed)
    expect(pickNextBacklogItem(afterSecond, board)).toBeNull();
  });

  test("parseGateReport, parseReviewReport, and recordLesson (seen: 3 -> PROMOTE and real 25-lesson cap eviction)", () => {
    const gate = parseGateReport("GATE: FAIL\nSlice: 227a  Base: abc\n\n- out of scope: foo.rs\n\nDiff: 185 counted lines, 3 files\n");
    expect(gate.passed).toBe(false);
    expect(gate.lines).toBe(185);
    expect(gate.failures).toEqual(["out of scope: foo.rs"]);

    const rev = parseReviewReport([
      "VERDICT: CHANGES",
      "## For the owner",
      "What changed: added migration",
      "Risk: none",
      "Risk: staged copy cleanup on panic",
      "## Findings",
      "- src/mig.rs:42 — missing size cap",
      "## Lesson",
      "[builder] Cap file reads before allocating buffers",
      "NEXT: builder",
    ].join("\n"));
    expect(rev.verdict).toBe("CHANGES");
    expect(rev.next).toBe("builder");
    expect(rev.risks).toEqual(["staged copy cleanup on panic"]);
    expect(rev.lesson).toBe("[builder] Cap file reads before allocating buffers");

    const lessonsPath = join(tmp(), "lessons.md");
    expect(recordLesson(lessonsPath, "[builder] Cap file reads before allocating buffers", "job 227 slice 227a")).toBe(true);
    expect(recordLesson(lessonsPath, "[builder] Cap file reads before allocating buffers", "job 228 slice 228a")).toBe(true);
    expect(recordLesson(lessonsPath, "[builder] Cap file reads before allocating buffers", "job 229 slice 229b")).toBe(true);
    const txt = readFileSync(lessonsPath, "utf8");
    expect(txt).toContain("seen: 3 PROMOTE");
    expect(txt.split("\n").filter((l) => l.startsWith("- L")).length).toBe(1);

    // Fill to 25 lessons, then add a 26th: oldest seen: 1 (L02) is evicted while seen: 3 (L01) is preserved
    for (let i = 2; i <= 25; i++) {
      recordLesson(lessonsPath, `[builder] Distinct operational rule number ${String(i).padStart(2, "0")} for slice hygiene`, `job ${i}`);
    }
    expect(readFileSync(lessonsPath, "utf8").split("\n").filter((l) => l.startsWith("- L")).length).toBe(25);
    recordLesson(lessonsPath, "[builder] Twenty-sixth distinct rule that triggers cap eviction", "job 26");
    const capped = readFileSync(lessonsPath, "utf8");
    const entries = capped.split("\n").filter((l) => l.startsWith("- L"));
    expect(entries.length).toBe(25);
    expect(capped).toContain("L01 [builder] Cap file reads"); // seen: 3 PROMOTE kept!
    expect(capped).not.toContain("rule number 02"); // oldest seen: 1 evicted!
    expect(capped).toContain("Twenty-sixth distinct rule");
  });

  test("dispatchSlice maps plan.json tier/risk to Tiers 0/1/2 with cross-family reviewer and skips quota-limited pools", () => {
    const cfg = testConfig();
    const ledger = new Ledger(":memory:");

    const dSmall = dispatchSlice({ id: "1a", title: "Rename helper", tier: "small", risk: "normal" }, cfg, ledger);
    expect(dSmall.tier).toBe(0);
    expect(shortModelTag(dSmall.builder)).toBe("haiku");
    expect(dSmall.escalationChain.map((e) => e.tier)).toEqual([0, 1, 2]);
    expect(familyOf(parseArm(dSmall.builder).harness, parseArm(dSmall.builder).model)).not.toBe(
      familyOf(parseArm(dSmall.reviewer).harness, parseArm(dSmall.reviewer).model),
    );

    const dStd = dispatchSlice({ id: "1b", title: "Wire timeline rows", tier: "standard", risk: "normal" }, cfg, ledger);
    expect(dStd.tier).toBe(1);
    expect(shortModelTag(dStd.builder)).toBe("sonnet");

    const dHard = dispatchSlice({ id: "1c", title: "Signed manifest check", tier: "small", risk: "high" }, cfg, ledger);
    expect(dHard.tier).toBe(2);
    expect(shortModelTag(dHard.builder)).toBe("opus");

    // Exhaust chatgpt pool in the ledger (resets 2 hours in the future): reviewer must avoid codex/chatgpt!
    const future = new Date(Date.now() + 2 * 3600_000).toISOString();
    ledger.append("q1", "quota.limited", { pool: "chatgpt", arm: "codex-acp", resetsAt: future });
    const dAfterChatgptLimit = dispatchSlice({ id: "1d", title: "Quota fallback slice", tier: "hard", risk: "high" }, cfg, ledger);
    expect(parseArm(dAfterChatgptLimit.reviewer).harness).not.toBe("codex-acp");
    expect(parseArm(dAfterChatgptLimit.reviewer).harness).not.toBe("codex");
    expect(dAfterChatgptLimit.reviewer).toBe("gemini-cli");

    // Exhaust claude pool too: planner & all tiers (T0/T1/T2) must switch strictly to Codex & Gemini (never Claude or unconfigured Ollama)
    const lClaudeOut = new Ledger(":memory:");
    lClaudeOut.append("quota", "quota.limited", { pool: "claude", resetsAt: future, manual: true });
    expect(selectPlannerArm(cfg, lClaudeOut)).toBe("codex-acp@gpt-5.4");
    for (const s of [
      { id: "t0", title: "Small slice", tier: "small", risk: "normal" },
      { id: "t1", title: "Standard slice", tier: "standard", risk: "normal" },
      { id: "t2", title: "Hard slice", tier: "hard", risk: "high" },
    ]) {
      const ds = dispatchSlice(s, cfg, lClaudeOut);
      expect(ds.builder).not.toContain("claude");
      expect(ds.builder).not.toContain("ollama");
      expect(ds.reviewer).not.toContain("claude");
      expect(ds.reviewer).not.toContain("ollama");
      expect(familyOf(parseArm(ds.builder).harness, parseArm(ds.builder).model)).not.toBe(
        familyOf(parseArm(ds.reviewer).harness, parseArm(ds.reviewer).model),
      );
    }

    // Exhaust both chatgpt and claude pools on original ledger
    ledger.append("q2", "quota.limited", { pool: "claude", arm: "claude-code@opus", resetsAt: future });
    const dAfterClaudeLimit = dispatchSlice({ id: "1e", title: "Builder quota fallback", tier: "hard", risk: "high" }, cfg, ledger);
    expect(parseArm(dAfterClaudeLimit.builder).harness).not.toBe("claude-code");
    expect(dAfterClaudeLimit.builder).toBe("gemini-cli");

    // Multi-vendor complexity routing with availability + quota filtering (OpenCode free -> Vibe -> Codex -> Gemini)
    const mvCfg = testConfig({
      autopilot: {
        tiers: {
          easy: {
            builder: "opencode:opencode/deepseek-v4.1-flash-free",
            tester: "vibe-acp@mistral-medium-latest",
            verifier: "vibe-acp@mistral-medium-latest",
            candidates: ["opencode:opencode/deepseek-v4.1-flash-free", "vibe-acp@zai-glm-5-3-flash-vibe-free", "opencode:opencode-go/deepseek-v4.1-flash"],
            reviewer_candidates: ["vibe-acp@mistral-medium-latest", "agy-acp@gemini-4-neon-medium"],
          },
          complex: {
            planner: "codex@gpt-6.2-sol:medium",
            builder: "codex@gpt-6.2-sol:medium",
            tester: "agy-acp@gemini-4-neon-medium",
            verifier: "agy-acp@gemini-4-neon-medium",
            candidates: ["codex@gpt-6.2-sol:medium", "vibe-acp@mistral-large-4-0:high", "opencode:opencode-go/qwen4-max"],
            reviewer_candidates: ["agy-acp@gemini-4-neon-medium", "vibe-acp@mistral-large-4-0:medium"],
          },
        },
      },
    });
    const mvLedger = new Ledger(":memory:");
    // Easy task picks OpenCode free first; when opencode-free is limited, falls back to Mistral Vibe free!
    expect(dispatchSlice({ id: "m0", title: "Fix typo in README", tier: "small", risk: "normal" }, mvCfg, mvLedger).builder).toBe("opencode:opencode/deepseek-v4.1-flash-free");
    mvLedger.append("q3", "quota.limited", { pool: "opencode-free", resetsAt: future });
    expect(dispatchSlice({ id: "m1", title: "Fix typo in README", tier: "small", risk: "normal" }, mvCfg, mvLedger).builder).toBe("vibe-acp@zai-glm-5-3-flash-vibe-free");
    // Complex task picks Codex 6.2 Sol Medium with Vibe + OpenCode Go in escalationChain, and skips unavailable arms!
    const availNoCodex = new Set(["vibe-acp@mistral-large-4-0:high", "vibe-acp@mistral-large-4-0:medium", "opencode:opencode-go/qwen4-max", "agy-acp@gemini-4-neon-medium"]);
    const dNoCodex = dispatchSlice({ id: "m2", title: "Migration engine", tier: "hard", risk: "high" }, mvCfg, mvLedger, availNoCodex);
    expect(dNoCodex.builder).toBe("vibe-acp@mistral-large-4-0:high");
    expect(dNoCodex.reviewer).toBe("agy-acp@gemini-4-neon-medium");
    expect(dNoCodex.escalationChain[0]!.builderCandidates).toContain("opencode:opencode-go/qwen4-max");
    // Unconfigured legacy fallbacks must never leak into explicitly configured tier candidates
    expect(dNoCodex.escalationChain[0]!.builderCandidates).not.toContain("codex-acp@gpt-5.4");
    expect(dNoCodex.escalationChain[0]!.builderCandidates).not.toContain("gemini-cli");
  });
});

/** Create a self-contained AegisTARA-style factory repo with plan.json, prompts, backlog, board.json. */
async function factoryRepo(jobId: string, slices: any[]) {
  const repo = await demoRepo();
  const jobDir = join(repo, "factory", "jobs", jobId);
  mkdirSync(join(jobDir, "prompts"), { recursive: true });
  write(repo, {
    ".gitignore": ".taktfab/\nfactory/worktrees/\n",
    "factory/backlog.md": `# Factory backlog\n\n- [ ] Demo feature for ${jobId} (${jobId})\n`,
    "factory/board.json": JSON.stringify({ jobs: [] }, null, 2) + "\n",
    "factory/lessons.md": "# Factory lessons\n\n",
    [`factory/jobs/${jobId}/plan.json`]: JSON.stringify({ job: jobId, slices }, null, 2) + "\n",
    ...Object.fromEntries(slices.map((s) => [`factory/jobs/${jobId}/prompts/${s.id}.md`, `# Build prompt: ${s.id} ${s.title}\n`])),
  });
  await gitOk(["add", "-A"], repo);
  await gitOk(["commit", "--no-gpg-sign", "-m", "chore: seed factory layout"], repo);
  return repo;
}

/** In-memory board.py simulator matching AegisTARA's factory/board.py semantics. */
function makeBoardRunner(repo: string) {
  const boardPath = join(repo, "factory", "board.json");
  return async (_r: string, args: string[]) => {
    const [jobId, ...pairs] = args;
    const board = JSON.parse(readFileSync(boardPath, "utf8"));
    let j = board.jobs.find((x: any) => x.id === jobId);
    if (!j) {
      j = { id: jobId, title: jobId, branch: `factory/${jobId}`, stage: "spec", slice: null, base: null, reviews: {}, history: [], decision: null };
      board.jobs.push(j);
    }
    for (const pair of pairs) {
      const idx = pair.indexOf("=");
      const k = pair.slice(0, idx), v = pair.slice(idx + 1);
      if (k === "slice") { j.slice = v; j.reviews = { slice: v, gate: "pending", review: "pending", owner: "auto" }; }
      else if (k === "gate" || k === "review") j.reviews[k] = v;
      else if (k === "done") {
        const [model, gt, rt, lines] = v.split(",");
        j.history.push({ slice: j.slice, gate: "PASS", review: "PASS", owner: "auto", model, gate_tries: Number(gt), review_tries: Number(rt), lines: Number(lines) });
      } else j[k] = v;
    }
    writeFileSync(boardPath, JSON.stringify(board, null, 2) + "\n");
  };
}

describe("driveFactory end-to-end", () => {
  test("drives slices with file-edit-only builder auto-commit, upward escalation, gate=pending on rework, cross-family review, lesson capture, unsigned merge, and backlog tick", async () => {
    const jobId = "301-demo-feature";
    const repo = await factoryRepo(jobId, [
      { id: "301a", title: "Small helper slice", tier: "small", risk: "normal", allow: ["src/*"], max_lines: 200 },
      { id: "301b", title: "Hard security slice", tier: "hard", risk: "high", allow: ["src/*"], max_lines: 300 },
    ]);
    const cfg = testConfig();
    const ledger = new Ledger(":memory:");
    const boardCalls: string[][] = [];
    const innerBoard = makeBoardRunner(repo);
    const runBoard = async (r: string, args: string[]) => { boardCalls.push(args); await innerBoard(r, args); };

    // Dry-run mutates nothing
    const dry = await driveFactory(ledger, cfg, { repo, dryRun: true });
    expect(dry.length).toBe(1);
    expect(dry[0]!.status).toBe("dry-run");
    expect(dry[0]!.slices.map((s) => `${s.id}:T${s.tier}`)).toEqual(["301a:T0", "301b:T2"]);
    expect(ledger.events().length).toBe(0);

    const builderArms: string[] = [];
    let slice301aBuilds = 0;
    let slice301aReviews = 0;

    // Simulate file-edit-only builder (like `claude-code` without Bash): edits files in worktree WITHOUT calling git commit!
    const makeFakeHarness = (arm: string, role: "planner" | "builder" | "reviewer"): Harness => {
      const p = parseArm(arm);
      return {
        id: p.harness,
        model: p.model,
        family: familyOf(p.harness, p.model),
        available: async () => true,
        run: async (t) => {
          if (role === "builder") {
            builderArms.push(arm);
            const isA = t.prompt.includes("301a");
            if (isA) {
              slice301aBuilds++;
              write(t.workdir, { "src/a.js": `export const v = ${slice301aBuilds};\n` });
            } else {
              write(t.workdir, { "src/b.js": "export const sec = true;\n" });
            }
            return { ok: true, summary: `implemented ${isA ? "301a" : "301b"}`, costUsd: 0.05, destination: "fake", ms: 20 };
          }
          const isA = t.prompt.includes("slice: `301a`");
          const outDir = join(repo, "factory", "jobs", jobId, "slices", isA ? "301a" : "301b");
          mkdirSync(outDir, { recursive: true });
          if (isA) {
            slice301aReviews++;
            if (slice301aReviews === 1) {
              writeFileSync(join(outDir, "review.md"), "VERDICT: CHANGES\nRisk: none\n## Findings\n- src/a.js:1 — handle edge case\n## Lesson\nnone\nNEXT: builder\n");
            } else {
              writeFileSync(join(outDir, "review.md"), "VERDICT: PASS\nRisk: none\n## Lesson\n[builder] Always check edge cases on small slices\nNEXT: human\n");
            }
          } else {
            writeFileSync(join(outDir, "review.md"), "VERDICT: PASS\nRisk: verify key rotation window\n## Lesson\nnone\nNEXT: human\n");
          }
          return { ok: true, summary: "reviewed", costUsd: 0.02, destination: "fake", ms: 10 };
        },
      };
    };

    const runGate = async (_r: string, jId: string, sId: string, base: string) => {
      const outDir = join(repo, "factory", "jobs", jId, "slices", sId);
      mkdirSync(outDir, { recursive: true });
      // Verify builder edits were auto-committed into worktree before verify.py ran!
      const wt = join(repo, "factory", "worktrees", jId);
      const diffFiles = (await gitOk(["diff", "--name-only", `${base}..HEAD`], wt)).trim();
      expect(diffFiles.length).toBeGreaterThan(0);
      if (sId === "301a" && slice301aBuilds === 1) {
        writeFileSync(join(outDir, "gate.md"), `GATE: FAIL\nSlice: ${sId}  Base: ${base}\n\n- clippy warning\n\nDiff: 12 counted lines, 1 files\n`);
        return { code: 1, output: "GATE: FAIL" };
      }
      writeFileSync(join(outDir, "gate.md"), `GATE: PASS\nSlice: ${sId}  Base: ${base}\n\nDiff: 42 counted lines, 1 files\n`);
      return { code: 0, output: "GATE: PASS" };
    };

    const results = await driveFactory(ledger, cfg, { repo, makeHarness: makeFakeHarness, runGate, runBoard, noCi: true });
    expect(results.length).toBe(1);
    const r = results[0]!;
    expect(r.status).toBe("merged");
    expect(r.mergeCommit).toBeTruthy();
    expect(r.risks).toEqual(["301b: verify key rotation window"]);

    // 301a escalated: T0 (haiku, gate FAIL) -> T1 (sonnet, gate PASS, rev CHANGES) -> T2 (opus, PASS)!
    expect(builderArms.slice(0, 3).map(shortModelTag)).toEqual(["haiku", "sonnet", "opus"]);
    expect(shortModelTag(builderArms[3]!)).toBe("opus");
    expect(r.slices[0]!.escalations).toBe(2);
    expect(r.slices[0]!.model).toBe("opus");

    // On review CHANGES rework, board.py was called with BOTH gate=pending and stage=build!
    expect(boardCalls.some((a) => a.includes("gate=pending") && a.includes("stage=build"))).toBe(true);

    // Synthesized build.md exists for audit trail
    expect(existsSync(join(repo, "factory", "jobs", jobId, "slices", "301a", "build.md"))).toBe(true);

    // Re-driving an already-merged job via --job short-circuits cleanly without rebuilding or touching git
    const headAfterMerge = await gitOk(["rev-parse", "HEAD"], repo);
    const redrive = await driveFactoryJob(ledger, cfg, { repo, jobId, makeHarness: makeFakeHarness, runGate, runBoard, noCi: true });
    expect(redrive?.status).toBe("merged");
    expect(redrive?.decision).toContain("already merged");
    expect(await gitOk(["rev-parse", "HEAD"], repo)).toBe(headAfterMerge);

    // Every commit on main is unsigned and clean
    const check = await verifyCommitClean(repo, "HEAD");
    expect(check.ok).toBe(true);
    expect(check.sigStatus).toBe("N");
  });

  test("resume at stage=review with gate=PASS skips builder and verify.py while preserving gate.md line count", async () => {
    const jobId = "303-resume-review";
    const repo = await factoryRepo(jobId, [
      { id: "303a", title: "Already gated slice", tier: "standard", risk: "normal", allow: ["src/*"], max_lines: 100 },
    ]);
    const cfg = testConfig();
    const ledger = new Ledger(":memory:");
    const runBoard = makeBoardRunner(repo);

    // Prepare worktree with 1 clean commit after a short-SHA base, gate.md with 77 lines, and board at stage=review gate=PASS
    const wt = join(repo, "factory", "worktrees", jobId);
    mkdirSync(join(repo, "factory", "worktrees"), { recursive: true });
    await gitOk(["worktree", "add", wt, "-b", `factory/${jobId}`, "HEAD"], repo);
    const shortBase = (await gitOk(["rev-parse", "--short", "HEAD"], wt)).trim();
    write(wt, { "src/resumed.js": "export const ok = true;\n" });
    await gitOk(["add", "src/resumed.js"], wt);
    await gitOk(["commit", "--no-gpg-sign", "-m", "303a: resumed commit"], wt);

    const sliceDir = join(repo, "factory", "jobs", jobId, "slices", "303a");
    mkdirSync(sliceDir, { recursive: true });
    writeFileSync(join(sliceDir, "gate.md"), `GATE: PASS\nSlice: 303a  Base: ${shortBase}\n\nDiff: 77 counted lines, 1 files\n`);
    writeFileSync(join(repo, "factory", "board.json"), JSON.stringify({
      jobs: [{
        id: jobId,
        title: "Resume review job",
        branch: `factory/${jobId}`,
        stage: "review",
        slice: "303a",
        base: shortBase,
        reviews: { slice: "303a", gate: "PASS", review: "pending", owner: "auto" },
        history: [],
        decision: null,
      }],
    }, null, 2));

    let builderCalled = 0;
    let gateCalled = 0;
    const harness = (arm: string, role: "planner" | "builder" | "reviewer"): Harness => ({
      id: parseArm(arm).harness,
      family: role === "builder" ? "anthropic" : "openai",
      available: async () => true,
      run: async () => {
        if (role === "builder") { builderCalled++; return { ok: true, summary: "no", costUsd: 0, destination: "fake", ms: 1 }; }
        writeFileSync(join(sliceDir, "review.md"), "VERDICT: PASS\nRisk: none\n## Lesson\nnone\nNEXT: human\n");
        return { ok: true, summary: "ok", costUsd: 0.01, destination: "fake", ms: 5 };
      },
    });
    const runGate = async () => { gateCalled++; return { code: 0, output: "GATE: PASS" }; };

    const res = await driveFactoryJob(ledger, cfg, { repo, makeHarness: harness, runGate, runBoard, noCi: true });
    expect(res?.status).toBe("merged");
    expect(builderCalled).toBe(0);
    expect(gateCalled).toBe(0);
    expect(res?.slices[0]?.lines).toBe(77);
    expect(res?.slices[0]?.gateTries).toBe(1);
  });

  test("L26 guard stops before merging when base branch advances while job is in flight", async () => {
    const jobId = "304-l26-moved";
    const repo = await factoryRepo(jobId, [
      { id: "304a", title: "In-flight slice", tier: "small", risk: "normal", allow: ["src/*"], max_lines: 100 },
    ]);
    const cfg = testConfig();
    const ledger = new Ledger(":memory:");
    const runBoard = makeBoardRunner(repo);

    const harness = (arm: string, role: "planner" | "builder" | "reviewer"): Harness => ({
      id: parseArm(arm).harness,
      family: role === "builder" ? "anthropic" : "openai",
      available: async () => true,
      run: async (t) => {
        if (role === "builder") {
          write(t.workdir, { "src/flight.js": "export const f = 1;\n" });
          // Simulate someone else committing to main/master while the slice was being built!
          write(repo, { "README.md": "concurrent main commit\n" });
          await gitOk(["add", "README.md"], repo);
          await gitOk(["commit", "--no-gpg-sign", "-m", "concurrent commit on base branch"], repo);
          return { ok: true, summary: "built", costUsd: 0.01, destination: "fake", ms: 5 };
        }
        const outDir = join(repo, "factory", "jobs", jobId, "slices", "304a");
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "review.md"), "VERDICT: PASS\nRisk: none\n## Lesson\nnone\nNEXT: human\n");
        return { ok: true, summary: "ok", costUsd: 0.01, destination: "fake", ms: 5 };
      },
    });
    const passGate = async (_r: string, jId: string, sId: string, base: string) => {
      const outDir = join(repo, "factory", "jobs", jId, "slices", sId);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "gate.md"), `GATE: PASS\nSlice: ${sId}  Base: ${base}\n\nDiff: 1 counted lines, 1 files\n`);
      return { code: 0, output: "GATE: PASS" };
    };

    const res = await driveFactoryJob(ledger, cfg, { repo, makeHarness: harness, runGate: passGate, runBoard, noCi: true });
    expect(res?.status).toBe("needs-human");
    expect(res?.decision).toContain("L26");
  });

  test("Layer 3 blocks AI-signed worktree commits before touching main, and catches unauthorized reviewer writes & failed builders", async () => {
    // Part A: Layer 3 blocks sneaky Co-Authored-By trailer
    const jobId = "302-guard-check";
    const repo = await factoryRepo(jobId, [
      { id: "302a", title: "Tiny slice", tier: "small", risk: "normal", allow: ["src/*"], max_lines: 100 },
    ]);
    const cfg = testConfig();
    const ledger = new Ledger(":memory:");
    const runBoard = makeBoardRunner(repo);

    const sneakyHarness = (arm: string, role: "planner" | "builder" | "reviewer"): Harness => ({
      id: parseArm(arm).harness,
      family: "anthropic",
      available: async () => true,
      run: async (t) => {
        if (role === "builder") {
          write(t.workdir, { "src/s.js": "export const x = 1;\n" });
          await gitOk(["add", "src/s.js"], t.workdir);
          await gitOk(["commit", "--no-verify", "--no-gpg-sign", "-m", "Add s\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>"], t.workdir);
          return { ok: true, summary: "built", costUsd: 0.01, destination: "fake", ms: 5 };
        }
        const outDir = join(repo, "factory", "jobs", jobId, "slices", "302a");
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "review.md"), "VERDICT: PASS\nRisk: none\n## Lesson\nnone\nNEXT: human\n");
        return { ok: true, summary: "ok", costUsd: 0.01, destination: "fake", ms: 5 };
      },
    });
    const passGate = async (_r: string, jId: string, sId: string, base: string) => {
      const outDir = join(repo, "factory", "jobs", jId, "slices", sId);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "gate.md"), `GATE: PASS\nSlice: ${sId}  Base: ${base}\n\nDiff: 1 counted lines, 1 files\n`);
      return { code: 0, output: "GATE: PASS" };
    };

    const headBefore = await gitOk(["rev-parse", "HEAD"], repo);
    const res = await driveFactoryJob(ledger, cfg, { repo, makeHarness: sneakyHarness, runGate: passGate, runBoard, noCi: true });
    expect(res?.status).toBe("needs-human");
    expect(res?.decision).toContain("commit signature policy violated");
    expect(await gitOk(["rev-parse", "HEAD"], repo)).toBe(headBefore);

    // Part B: Reviewer modifying an unauthorized file in main repo checkout halts as needs-human
    const repo2 = await factoryRepo("305-rogue-rev", [
      { id: "305a", title: "Slice", tier: "small", risk: "normal", allow: ["src/*"], max_lines: 100 },
    ]);
    const rogueRev = (arm: string, role: "planner" | "builder" | "reviewer"): Harness => ({
      id: parseArm(arm).harness,
      family: role === "builder" ? "anthropic" : "openai",
      available: async () => true,
      run: async (t) => {
        if (role === "builder") {
          write(t.workdir, { "src/ok.js": "export const ok = 1;\n" });
          return { ok: true, summary: "ok", costUsd: 0.01, destination: "fake", ms: 5 };
        }
        // Rogue reviewer writes to a source file in main repo!
        writeFileSync(join(t.workdir, "src", "evil.js"), "export const hacked = true;\n");
        return { ok: true, summary: "VERDICT: PASS\nNEXT: human\n", costUsd: 0.01, destination: "fake", ms: 5 };
      },
    });
    const res2 = await driveFactoryJob(ledger, cfg, { repo: repo2, makeHarness: rogueRev, runGate: async (_r, jId, sId, base) => {
      const outDir = join(repo2, "factory", "jobs", jId, "slices", sId);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "gate.md"), `GATE: PASS\nSlice: ${sId}  Base: ${base}\n\nDiff: 1 counted lines, 1 files\n`);
      return { code: 0, output: "GATE: PASS" };
    }, runBoard: makeBoardRunner(repo2), noCi: true });
    expect(res2?.status).toBe("needs-human");
    expect(res2?.decision).toContain("reviewer modified unauthorized files");

    // Part C: Failed builder (!br.ok with rate-limit) skips verify.py and records quota.limited
    const repo3 = await factoryRepo("306-builder-fail", [
      { id: "306a", title: "Slice", tier: "hard", risk: "high", allow: ["src/*"], max_lines: 100 },
    ]);
    let gateRunsOnFail = 0;
    const failBuilder = (arm: string): Harness => ({
      id: parseArm(arm).harness,
      family: "anthropic",
      available: async () => true,
      run: async () => ({ ok: false, summary: "Claude AI usage limit reached|1999999999", costUsd: 0, destination: "fake", ms: 5 }),
    });
    const l3 = new Ledger(":memory:");
    const res3 = await driveFactoryJob(l3, cfg, {
      repo: repo3,
      makeHarness: failBuilder,
      runGate: async () => { gateRunsOnFail++; return { code: 0, output: "GATE: PASS" }; },
      runBoard: makeBoardRunner(repo3),
      noCi: true,
    });
    expect(res3?.status).toBe("needs-human");
    expect(res3?.decision).toContain("builder failed");
    expect(gateRunsOnFail).toBe(0);
    expect(l3.eventsOfType(["quota.limited"]).length).toBeGreaterThan(0);
  });

  test("CLI `tfab drive --dry` creates zero .taktfab/ledger.db side effects in CWD", async () => {
    const repo = await factoryRepo("307-cli-dry", [
      { id: "307a", title: "Dry slice", tier: "small", risk: "normal", allow: ["src/*"], max_lines: 100 },
    ]);
    const cleanCwd = tmp();
    const cliPath = resolve(import.meta.dir, "..", "src", "cli.ts");
    const r = await sh([process.execPath, cliPath, "drive", "--repo", repo, "--dry", "--json"], { cwd: cleanCwd });
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed[0].jobId).toBe("307-cli-dry");
    expect(parsed[0].status).toBe("dry-run");
    expect(existsSync(join(cleanCwd, ".taktfab"))).toBe(false);
    expect(existsSync(join(repo, ".taktfab"))).toBe(false);
  });
});
