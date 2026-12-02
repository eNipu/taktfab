// Zero-signature commit policy (3-layer Poka-yoke):
//   Layer 1 — Standing rule in AGENTS.md and agent prompts
//   Layer 2 — Deterministic `.githooks/commit-msg` hook + `git -c commit.gpgsign=false --no-gpg-sign`
//   Layer 3 — Post-commit verification gate (`verifyCommitClean`) checking `%G? == N` and zero AI trailers
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git, gitOk } from "./proc";

export const NO_SIGNATURE_MARKER = "<!-- taktfab:no-commit-signature -->";

export const NO_SIGNATURE_RULE = `${NO_SIGNATURE_MARKER}
## Commit Policy (Enforced)
- Every commit MUST be unsigned: use \`git -c commit.gpgsign=false commit --no-gpg-sign\`.
- NEVER include \`Co-Authored-By:\`, \`Signed-off-by:\`, \`Generated-by:\`, \`Assisted-by:\`, or any AI/model/tool attribution lines in commit messages.`;

/** Trailer lines that must never appear in a no-signature commit message. */
const BANNED_TRAILER_LINE = /^\s*(co-authored-by|signed-off-by|generated-by|generated-with|assisted-by|assisted-with|authored-by|made-with|powered-by|claude-session)\s*:/i;

/** Footers/lines advertising AI/model generation (e.g. "🤖 Generated with Claude Code"). */
const AI_ATTRIBUTION_LINE = /^\s*(?:🤖\s*)?(?:generated|created|authored|written|assisted|built|made|powered)\s+(?:with|by)\s+.*(?:claude|anthropic|openai|codex|chatgpt|gpt|opus|sonnet|haiku|gemini|copilot|cursoragent|cursor|antigravity|opencode|deepseek|qwen|llama|mistral|aider|cline|windsurf|devin|factory-droid|\[bot\]|llm|\bai\b)/i;

/** Any mention of model/vendor emails in trailers or author/committer identities. */
const MODEL_EMAIL_LINE = /noreply@(?:anthropic|openai|github|google)\.com|users\.noreply\.github\.com.*(?:claude|codex|copilot|bot)|(?:claude|codex|gemini|copilot|anthropic-bot)@/i;

/** Patterns matching AI agents/bots in git author or committer name/email. */
const AI_IDENT_RE = /claude|anthropic|\[bot\]|factory-droid|codex|openai|chatgpt|copilot|cursoragent|gemini|aider|opencode|antigravity/i;

/** Strip all forbidden signature/attribution trailers from a commit message. */
export function sanitizeCommitMessage(message: string): string {
  const kept = message
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !BANNED_TRAILER_LINE.test(line) && !AI_ATTRIBUTION_LINE.test(line) && !MODEL_EMAIL_LINE.test(line));
  while (kept.length && !kept.at(-1)!.trim()) kept.pop();
  while (kept.length && !kept[0]!.trim()) kept.shift();
  return kept.join("\n");
}

/** Detect any signature/model-attribution violations in a commit message body. */
export function findCommitMessageViolations(message: string): string[] {
  const out: string[] = [];
  for (const raw of message.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (BANNED_TRAILER_LINE.test(line)) out.push(`banned trailer: ${line.slice(0, 120)}`);
    else if (AI_ATTRIBUTION_LINE.test(line)) out.push(`AI attribution line: ${line.slice(0, 120)}`);
    else if (MODEL_EMAIL_LINE.test(line)) out.push(`model email attribution: ${line.slice(0, 120)}`);
  }
  return out;
}

/** Build git commit arguments enforcing unsigned + sanitized messages when `noSignature` is true. */
export function commitArgs(message: string, noSignature: boolean): string[] {
  if (!noSignature) return ["commit", "-m", message];
  const clean = sanitizeCommitMessage(message);
  if (!clean) throw new Error("commit message is empty after stripping forbidden signature/attribution lines");
  return ["-c", "commit.gpgsign=false", "commit", "--no-gpg-sign", "-m", clean];
}

/** Build git merge arguments enforcing unsigned + sanitized merge commits when `noSignature` is true. */
export function mergeArgs(message: string, branch: string, noSignature: boolean): string[] {
  if (!noSignature) return ["merge", "--no-ff", "-m", message, branch];
  const clean = sanitizeCommitMessage(message);
  if (!clean) throw new Error("merge commit message is empty after stripping forbidden signature/attribution lines");
  return ["-c", "commit.gpgsign=false", "merge", "--no-ff", "--no-gpg-sign", "-m", clean, branch];
}

export interface CommitCheckResult {
  ok: boolean;
  rev: string;
  sigStatus: string;
  subject: string;
  violations: string[];
}

