// Native Slice-Factory Driver (`tfab drive`):
// Drives repositories that follow the `factory/` convention (backlog.md, board.json,
// board.py, verify.py, jobs/<id>/plan.json, prompts/<slice>.md, lessons.md) — such as
// AegisTARA — using Taktfab's deterministic outer loop (0 orchestrator LLM tokens),
// Central Complexity Dispatcher (tier/risk -> cheap/Sonnet/Opus + upward cascade),
// cross-family multi-vendor harnesses, rolling quota awareness, and 3-layer
// zero-signature commit enforcement.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { projectBrain, rankCandidatesWithBrain } from "./brain";
import { commitArgs, mergeArgs, NO_SIGNATURE_RULE, verifyCommitClean, verifyCommitRange } from "./commit-policy";
import type { Config } from "./config";
import { type ComplexityTier, dispatchTask } from "./dispatcher";
import { fitnessRows } from "./fitness";
import { redact } from "./guards";
import { familyOf, type Harness, type HarnessResult, makeHarness, parseArm } from "./harness";
import type { Ledger } from "./ledger";
import { Cortex, type Memory, projectKey } from "./memory";
import { git, gitOk, sh, tail } from "./proc";
import { isLimited, parseReset, poolOf, quotaStatus } from "./quota";

export interface SliceSpec {
  id: string;
  title: string;
  tier?: "small" | "standard" | "hard" | string;
  risk?: "normal" | "high" | string;
  allow?: string[];
  max_lines?: number;
  new_deps?: boolean;
  ci?: string[];
  checks?: string[];
}

export interface JobPlan {
  job: string;
  slices: SliceSpec[];
}

export interface BoardEntry {
  id: string;
  title: string;
  branch?: string;
  stage: string;
  slice?: string | null;
  base?: string | null;
  reviews?: { slice?: string; gate?: string; review?: string; owner?: string };
  history?: Array<{ slice?: string; gate?: string; review?: string; model?: string; gate_tries?: number; review_tries?: number; lines?: number }>;
  decision?: string | null;
  updated?: string;
}

export interface BoardFile {
  jobs: BoardEntry[];
}

export interface BacklogItem {
  id: string;
  title: string;
  rawLine: string;
  lineIndex: number;
  explicitId: boolean;
}

export interface SliceDispatch {
  sliceId: string;
  tier: ComplexityTier;
  builder: string;
  reviewer: string;
  escalationChain: Array<{ tier: ComplexityTier; builder: string; reviewer: string; builderCandidates?: string[]; reviewerCandidates?: string[] }>;
  reasons: string[];
}

export interface GateOutcome {
  passed: boolean;
  lines: number;
  firstLine: string;
  failures: string[];
  raw: string;
}

export interface ReviewOutcome {
  verdict: "PASS" | "CHANGES" | "UNKNOWN";
  next: "human" | "builder" | "planner" | "unknown";
  risks: string[];
  lesson?: string;
  raw: string;
}

export interface SliceRunSummary {
  id: string;
  title: string;
  tier: ComplexityTier;
  model: string;
  lines: number;
  gateTries: number;
  reviewTries: number;
  costUsd: number;
  escalations: number;
  risks: string[];
  status: "passed" | "needs-human";
}

export interface DriveJobResult {
  jobId: string;
  title: string;
  status: "merged" | "planned" | "completed_no_merge" | "needs-human" | "dry-run";
  mergeCommit?: string;
  decision?: string;
  slices: SliceRunSummary[];
  risks: string[];
  totalCostUsd: number;
}

export interface DriveOptions {
  repo: string;
  jobId?: string;
  maxJobs?: number;
  dryRun?: boolean;
  noMerge?: boolean;
  noSignature?: boolean;
  /** Skip running scripts/ci.sh inside verify.py (useful for fast local dry/test runs). */
  noCi?: boolean;
  /** Optional harness factory override (for tests or custom adapters). */
  makeHarness?: (arm: string, role: "planner" | "builder" | "reviewer") => Harness;
  /** Optional custom verify.py command runner override (for tests). */
  runGate?: (repo: string, jobId: string, sliceId: string, base: string, noCi: boolean) => Promise<{ code: number; output: string }>;
  /** Optional Cortex instance for session, shared-session, and persistent memory (defaults to cfg.memory when enabled). */
  cortex?: Cortex | null;
  /** Optional custom board.py command runner override. */
  runBoard?: (repo: string, args: string[]) => Promise<void>;
}

// ---------- Backlog, board, gate, review & lesson parsers ----------

const NON_RUNNABLE_PREFIX = /^\[(?:design|waiting|owner)\]/i;
const TERMINAL_OR_BLOCKED_STAGES = new Set(["needs-human", "merged", "done", "cancelled"]);
const JOB_NUM_RE = /^(\d+)[a-z]?-/i;
const TRAILING_JOB_ID_RE = /\((\d{2,}[a-z]?-[a-z0-9-]+)(?:[,;][^)]*)?\)\s*$/i;

function normalizeTitleKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 64);
}

/** Find a specific unchecked backlog line matching a known job ID (for `--job <id>` feature text lookup). */
export function findBacklogItemById(backlogText: string, jobId: string): BacklogItem | null {
  const lines = backlogText.replace(/\r\n/g, "\n").split("\n");
  const escaped = jobId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const idRe = new RegExp(`\\(${escaped}(?:[,;][^)]*)?\\)\\s*$`, "i");
  for (let i = 0; i < lines.length; i++) {
    const m = /^-\s+\[\s\]\s+(.+)$/.exec(lines[i]!);
    if (!m) continue;
    const text = m[1]!.trim();
    if (!idRe.test(text)) continue;
    const title = text.replace(/\s*\([^)]*\)\s*$/, "").split(":")[0]!.trim().slice(0, 96) || jobId;
    return { id: jobId, title, rawLine: lines[i]!, lineIndex: i, explicitId: true };
  }
  return null;
}

/** Parse the first runnable `- [ ]` item from `factory/backlog.md`, skipping blocked/merged board jobs. */
export function pickNextBacklogItem(backlogText: string, board: BoardFile): BacklogItem | null {
  const lines = backlogText.replace(/\r\n/g, "\n").split("\n");
  let maxNum = 0;
  const skipIds = new Set<string>();
  const skipTitles = new Set<string>();
  for (const j of board.jobs ?? []) {
    const m = JOB_NUM_RE.exec(j.id);
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
    if (TERMINAL_OR_BLOCKED_STAGES.has(j.stage)) {
      skipIds.add(j.id.toLowerCase());
      if (j.title) skipTitles.add(normalizeTitleKey(j.title));
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const m = /^-\s+\[\s\]\s+(.+)$/.exec(lines[i]!);
    if (!m) continue;
    const text = m[1]!.trim();
    if (!text || NON_RUNNABLE_PREFIX.test(text)) continue;
    // Extract planned id at the end of the line: `(227-legacy-workspace-migration)`, `(164e-workspace-gaps)`, or `(195-item-tab, with 193)`
    const idMatch = TRAILING_JOB_ID_RE.exec(text);
    const explicitId = !!idMatch;
    const id = idMatch
      ? idMatch[1]!
      : `${String(maxNum + 1).padStart(3, "0")}-${slugify(text)}`;
    const title = text.replace(/\s*\([^)]*\)\s*$/, "").split(":")[0]!.trim().slice(0, 96) || id;
    if (skipIds.has(id.toLowerCase())) continue;
    if (!explicitId && skipTitles.has(normalizeTitleKey(title))) continue;
    return { id, title, rawLine: lines[i]!, lineIndex: i, explicitId };
  }
  return null;
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .slice(0, 4)
    .join("-") || "job";
}

/** Tick a completed job's `- [ ]` line to `- [x]` in `factory/backlog.md` (handles explicit and auto-numbered items). */
export function tickBacklogJob(backlogPath: string, jobId: string, match?: { rawLine?: string; title?: string }): boolean {
  if (!existsSync(backlogPath)) return false;
  const raw = readFileSync(backlogPath, "utf8");
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const escaped = jobId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const needle = new RegExp(`\\(${escaped}(?:[,;][^)]*)?\\)\\s*$`, "i");

  let targetIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^-\s+\[\s\]\s+/.test(lines[i]!) && needle.test(lines[i]!)) {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx < 0 && match?.rawLine) {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] === match.rawLine && /^-\s+\[\s\]\s+/.test(lines[i]!)) {
        targetIdx = i;
        break;
      }
    }
  }
  if (targetIdx < 0 && match?.title) {
    const titleKey = normalizeTitleKey(match.title);
    if (titleKey.length >= 4) {
      for (let i = 0; i < lines.length; i++) {
        const m = /^-\s+\[\s\]\s+(.+)$/.exec(lines[i]!);
        if (!m) continue;
        const lineTitle = m[1]!.replace(/\s*\([^)]*\)\s*$/, "").split(":")[0]!.trim();
        if (normalizeTitleKey(lineTitle) === titleKey) {
          targetIdx = i;
          break;
        }
      }
    }
  }
  if (targetIdx < 0) return false;

  let nextLine = lines[targetIdx]!.replace(/^-\s+\[\s\]/, "- [x]");
  if (!needle.test(nextLine)) nextLine = `${nextLine} (${jobId})`;
  lines[targetIdx] = nextLine;
  writeFileSync(backlogPath, lines.join("\n"));
  return true;
}