/** Layer 3 verification gate: verify a commit is unsigned (`%G? == N`), has human author/committer identity, and is free of AI/model trailers. */
export async function verifyCommitClean(repo: string, rev = "HEAD"): Promise<CommitCheckResult> {
  const r = await git(["log", "-1", "--format=%H%n%G?%n%an <%ae>%n%cn <%ce>%n%B", rev], repo);
  if (r.code !== 0) {
    return { ok: false, rev, sigStatus: "?", subject: "", violations: [`git log failed for ${rev}: ${r.stderr.trim()}`] };
  }
  const lines = r.stdout.replace(/\r\n/g, "\n").split("\n");
  const hash = lines[0]?.trim() ?? rev;
  const sigStatus = lines[1]?.trim() ?? "?";
  const authorIdent = lines[2]?.trim() ?? "";
  const committerIdent = lines[3]?.trim() ?? "";
  const body = lines.slice(4).join("\n").trim();
  const subject = body.split("\n")[0] ?? "";
  const violations: string[] = [];
  if (sigStatus !== "N") violations.push(`commit ${hash.slice(0, 10)} is signed (git %G?=${sigStatus}; expected N = unsigned)`);
  if (AI_IDENT_RE.test(authorIdent)) violations.push(`AI/bot author identity: ${authorIdent}`);
  if (AI_IDENT_RE.test(committerIdent)) violations.push(`AI/bot committer identity: ${committerIdent}`);
  violations.push(...findCommitMessageViolations(body));
  return { ok: violations.length === 0, rev: hash, sigStatus, subject, violations };
}

/** Verify EVERY commit in a git revision range (e.g. `main..taktfab/r-1`) is unsigned and free of AI trailers. */
export async function verifyCommitRange(repo: string, range: string): Promise<{ ok: boolean; checked: number; violations: string[] }> {
  const list = await git(["rev-list", range], repo);
  if (list.code !== 0) return { ok: false, checked: 0, violations: [`git rev-list failed for ${range}: ${list.stderr.trim()}`] };
  const revs = list.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  const violations: string[] = [];
  for (const rev of revs) {
    const c = await verifyCommitClean(repo, rev);
    if (!c.ok) violations.push(...c.violations.map((v) => `${rev.slice(0, 10)}: ${v}`));
  }
  return { ok: violations.length === 0, checked: revs.length, violations };
}

export const HOOK_MARKER = "# Installed by Taktfab (commit-policy)";

/** Portable POSIX `.githooks/commit-msg` hook (BSD awk + GNU awk + mawk + BusyBox compatible).
 *  Blocks AI/bot author or committer identities AND strips AI/model trailers & attribution footers. */
export const COMMIT_MSG_HOOK_SCRIPT = `#!/bin/sh
${HOOK_MARKER}: block AI/bot git identities and strip AI/model trailers and attribution footers.
set -eu
MSG_FILE="$1"
AGENTS='claude|anthropic|\\[bot\\]|factory-droid|codex|openai|chatgpt|copilot|cursoragent|gemini|aider|opencode|antigravity'

if { git var GIT_AUTHOR_IDENT; git var GIT_COMMITTER_IDENT; } | grep -qiE "$AGENTS"; then
  echo "commit refused: no AI agent or tool may author or sign a commit" >&2
  exit 1
fi

TMP1="\${MSG_FILE}.taktfab.1"
TMP2="\${MSG_FILE}.taktfab.2"
trap 'rm -f "$TMP1" "$TMP2"' EXIT

awk '
{
  low = tolower($0)
  sub(/^[ \\t\\r]*/, "", low)
  if (low ~ /^(co-authored-by|signed-off-by|generated-by|generated-with|assisted-by|assisted-with|authored-by|made-with|powered-by|claude-session)[ \\t\\r]*:/) next
  if (low ~ /noreply@(anthropic|openai|github|google)\\.com/ || low ~ /(claude|codex|gemini|copilot|anthropic-bot)@/) next
  sub(/^🤖[ \\t\\r]*/, "", low)
  if (low ~ /^(generated|created|authored|written|assisted|built|made|powered)[ \\t\\r]+(with|by)[ \\t\\r]+/ && low ~ /(claude|anthropic|openai|codex|chatgpt|gpt|opus|sonnet|haiku|gemini|copilot|cursoragent|cursor|antigravity|opencode|deepseek|qwen|llama|mistral|aider|cline|windsurf|devin|factory-droid|\\[bot\\]|llm|[^a-z]ai([^a-z]|$))/) next
  print $0
}
' "$MSG_FILE" > "$TMP1"

# Trim leading and trailing blank lines cleanly before atomic mv
awk '
{ lines[NR] = $0 }
END {
  s = 1; while (s <= NR && lines[s] ~ /^[ \\t\\r]*$/) s++
  e = NR; while (e >= s && lines[e] ~ /^[ \\t\\r]*$/) e--
  for (i = s; i <= e; i++) print lines[i]
}
' "$TMP1" > "$TMP2"

if [ ! -s "$TMP2" ]; then
  echo "taktfab commit-msg hook: commit message is empty after stripping forbidden signature lines" >&2
  exit 1
fi
mv "$TMP2" "$MSG_FILE"
`;