/** Parse `factory/jobs/<job>/slices/<slice>/gate.md` produced by `factory/verify.py`. */
export function parseGateReport(text: string): GateOutcome {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const firstLine = (lines[0] ?? "").trim();
  const passed = /^GATE:\s*PASS\b/i.test(firstLine);
  const diffLine = lines.find((l) => /^Diff:\s*(\d+)\s+counted lines/i.test(l));
  const counted = diffLine ? Number(/^Diff:\s*(\d+)/i.exec(diffLine)![1]) : 0;
  const failures = lines.filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim());
  return { passed, lines: counted, firstLine, failures, raw: text };
}

/** Parse `factory/jobs/<job>/slices/<slice>/review.md` produced by `reviewer`. */
export function parseReviewReport(text: string): ReviewOutcome {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const vLine = lines.find((l) => /^VERDICT:\s*(PASS|CHANGES)\b/i.test(l.trim()));
  const verdict = vLine ? (/PASS/i.test(vLine) ? "PASS" : "CHANGES") : "UNKNOWN";
  const nextLine = [...lines].reverse().find((l) => /^NEXT:\s*(human|builder|planner)\b/i.test(l.trim()));
  const nextMatch = nextLine ? /^NEXT:\s*(human|builder|planner)\b/i.exec(nextLine.trim()) : null;
  const next = (nextMatch?.[1]?.toLowerCase() ?? "unknown") as ReviewOutcome["next"];
  const risks = lines
    .filter((l) => /^Risk:\s*/i.test(l.trim()))
    .map((l) => l.trim().replace(/^Risk:\s*/i, "").trim())
    .filter((r) => r && r.toLowerCase() !== "none");

  // Extract `## Lesson` section's first non-empty line (unless "none")
  let lesson: string | undefined;
  const lessonIdx = lines.findIndex((l) => /^##\s+Lesson\b/i.test(l.trim()));
  if (lessonIdx >= 0) {
    for (let i = lessonIdx + 1; i < lines.length; i++) {
      const l = lines[i]!.trim();
      if (!l) continue;
      if (l.startsWith("## ") || /^NEXT:/i.test(l)) break;
      if (l.toLowerCase() !== "none") lesson = l.replace(/^-\s*/, "");
      break;
    }
  }
  return { verdict, next, risks, lesson, raw: text };
}

/** Append or increment a lesson in `factory/lessons.md`, promoting at `seen: 3` and capping at 25 lessons. */
export function recordLesson(lessonsPath: string, lessonLine: string, evidence: string): boolean {
  const clean = lessonLine.trim();
  if (!clean || clean.toLowerCase() === "none") return false;
  const existing = existsSync(lessonsPath) ? readFileSync(lessonsPath, "utf8").replace(/\r\n/g, "\n") : "# Factory lessons\n\n";
  const lines = existing.split("\n");
  const entryIdxs: number[] = [];
  let maxId = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^- L(\d+)\s+\[/.exec(lines[i]!);
    if (m) {
      entryIdxs.push(i);
      maxId = Math.max(maxId, Number(m[1]));
    }
  }

  // Dedupe: if an existing lesson shares the first 60 chars after the tag, increment its `seen:` count
  const bodyKey = clean.replace(/^\[[^\]]+\]\s*/, "").toLowerCase().slice(0, 60);
  for (const idx of entryIdxs) {
    const line = lines[idx]!;
    if (bodyKey.length >= 20 && line.toLowerCase().includes(bodyKey)) {
      const seenMatch = /seen:\s*(\d+)/.exec(line);
      const nextSeen = (seenMatch ? Number(seenMatch[1]) : 1) + 1;
      let updated = seenMatch
        ? line.replace(/seen:\s*\d+(?:\s+PROMOTE)?/, `seen: ${nextSeen}${nextSeen >= 3 ? " PROMOTE" : ""}`)
        : `${line} Evidence: ${evidence}. seen: ${nextSeen}${nextSeen >= 3 ? " PROMOTE" : ""}`;
      if (!updated.includes(evidence)) updated = updated.replace(/seen:/, `Evidence: ${evidence}. seen:`);
      lines[idx] = updated;
      writeFileSync(lessonsPath, lines.join("\n"));
      return true;
    }
  }

  // Cap at 25 lessons: drop the oldest entry with `seen: 1` if already at 25
  if (entryIdxs.length >= 25) {
    const dropIdx = entryIdxs.find((idx) => /seen:\s*1\b/.test(lines[idx]!));
    if (dropIdx !== undefined) lines.splice(dropIdx, 1);
  }
  const tag = /^\[(planner|builder|reviewer|orchestrator)\]/i.test(clean) ? "" : "[builder] ";
  const entry = `- L${String(maxId + 1).padStart(2, "0")} ${tag}${clean} Evidence: ${evidence}. seen: 1`;
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  lines.push(entry, "");
  writeFileSync(lessonsPath, lines.join("\n"));
  return true;
}

// ---------- Slice Complexity & Cross-Family Dispatch ----------

function commercializeArm(arm: string, commercial: boolean): string {
  if (!commercial) return arm;
  const { harness, model } = parseArm(arm);
  if (model && !model.startsWith("api:")) return `${harness}@api:${model}`;
  if (!model && (harness === "claude-code" || harness === "claude-acp")) return `${harness}@api:opus`;
  return arm;
}