/** Auto-detect a reasonable default test command and test folder for any target repository. */
export function detectRepoTestSetup(repo: string): { testCmd: string; testDir: string } {
  const has = (p: string) => existsSync(join(repo, p));
  const testDir = has("tests") ? "tests" : has("test") ? "test" : has("__tests__") ? "__tests__" : "tests";
  if (has("bun.lock") || has("bun.lockb")) return { testCmd: `bun test ${testDir}`, testDir };
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
      if (pkg?.scripts?.test) return { testCmd: "npm test", testDir };
    } catch { /* fallback below */ }
    return { testCmd: `npm test`, testDir };
  }
  if (has("pyproject.toml") || has("pytest.ini") || has("requirements.txt")) return { testCmd: `pytest ${testDir}`, testDir };
  if (has("Cargo.toml")) return { testCmd: "cargo test", testDir };
  if (has("go.mod")) return { testCmd: "go test ./...", testDir };
  return { testCmd: `bun test ${testDir}`, testDir };
}

export interface InstallGuardResult {
  repo: string;
  hooksPath: string;
  hookFile: string;
  agentsFile?: string;
  agentsUpdated: boolean;
  backlogFile?: string;
  detectedTest: { testCmd: string; testDir: string };
}

/**
 * Install the 3-layer zero-signature commit policy (and optional autopilot backlog scaffold)
 * into ANY git repository (e.g. `../AegisTara`). Idempotent and non-destructive.
 */
export async function installRepoGuard(
  repoPath: string,
  opts: { updateAgentsMd?: boolean; createBacklog?: boolean; force?: boolean } = {},
): Promise<InstallGuardResult> {
  const top = await git(["rev-parse", "--show-toplevel"], resolve(repoPath));
  if (top.code !== 0) throw new Error(`${repoPath} is not a git repository`);
  const repo = top.stdout.trim();

  // Layer 2: refuse to silently clobber an existing non-Taktfab hooksPath or commit-msg hook unless opts.force
  const curHooks = (await git(["config", "--local", "--get", "core.hooksPath"], repo)).stdout.trim();
  if (curHooks && curHooks !== ".githooks" && !opts.force) {
    throw new Error(`refusing to overwrite existing local core.hooksPath="${curHooks}" in ${repo} (pass --force to replace it)`);
  }
  const hooksDir = join(repo, ".githooks");
  const hookFile = join(hooksDir, "commit-msg");
  if (existsSync(hookFile) && !readFileSync(hookFile, "utf8").includes(HOOK_MARKER) && !opts.force) {
    throw new Error(`refusing to overwrite existing custom hook ${hookFile} (pass --force to replace it)`);
  }
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(hookFile, COMMIT_MSG_HOOK_SCRIPT, { mode: 0o755 });
  chmodSync(hookFile, 0o755);
  await gitOk(["config", "--local", "core.hooksPath", ".githooks"], repo);
  await gitOk(["config", "--local", "commit.gpgsign", "false"], repo);

  // Layer 1: idempotently record standing rule in AGENTS.md
  let agentsUpdated = false;
  const agentsFile = join(repo, "AGENTS.md");
  if (opts.updateAgentsMd !== false) {
    const existing = existsSync(agentsFile) ? readFileSync(agentsFile, "utf8") : "";
    if (!existing.includes(NO_SIGNATURE_MARKER)) {
      const next = existing.trim() ? `${existing.trimEnd()}\n\n${NO_SIGNATURE_RULE}\n` : `# Agent Rules\n\n${NO_SIGNATURE_RULE}\n`;
      writeFileSync(agentsFile, next);
      agentsUpdated = true;
    }
  }

  // Ensure `.taktfab/` is gitignored so Taktfab state/requests never trigger false PY018 bay-escape warnings
  const giFile = join(repo, ".gitignore");
  const gi = existsSync(giFile) ? readFileSync(giFile, "utf8") : "";
  if (!/^\.taktfab\/?$/m.test(gi)) {
    writeFileSync(giFile, gi ? `${gi.trimEnd()}\n.taktfab/\n` : `.taktfab/\n`);
  }

  // Optional backlog scaffold for `tfab autopilot --repo <repo>`
  const detectedTest = detectRepoTestSetup(repo);
  let backlogFile: string | undefined;
  if (opts.createBacklog !== false) {
    const tfDir = join(repo, ".taktfab");
    mkdirSync(tfDir, { recursive: true });
    backlogFile = join(tfDir, "autopilot.json");
    if (!existsSync(backlogFile)) {
      const template = {
        version: 1,
        defaults: {
          testCmd: detectedTest.testCmd,
          testDir: detectedTest.testDir,
          noSignature: true,
        },
        tasks: [
          {
            id: "T1",
            goal: "Replace this example task with your first real goal",
            scope: [],
            status: "skipped",
            dependsOn: [],
          },
        ],
      };
      writeFileSync(backlogFile, JSON.stringify(template, null, 2) + "\n");
    }
  }

  return { repo, hooksPath: ".githooks", hookFile, agentsFile, agentsUpdated, backlogFile, detectedTest };
}