/** Probe which candidate arms are actually installed & connected on this machine (OpenCode models checked via `opencode models`). */
export async function probeAvailableArms(arms: string[], cfg: Config): Promise<Set<string>> {
  const unique = [...new Set(arms.filter(Boolean))];
  const available = new Set<string>();
  const harnessOk = new Map<string, boolean>();
  let openCodeModels: Set<string> | null | undefined;
  const hasExplicitLocal = Boolean(cfg.raw?.providers?.local);

  const loadOpenCodeModels = async (): Promise<Set<string> | null> => {
    if (openCodeModels !== undefined) return openCodeModels;
    const r = await sh(["opencode", "models"], { timeoutMs: 10_000 });
    if (r.code !== 0) { openCodeModels = null; return null; }
    openCodeModels = new Set(r.stdout.split("\n").map((l) => l.trim()).filter((l) => l.includes("/")));
    return openCodeModels;
  };

  for (const arm of unique) {
    const { harness, model } = parseArm(arm);
    if (!hasExplicitLocal && /^opencode:(ollama|lmstudio)\//i.test(arm)) continue;
    let baseKey = harness;
    if (harness.startsWith("opencode:")) baseKey = "opencode";
    else if (harness.startsWith("native:")) baseKey = "native";
    if (!harnessOk.has(baseKey)) {
      try {
        harnessOk.set(baseKey, await makeHarness(arm).available());
      } catch {
        harnessOk.set(baseKey, false);
      }
    }
    if (!harnessOk.get(baseKey)) continue;
    if (harness.startsWith("opencode:") || harness === "opencode") {
      const m = model ?? harness.split(":").slice(1).join(":");
      if (m) {
        const listed = await loadOpenCodeModels();
        if (listed && !listed.has(m)) continue;
      }
    }
    available.add(arm);
  }
  return available;
}

/** Collect all configured + built-in candidate arms so availability can be probed once per job. */
function collectAllCandidateArms(cfg: Config): string[] {
  const out: string[] = [];
  for (const k of [0, 1, 2] as const) {
    const t = cfg.autopilot.tiers?.[k];
    if (!t) continue;
    if (t.planner) out.push(t.planner);
    if (t.builder) out.push(t.builder);
    if (t.tester) out.push(t.tester);
    if (t.verifier) out.push(t.verifier);
    if (t.fallbackTester) out.push(t.fallbackTester);
    if (t.candidates) out.push(...t.candidates);
    if (t.reviewerCandidates) out.push(...t.reviewerCandidates);
  }
  out.push(
    "codex@gpt-6.2-sol:medium", "codex-acp@gpt-5.4", "codex-acp",
    "vibe-acp@mistral-large-4-0:high", "vibe-acp@mistral-large-4-0:medium", "vibe-acp@mistral-medium-latest", "vibe-acp@zai-glm-5-3-flash-vibe-free",
    "opencode:opencode/deepseek-v4.1-flash-free", "opencode:opencode-go/deepseek-v4.1-flash", "opencode:opencode-go/qwen3.8-max", "opencode:opencode-go/qwen4-max", "opencode:opencode-go/deepseek-v4-pro",
    "agy-acp@gemini-4-neon-medium", "gemini-cli", "claude-code@opus", "claude-code@sonnet", "claude-code@haiku",
  );
  return [...new Set(out)];
}

function factoryAllowedArms(cfg: Config): Set<string> | undefined {
  const configured = cfg.raw?.routing?.allowed_arms;
  return Array.isArray(configured) ? new Set(configured.map(String)) : undefined;
}

/** Ranked list of planner arms respecting active quota limits and live availability. */
export function selectPlannerCandidates(cfg: Config, ledger: Ledger, available?: Set<string>): string[] {
  const limitedPools = new Set(
    quotaStatus(ledger, cfg.quotas).filter((q) => q.limitedUntil).map((q) => q.pool),
  );
  const preferred = cfg.autopilot.tiers?.[2]?.planner ?? (cfg.commercial ? "claude-code@api:opus" : "claude-code@opus");
  const configuredExtras = cfg.autopilot.tiers?.[2]?.candidates ?? [];
  const raw = [...new Set([
    preferred,
    ...configuredExtras,
    ...["codex-acp@gpt-5.4", "codex@gpt-6.2-sol:medium", "vibe-acp@mistral-large-4-0:high", "opencode:opencode-go/qwen4-max", "agy-acp@gemini-4-neon-medium", "codex-acp", "gemini-cli"].map((a) => commercializeArm(a, cfg.commercial)),
  ])];
  const allowed = factoryAllowedArms(cfg);
  const candidates = raw.filter((cand) => !allowed || allowed.has(cand));
  const usable = candidates.filter((cand) => {
    const c = parseArm(cand);
    if (limitedPools.has(poolOf(c.harness, c.model, c.model?.startsWith("api:")).pool)) return false;
    if (available && !available.has(cand)) return false;
    return true;
  });
  return usable.length ? usable : candidates.slice(0, 1);
}

/** Select planner arm while respecting active quota limits (falls back to Codex/Mistral/OpenCode/Gemini if preferred pool is limited). */
export function selectPlannerArm(cfg: Config, ledger: Ledger, available?: Set<string>): string {
  return selectPlannerCandidates(cfg, ledger, available)[0]!;
}

/** Map a `plan.json` slice (`tier`, `risk`, `allow`, `title`) through Taktfab's Central Dispatcher + Quota & Availability Tracker. */
export function dispatchSlice(slice: SliceSpec, cfg: Config, ledger: Ledger, available?: Set<string>): SliceDispatch {
  const allowed = factoryAllowedArms(cfg);
  const forced: ComplexityTier =
    slice.tier === "hard" || slice.risk === "high"
      ? 2
      : slice.tier === "small" && slice.risk !== "high"
        ? 0
        : 1;

  const d = dispatchTask({
    goal: slice.title,
    scope: slice.allow,
    testCmd: slice.checks?.[0] ?? "scripts/ci.sh",
    testDir: "tests",
    forceTier: forced,
    history: fitnessRows(ledger),
    tiers: cfg.autopilot.tiers,
    commercial: cfg.commercial,
  });

  // Check active subscription/free-tier quota pools so we avoid dispatching into an exhausted window
  const limitedPools = new Set(
    quotaStatus(ledger, cfg.quotas).filter((q) => q.limitedUntil).map((q) => q.pool),
  );
  const isPoolLimited = (arm: string): boolean => {
    const c = parseArm(arm);
    return limitedPools.has(poolOf(c.harness, c.model, c.model?.startsWith("api:")).pool);
  };
  const hasExplicitLocal = Boolean(cfg.raw?.providers?.local);
  const isUsable = (arm: string): boolean => {
    if (allowed && !allowed.has(arm)) return false;
    if (isPoolLimited(arm)) return false;
    if (!hasExplicitLocal && /^opencode:(ollama|lmstudio)\//i.test(arm)) return false;
    if (available && !available.has(arm)) return false;
    return true;
  };

  const fallbackArmsForTier = (tier: ComplexityTier): string[] => {
    const raw = tier === 0
      ? ["gemini-cli", "codex-acp", "opencode:opencode/deepseek-v4.1-flash-free", "vibe-acp@zai-glm-5-3-flash-vibe-free", "opencode:opencode-go/deepseek-v4.1-flash", "vibe-acp@mistral-medium-latest", "agy-acp@gemini-4-neon-medium", "claude-code@haiku"]
      : tier === 1
        ? ["codex-acp", "gemini-cli", "codex@gpt-6.2-sol:medium", "vibe-acp@mistral-large-4-0:medium", "opencode:opencode-go/qwen3.8-max", "agy-acp@gemini-4-neon-medium", "claude-code@sonnet"]
        : ["codex-acp@gpt-5.4", "gemini-cli", "codex@gpt-6.2-sol:medium", "vibe-acp@mistral-large-4-0:high", "opencode:opencode-go/qwen4-max", "agy-acp@gemini-4-neon-medium", "claude-code@opus"];
    return raw.map((a) => commercializeArm(a, cfg.commercial));
  };

  const pickBuilders = (tier: ComplexityTier, preferred: string, extras: string[], alt1: string, alt2: string): { primary: string[]; fallback: string[] } => {
    const configured = [...new Set([preferred, ...extras, alt1, alt2])];
    const primary = configured.filter(isUsable);
    const seen = new Set(primary);
    const fallback = fallbackArmsForTier(tier).filter((a) => !seen.has(a) && isUsable(a));
    if (primary.length > 0) return { primary, fallback: extras.length > 0 ? [] : fallback };
    return fallback.length ? { primary: fallback, fallback: [] } : { primary: [preferred], fallback: [] };
  };

  const pickCrossFamilyList = (tier: ComplexityTier, builderArm: string, preferredList: string[], explicit = false): string[] => {
    const b = parseArm(builderArm);
    const bFam = familyOf(b.harness, b.model);
    const filterCross = (list: string[]) => list.filter((cand) => {
      const c = parseArm(cand);
      if (familyOf(c.harness, c.model) === bFam) return false;
      return isUsable(cand);
    });
    const primary = filterCross([...new Set(preferredList)]);
    if (primary.length > 0 && explicit) return primary;
    const seen = new Set(primary);
    const fallback = filterCross(fallbackArmsForTier(tier)).filter((a) => !seen.has(a));
    const usable = [...primary, ...fallback];
    return usable.length ? usable : [preferredList[0] ?? fallbackArmsForTier(tier)[0]!];
  };

  const brain = projectBrain(ledger, cfg);
  const brainReasons: string[] = [];

  const chain = d.escalationChain.map((step) => {
    const { primary, fallback } = pickBuilders(step.tier, step.builder, step.builderCandidates, step.verifier, step.tester);
    const ranked = rankCandidatesWithBrain(primary, `slice/T${step.tier}`, brain, cfg);
    if (ranked.reason && step.tier === d.escalationChain[0]!.tier) brainReasons.push(ranked.reason);
    const builderCandidates = [...ranked.ordered, ...fallback];
    const builder = builderCandidates[0]!;
    const revBase = step.reviewerCandidates.length ? step.reviewerCandidates : [step.verifier, step.tester];
    const reviewerCandidates = pickCrossFamilyList(step.tier, builder, revBase, step.reviewerCandidates.length > 0);
    return {
      tier: step.tier,
      builder,
      reviewer: reviewerCandidates[0]!,
      builderCandidates,
      reviewerCandidates,
    };
  });

  const first = chain[0]!;
  return {
    sliceId: slice.id,
    tier: first.tier,
    builder: first.builder,
    reviewer: first.reviewer,
    escalationChain: chain,
    reasons: [`plan.json tier=${slice.tier ?? "standard"} risk=${slice.risk ?? "normal"}`, ...brainReasons, ...d.assessment.reasons],
  };
}

/** Short human-readable model label for `factory/board.py done=<model>,...` (e.g. "haiku", "sonnet", "opus", "codex"). */
export function shortModelTag(arm: string): string {
  const { harness, model } = parseArm(arm);
  const clean = (model ?? "").replace(/^api:/i, "");
  if (clean) return clean.replace(/[^a-zA-Z0-9._-]/g, "-");
  return harness.replace(/[^a-zA-Z0-9._-]/g, "-");
}

// ---------- Harness Prompt Builders & Repo Isolation Helpers ----------

function readOptional(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
}

function stripFrontmatter(md: string): string {
  return md.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
}

function buildPlannerPrompt(repo: string, jobId: string, featureText: string, noSignature: boolean, memoryBlock = ""): string {
  const agentRules = stripFrontmatter(readOptional(join(repo, ".claude", "agents", "planner.md")));
  return `${agentRules || "You are the Planner. Write spec.md, plan.json, and prompts/<slice>.md."}

Job: \`${jobId}\`
Feature: ${featureText}
Write \`spec.md\` (if missing), \`plan.json\`, and \`prompts/<slice-id>.md\` in \`factory/jobs/${jobId}/\`.${memoryBlock ? `\n\n${memoryBlock}` : ""}${noSignature ? `\n\n${NO_SIGNATURE_RULE}` : ""}`;
}

const FILE_ONLY_HARNESSES = new Set(["droid", "claude-code", "claude-acp", "codex", "codex-acp", "gemini-cli", "agy-acp", "vibe-acp", "vibe-api-acp", "pi"]);

function buildSliceBuilderPrompt(
  repo: string,
  jobId: string,
  sliceId: string,
  noSignature: boolean,
  harnessId: string,
  reworkFile?: { kind: "gate" | "review"; path: string; content: string },
  memoryBlock = "",
): string {
  const agentRules = stripFrontmatter(readOptional(join(repo, ".claude", "agents", "builder.md")));
  const slicePrompt = readOptional(join(repo, "factory", "jobs", jobId, "prompts", `${sliceId}.md`));
  const isFileOnly = FILE_ONLY_HARNESSES.has(harnessId) || harnessId.startsWith("native:");
  const runtimeNote = isFileOnly
    ? `\n\n## Taktfab Driver Runtime Note\nYou are running in Taktfab's file-edit harness (no Bash/shell execution). Do NOT attempt to run \`cargo\`, \`rustfmt\`, \`git\`, or \`scripts/ci.sh\`, and do NOT report shell refusal as a blocker. Edit the allowed files directly in this worktree; Taktfab automatically runs \`cargo fmt --all\` (when \`Cargo.toml\` is present), creates the unsigned git commit, and runs \`factory/verify.py\` as soon as you finish.`
    : "";
  const rework = reworkFile
    ? `\n\n## Rework Required (${reworkFile.kind})\nRead and fix every failure from \`${reworkFile.path}\`:\n\`\`\`\n${tail(reworkFile.content, 3000)}\n\`\`\`\nApply the fix in this worktree${isFileOnly ? " (Taktfab will auto-format and commit it as a new unsigned commit)" : " and add a new commit (do not amend)"}.`
    : "";
  return `${agentRules ? `${agentRules}\n\n---\n\n` : ""}${slicePrompt}${memoryBlock ? `\n\n${memoryBlock}` : ""}${runtimeNote}${rework}${noSignature ? `\n\n${NO_SIGNATURE_RULE}` : ""}`;
}

function buildSliceReviewerPrompt(
  repo: string,
  jobId: string,
  sliceId: string,
  base: string,
  diffText: string,
  memoryBlock = "",
): string {
  const agentRules = stripFrontmatter(readOptional(join(repo, ".claude", "agents", "reviewer.md")));
  const outPath = `factory/jobs/${jobId}/slices/${sliceId}/review.md`;
  return `${agentRules || "Review this slice diff and write review.md with VERDICT: PASS | CHANGES and NEXT: human | builder | planner."}

Job: \`${jobId}\`, slice: \`${sliceId}\`, base: \`${base}\`.
Read \`factory/jobs/${jobId}/prompts/${sliceId}.md\`, \`factory/jobs/${jobId}/slices/${sliceId}/build.md\`, and \`factory/jobs/${jobId}/slices/${sliceId}/gate.md\`.
Write ONLY \`${outPath}\` (do NOT edit any other file in the repository) and end with \`VERDICT: PASS | CHANGES\` and \`NEXT: human | builder | planner\`.${memoryBlock ? `\n\n${memoryBlock}` : ""}

## Diff (\`${base}..HEAD\`)
\`\`\`diff
${tail(diffText, 16_000)}
\`\`\``;
}

// ---------- Cortex + Cognee Session, Shared-Session & Persistent Memory Helpers ----------

async function recallMemoryBlock(
  cortex: Cortex | null,
  ledger: Ledger,
  q: { jobId: string; role: string; project: string; sessionId: string; query: string },
): Promise<string> {
  if (!cortex) return "";
  try {
    const relevance = await cortex.indexScores(q.query, q.role, q.project, q.sessionId);
    const rec = cortex.recall({ query: q.query, role: q.role, project: q.project, sessionId: q.sessionId, relevance });
    if (!rec.memories.length) return "";
    ledger.append(q.jobId, "memory.recalled", {
      role: q.role,
      sessionId: q.sessionId,
      ids: rec.memories.map((m) => m.id),
      tokens: rec.tokens,
      index: relevance ? (cortex.index?.name ?? "index") : "bm25",
      tiers: {
        session: rec.byTier?.session.length ?? 0,
        sharedSession: rec.byTier?.sharedSession.length ?? 0,
        persistent: rec.byTier?.persistent.length ?? 0,
      },
    });
    return cortex.formatRecallForPrompt(rec);
  } catch {
    return "";
  }
}

async function rememberSafe(
  cortex: Cortex | null,
  ledger: Ledger,
  jobId: string,
  input: Omit<Memory, "id" | "created" | "tags"> & { tags?: string[] },
): Promise<void> {
  if (!cortex) return;
  try {
    const w = await cortex.remember(input);
    if (!w.duplicateOf) {
      ledger.append(jobId, "memory.written", {
        id: w.id,
        scope: input.scope,
        role: input.role,
        sessionId: input.sessionId,
        pending: w.pending,
        ...(w.indexError ? { indexError: w.indexError } : {}),
      });
    }
  } catch { /* never fail a build on secret/empty memory guard */ }
}

/** Seed existing `factory/lessons.md` entries into persistent Cortex (+ Cognee) project & role memory. */
export async function seedLessonsToCortex(cortex: Cortex, lessonsPath: string, project: string): Promise<number> {
  if (!existsSync(lessonsPath)) return 0;
  const raw = readFileSync(lessonsPath, "utf8").replace(/\r\n/g, "\n");
  let added = 0;
  for (const line of raw.split("\n")) {
    const m = /^- L(\d+)\s+\[([^\]]+)\]\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const tag = m[2]!.trim().toLowerCase();
    const body = m[3]!.trim();
    const wProj = await cortex.remember({
      scope: "project",
      project,
      trust: "evidence",
      provenance: { by: "lessons-seed", evidence: [`lessons.md#L${m[1]}`] },
      tags: ["lesson", tag, `L${m[1]}`],
      text: `[${tag}] ${body}`,
    });
    if (!wProj.duplicateOf) added++;
    if (["builder", "reviewer", "planner"].includes(tag)) {
      const wRole = await cortex.remember({
        scope: "agent",
        role: tag,
        trust: "evidence",
        provenance: { by: "lessons-seed", evidence: [`lessons.md#L${m[1]}`] },
        tags: ["lesson", tag, `L${m[1]}`],
        text: body,
      });
      if (!wRole.duplicateOf) added++;
    }
  }
  return added;
}

/** Parse `git status --porcelain` into a Map<path, statusCode> for before/after drift checks. */
async function repoStatusMap(repo: string): Promise<Map<string, string>> {
  const out = (await git(["status", "--porcelain", "-uall"], repo)).stdout;
  const map = new Map<string, string>();
  for (const raw of out.split("\n")) {
    if (raw.length < 4) continue;
    const code = raw.slice(0, 2);
    const rest = raw.slice(3).trim();
    const path = rest.includes(" -> ") ? rest.split(" -> ").at(-1)! : rest;
    map.set(path.replace(/^"|"$/g, ""), code);
  }
  return map;
}

/** Return paths newly created or modified between two git status snapshots that do not satisfy `isAllowed`. */
function unauthorizedRepoChanges(
  before: Map<string, string>,
  after: Map<string, string>,
  isAllowed: (relPath: string) => boolean,
): string[] {
  const bad: string[] = [];
  for (const [path, code] of after.entries()) {
    if (before.get(path) === code) continue;
    if (!isAllowed(path)) bad.push(path);
  }
  return bad;
}

/** Build an ACP tool policy that permits reads anywhere and restricts edits/writes to allowed repo-relative paths. */
function scopedWritePolicy(repo: string, isAllowed: (relPath: string) => boolean) {
  return (q: { kind?: string; title?: string; paths: string[] }): "allow" | "deny" | undefined => {
    const kind = (q.kind ?? "").toLowerCase();
    if (kind === "read" || kind === "search" || kind === "glob" || kind === "grep" || kind === "list") return "allow";
    if (kind === "execute" || kind === "terminal" || kind === "shell") return "deny";
    if (kind === "edit" || kind === "write" || kind === "delete" || kind === "move") {
      if (!q.paths.length) return "deny";
      const ok = q.paths.every((p) => {
        const rel = relative(repo, resolve(repo, p)).replace(/\\/g, "/");
        return !rel.startsWith("..") && isAllowed(rel);
      });
      return ok ? "allow" : "deny";
    }
    return undefined;
  };
}

/** Run `fn` with `CARGO_TARGET_DIR` pointing at `<repo>/target` when a Rust workspace exists, restoring env afterward. */
async function withCargoTargetEnv<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  if (!existsSync(join(repo, "Cargo.toml")) || process.env.CARGO_TARGET_DIR) return fn();
  const prev = process.env.CARGO_TARGET_DIR;
  process.env.CARGO_TARGET_DIR = join(repo, "target");
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.CARGO_TARGET_DIR;
    else process.env.CARGO_TARGET_DIR = prev;
  }
}

function recordQuotaIfLimited(ledger: Ledger, jobId: string, harness: Harness, arm: string, summary: string): void {
  if (!isLimited(summary)) return;
  const { pool } = poolOf(harness.id, harness.model, harness.apiKeyMode);
  const resetsAt = parseReset(summary, new Date())?.toISOString();
  ledger.append(jobId, "quota.limited", { pool, arm, ...(resetsAt ? { resetsAt } : {}) });
}

// ---------- Core Execution Engine ----------

function readBoard(repo: string): BoardFile {
  const p = join(repo, "factory", "board.json");
  if (!existsSync(p)) return { jobs: [] };
  return JSON.parse(readFileSync(p, "utf8")) as BoardFile;
}

async function defaultRunBoard(repo: string, args: string[]): Promise<void> {
  const script = join(repo, "factory", "board.py");
  if (!existsSync(script)) return;
  const boardFile = join(repo, "factory", "board.json");
  if (!existsSync(boardFile)) {
    mkdirSync(dirname(boardFile), { recursive: true });
    writeFileSync(boardFile, JSON.stringify({ jobs: [] }, null, 2) + "\n");
  }
  const safeArgs = args.map((a) => a.replace(/\0/g, ""));
  const r = await sh(["python3", script, ...safeArgs], { cwd: repo, timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`board.py failed (${safeArgs.join(" ")}): ${tail(r.stderr || r.stdout, 300)}`);
}

async function defaultRunGate(repo: string, jobId: string, sliceId: string, base: string, noCi: boolean): Promise<{ code: number; output: string }> {
  const script = join(repo, "factory", "verify.py");
  if (!existsSync(script)) throw new Error(`factory/verify.py not found in ${repo}`);
  const argv = ["python3", script, jobId, sliceId, base, ...(noCi ? ["--no-ci"] : [])];
  const r = await withCargoTargetEnv(repo, () => sh(argv, { cwd: repo, timeoutMs: 600_000 }));
  return { code: r.code, output: `${r.stdout}\n${r.stderr}`.trim() };
}

/** Drive a single job in a `factory/` repository from plan/resume -> slices -> verify.py -> cross-family review -> merge. */
export async function driveFactoryJob(
  ledger: Ledger,
  cfg: Config,
  opts: DriveOptions,
): Promise<DriveJobResult | null> {
  const repo = resolve(opts.repo);
  const factoryDir = join(repo, "factory");
  if (!existsSync(factoryDir)) throw new Error(`no factory/ directory found in ${repo}`);

  const noSig = opts.noSignature ?? (cfg.raw?.commits?.no_signature !== false);
  const runBoard = opts.runBoard ?? defaultRunBoard;
  const runGate = opts.runGate ?? defaultRunGate;
  const allowed = factoryAllowedArms(cfg);
  const resolveHarness = (arm: string, role: "planner" | "builder" | "reviewer") => {
    if (allowed && !allowed.has(arm)) throw new Error(`factory routing does not allow ${arm}`);
    return opts.makeHarness ? opts.makeHarness(arm, role) : makeHarness(arm);
  };
  // Probe live binary + OpenCode model connectivity once per job (skipped when tests inject makeHarness)
  const candidateArms = collectAllCandidateArms(cfg).filter((arm) => !allowed || allowed.has(arm));
  const availableArms = opts.makeHarness ? undefined : await probeAvailableArms(candidateArms, cfg);

  const board = readBoard(repo);
  const backlogPath = join(factoryDir, "backlog.md");
  const backlogText = existsSync(backlogPath) ? readFileSync(backlogPath, "utf8") : "";

  // 1. Pick job: explicit --job > active build/review job on board > first runnable `- [ ]` in backlog.md
  let jobId = opts.jobId;
  let title = jobId ?? "";
  let featureText = "";
  let resumeEntry: BoardEntry | undefined;
  let pickedBacklog: BacklogItem | null = null;

  if (jobId) {
    resumeEntry = board.jobs.find((j) => j.id === jobId);
    if (resumeEntry?.stage === "merged") {
      return {
        jobId,
        title: resumeEntry.title || jobId,
        status: "merged",
        decision: `job ${jobId} is already merged`,
        slices: [],
        risks: [],
        totalCostUsd: 0,
      };
    }
    pickedBacklog = backlogText ? findBacklogItemById(backlogText, jobId) : null;
    title = resumeEntry?.title ?? pickedBacklog?.title ?? jobId;
    featureText = pickedBacklog ? pickedBacklog.rawLine.replace(/^-\s+\[\s\]\s+/, "").trim() : title;
  } else {
    resumeEntry = board.jobs.find((j) => j.stage === "build" || j.stage === "review");
    if (resumeEntry) {
      jobId = resumeEntry.id;
      title = resumeEntry.title;
      pickedBacklog = backlogText ? findBacklogItemById(backlogText, jobId) : null;
      featureText = pickedBacklog ? pickedBacklog.rawLine.replace(/^-\s+\[\s\]\s+/, "").trim() : title;
    } else if (backlogText) {
      pickedBacklog = pickNextBacklogItem(backlogText, board);
      if (!pickedBacklog) return null;
      jobId = pickedBacklog.id;
      title = pickedBacklog.title;
      featureText = pickedBacklog.rawLine.replace(/^-\s+\[\s\]\s+/, "").trim();
    } else {
      return null;
    }
  }

  const jobDir = join(factoryDir, "jobs", jobId);
  const planPath = join(jobDir, "plan.json");

  // Dry-run: preview job + slice routing without mutating disk, board, or ledger
  if (opts.dryRun) {
    const slices: SliceRunSummary[] = [];
    if (existsSync(planPath)) {
      const plan = JSON.parse(readFileSync(planPath, "utf8")) as JobPlan;
      for (const s of plan.slices) {
        const d = dispatchSlice(s, cfg, ledger, availableArms);
        slices.push({
          id: s.id, title: s.title, tier: d.tier, model: `${d.builder} / rev:${d.reviewer}`,
          lines: 0, gateTries: 0, reviewTries: 0, costUsd: 0, escalations: 0, risks: [], status: "passed",
        });
      }
    }
    return { jobId, title, status: "dry-run", slices, risks: [], totalCostUsd: 0 };
  }

  const baseBranch = await gitOk(["rev-parse", "--abbrev-ref", "HEAD"], repo);
  let totalCostUsd = 0;
  // Initialize Cortex (private session + shared session + persistent memory, backed by git + Cognee/Mem0 when configured)
  const cortex = opts.cortex !== undefined ? opts.cortex : (cfg.memory?.enabled ? new Cortex(cfg.memory) : null);
  const projKey = cortex ? await projectKey(repo) : "";
  const sessionId = jobId;

  // 2. Plan step (skip if plan.json and all slice prompt files already exist)
  const hasFullPlan = () => {
    if (!existsSync(planPath)) return false;
    try {
      const p = JSON.parse(readFileSync(planPath, "utf8")) as JobPlan;
      return Array.isArray(p.slices) && p.slices.length > 0 && p.slices.every((s) => existsSync(join(jobDir, "prompts", `${s.id}.md`)));
    } catch { return false; }
  };

  if (!resumeEntry) await runBoard(repo, [jobId, `title=${title}`]);

  if (!hasFullPlan()) {
    mkdirSync(join(jobDir, "prompts"), { recursive: true });
    const plannerCandidates = selectPlannerCandidates(cfg, ledger, availableArms).slice(0, 3);
    const jobRelPrefix = `factory/jobs/${jobId}/`;
    let pr: HarnessResult = { ok: false, summary: "no planner available", costUsd: 0, destination: "nowhere", ms: 0 };
    for (let pi = 0; pi < plannerCandidates.length; pi++) {
      const plannerArm = plannerCandidates[pi]!;
      const planner = resolveHarness(plannerArm, "planner");
      const beforePlan = await repoStatusMap(repo);
      const timeoutMs = cfg.timeoutSec * 1000;
      ledger.append(jobId, "slice.plan.started", { jobId, planner: plannerArm, timeoutMs });
      const planMem = await recallMemoryBlock(cortex, ledger, {
        jobId, role: "planner", project: projKey, sessionId, query: `${jobId} ${featureText}`,
      });
      pr = await planner.run({
        role: "planner",
        prompt: buildPlannerPrompt(repo, jobId, featureText, noSig, planMem),
        workdir: repo,
        timeoutMs,
        policy: scopedWritePolicy(repo, (rel) => rel.startsWith(jobRelPrefix)),
      });
      totalCostUsd += pr.costUsd;
      if (!pr.ok) recordQuotaIfLimited(ledger, jobId, planner, plannerArm, pr.summary);
      ledger.append(jobId, "harness.result", {
        role: "planner", harness: planner.id, model: pr.model ?? planner.model,
        apiKeyMode: planner.apiKeyMode, arm: plannerArm, family: planner.family, attempt: pi + 1, ok: pr.ok,
        costUsd: pr.costUsd, tokensIn: pr.tokensIn, tokensOut: pr.tokensOut, tokensCached: pr.tokensCached, ms: pr.ms,
        summary: redact(pr.summary).slice(0, 600),
      });
      ledger.append(jobId, "slice.plan.done", { jobId, ok: pr.ok, costUsd: pr.costUsd, tokensIn: pr.tokensIn, tokensOut: pr.tokensOut, tokensCached: pr.tokensCached, ms: pr.ms });

      const unauthorized = unauthorizedRepoChanges(beforePlan, await repoStatusMap(repo), (rel) => rel.startsWith(jobRelPrefix));
      if (unauthorized.length) {
        const decision = `planner modified unauthorized files in repo: ${unauthorized.join(", ")}`;
        await runBoard(repo, [jobId, "stage=needs-human", `decision=${decision}`]);
        ledger.append(jobId, "job.needs_human", { jobId, decision: redact(decision) });
        return { jobId, title, status: "needs-human", decision, slices: [], risks: [], totalCostUsd };
      }
      if (pr.ok && (hasFullPlan() || /NEXT:\s*human\b/i.test(pr.summary))) break;
      if (!pr.ok && pi + 1 < plannerCandidates.length) continue;
      break;
    }
    if (!pr.ok || /NEXT:\s*human\b/i.test(pr.summary) || !hasFullPlan()) {
      const decision = !pr.ok ? `planner failed: ${redact(pr.summary).slice(0, 160)}` : /NEXT:\s*human/i.test(pr.summary) ? "spec has open questions (NEXT: human)" : "planner did not produce valid plan.json + prompts";
      await runBoard(repo, [jobId, "stage=needs-human", `decision=${decision}`]);
      ledger.append(jobId, "job.needs_human", { jobId, decision: redact(decision) });
      return { jobId, title, status: "needs-human", decision, slices: [], risks: [], totalCostUsd };
    }
  }

  const plan = JSON.parse(readFileSync(planPath, "utf8")) as JobPlan;
  await rememberSafe(cortex, ledger, jobId, {
    scope: "shared-session",
    sessionId,
    trust: "evidence",
    provenance: { run: jobId, by: "planner", evidence: [`factory/jobs/${jobId}/plan.json`] },
    tags: ["plan", jobId],
    text: `Job ${jobId} (${title}) slices: ${plan.slices.map((s) => `${s.id} (${s.title}, max ${s.max_lines ?? 400} lines)`).join("; ")}`,
  });

  // 3. Worktree setup: factory/worktrees/<job-id> on branch factory/<job-id>
  const worktree = join(factoryDir, "worktrees", jobId);
  const branch = `factory/${jobId}`;
  if (!existsSync(worktree)) {
    mkdirSync(join(factoryDir, "worktrees"), { recursive: true });
    const branchExists = (await git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repo)).code === 0;
    const wtArgs = branchExists
      ? ["worktree", "add", worktree, branch]
      : ["worktree", "add", worktree, "-b", branch, "HEAD"];
    await gitOk(wtArgs, repo);
  }
  if (noSig) await git(["config", "--local", "commit.gpgsign", "false"], worktree);

  // Determine which slices are already finished on board.json (resume support!)
  const freshBoard = readBoard(repo);
  const entry = freshBoard.jobs.find((j) => j.id === jobId);
  const doneSliceIds = new Set((entry?.history ?? []).filter((h) => h.slice && h.review === "PASS").map((h) => h.slice!));

  const summaries: SliceRunSummary[] = [];
  const allRisks: string[] = [];

  // 4. Slice loop
  for (const slice of plan.slices) {
    if (doneSliceIds.has(slice.id)) continue;

    // Ensure clean worktree before starting slice
    const dirty = (await git(["status", "--porcelain"], worktree)).stdout.trim();
    if (dirty) {
      const decision = `worktree ${worktree} has uncommitted changes before slice ${slice.id}`;
      await runBoard(repo, [jobId, "stage=needs-human", `decision=${decision}`]);
      ledger.append(jobId, "job.needs_human", { jobId, slice: slice.id, decision: redact(decision) });
      return { jobId, title, status: "needs-human", decision, slices: summaries, risks: allRisks, totalCostUsd };
    }

    const resumingThisSlice = !!(entry?.slice === slice.id && entry.base);
    // Resolve short SHAs to full 40-hex so `headNow !== base` comparisons are always accurate
    const base = resumingThisSlice ? await gitOk(["rev-parse", entry!.base!], worktree) : await gitOk(["rev-parse", "HEAD"], worktree);
    if (!resumingThisSlice) {
      await runBoard(repo, [jobId, `slice=${slice.id}`, `base=${base}`, "stage=build"]);
    }

    const disp = dispatchSlice(slice, cfg, ledger, availableArms);
    ledger.append(jobId, "slice.dispatched", {
      jobId, slice: slice.id, tier: disp.tier, builder: disp.builder, reviewer: disp.reviewer,
      escalationChain: disp.escalationChain.map((e) => e.builder), reasons: disp.reasons,
      timeoutMs: cfg.timeoutSec * 1000,
    });

    const sliceDir = join(jobDir, "slices", slice.id);
    mkdirSync(sliceDir, { recursive: true });
    const buildRelPath = `factory/jobs/${jobId}/slices/${slice.id}/build.md`;
    const reviewRelPath = `factory/jobs/${jobId}/slices/${slice.id}/review.md`;
    const buildPath = join(sliceDir, "build.md");
    const gatePath = join(sliceDir, "gate.md");
    const reviewPath = join(sliceDir, "review.md");

    // Resume directly at reviewer if board already recorded stage=review and gate=PASS for this slice
    const alreadyGatedOnResume = !!(
      resumingThisSlice
      && entry?.stage === "review"
      && entry.reviews?.gate === "PASS"
      && (!entry.reviews.slice || entry.reviews.slice === slice.id)
    );

    let tierIdx = 0;
    let candidateIdx = 0;
    let providerFailovers = 0;
    let gateTries = 0;
    let reviewTries = 0;
    let sliceCostUsd = 0;
    let escalations = 0;
    let lastLines = 0;
    let firstGateFailure: string | undefined;
    let lastGate: GateOutcome | null = null;
    let lastReview: ReviewOutcome | null = null;
    let rework: { kind: "gate" | "review"; path: string; content: string } | undefined;

    const currentStep = () => {
      const baseStep = disp.escalationChain[Math.min(tierIdx, disp.escalationChain.length - 1)]!;
      const bList = baseStep.builderCandidates?.length ? baseStep.builderCandidates : [baseStep.builder];
      const builder = bList[Math.min(candidateIdx, bList.length - 1)]!;
      const bParsed = parseArm(builder);
      const bFam = familyOf(bParsed.harness, bParsed.model);
      const rList = (baseStep.reviewerCandidates ?? [baseStep.reviewer]).filter((r) => {
        const rp = parseArm(r);
        return familyOf(rp.harness, rp.model) !== bFam;
      });
      const reviewerCandidates = rList.length ? rList : [baseStep.reviewer];
      return { tier: baseStep.tier, builder, reviewer: reviewerCandidates[0]!, builderCandidates: bList, reviewerCandidates };
    };
    const escalateUp = (reason: string, preferSameTierFailover = false) => {
      const baseStep = disp.escalationChain[Math.min(tierIdx, disp.escalationChain.length - 1)]!;
      const bList = baseStep.builderCandidates?.length ? baseStep.builderCandidates : [baseStep.builder];
      if (preferSameTierFailover && candidateIdx + 1 < Math.min(4, bList.length)) {
        candidateIdx++;
        escalations++;
        providerFailovers++;
        ledger.append(jobId, "slice.escalated", {
          jobId, slice: slice.id, fromTier: baseStep.tier, toTier: baseStep.tier,
          builder: bList[candidateIdx]!, reason: redact(reason),
        });
        return true;
      }
      const prevBuilder = currentStep().builder;
      if (tierIdx + 1 < disp.escalationChain.length) {
        const from = disp.escalationChain[tierIdx]!;
        tierIdx++;
        const to = disp.escalationChain[tierIdx]!;
        const toList = to.builderCandidates?.length ? to.builderCandidates : [to.builder];
        // Avoid re-running the exact same builder arm when T1 and T2 share candidate #0
        const nextIdx = toList.findIndex((b) => b !== prevBuilder);
        candidateIdx = nextIdx >= 0 ? nextIdx : 0;
        escalations++;
        ledger.append(jobId, "slice.escalated", { jobId, slice: slice.id, fromTier: from.tier, toTier: to.tier, builder: toList[candidateIdx]!, reason: redact(reason) });
        return true;
      }
      if (candidateIdx + 1 < Math.min(4, bList.length)) {
        candidateIdx++;
        escalations++;
        providerFailovers++;
        ledger.append(jobId, "slice.escalated", {
          jobId, slice: slice.id, fromTier: baseStep.tier, toTier: baseStep.tier,
          builder: bList[candidateIdx]!, reason: redact(reason),
        });
        return true;
      }
      return false;
    };

    // Review loop: max 2 review rounds (each round allows up to 2 gate tries, matching SKILL.md)
    let slicePassed = false;
    let stopDecision = "";

    for (let round = 1; round <= 2; round++) {
      let gatePassed = false;

      if (round === 1 && alreadyGatedOnResume) {
        // Recover gate line count from gate.md if available (do NOT re-run verify.py)
        if (existsSync(gatePath)) {
          lastGate = parseGateReport(readFileSync(gatePath, "utf8"));
          lastLines = lastGate.lines;
        }
        gateTries = 1;
        gatePassed = true;
      } else {
        // Build + verify.py gate (up to 2 attempts per round)
        for (let gTry = 1; gTry <= 2; gTry++) {
          const headNow = await gitOk(["rev-parse", "HEAD"], worktree);
          const skipInitialBuild = resumingThisSlice && round === 1 && gTry === 1 && headNow !== base;

          if (!skipInitialBuild) {
            const step = currentStep();
            const builder = resolveHarness(step.builder, "builder");
            const buildMem = await recallMemoryBlock(cortex, ledger, {
              jobId, role: "builder", project: projKey, sessionId,
              query: `${jobId} ${slice.id} ${slice.title} ${(slice.allow ?? []).slice(0, 6).join(" ")} ${rework?.content?.slice(0, 200) ?? ""}`,
            });
            const prompt = buildSliceBuilderPrompt(repo, jobId, slice.id, noSig, builder.id, rework, buildMem);
            const beforeBuildRepo = await repoStatusMap(repo);
            const br: HarnessResult = await withCargoTargetEnv(repo, () => builder.run({
              role: "builder",
              prompt,
              workdir: worktree,
              timeoutMs: cfg.timeoutSec * 1000,
            }));
            sliceCostUsd += br.costUsd;
            totalCostUsd += br.costUsd;
            if (!br.ok) recordQuotaIfLimited(ledger, jobId, builder, step.builder, br.summary);
            ledger.append(jobId, "harness.result", {
              role: "builder", slice: slice.id, harness: builder.id, model: br.model ?? builder.model,
              apiKeyMode: builder.apiKeyMode, arm: step.builder, family: builder.family, attempt: gateTries + 1, ok: br.ok,
              costUsd: br.costUsd, tokensIn: br.tokensIn, tokensOut: br.tokensOut, tokensCached: br.tokensCached, ms: br.ms, summary: redact(br.summary).slice(0, 600),
            });

            // Check builder did not modify unauthorized files in main repo checkout
            const badRepo = unauthorizedRepoChanges(beforeBuildRepo, await repoStatusMap(repo), (rel) => rel === buildRelPath);
            if (badRepo.length) {
              stopDecision = `builder modified unauthorized files in main repo checkout: ${badRepo.join(", ")}`;
              break;
            }

            if (!br.ok) {
              const summaryClean = redact(br.summary).slice(0, 200);
              const moved = escalateUp(`builder failed: ${summaryClean}`, true);
              if (gTry < 2 || (moved && providerFailovers <= 3)) {
                if (moved && providerFailovers <= 3) gTry--;
                else rework = { kind: "gate", path: "builder-error", content: summaryClean };
                continue;
              }
              stopDecision = `builder failed on slice ${slice.id}: ${summaryClean}`;
              break;
            }

            // Support file-edit-only harnesses (claude-code, acp, native) that cannot run `cargo fmt` or `git commit`:
            // auto-format Rust workspaces deterministically and auto-commit clean worktree edits unsigned.
            const wtStatus = (await git(["status", "--porcelain"], worktree)).stdout.trim();
            if (wtStatus) {
              if (existsSync(join(worktree, "Cargo.toml"))) {
                await sh(["cargo", "fmt", "--all"], { cwd: worktree, timeoutMs: 60_000 });
              }
              await gitOk(["add", "-A"], worktree);
              const msg = round === 1 && gTry === 1 ? `${slice.id}: ${slice.title}` : `${slice.id}: rework (${rework?.kind ?? "gate"})`;
              const cRes = await git(commitArgs(msg, noSig), worktree);
              if (cRes.code !== 0) {
                stopDecision = `failed to commit builder edits in ${worktree}: ${redact(tail(cRes.stderr || cRes.stdout, 200))}`;
                break;
              }
            }

            // Ensure build.md exists in repo for reviewer + audit trail (harnesses sandboxed to worktree cannot write outside it)
            if (!existsSync(buildPath) || round > 1 || gTry > 1) {
              const stat = (await git(["diff", "--stat", `${base}..HEAD`], worktree)).stdout.trim();
              if (!existsSync(buildPath)) {
                writeFileSync(
                  buildPath,
                  `# Build ${jobId} / ${slice.id}\n\n${redact(br.summary).slice(0, 1200) || slice.title}\n\n\`\`\`\n${stat}\n\`\`\`\n`,
                );
              } else if (rework) {
                const cur = readFileSync(buildPath, "utf8");
                if (!cur.includes(`## Rework (${round}.${gTry})`)) {
                  writeFileSync(buildPath, `${cur.trimEnd()}\n\n## Rework (${round}.${gTry})\n\n${redact(br.summary).slice(0, 800)}\n`);
                }
              }
            }
          }

          // Clear any stale gate.md before invoking verify.py so a crash/exit-2 can never reuse an old PASS
          if (existsSync(gatePath)) rmSync(gatePath, { force: true });
          gateTries++;
          const gr = await runGate(repo, jobId, slice.id, base, !!opts.noCi);
          const gateText = gr.code === 2
            ? `GATE: FAIL\n- verify.py error (exit 2): ${redact(gr.output).slice(0, 300)}\n`
            : existsSync(gatePath)
              ? readFileSync(gatePath, "utf8")
              : (gr.code === 0 ? "GATE: PASS\n" : `GATE: FAIL\n- ${redact(gr.output)}\n`);
          lastGate = parseGateReport(gateText);
          lastLines = lastGate.lines;
          ledger.append(jobId, "slice.gate", {
            jobId, slice: slice.id, try: gateTries, passed: lastGate.passed, lines: lastGate.lines,
            failures: lastGate.failures.map(redact),
          });

          if (lastGate.passed && gr.code === 0) {
            gatePassed = true;
            rework = undefined;
            break;
          }
          if (!firstGateFailure && lastGate.failures[0]) firstGateFailure = lastGate.failures[0];
          const failLine = lastGate.failures.join("; ").slice(0, 280);
          await rememberSafe(cortex, ledger, jobId, {
            scope: "session",
            role: "builder",
            sessionId,
            trust: "evidence",
            provenance: { run: jobId, by: "gate", evidence: [`${slice.id}:gate#${gateTries}`] },
            tags: ["gate-fail", slice.id],
            text: `Slice ${slice.id} gate #${gateTries} failed (${lastGate.lines} lines): ${failLine}`,
          });
          await rememberSafe(cortex, ledger, jobId, {
            scope: "shared-session",
            sessionId,
            trust: "evidence",
            provenance: { run: jobId, by: "gate", evidence: [`${slice.id}:gate#${gateTries}`] },
            tags: ["gate-fail", slice.id],
            text: `Slice ${slice.id} gate failure (${lastGate.lines} lines): ${failLine}`,
          });
          const noDiffFail = lastGate.lines === 0 && lastGate.failures.some((f) => /no changes since base/i.test(f));
          if (noDiffFail && providerFailovers < 3) {
            const moved = escalateUp(`verify.py failed: ${lastGate.failures.join("; ").slice(0, 160)}`, true);
            if (moved) {
              gTry--;
              continue;
            }
          }
          rework = { kind: "gate", path: `factory/jobs/${jobId}/slices/${slice.id}/gate.md`, content: lastGate.raw };
          if (gTry < 2) escalateUp(`verify.py failed: ${lastGate.failures.join("; ").slice(0, 160)}`);
        }

        if (!gatePassed) {
          if (!stopDecision) {
            stopDecision = `gate failed twice on slice ${slice.id}: ${(lastGate?.failures ?? []).join("; ").slice(0, 200)}`;
          }
          break;
        }
        await runBoard(repo, [jobId, "gate=PASS", "stage=review"]);
      }

      // Each reviewer starts without a report from an earlier attempt.
      reviewTries++;
      const step = currentStep();
      const diffText = (await git(["diff", `${base}..HEAD`], worktree)).stdout;
      const revCandidates = step.reviewerCandidates?.length ? step.reviewerCandidates : [step.reviewer];
      let usedReviewerArm = revCandidates[0]!;
      let rr: HarnessResult = { ok: false, summary: "no reviewer available", costUsd: 0, destination: "nowhere", ms: 0 };
      let unauthorizedRev = false;
      for (let ri = 0; ri < Math.min(3, revCandidates.length); ri++) {
        usedReviewerArm = revCandidates[ri]!;
        if (existsSync(reviewPath)) rmSync(reviewPath, { force: true });
        const reviewer = resolveHarness(usedReviewerArm, "reviewer");
        const beforeRevRepo = await repoStatusMap(repo);
        const revMem = await recallMemoryBlock(cortex, ledger, {
          jobId, role: "reviewer", project: projKey, sessionId,
          query: `${jobId} ${slice.id} ${slice.title} ${(slice.allow ?? []).slice(0, 6).join(" ")}`,
        });
        rr = await reviewer.run({
          role: "reviewer",
          prompt: buildSliceReviewerPrompt(repo, jobId, slice.id, base, diffText, revMem),
          workdir: repo,
          timeoutMs: cfg.timeoutSec * 1000,
          policy: scopedWritePolicy(repo, (rel) => rel === reviewRelPath),
        });
        sliceCostUsd += rr.costUsd;
        totalCostUsd += rr.costUsd;
        if (!rr.ok) recordQuotaIfLimited(ledger, jobId, reviewer, usedReviewerArm, rr.summary);
        ledger.append(jobId, "harness.result", {
          role: "reviewer", slice: slice.id, harness: reviewer.id, model: rr.model ?? reviewer.model,
          apiKeyMode: reviewer.apiKeyMode, arm: usedReviewerArm, family: reviewer.family, attempt: reviewTries, ok: rr.ok,
          costUsd: rr.costUsd, tokensIn: rr.tokensIn, tokensOut: rr.tokensOut, tokensCached: rr.tokensCached, ms: rr.ms,
          summary: redact(rr.summary).slice(0, 600),
        });

        const badRevRepo = unauthorizedRepoChanges(beforeRevRepo, await repoStatusMap(repo), (rel) => rel === reviewRelPath);
        if (badRevRepo.length) {
          stopDecision = `reviewer modified unauthorized files in repo: ${badRevRepo.join(", ")}`;
          unauthorizedRev = true;
          break;
        }
        if (rr.ok) break;
        if (ri + 1 < Math.min(3, revCandidates.length)) {
          ledger.append(jobId, "slice.escalated", {
            jobId, slice: slice.id, fromTier: step.tier, toTier: step.tier,
            builder: revCandidates[ri + 1]!, reason: `reviewer ${usedReviewerArm} failed: ${redact(rr.summary).slice(0, 120)}`,
          });
        }
      }
      if (unauthorizedRev) break;
      if (!rr.ok) {
        stopDecision = `reviewer failed on slice ${slice.id}: ${redact(rr.summary).slice(0, 200)}`;
        break;
      }

      const revText = existsSync(reviewPath) ? readFileSync(reviewPath, "utf8") : rr.summary;
      if (!existsSync(reviewPath) && revText.trim()) writeFileSync(reviewPath, revText);
      lastReview = parseReviewReport(revText);
      ledger.append(jobId, "slice.review", {
        jobId, slice: slice.id, round: reviewTries, reviewer: usedReviewerArm,
        verdict: lastReview.verdict, next: lastReview.next, risks: lastReview.risks.map(redact),
        costUsd: rr.costUsd, tokensIn: rr.tokensIn, tokensOut: rr.tokensOut, tokensCached: rr.tokensCached, ms: rr.ms,
      });

      if (lastReview.verdict === "PASS") {
        await rememberSafe(cortex, ledger, jobId, {
          scope: "shared-session",
          sessionId,
          trust: "evidence",
          provenance: { run: jobId, by: "reviewer", evidence: [reviewRelPath] },
          tags: ["slice-pass", slice.id],
          text: `Slice ${slice.id} (${slice.title}) passed review (${lastLines} lines)${lastReview.risks.length ? `; noted risks: ${lastReview.risks.join("; ").slice(0, 200)}` : ""}.`,
        });
        slicePassed = true;
        break;
      }

      if (lastReview.verdict === "CHANGES" && lastReview.next === "builder" && round < 2) {
        const revSnippet = redact(lastReview.raw).replace(/\s+/g, " ").slice(0, 320);
        await rememberSafe(cortex, ledger, jobId, {
          scope: "shared-session",
          sessionId,
          trust: "evidence",
          provenance: { run: jobId, by: "reviewer", evidence: [reviewRelPath] },
          tags: ["review-changes", slice.id],
          text: `Slice ${slice.id} reviewer requested changes: ${revSnippet}`,
        });
        await rememberSafe(cortex, ledger, jobId, {
          scope: "session",
          role: "reviewer",
          sessionId,
          trust: "evidence",
          provenance: { run: jobId, by: "reviewer", evidence: [reviewRelPath] },
          tags: ["review-changes", slice.id],
          text: `Requested changes on ${slice.id} round ${round}: ${revSnippet}`,
        });
        rework = { kind: "review", path: reviewRelPath, content: lastReview.raw };
        escalateUp(`reviewer requested changes on slice ${slice.id}`);
        await runBoard(repo, [jobId, "gate=pending", "stage=build"]);
        continue;
      }

      stopDecision = `reviewer verdict ${lastReview.verdict} (NEXT: ${lastReview.next}) on slice ${slice.id}`;
      break;
    }

    const usedBuilder = currentStep().builder;
    if (!slicePassed) {
      const safeDecision = redact(stopDecision);
      summaries.push({
        id: slice.id, title: slice.title, tier: currentStep().tier, model: shortModelTag(usedBuilder),
        lines: lastLines, gateTries, reviewTries, costUsd: sliceCostUsd, escalations, risks: lastReview?.risks ?? [], status: "needs-human",
      });
      await runBoard(repo, [jobId, "stage=needs-human", `decision=${safeDecision}`]);
      ledger.append(jobId, "job.needs_human", { jobId, slice: slice.id, decision: safeDecision });
      return { jobId, title, status: "needs-human", decision: safeDecision, slices: summaries, risks: allRisks, totalCostUsd };
    }

    // Learn: update board.py with REAL model name + record lesson when friction occurred (with SKILL.md gate fallback)
    const modelTag = shortModelTag(usedBuilder);
    await runBoard(repo, [jobId, "review=PASS", `done=${modelTag},${gateTries},${reviewTries},${lastLines}`]);
    if (gateTries > 1 || reviewTries > 1) {
      const lessonToRecord = lastReview?.lesson ?? (firstGateFailure ? `[builder] Prevent gate failure: ${firstGateFailure}` : undefined);
      if (lessonToRecord) {
        recordLesson(join(factoryDir, "lessons.md"), lessonToRecord, `job ${jobId} slice ${slice.id}`);
        // Persist verified lesson into long-term project + role Cortex memory (and Cognee)
        await rememberSafe(cortex, ledger, jobId, {
          scope: "project",
          project: projKey,
          trust: "evidence",
          provenance: { run: jobId, by: "slice-driver", evidence: [`${jobId}/${slice.id}`] },
          tags: ["lesson", slice.id],
          text: lessonToRecord,
        });
        const tagMatch = /^\[(builder|reviewer|planner)\]\s*(.+)$/i.exec(lessonToRecord);
        if (tagMatch) {
          await rememberSafe(cortex, ledger, jobId, {
            scope: "agent",
            role: tagMatch[1]!.toLowerCase(),
            trust: "evidence",
            provenance: { run: jobId, by: "slice-driver", evidence: [`${jobId}/${slice.id}`] },
            tags: ["lesson", slice.id],
            text: tagMatch[2]!.trim(),
          });
        }
      }
    }
    allRisks.push(...(lastReview?.risks ?? []).map((r) => `${slice.id}: ${r}`));
    summaries.push({
      id: slice.id, title: slice.title, tier: currentStep().tier, model: modelTag,
      lines: lastLines, gateTries, reviewTries, costUsd: sliceCostUsd, escalations, risks: lastReview?.risks ?? [], status: "passed",
    });
    ledger.append(jobId, "slice.done", {
      jobId, slice: slice.id, model: modelTag, tier: currentStep().tier,
      lines: lastLines, gateTries, reviewTries, escalations, costUsd: sliceCostUsd,
    });
  }

  if (opts.noMerge) {
    return { jobId, title, status: "completed_no_merge", slices: summaries, risks: allRisks, totalCostUsd };
  }

  // 5. Merge (L26 base-moved guard + Layer 3 zero-signature range check + unsigned merge + rollback safety)
  const wtDirty = (await git(["status", "--porcelain"], worktree)).stdout.trim();
  if (wtDirty) {
    const decision = `worktree ${worktree} is dirty before merge`;
    await runBoard(repo, [jobId, "stage=needs-human", `decision=${decision}`]);
    ledger.append(jobId, "job.needs_human", { jobId, decision: redact(decision) });
    return { jobId, title, status: "needs-human", decision, slices: summaries, risks: allRisks, totalCostUsd };
  }

  // L26: refuse blind merge if baseBranch moved ahead of the job branch's merge-base
  const baseHead = await gitOk(["rev-parse", baseBranch], repo);
  const mergeBase = await gitOk(["merge-base", baseBranch, branch], repo);
  if (mergeBase !== baseHead) {
    const decision = `${baseBranch} moved while job ${jobId} was in flight (L26): integrate ${baseBranch} into ${branch} and re-gate before merging`;
    await runBoard(repo, [jobId, "stage=needs-human", `decision=${decision}`]);
    ledger.append(jobId, "job.needs_human", { jobId, decision: redact(decision) });
    return { jobId, title, status: "needs-human", decision, slices: summaries, risks: allRisks, totalCostUsd };
  }

  if (noSig) {
    const rangeCheck = await verifyCommitRange(repo, `${baseBranch}..${branch}`);
    if (!rangeCheck.ok) {
      const decision = `commit signature policy violated in ${branch}: ${rangeCheck.violations.join("; ")}`;
      await runBoard(repo, [jobId, "stage=needs-human", `decision=${decision}`]);
      ledger.append(jobId, "commit.verified", { jobId, branch, ok: false, violations: rangeCheck.violations });
      return { jobId, title, status: "needs-human", decision, slices: summaries, risks: allRisks, totalCostUsd };
    }
  }

  const m = await git(mergeArgs(`Merge ${branch}: ${title}`, branch, noSig), repo);
  if (m.code !== 0) {
    await git(["merge", "--abort"], repo);
    const decision = `merge conflict on ${branch}: ${redact(tail(m.stdout + m.stderr, 200))}`;
    await runBoard(repo, [jobId, "stage=needs-human", `decision=${decision}`]);
    ledger.append(jobId, "job.needs_human", { jobId, decision });
    return { jobId, title, status: "needs-human", decision, slices: summaries, risks: allRisks, totalCostUsd };
  }
  const mergeCommit = await gitOk(["rev-parse", "HEAD"], repo);
  if (noSig) {
    const check = await verifyCommitClean(repo, mergeCommit);
    ledger.append(jobId, "commit.verified", { jobId, commit: mergeCommit, ok: check.ok, sigStatus: check.sigStatus, violations: check.violations });
    if (!check.ok) {
      await git(["reset", "--hard", "ORIG_HEAD"], repo);
      const decision = `merge commit violated signature policy (rolled back): ${check.violations.join("; ")}`;
      await runBoard(repo, [jobId, "stage=needs-human", `decision=${decision}`]);
      return { jobId, title, status: "needs-human", decision, slices: summaries, risks: allRisks, totalCostUsd };
    }
  }

  // Promote merged job summary into persistent project memory (indexed into Cognee when configured)
  await rememberSafe(cortex, ledger, jobId, {
    scope: "project",
    project: projKey,
    trust: "evidence",
    provenance: { run: jobId, by: "slice-driver", evidence: [mergeCommit.slice(0, 12)] },
    tags: ["merged", jobId],
    text: `Job ${jobId} (${title}) merged at ${mergeCommit.slice(0, 10)} across ${summaries.length} slice(s): ${summaries.map((s) => `${s.id} (${s.model})`).join(", ")}.`,
  });

  // Clean up worktree + branch (verify exit codes), update board.json + backlog.md, record unsigned metadata commit
  const wtRm = await git(["worktree", "remove", worktree], repo);
  const brRm = await git(["branch", "-d", branch], repo);
  if (wtRm.code !== 0 || brRm.code !== 0) {
    ledger.append(jobId, "worktree.cleanup_warn", {
      jobId,
      worktreeCode: wtRm.code,
      branchCode: brRm.code,
      detail: redact(tail(`${wtRm.stderr}\n${brRm.stderr}`, 240)),
    });
  }
  await runBoard(repo, [jobId, "stage=merged"]);
  tickBacklogJob(backlogPath, jobId, { rawLine: pickedBacklog?.rawLine, title });

  const metaPaths = [
    join("factory", "jobs", jobId),
    join("factory", "board.json"),
    join("factory", "backlog.md"),
    join("factory", "lessons.md"),
  ].filter((p) => existsSync(join(repo, p)));
  if (metaPaths.length) {
    await gitOk(["add", "--", ...metaPaths], repo);
    if ((await git(["diff", "--cached", "--quiet"], repo)).code !== 0) {
      await gitOk(commitArgs(`Record factory job ${jobId}`, noSig), repo);
    }
  }

  ledger.append(jobId, "job.merged", { jobId, mergeCommit, slices: summaries.length, totalCostUsd });
  return { jobId, title, status: "merged", mergeCommit, slices: summaries, risks: allRisks, totalCostUsd };
}

/** Run up to `maxJobs` (default 1) jobs in sequence from a `factory/` repository, stopping cleanly on `needs-human`. */
export async function driveFactory(
  ledger: Ledger,
  cfg: Config,
  opts: DriveOptions,
): Promise<DriveJobResult[]> {
  const maxJobs = Math.max(1, opts.maxJobs ?? 1);
  const results: DriveJobResult[] = [];
  for (let i = 0; i < maxJobs; i++) {
    const res = await driveFactoryJob(ledger, cfg, i === 0 ? opts : { ...opts, jobId: undefined });
    if (!res) break;
    results.push(res);
    if (res.status === "needs-human" || res.status === "dry-run" || res.status === "completed_no_merge") break;
  }
  return results;
}
