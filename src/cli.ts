#!/usr/bin/env bun
import { readProviderUsage } from "./provider-usage";
// tfab — the Taktfab command line.
// Never route local loopback services (Cognee, Mem0, Cockpit, Ollama) through an outer HTTP proxy.
for (const k of ["NO_PROXY", "no_proxy"]) {
  const cur = process.env[k] ?? "";
  if (!cur.includes("127.0.0.1")) process.env[k] = cur ? `${cur},127.0.0.1,localhost` : "127.0.0.1,localhost";
}
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { driverAvailable } from "./bay";
import type { ArmBench } from "./bench";
import { type Config, DRIVERS, type Driver, loadConfig } from "./config";
import { fitnessRows, observeOutcomes, summarize } from "./fitness";
import { Foreman, type RunState } from "./foreman";
import { GrowthLine } from "./growth";
import { makeHarness } from "./harness";
import { ACP_AGENTS } from "./acp";
import { Notifier } from "./notify";
import { postizSend } from "./postiz";
import { twentyCrm } from "./twenty";
import { Ledger } from "./ledger";
import { lintConfig } from "./lint";
import { sh } from "./proc";
import { Commentator, findLocalModel, statusLine } from "./commentator";
import { type Memory, projectKey, type Scope } from "./memory";
import { dataFlow } from "./flow";
import { admit } from "./mcp-gateway";
import { openQueue } from "./queue";
import { quotaStatus } from "./quota";
import { makeScanner, SCANNERS } from "./security";
import { serve } from "./server";

const HELP = `tfab — your AI team, on takt (M4)

Usage:
  tfab init                         write factory.yaml and .taktfab/ here
  tfab doctor                       check sandboxes, harnesses and local models
  tfab lint                         Poka-yoke lint of factory.yaml
  tfab task "<goal>" --test "<cmd>" --tests <dir> [--repo .] [--scope a,b]
            [--tester codex] [--builder claude-code] [--env dev|staging|prod] [--enqueue]
                                    plan → seal tests → build → verify → gate → merge
                                    --enqueue: publish the run to the queue for a worker (swarm mode)
  tfab worker [--subject taktfab.runs]
                                    swarm mode: pull runs from the queue (queue.driver: nats://…) and run them
  tfab status [run]                 runs and open gates
  tfab approve <gate> | reject <gate> [reason]
  tfab andon [run] | resume [run]   stop / resume one run or the whole line
  tfab ledger [--run r] [--verify] [--jsonl]   the hash-chained event ledger (--jsonl exports it)
  tfab fitness [--observe] [--json] which agent wins which kind of task;
                                    --observe first checks git for reverts and human edits
  tfab quota [--live] [--json]        subscription windows: used, learned limit, resets
  tfab flow [--days 30] [--json]    where your data went: sources → agents → destinations
  tfab mcp scan                     admission scan of mcp.servers: tool poisoning, pins
  tfab mcp serve                    MCP server on stdio — Superplane (or any MCP client) drives
                                    tasks, gates (incl. G4 approve/reject), growth, audit (M3)
  tfab memory [list|search <q>]     what the factory remembers
  tfab memory add "<text>" [--scope project|agent|org] [--role builder] [--repo .]
  tfab memory pending | accept <id> | reject <id>     memory PRs
  tfab memory forget <id> [reason]
  tfab memory reindex               rebuild the memory index (Mem0) from the git repo
  tfab up [--host 127.0.0.1] [--port 7070]
                                    live cockpit (Gemba floor at /)
  tfab bench [--last N] [--against arm] [--json]
                                    replay bench: the last N merged runs as eval cases;
                                    --against replays them with a challenger and promotes it if it wins
  tfab replay <run>                 Flight Recorder: the same task as a fresh run
  tfab fork <run> [--from step]     fork a run at a step (default seal) and continue, e.g. another agent
  tfab takeover <run>               stop the line on a run and keep its bay for yourself
  tfab kaizen [--apply] [--days 30] [--json]
                                    the night shift: dedupe, decay and contradict memories,
                                    distil recurring patterns into skill PRs (--apply writes them)
  tfab patch [--from run] [--repo .] [--test cmd --tests dir] [--dry]
                                    Patch Pilot: critical CVEs from the latest scans become runs that
                                    act at G2 and notify (patchpilot.acted), undo with git revert
  tfab graph [--repo .] [--no-traces]
                                    build the Cognee project graph (repo docs + run traces)
  tfab growth [list] [--json]       Growth Line (M3): launch-kit drafts + the outbound queue
  tfab growth publish <run> [--channel social]
                                    request to publish a draft's post — opens a G4 gate;
                                    nothing sends until a human approves it
  tfab landing [--repo .] [--base URL] [--json]
                                    9.3: generate the static landing page (SEO meta, JSON-LD,
                                    sitemap) from docs + launch kits; A/B headline via PostHog
  tfab router serve [--port 7171]   the token router as an OpenAI-compatible proxy on loopback
  tfab ops targets                  deploy targets and whether their adapter is available
  tfab ops run <runbook> [--target prod]
                                    run a named runbook (the only prod writes, W8 8.3);
                                    on prod it waits at G3, on staging it runs at once
  tfab ops deploy <staging|prod> [--revision sha]
                                    deploy a revision with the canary + SLO watch (G3 on prod)
  tfab ops metrics [--days 30] [--json]
                                    DORA from the ledger: deploys/wk, lead time p50, CFR, MTTR
  tfab incident [--since 24] [--json] [--act]
                                    read-only triage of recent failures; --act opens a G3-gated
                                    ops run with the proposed runbook
  tfab audit export [--out dir] [--json]
                                    hash-chained event bundle + manifest (signed when audit.signing_key
                                    is set); chains to the previous export via prev_head
  tfab audit verify <dir> [--json]  recompute the chain + manifest signature
  tfab lint [--pack soc2,iso27001,hipaa]
                                    Poka-yoke lint of factory.yaml + compliance policy packs
                                    (policy_packs in factory.yaml are always linted)
  tfab dispatch "<goal>" [--repo .] [--scope a,b] [--test cmd] [--tests dir] [--env dev|staging|prod] [--tier 0|1|2] [--json]
                                    Central complexity dispatcher: score 0..100, choose cheap/mid/frontier
                                    model tier and upward escalation cascade
  tfab commit-check [--repo .] [--rev HEAD|base..head] [--json]
                                    verify commit(s) are unsigned (%G?=N) and free of AI/model trailers
  tfab autopilot install [--repo ../OtherRepo] [--no-agents] [--no-backlog] [--force] [--json]
                                    install the 3-layer zero-signature commit guard (.githooks/commit-msg,
                                    AGENTS.md rule, .taktfab/autopilot.json) into any repository
  tfab autopilot [--repo ../OtherRepo] [--backlog file] [--max N] [--dry] [--allow-signature] [--json]
                                    run the autonomous complexity-routed loop over a repo's backlog
  tfab next [--repo .] [--backlog file] [--dry] [--allow-signature] [--json]
                                    run ONLY the next ready task from the backlog (shorthand for autopilot --max 1)
  tfab backlog [list | add "<goal>" [--id T1] [--scope a,b] [--depends T0] [--tier 0|1|2] | import <BACKLOG.md>]
                                    view, add, or import Markdown tasks into .taktfab/autopilot.json
  tfab drive [--repo ../AegisTARA] [--job <id>] [--max-jobs 1] [--dry] [--no-merge] [--no-ci] [--json]
                                    drive a repo's native factory/ (backlog.md, board.json, plan.json,
                                    verify.py, board.py) across Claude/Codex/Gemini/local with upward cascade
  tfab trace-export --run ID        send harness timing, model and token metadata to Langfuse
  tfab brain [--json]               inspect the Factory Brain's learned model Elo, quantitative scores,
                                    win rates by category, failure modes, and head-to-head duel history
  tfab duel --arms A,B --goal "<g>" --test "<cmd>" [--repo .] [--judge C] [--max-lines 200] [--json]
                                    run two models head-to-head in isolated clones with deterministic scoring
                                    and a blind 3rd-family AI quantitative judge; persists into the Brain
  tfab eval --arms A,B [--judge C] [--json]
                                    run the deterministic synthetic calibration suite head-to-head across
                                    models to train the Factory Brain before production routing

Global flags: --config <factory.yaml> --driver local|docker|apple-container|smolvm|kata`;

function parse(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1];
      if (v !== undefined && !v.startsWith("--")) { flags[k] = v; i++; } else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

const C = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  sig: (s: string) => `\x1b[38;5;166m${s}\x1b[0m`,
};

async function open(flags: Record<string, string | true>, withCommentator = false) {
  const cfg = loadConfig(typeof flags.config === "string" ? flags.config : "factory.yaml");
  if (typeof flags.driver === "string") cfg.driver = flags.driver as Driver;
  const sqliteMatch = /^sqlite:\/\/(.+)$/i.exec(cfg.storeUrl);
  const sqliteTarget = sqliteMatch?.[1];
  const store = sqliteTarget && sqliteTarget.trim() && sqliteTarget !== ":memory:"
    ? (cfg.storeUrl.startsWith("sqlite://") ? cfg.ledgerPath : resolve(cfg.baseDir, sqliteTarget))
    : cfg.storeUrl;
  const ledger = await Ledger.open(store);
  const commentator = new Commentator(withCommentator ? (await findLocalModel(cfg)).model : undefined);
  const foreman = new Foreman(ledger, cfg, { commentator });
  const growth = cfg.growth.enabled
    ? new GrowthLine(ledger, cfg, { send: cfg.growth.postizUrl ? postizSend(cfg) : undefined, crm: cfg.growth.twentyUrl ? twentyCrm(cfg) : undefined })
    : null;
  const notify = cfg.notify.ntfy ? new Notifier(ledger, cfg) : null;
  return { cfg, ledger, commentator, foreman, growth, notify };
}

const memLine = (m: Memory) => `${C.bold(m.id)} ${C.dim(`${m.scope}${m.role ? `:${m.role}` : ""}${m.project ? `:${m.project}` : ""} · ${m.trust} · ${m.provenance.by}${m.provenance.run ? ` · ${m.provenance.run}` : ""}`)}\n  ${m.text.replace(/\s+/g, " ")}`;

function printRun(r: RunState) {
  const color = r.status === "done" ? C.bold : r.status === "running" ? (s: string) => s : C.sig;
  console.log(`${C.bold(r.id)}  ${color(r.status)}${r.current ? C.dim(` · ${r.current}`) : ""}  ${r.spec.goal}`);
  console.log(C.dim(`  cost $${r.costUsd.toFixed(2)} / $${r.budgetUsd.toFixed(2)} · steps done: ${Object.keys(r.done).join(", ") || "none"}`));
  for (const w of r.warnings) console.log(C.sig(`  ! ${w}`));
  if (r.error) console.log(C.sig(`  ✗ ${r.error}`));
  for (const g of r.gates.filter((x) => x.status === "open")) {
    console.log(C.sig(`  ⏸ ${g.kind} ${g.id}: ${g.title}`));
    if (g.reasons?.length) console.log(C.dim(`    ${g.reasons.join(" · ")}`));
    console.log(C.dim(`    tfab approve ${g.id}   |   tfab reject ${g.id} "reason"`));
  }
}

function printBench(table: ArmBench[]) {
  if (!table.length) return console.log(C.dim("no bench results yet — tfab bench --against <arm> to replay the cases"));
  console.log(C.bold(`${"arm".padEnd(32)} ${"n".padStart(3)} ${"pass".padStart(6)} ${"$ mean".padStart(8)} ${"s mean".padStart(7)}`));
  for (const a of table) {
    console.log(`${a.arm.padEnd(32)} ${String(a.n).padStart(3)} ${(a.passRate * 100).toFixed(0) + "%".padStart(6)} ${("$" + a.meanCostUsd.toFixed(2)).padStart(8)} ${(Math.round(a.meanMs / 1000) + "s").padStart(7)}${a === table[0] ? C.bold("  ★ champion") : ""}`);
  }
}

function narrate(ledger: Ledger, run: () => string | undefined) {
  return ledger.subscribe((e) => {
    if (e.run !== run() && e.run !== "*") return;
    const d = e.data;
    const line: Record<string, string> = {
      "step.started": `→ ${d.step}`,
      "route.chosen": `  router: ${d.role} → ${d.arm} ${C.dim(`(${d.reason})`)}`,
      "seal.created": `  sealed ${d.files?.length} test file(s) · ${String(d.seal).slice(0, 10)}…`,
      "harness.result": `  ${d.role} (${d.harness}) attempt ${d.attempt}: ${d.ok ? "ok" : "error"} · $${Number(d.costUsd ?? 0).toFixed(2)} · ${Math.round(d.ms / 1000)}s`,
      "verify.result": `  verify attempt ${d.attempt}: ${d.passed ? "PASS" : "fail"} (${d.ms} ms)`,
      "scan.result": d.skipped ? C.dim(`  ${d.scanner}: ${d.skipped}`) : d.error ? C.sig(`  ${d.scanner}: ${d.error}`) : `  ${d.scanner}: ${d.findings?.length ?? 0} finding(s)${d.note ? C.dim(` · ${d.note}`) : ""}`,
      "seal.broken": C.sig(`  ✗ seal broken: ${d.files?.join(", ")}`),
      "gate.opened": C.sig(`  ⏸ ${d.kind} gate: ${d.title}`),
      "gate.approved": `  ✓ gate approved by ${d.by}`,
      "poka.warning": C.sig(`  ! ${d.id}: ${d.message}`),
      "poka.violation": C.sig(`  ✗ ${d.id}: ${d.harness} wrote outside its bay: ${(d.files ?? []).join(", ")}`),
      "run.failed": C.sig(`✗ failed at ${d.step}: ${d.error}`),
      "run.done": C.bold(`✓ done`),
      "quota.limited": C.sig(`  ⏸ ${d.pool} usage limit${d.resetsAt ? `, resets ${new Date(d.resetsAt).toLocaleTimeString()}` : ""}`),
      "bench.result": `  bench ${d.case} → ${d.arm}: ${d.passed ? "PASS" : "fail"} · $${Number(d.costUsd ?? 0).toFixed(2)}`,
      "bench.promoted": C.sig(`  ★ ${d.arm} promoted on the replay bench (pass ${Math.round(d.passRate * 100)}%)`),
      "patchpilot.acted": C.sig(`  ⚠ patch pilot acted: ${d.vuln} in ${d.package} (risk ${d.risk}) — undo: ${d.undo}`),
      "run.replayed": `  replayed from ${d.from}`,
      "run.forked": `  forked from ${d.from} (copied: ${(d.copied ?? []).join(", ")})`,
      "run.taken_over": C.sig(`  taken over by ${d.by} — the bay is kept for you`),
      "feature.shipped": `  ★ shipped: ${d.goal} (${String(d.commit ?? "").slice(0, 10)})`,
      "growth.drafted": C.bold(`  ★ launch kit drafted (changelog + docs + post) — tfab growth`),
      "outbound.requested": C.sig(`  ⏸ outbound to ${d.channel}: ${d.title} — waiting at G4`),
      "outbound.sent": `  ✓ published to ${d.channel} (approved by ${d.by})`,
      "outbound.rejected": C.sig(`  ✗ outbound rejected: ${d.reason ?? ""}`),
      "outbound.failed": C.sig(`  ✗ outbound to ${d.channel} failed: ${d.error}`),
      "outbound.ratelimited": C.sig(`  ⏸ rate limit: ${d.lastHour}/${d.perHour} this hour, ${d.lastDay}/${d.perDay} today — ${d.title ?? d.channel} not queued`),
      "outbound.offbrand": C.sig(`  ✗ off-brand refused (never queued): ${(d.violations ?? []).join("; ")}`),
      "crm.linked": `  CRM task created for feedback from ${d.feedback?.user ?? "a user"}${d.feedback?.issue ? ` (${d.feedback.issue})` : ""}`,
      "crm.skipped": C.dim(`  feedback not linked to CRM: ${d.reason}`),
      "crm.failed": C.sig(`  ✗ CRM link failed: ${d.error}`),
      "growth.followup": C.sig(`  ✉ follow-up drafted for ${d.to} (${d.issue}) — waiting at G4`),
      "growth.eval": `${d.pass ? "✓" : C.sig("✗")} brand-voice eval ${d.target}: score ${Number(d.score).toFixed(2)}${d.notes?.length ? C.dim(` (${d.notes.join("; ")})`) : ""} — shown at the gate`,
      "notify.sent": C.dim(`  📱 pushed gate ${d.gate} to ${d.channel}`),
      "notify.failed": C.sig(`  ✗ push failed: ${d.error ?? d.status}`),
      "ops.deploy_started": `  ⇢ deploy to ${d.env} via ${d.adapter} · ${String(d.revision ?? "").slice(0, 10)}`,
      "ops.deployed": C.bold(`  ✓ deployed to ${d.env} (${(d.stages ?? []).join("→")}%) · ${Math.round((d.ms ?? 0) / 1000)}s`),
      "ops.rollback": C.sig(`  ⚠ auto-rollback on ${d.env}: ${d.detail}`),
      "ops.deploy_failed": C.sig(`  ✗ deploy to ${d.env} failed: ${d.detail}`),
      "ops.runbook": `  ⚙ runbook "${d.action}" on ${d.target}: exit ${d.code}`,
      "run.tainted": C.dim(`  labels: ${(d.labels ?? []).join(", ") || "none"}${(d.rules ?? []).length ? " · " + d.rules.join("; ") : ""}`),
      "memory.recalled": C.dim(`  memory: ${d.ids?.length} for the ${d.role} (${d.tokens} tokens)`),
      "memory.written": d.duplicateOf ? C.dim(`  memory: already known (${d.duplicateOf})`) : `  memory: ${d.pending ? `memory PR ${d.id} (${d.why}) · tfab memory accept ${d.id}` : `remembered ${d.id}`} ${C.dim(`(${d.scope}, ${d.trust})`)}`,
    };
    if (line[e.type]) console.log(line[e.type]);
  });
}

async function main() {
  const { pos, flags } = parse(Bun.argv.slice(2));
  const cmd = pos[0];
  if (!cmd || cmd === "help" || flags.help) return console.log(HELP);

  if (cmd === "init") {
    const target = resolve("factory.yaml");
    if (existsSync(target)) console.log(C.dim("factory.yaml already exists; leaving it alone."));
    else {
      const example = join(import.meta.dir, "..", "factory.example.yaml");
      writeFileSync(target, existsSync(example) ? readFileSync(example, "utf8").replace("driver: apple-container", "driver: local") : "factory:\n  name: my-factory\nruntime:\n  driver: local\n");
      console.log(`wrote ${target} (runtime.driver: local, switch to smolvm, docker or apple-container for isolation)`);
    }
    if (existsSync(".git")) {
      const gi = existsSync(".gitignore") ? readFileSync(".gitignore", "utf8") : "";
      if (!gi.split("\n").includes(".taktfab/")) { appendFileSync(".gitignore", `${gi && !gi.endsWith("\n") ? "\n" : ""}.taktfab/\n`); console.log("added .taktfab/ to .gitignore"); }
    }
    return;
  }

  if (cmd === "doctor") {
    const { cfg } = await open(flags);
    console.log(C.bold("Sandboxes"));
    for (const d of DRIVERS) {
      const a = await driverAvailable(d);
      console.log(`  ${a.ok ? "✓" : "○"} ${d.padEnd(16)} ${C.dim(a.detail)}${d === cfg.driver ? C.bold("  ← configured") : ""}`);
    }
    console.log(C.bold("Harnesses (local availability)"));
    for (const h of ["droid", "claude-code", "codex", "vibe", "opencode", "pi", ...Object.keys(ACP_AGENTS)]) {
      const ok = await makeHarness(h).available();
      console.log(`  ${ok ? "✓" : "○"} ${h}`);
    }
    const oc = await sh(["opencode", "models"], { timeoutMs: 8_000 });
    if (oc.code === 0) {
      const ms = oc.stdout.split("\n").map((l) => l.trim()).filter((l) => l.includes("/"));
      const freeN = ms.filter((m) => /-free$/i.test(m)).length;
      const goN = ms.filter((m) => /^opencode-go\//i.test(m)).length;
      console.log(C.dim(`    opencode catalog: ${ms.length} models (${freeN} free, ${goN} opencode-go subscription)`));
    }
    console.log(C.bold("Local models"));
    try {
      const r = await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(1500) });
      const j: any = await r.json();
      console.log(`  ✓ ollama · ${(j.models ?? []).map((m: any) => m.name).join(", ") || "no models pulled"}`);
    } catch { console.log(`  ○ ollama ${C.dim("not running (ollama serve)")}`); }
    const lm = await findLocalModel(cfg);
    console.log(`${C.bold("Commentator")}\n  ${lm.model ? "✓" : "○"} ${lm.why}${lm.model ? "" : C.dim("  (status lines and lessons fall back to plain templates)")}`);
    console.log(`${C.bold("Memory")}\n  ${cfg.memory.enabled ? "✓" : "○"} ${cfg.memory.enabled ? cfg.memory.dir : "off (memory.enabled: false)"}`);
    console.log(C.bold("Security scanners"));
    for (const id of SCANNERS) {
      const ok = await makeScanner(id).available();
      console.log(`  ${ok ? "✓" : "○"} ${id.padEnd(16)}${cfg.security.scanners.includes(id) ? "" : C.dim("  (not enabled)")}`);
    }
    const git = await sh(["git", "--version"]);
    console.log(C.bold("Tools"));
    console.log(`  ${git.code === 0 ? "✓" : "○"} ${git.stdout.trim() || "git missing"}`);
    console.log(`  ✓ bun ${Bun.version}`);
    return;
  }

  if (cmd === "lint") {
    const { cfg } = await open(flags);
    const packs = typeof flags.pack === "string" ? flags.pack.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const f = lintConfig(cfg, packs);
    if (packs.length) console.log(C.dim(`policy packs: ${[...new Set([...cfg.policyPacks, ...packs])].join(", ")}`));
    if (!f.length) return console.log("Poka-yoke: no findings.");
    for (const x of f) console.log(`${x.level === "error" ? C.sig("error") : "warn "} ${x.id}  ${x.message}`);
    if (f.some((x) => x.level === "error")) process.exitCode = 1;
    return;
  }

  // Standalone repo commands that do NOT need a local ledger (never create a stray .taktfab/ledger.db in CWD)
  if (cmd === "commit-check") {
    const { verifyCommitClean, verifyCommitRange } = await import("./commit-policy");
    const repo = resolve(typeof flags.repo === "string" ? flags.repo : ".");
    const rev = typeof flags.rev === "string" ? flags.rev : "HEAD";
    if (rev.includes("..")) {
      const r = await verifyCommitRange(repo, rev);
      if (flags.json) { console.log(JSON.stringify(r, null, 2)); if (!r.ok) process.exitCode = 1; return; }
      console.log(r.ok
        ? `${C.bold("commit range clean")} · ${rev} · ${r.checked} commit(s) verified`
        : C.sig(`commit policy VIOLATED in ${rev}:\n  - ${r.violations.join("\n  - ")}`));
      if (!r.ok) process.exitCode = 1;
      return;
    }
    const r = await verifyCommitClean(repo, rev);
    if (flags.json) { console.log(JSON.stringify(r, null, 2)); if (!r.ok) process.exitCode = 1; return; }
    console.log(r.ok
      ? `${C.bold("commit clean")} · ${r.rev.slice(0, 10)} · sig=${r.sigStatus} · "${r.subject}"`
      : C.sig(`commit policy VIOLATED (${r.rev.slice(0, 10)}):\n  - ${r.violations.join("\n  - ")}`));
    if (!r.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "backlog") {
    const sub = pos[1] ?? "list";
    const repo = resolve(typeof flags.repo === "string" ? flags.repo : ".");
    const backlogPath = resolve(typeof flags.backlog === "string" ? flags.backlog : join(repo, ".taktfab", "autopilot.json"));
    const { addBacklogTask, ensureBacklog, importMarkdownBacklog, nextReadyTask } = await import("./autopilot");
    const { dispatchTask } = await import("./dispatcher");
    if (sub === "add") {
      const goal = pos.slice(2).join(" ").trim();
      if (!goal) { console.error('usage: tfab backlog add "<goal>" [--id T1] [--scope a,b] [--depends T0] [--tier 0|1|2] [--test cmd] [--tests dir] [--repo .]'); process.exit(2); }
      const scope = typeof flags.scope === "string" ? flags.scope.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const dependsOn = typeof flags.depends === "string" ? flags.depends.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const forceTier = typeof flags.tier === "string" && ["0", "1", "2"].includes(flags.tier) ? (Number(flags.tier) as 0 | 1 | 2) : undefined;
      const env = typeof flags.env === "string" && (flags.env === "staging" || flags.env === "prod") ? flags.env : undefined;
      const t = addBacklogTask(backlogPath, repo, {
        id: typeof flags.id === "string" ? flags.id : undefined,
        goal, scope, dependsOn, forceTier, env,
        testCmd: typeof flags.test === "string" ? flags.test : undefined,
        testDir: typeof flags.tests === "string" ? flags.tests : undefined,
      });
      const b = ensureBacklog(backlogPath, repo);
      const d = dispatchTask({ goal: t.goal, scope: t.scope, testCmd: t.testCmd ?? b.defaults?.testCmd, testDir: t.testDir ?? b.defaults?.testDir, env: t.env, forceTier: t.forceTier });
      if (flags.json) return console.log(JSON.stringify({ task: t, dispatch: d }, null, 2));
      console.log(`${C.bold(`added ${t.id}`)} · T${d.assessment.tier} (${d.assessment.label}, score ${d.assessment.score}) · builder=${d.builder} · ${t.goal}`);
      return;
    }
    if (sub === "import") {
      const md = pos[2];
      if (!md) { console.error("usage: tfab backlog import <BACKLOG.md> [--repo .] [--backlog file]"); process.exit(2); }
      const r = importMarkdownBacklog(md, backlogPath, repo);
      if (flags.json) return console.log(JSON.stringify(r, null, 2));
      console.log(`${C.bold(`imported ${r.added.length} task(s)`)} into ${backlogPath}${r.skipped ? C.dim(` (${r.skipped} skipped/already present)`) : ""}`);
      for (const t of r.added) console.log(`  ${t.id.padEnd(6)} ${t.goal}`);
      return;
    }
    if (sub === "list") {
      const b = ensureBacklog(backlogPath, repo);
      const next = nextReadyTask(b);
      const rows = b.tasks.map((t) => {
        const d = dispatchTask({ goal: t.goal, scope: t.scope, testCmd: t.testCmd ?? b.defaults?.testCmd, testDir: t.testDir ?? b.defaults?.testDir, env: t.env, forceTier: t.forceTier });
        return { ...t, status: t.status ?? "pending", next: next?.id === t.id, tier: t.tier ?? d.assessment.tier, score: t.score ?? d.assessment.score, builder: d.builder };
      });
      if (flags.json) return console.log(JSON.stringify({ backlogPath, defaults: b.defaults, next: next?.id ?? null, tasks: rows }, null, 2));
      if (!rows.length) return console.log(`Backlog is empty (${backlogPath}). Add tasks with \`tfab backlog add "<goal>"\` or \`tfab backlog import <BACKLOG.md>\`.`);
      console.log(`${C.bold("backlog")} · ${backlogPath} · ${rows.filter((r) => r.status === "pending").length} pending / ${rows.length} total`);
      for (const r of rows) {
        const mark = r.next ? C.sig("→") : " ";
        console.log(`${mark} ${r.id.padEnd(6)} ${r.status.padEnd(9)} T${r.tier} (${String(r.score).padStart(2)}) ${r.builder.padEnd(22)} ${r.goal}${r.dependsOn?.length ? C.dim(` [after ${r.dependsOn.join(",")}]`) : ""}`);
      }
      return;
    }
    console.error('usage: tfab backlog [list | add "<goal>" | import <BACKLOG.md>] [--repo .]');
    process.exit(2);
  }

  if (cmd === "autopilot" && pos[1] === "install") {
    const { installRepoGuard } = await import("./commit-policy");
    const repo = resolve(typeof flags.repo === "string" ? flags.repo : ".");
    const r = await installRepoGuard(repo, { updateAgentsMd: !flags["no-agents"], createBacklog: !flags["no-backlog"], force: !!flags.force });
    if (flags.json) return console.log(JSON.stringify(r, null, 2));
    console.log(`${C.bold("autopilot guard installed")} → ${r.repo}`);
    console.log(`  hook:     ${r.hookFile} (core.hooksPath=.githooks · commit.gpgsign=false)`);
    if (r.agentsFile) console.log(`  AGENTS:   ${r.agentsFile} (${r.agentsUpdated ? "updated" : "already present"})`);
    if (r.backlogFile) console.log(`  backlog:  ${r.backlogFile} (detected test: "${r.detectedTest.testCmd}" in ${r.detectedTest.testDir}/)`);
    console.log(C.dim(`  next:     commit .githooks/ AGENTS.md .gitignore in ${r.repo}, edit .taktfab/autopilot.json, then run \`tfab autopilot --repo ${r.repo}\``));
    return;
  }

  if (cmd === "drive" && flags.dry) {
    const { driveFactory } = await import("./slice-driver");
    const cfg = loadConfig(typeof flags.config === "string" ? flags.config : "factory.yaml");
    const ledger = existsSync(cfg.ledgerPath) ? await Ledger.open(cfg.ledgerPath) : new Ledger(":memory:");
    const repo = resolve(typeof flags.repo === "string" ? flags.repo : ".");
    const maxJobsRaw = typeof flags["max-jobs"] === "string" ? Number(flags["max-jobs"]) : 1;
    const maxJobs = Number.isFinite(maxJobsRaw) && maxJobsRaw >= 1 ? Math.floor(maxJobsRaw) : 1;
    try {
      const results = await driveFactory(ledger, cfg, {
        repo,
        jobId: typeof flags.job === "string" ? flags.job : undefined,
        maxJobs,
        dryRun: true,
        noMerge: !!flags["no-merge"],
        noCi: !!flags["no-ci"],
        ...(flags["allow-signature"] ? { noSignature: false } : {}),
      });
      if (flags.json) {
        console.log(JSON.stringify(results, null, 2));
        return;
      }
      if (!results.length) {
        console.log(C.dim(`No runnable jobs in ${join(repo, "factory", "backlog.md")} or ${join(repo, "factory", "board.json")}.`));
        return;
      }
      for (const r of results) {
        console.log(`${C.bold(r.jobId)} · ${r.status}${r.mergeCommit ? ` (${r.mergeCommit.slice(0, 10)})` : ""} · $${r.totalCostUsd.toFixed(2)}`);
        for (const s of r.slices) {
          console.log(`  ${s.id.padEnd(6)} T${s.tier} ${s.status.padEnd(11)} model=${s.model.padEnd(18)} lines=${String(s.lines).padStart(4)} gate=${s.gateTries} rev=${s.reviewTries}${s.escalations ? ` esc=${s.escalations}` : ""}`);
        }
        for (const rk of r.risks) console.log(`  Risk: ${rk}`);
        if (r.decision) console.log(C.sig(`  note: ${r.decision}`));
      }
      return;
    } finally { ledger.close(); }
  }

  const { cfg, ledger, foreman, commentator, growth } = await open(flags, ["task", "approve", "reject", "resume", "up", "status", "kaizen", "replay", "fork", "patch"].includes(cmd));

  if (cmd === "memory") {
    const cortex = foreman.cortex;
    if (!cortex) { console.error("memory is off (memory.enabled: false)"); process.exit(1); }
    const sub = pos[1] ?? "list";
    if (sub === "list") {
      const all = cortex.all().sort((a, b) => b.created.localeCompare(a.created));
      if (!all.length) console.log(`No memories yet in ${cortex.cfg.dir}.`);
      for (const m of all) console.log(memLine(m));
      const p = await cortex.pending();
      if (p.length) console.log(C.sig(`\n${p.length} memory PR${p.length === 1 ? "" : "s"} waiting: tfab memory pending`));
      return;
    }
    if (sub === "search") {
      const repo = resolve(typeof flags.repo === "string" ? flags.repo : ".");
      const sessionId = typeof flags.session === "string" ? flags.session : undefined;
      const role = typeof flags.role === "string" ? flags.role : undefined;
      const proj = await projectKey(repo);
      const query = pos.slice(2).join(" ");
      const rel = await cortex.indexScores(query, role, proj, sessionId);
      const r = cortex.recall({ query, project: proj, role, sessionId, relevance: rel, budgetTokens: 100_000 });
      for (const m of r.memories) console.log(`${C.dim(m.score.toFixed(2))} ${memLine(m)}`);
      return;
    }
    if (sub === "add") {
      const text = pos.slice(2).join(" ");
      const scope = (typeof flags.scope === "string" ? flags.scope : "project") as Scope;
      if (!text || !["session", "shared-session", "project", "agent", "org"].includes(scope)) { console.error('usage: tfab memory add "<text>" [--scope session|shared-session|project|agent|org] [--session id] [--role builder] [--repo .]'); process.exit(2); }
      const role = typeof flags.role === "string" ? flags.role : undefined;
      const sessionId = typeof flags.session === "string" ? flags.session : undefined;
      const project = scope === "project" ? await projectKey(resolve(typeof flags.repo === "string" ? flags.repo : ".")) : undefined;
      const w = await cortex.remember({ scope, role, project, sessionId, trust: "human", text, provenance: { by: "cli", evidence: [] } });
      if (w.duplicateOf) return console.log(C.dim(`already known as ${w.duplicateOf}`));
      if (w.pending) return console.log(C.sig(`memory PR ${w.id}: needs review (${w.why})`) + C.dim(` · tfab memory accept ${w.id}`));
      return console.log(`remembered ${w.id} ${C.dim(`→ ${join(cortex.cfg.dir, w.path)}`)}`);
    }
    if (sub === "seed") {
      const repo = resolve(typeof flags.repo === "string" ? flags.repo : ".");
      const { seedLessonsToCortex } = await import("./slice-driver");
      const n = await seedLessonsToCortex(cortex, join(repo, "factory", "lessons.md"), await projectKey(repo));
      return console.log(`seeded ${n} lesson memor${n === 1 ? "y" : "ies"} from ${join(repo, "factory", "lessons.md")}${cortex.index ? ` (mirrored to ${cortex.index.name})` : ""}`);
    }
    if (sub === "pending") {
      const p = await cortex.pending();
      if (!p.length) return console.log("No memory PRs waiting.");
      for (const x of p) console.log(`${memLine(x.memory)}\n  ${C.sig(`needs review: ${x.why}`)} ${C.dim(`· tfab memory accept ${x.id} | reject ${x.id}`)}`);
      return;
    }
    if (sub === "accept") return console.log(`accepted ${(await cortex.accept(pos[2] ?? "", "cli")).id}`);
    if (sub === "reject") { await cortex.reject(pos[2] ?? ""); return console.log(`rejected ${pos[2]}`); }
    if (sub === "reindex") return console.log(`reindexed ${await cortex.reindex()} memories into ${cortex.index!.name}`);
    if (sub === "forget") return console.log(`forgot ${(await cortex.forget(pos[2] ?? "", pos.slice(3).join(" "))).id} ${C.dim("(git history keeps it)")}`);
    console.error(`unknown memory command "${sub}"`);
    process.exit(2);
  }

  if (cmd === "task") {
    const goal = pos.slice(1).join(" ");
    if (!goal || typeof flags.test !== "string" || typeof flags.tests !== "string") {
      console.error('usage: tfab task "<goal>" --test "<command>" --tests <dir> [--repo .]');
      process.exit(2);
    }
    const errors = lintConfig(cfg).filter((x) => x.level === "error");
    if (errors.length) { for (const e of errors) console.error(C.sig(`${e.id} ${e.message}`)); process.exit(1); }
    let id: string | undefined;
    const stop = narrate(ledger, () => id);
    id = await foreman.start({
      goal, repo: resolve(typeof flags.repo === "string" ? flags.repo : "."),
      testCmd: flags.test, testDir: flags.tests,
      scope: typeof flags.scope === "string" ? flags.scope.split(",") : undefined,
      env: (typeof flags.env === "string" ? flags.env : "dev") as any,
      tester: typeof flags.tester === "string" ? flags.tester : undefined,
      builder: typeof flags.builder === "string" ? flags.builder : undefined,
    });
    console.log(C.bold(`run ${id}`) + C.dim(` · driver ${cfg.driver} · ledger ${cfg.ledgerPath}`));
    if (flags.enqueue) {
      const q = await openQueue(cfg);
      await q.publish("taktfab.runs", { run: id });
      await q.close();
      console.log(C.sig(`⇢ enqueued on ${cfg.queue.driver}${cfg.queue.url ? " " + cfg.queue.url : ""} · a tfab worker will pick it up`));
      return;
    }
    const s = await foreman.run(id);
    stop();
    console.log();
    printRun(s);
    if (s.status === "failed") process.exitCode = 1;
    return;
  }

  if (cmd === "worker") {
    const subject = typeof flags.subject === "string" ? flags.subject : "taktfab.runs";
    const q = await openQueue(cfg);
    await q.subscribe(subject, "taktfab-workers", (m) => {
      const id = m.data?.run;
      if (!id || typeof id !== "string") return;
      console.log(C.bold(`▶ pulled run ${id}`) + C.dim(` from ${subject}`));
      foreman.run(id).then((s) => printRun(s)).catch((e) => console.error(C.sig(String(e?.message ?? e))));
    });
    console.log(C.bold("worker") + C.dim(` · queue ${cfg.queue.driver}${cfg.queue.url ? " " + cfg.queue.url : ""} · subject ${subject} · group taktfab-workers · pulling…`));
    await new Promise(() => { /* serve until Ctrl-C */ });
    return;
  }

  if (cmd === "status") {
    const runs = pos[1] ? [foreman.state(pos[1])] : foreman.runs();
    if (!runs.length) return console.log("No runs yet.");
    for (const r of runs) {
      printRun(r);
      const evs = ledger.events(r.id);
      // The model only for a run you asked about or one still in progress; the template for the rest.
      console.log(C.dim(`  ${pos[1] || r.status === "running" || r.status === "waiting" ? await commentator.narrate(r, evs) : statusLine(r, evs)}`));
    }
    return;
  }

  if (cmd === "approve" || cmd === "reject") {
    const gate = pos[1];
    if (!gate) { console.error(`usage: tfab ${cmd} <gate>`); process.exit(2); }
    if (cmd === "reject") {
      const run = foreman.openGates().find((g) => g.id === gate)?.run;
      const stop = narrate(ledger, () => run);
      const s = foreman.reject(gate, "cli", pos.slice(2).join(" "));
      await foreman.settled(); // the rejection reason becomes a memory
      stop();
      return printRun(s);
    }
    let run: string | undefined;
    const stop = narrate(ledger, () => run);
    run = foreman.openGates().find((g) => g.id === gate)?.run;
    const s = await foreman.approve(gate, "cli");
    stop();
    return printRun(s);
  }

  if (cmd === "andon") { foreman.andon(pos[1], "cli"); return console.log(C.sig(pos[1] ? `Andon pulled on ${pos[1]}.` : "Andon pulled: the whole line is stopped.")); }
  if (cmd === "resume") {
    foreman.release(pos[1], "cli");
    const targets = pos[1] ? [foreman.state(pos[1])] : foreman.runs().filter((r) => r.status === "running");
    for (const r of targets) printRun(await foreman.run(r.id));
    return;
  }

  if (cmd === "ledger") {
    try {
      if (flags.verify) {
        const v = ledger.verify();
        console.log(v.ok ? `audit chain verified · ${v.count} events` : C.sig(`audit chain BROKEN at event ${v.brokenAt}`));
        if (!v.ok) process.exitCode = 1;
        return;
      }
      const evs = ledger.events(typeof flags.run === "string" ? flags.run : undefined);
      if (flags.jsonl) { for (const e of evs) console.log(JSON.stringify(e)); return; }
      for (const e of evs) {
        console.log(`${C.dim(String(e.seq).padStart(4))} ${C.dim(e.ts.slice(11, 19))} ${e.run.padEnd(14)} ${e.type.padEnd(16)} ${C.dim(JSON.stringify(e.data).slice(0, 110))}`);
      }
      return;
    } finally {
      ledger.close();
    }
  }

  if (cmd === "mcp") {
    if (pos[1] === "serve") {
      // MCP server on stdio (BLUEPRINT §3: Superplane integration — drive Taktfab from any MCP client)
      const { serveStdio } = await import("./mcp-server");
      await serveStdio({ foreman, cfg, ledger, growth }, Bun.stdin.stream(), (s) => { Bun.write(Bun.stdout, s); });
      return;
    }
    if (pos[1] !== "scan") { console.error("usage: tfab mcp scan | tfab mcp serve"); process.exit(2); }
    if (!cfg.mcpServers.length) return console.log("No MCP servers configured (mcp.servers).");
    for (const u of cfg.mcpServers) {
      const r = await admit([u], cfg.baseDir);
      const a = r.admitted[0];
      if (a) {
        const pin = r.unpinned[0]?.pin ?? u.pin;
        console.log(`${C.bold(u.name)} ✓ ${a.tools.length} tool${a.tools.length === 1 ? "" : "s"} (${a.tools.map((t) => t.name).join(", ")}) · roles ${u.roles.join(", ") || C.sig("none")}`);
        console.log(r.unpinned.length ? C.sig(`  not pinned: set mcp.servers.${u.name}.pin: "${pin}"`) : C.dim(`  pin matches (${pin})`));
        a.client.close();
      } else console.log(`${C.bold(u.name)} ${C.sig(`✗ ${r.refused[0]?.why}`)}`);
    }
    return;
  }

  if (cmd === "flow") {
    const fl = dataFlow(ledger, Number(typeof flags.days === "string" ? flags.days : 30));
    if (flags.json) return console.log(JSON.stringify(fl, null, 2));
    if (!fl.calls) return console.log("No agent calls yet.");
    const kb = (b: number) => (b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} B`);
    console.log(C.bold(`${fl.calls} agent calls since ${fl.since.slice(0, 10)}, ${kb(fl.totalBytes)} sent`));
    for (const l of fl.links) {
      const lab = l.labels.filter((x) => x !== "code");
      console.log(`  ${l.from.padEnd(28)} → ${l.to.padEnd(44)} ${kb(l.bytes).padStart(9)}${l.tokens ? C.dim(` · ${l.tokens} tokens`) : ""}${lab.length ? C.sig(`  [${lab.join(", ")}]`) : ""}`);
    }
    return;
  }

  if (cmd === "quota") {
    if (pos[1] === "limit") {
      const pool = pos[2];
      const untilRaw = typeof flags.until === "string" ? flags.until : pos[3];
      const untilDate = untilRaw ? new Date(untilRaw) : null;
      if (!pool || !untilDate || Number.isNaN(untilDate.getTime())) {
        ledger.close();
        console.error('usage: tfab quota limit <pool> --until <ISO-8601-timestamp>  (e.g. tfab quota limit claude --until 2026-12-05T22:00:00+01:00)');
        process.exit(2);
      }
      ledger.append("quota", "quota.limited", { pool, resetsAt: untilDate.toISOString(), manual: true });
      ledger.close();
      console.log(`${C.sig("⏸")} pool ${C.bold(pool)} marked limited until ${untilDate.toLocaleString()} (${untilDate.toISOString()})`);
      return;
    }
    const qs = quotaStatus(ledger, cfg.quotas);
    if (flags.live) {
      const live = await readProviderUsage();
      if (flags.json) return console.log(JSON.stringify({ tfab: qs, provider: live }, null, 2));
      for (const w of live.windows) {
        console.log(`${w.pool} · ${w.window} · ${Math.round((w.remaining ?? 0) * 100)}% left · ${w.resetsAt ?? "reset unavailable"} (provider)`);
      }
      console.log("TFAB ledger windows below");
    }
    if (flags.json) return console.log(JSON.stringify(qs, null, 2));
    if (!qs.length) return console.log("No agent runs yet.");
    const t = (iso?: string) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
    console.log(C.bold(`${"pool".padEnd(9)} ${"kind".padEnd(13)} ${"window".padStart(6)} ${"runs".padStart(5)} ${"tokens".padStart(9)} ${"limit".padStart(9)} ${"left".padStart(5)}  resets`));
    for (const q of qs) {
      const lim = q.limit.tokens ? `${q.limit.tokens}${q.limit.learnedFrom ? "*" : ""}` : q.limit.runs ? `${q.limit.runs} runs` : "?";
      const left = q.remaining === undefined ? "?" : `${Math.round(q.remaining * 100)}%`;
      const state = q.limitedUntil ? C.sig(`limited until ${t(q.limitedUntil)}`) : q.source === "subscription" ? t(q.resetsAt) : C.dim("no window");
      console.log(`${q.pool.padEnd(9)} ${q.source.padEnd(13)} ${(Math.round(q.windowMs / 3600_000) + "h").padStart(6)} ${String(q.used.runs).padStart(5)} ${String(q.used.tokens).padStart(9)} ${lim.padStart(9)} ${left.padStart(5)}  ${state}`);
    }
    if (qs.some((q) => q.limit.learnedFrom)) console.log(C.dim("\n* learned from the usage at observed limits; set quotas.<pool>.tokens to override"));
    return;
  }

  if (cmd === "fitness") {
    if (flags.observe) {
      const seen = await observeOutcomes(ledger);
      console.log(C.dim(`observed ${seen.length} new outcome${seen.length === 1 ? "" : "s"} from git`));
    }
    const rows = fitnessRows(ledger);
    if (flags.json) return console.log(JSON.stringify(rows, null, 2));
    const sum = summarize(rows);
    if (!sum.length) return console.log("No agent runs yet.");
    console.log(C.bold(`${"role".padEnd(8)} ${"bucket".padEnd(28)} ${"agent".padEnd(32)} ${"runs".padStart(4)} ${"reward".padStart(6)} ${"$/task".padStart(7)} ${"time".padStart(6)}`));
    for (const a of sum) {
      const pending = a.pending ? C.dim(` +${a.pending} pending`) : "";
      console.log(`${a.role.padEnd(8)} ${a.bucket.padEnd(28)} ${a.arm.padEnd(32)} ${String(a.n).padStart(4)} ${(a.n ? a.meanReward.toFixed(2) : "—").padStart(6)} ${("$" + a.costPerTask.toFixed(2)).padStart(7)} ${(Math.round(a.msPerTask / 1000) + "s").padStart(6)}${pending}`);
    }
    const d = foreman.daily();
    console.log(C.dim(`\ntoday (${d.day}): $${d.spentUsd.toFixed(2)} of $${d.limitUsd.toFixed(2)} daily budget`));
    return;
  }

  if (cmd === "bench") {
    const { benchCases, benchTable, runBench } = await import("./bench");
    if (typeof flags.against === "string") {
      const last = Number(typeof flags.last === "string" ? flags.last : 20);
      const r = await runBench(cfg, ledger, foreman, { against: flags.against, last });
      for (const res of r.results) console.log(`  ${res.case} → ${res.arm}: ${res.passed ? "PASS" : "fail"} · $${res.costUsd.toFixed(2)} · ${Math.round(res.ms / 1000)}s${res.error ? C.dim(` · ${res.error.slice(0, 80)}`) : ""}`);
      printBench(r.table);
      console.log(r.promoted ? C.sig(`  ★ promoted: ${flags.against} beats the champion on the same cases (bench.promoted)`) : C.dim(`  ${flags.against} is not promoted`));
      return;
    }
    const cases = await benchCases(foreman, Number(typeof flags.last === "string" ? flags.last : 20));
    if (flags.json) return console.log(JSON.stringify({ cases, table: benchTable(ledger) }, null, 2));
    console.log(C.bold(`${cases.length} bench case(s) from merged runs`));
    for (const c of cases) console.log(`  ${c.run}  ${C.dim(c.base.slice(0, 10))}  ${c.goal.slice(0, 70)}`);
    printBench(benchTable(ledger));
    return;
  }

  if (cmd === "replay" || cmd === "fork" || cmd === "takeover") {
    const run = pos[1];
    if (!run) { console.error(`usage: tfab ${cmd} <run>${cmd === "fork" ? " [--from step]" : ""}`); process.exit(2); }
    if (cmd === "takeover") return printRun(foreman.takeover(run, "cli"));
    let id: string | undefined;
    const stop = narrate(ledger, () => id);
    id = cmd === "replay" ? await foreman.replay(run) : await foreman.fork(run, (typeof flags.from === "string" ? flags.from : "seal") as any);
    console.log(C.bold(`${cmd} ${run} → run ${id}`));
    const s = await foreman.run(id);
    stop();
    console.log();
    printRun(s);
    if (s.status === "failed") process.exitCode = 1;
    return;
  }

  if (cmd === "kaizen") {
    if (!foreman.cortex) { console.error("memory is off (memory.enabled: false)"); process.exit(1); }
    const { kaizenNight } = await import("./kaizen");
    const days = Number(typeof flags.days === "string" ? flags.days : 30);
    const { plan, applied } = await kaizenNight(foreman.cortex, ledger, commentator, { apply: !!flags.apply, unusedDays: days });
    if (flags.json) return console.log(JSON.stringify({ plan, applied }, null, 2));
    console.log(C.bold(`kaizen night shift: ${plan.total} memories, ${plan.recalled} recalled`));
    for (const d of plan.drops) console.log(`  ${C.sig("-")} ${d.id} ${C.dim(`(${d.kind}: ${d.reason})`)}`);
    for (const s of plan.skills) console.log(`  ${C.bold("★")} skill "${s.tag}" from ${s.from.join(", ")}`);
    if (!applied) return console.log(C.dim("dry run — nothing written; tfab kaizen --apply to apply"));
    console.log(`applied: ${applied.forgotten.length} forgotten, ${applied.skills.length} skill PR(s) ${C.dim("(awaiting review)")}`);
    return;
  }

  if (cmd === "patch") {
    const { latestFindings, patchTasks } = await import("./patchpilot");
    const from = typeof flags.from === "string" ? flags.from : undefined;
    const minSev = String(cfg.raw?.patch_pilot?.min_severity ?? "critical").toLowerCase();
    const findings = latestFindings(ledger, from);
    const tasks = patchTasks(findings, minSev as any);
    if (flags.json) return console.log(JSON.stringify({ findings: findings.length, tasks }, null, 2));
    if (!tasks.length) return console.log(`No patch-pilot tasks in ${findings.length} finding(s) (min severity ${minSev}).`);
    for (const t of tasks) console.log(`${C.sig("⚠")} ${t.vuln} in ${t.package} (${t.severity}) — ${t.goal}`);
    if (flags.dry) return;
    for (const t of tasks) {
      const src = from ? foreman.state(from) : undefined;
      const repo = resolve(typeof flags.repo === "string" ? flags.repo : ".");
      const testCmd = typeof flags.test === "string" ? flags.test : src?.spec.testCmd;
      const testDir = typeof flags.tests === "string" ? flags.tests : src?.spec.testDir;
      if (!testCmd || !testDir) { console.error("need --test <cmd> --tests <dir> (or --from a run that has them)"); process.exit(2); }
      const id = await foreman.start({
        goal: t.goal, repo, testCmd, testDir, scope: t.scope, env: "prod",
        tester: src?.spec.tester, builder: src?.spec.builder,
        patchPilot: { vuln: t.vuln, package: t.package, severity: t.severity },
      });
      console.log(C.bold(`run ${id}`) + C.dim(" · patch pilot · acts at G2, then notifies"));
      const s = await foreman.run(id);
      printRun(s);
    }
    return;
  }

  if (cmd === "graph") {
    const ix = cfg.memory.index;
    if (ix?.kind !== "cognee") { console.error("the project graph needs memory.index.kind: cognee (with url)"); process.exit(1); }
    const { CogneeIndex } = await import("./cognee");
    const { buildProjectGraph } = await import("./graph");
    const repo = resolve(typeof flags.repo === "string" ? flags.repo : ".");
    const cognee = new CogneeIndex(ix.url, { apiKey: ix.apiKey, user: ix.user, password: ix.password });
    const b = await buildProjectGraph(cognee, ledger, repo, { withTraces: !flags["no-traces"] });
    console.log(`project graph ${C.bold(b.dataset)}: ${b.files} repo file(s), ${b.traces} run trace(s), cognified`);
    return;
  }

  if (cmd === "router") {
    if (pos[1] !== "serve") { console.error("usage: tfab router serve [--port 7171]"); process.exit(2); }
    const { TokenRouter, upstreamsFromConfig } = await import("./tokenrouter");
    const ups = upstreamsFromConfig(cfg.raw);
    if (!ups.length) { console.error("no providers configured (providers.local / providers.<name> with endpoint)"); process.exit(1); }
    const router = new TokenRouter(ups, ledger);
    const port = Number(typeof flags.port === "string" ? flags.port : 7171);
    const srv = router.serve(port);
    console.log(`${C.bold("token router")} → http://${srv.hostname}:${srv.port}/v1  ${C.dim(`upstreams: ${ups.map((u) => `${u.name} (${u.models.join(",") || "*"})`).join(", ")} · every call in the ledger`)}`);
    console.log(C.dim("point agents at it: TF_LOCAL_ENDPOINT=http://127.0.0.1:" + srv.port + "/v1 tfab task ... --builder native:<model>"));
    return;
  }

  if (cmd === "growth") {
    if (!growth) { console.error("the Growth Line is off (add a growth: section or gates.G4_external to factory.yaml)"); process.exit(1); }
    const sub = pos[1] ?? "list";
    if (sub === "publish") {
      const run = pos[2];
      if (!run) { console.error("usage: tfab growth publish <run> [--channel social]  — opens a G4 gate; nothing sends without approval"); process.exit(2); }
      const channel = typeof flags.channel === "string" ? flags.channel : cfg.growth.channels[0] ?? "social";
      const gate = growth.publishDraft(run, channel);
      await growth.settled();
      console.log(C.sig(`⏸ G4 ${gate}: publish the launch post for ${run} to ${channel}`));
      console.log(C.dim(`  approve with: tfab approve ${gate}`));
      return;
    }
    const drafts = growth.drafts();
    const out = growth.outbound();
    if (flags.json) return console.log(JSON.stringify({ drafts, outbound: out }, null, 2));
    if (!drafts.length && !out.length) return console.log("No launch-kit drafts yet — they appear when a run merges (feature.shipped).");
    console.log(C.bold("Launch-kit drafts"));
    for (const d of drafts) {
      console.log(`${C.bold(d.run)} ${C.dim(d.at.slice(0, 19).replace("T", " "))} ${C.dim(d.status)}`);
      console.log(`  changelog: ${d.kit.changelog}`);
      console.log(C.dim(`  post: ${d.kit.launchPost.split("\n")[0]}`));
      console.log(C.dim(`  publish: tfab growth publish ${d.run}`));
    }
    if (out.length) {
      console.log(C.bold("Outbound"));
      for (const o of out) console.log(`  ${o.status === "sent" ? "✓" : o.status === "rejected" ? C.sig("✗") : C.sig("⏸")} ${o.channel.padEnd(8)} ${o.title} ${C.dim(`(${o.status}${o.gate ? ` · gate ${o.gate}` : ""})`)}`);
    }
    return;
  }

  if (cmd === "landing") {
    const { generateLanding } = await import("./landing");
    const r = await generateLanding(cfg, ledger, {
      repo: typeof flags.repo === "string" ? flags.repo : ".",
      baseUrl: typeof flags.base === "string" ? flags.base : undefined,
    });
    if (flags.json) return console.log(JSON.stringify({ dir: r.dir, variant: r.variant, files: Object.keys(r.files) }, null, 2));
    console.log(C.bold(`landing page → ${r.dir}`) + C.dim(` · variant ${r.variant} (PostHog flag landing-headline)`));
    for (const f of Object.keys(r.files)) console.log(`  ${f}`);
    console.log(C.dim("  deploy this dir from the Ops role (staging/canary, G3); content comes from README/docs + launch-kit drafts"));
    return;
  }

  if (cmd === "ops") {
    const { deployerAvailable, doraMetrics } = await import("./ops");
    const sub = pos[1] ?? "targets";
    if (sub === "targets") {
      const ts = Object.values(cfg.ops.targets);
      if (!ts.length) return console.log('No ops.targets configured (add an "ops:" section to factory.yaml).');
      for (const t of ts) {
        const a = await deployerAvailable(t, cfg.airgapped);
        console.log(`${a.ok ? "✓" : C.sig("○")} ${C.bold(t.name.padEnd(10))} ${t.adapter.padEnd(9)} ${C.dim(a.detail)}${t.healthUrl ? C.dim(` · slo ${t.healthUrl}`) : ""}`);
      }
      const rbs = Object.values(cfg.ops.runbooks);
      if (rbs.length) {
        console.log(C.bold("Runbooks (the only prod writes)"));
        for (const r of rbs) console.log(`  ${C.bold(r.name.padEnd(16))} target ${r.target ?? "—"} · gate ${r.gate ?? "human"} ${C.dim(r.description ?? "")}`);
      }
      return;
    }
    if (sub === "metrics") {
      const d = doraMetrics(ledger, Number(typeof flags.days === "string" ? flags.days : 30));
      if (flags.json) return console.log(JSON.stringify(d, null, 2));
      console.log(C.bold(`DORA · last ${d.windowDays} days`));
      console.log(`  deploys ${d.deploys} (${d.deployFrequencyPerWeek}/week) · rollbacks ${d.rollbacks} · change-failure rate ${d.changeFailureRate === null ? "—" : (d.changeFailureRate * 100).toFixed(0) + "%"}`);
      console.log(`  lead time p50 ${d.leadTimeP50Min === null ? "—" : d.leadTimeP50Min + " min"} · MTTR p50 ${d.mttrP50Min === null ? "—" : d.mttrP50Min + " min"}`);
      for (const x of d.lastDeploys) console.log(C.dim(`  ${x.ts.slice(0, 19).replace("T", " ")} ${x.run} → ${x.env} ${x.revision}`));
      for (const x of d.lastRollbacks) console.log(C.sig(`  ${x.ts.slice(0, 19).replace("T", " ")} ${x.run} ⚠ rollback: ${x.detail}`));
      return;
    }
    if (sub === "run" || sub === "deploy") {
      const name = sub === "deploy" ? "__deploy__" : pos[2];
      const target = typeof flags.target === "string" ? flags.target : (sub === "deploy" ? pos[2] : "prod");
      if (!name || !target) { console.error(`usage: tfab ops ${sub} ${sub === "deploy" ? "<staging|prod>" : "<runbook>"} [--target prod] [--revision sha]`); process.exit(2); }
      if (sub === "run" && !cfg.ops.runbooks[name]) { console.error(`unknown runbook "${name}" (configured: ${Object.keys(cfg.ops.runbooks).join(", ") || "none"})`); process.exit(2); }
      if (sub === "deploy" && !cfg.ops.targets[target]) { console.error(`no ops.targets.${target} configured`); process.exit(2); }
      let id: string | undefined;
      const stop = narrate(ledger, () => id);
      id = await foreman.start({
        goal: `${sub === "deploy" ? "deploy" : `runbook ${name}`} on ${target}`,
        repo: resolve(typeof flags.repo === "string" ? flags.repo : "."),
        testCmd: "true", testDir: ".",
        env: target === "prod" ? "prod" : target === "staging" ? "staging" : "dev",
        ops: { action: name, target, revision: typeof flags.revision === "string" ? flags.revision : undefined },
      });
      console.log(C.bold(`run ${id}`) + C.dim(` · ops ${name} on ${target}`));
      const s = await foreman.run(id);
      stop();
      console.log();
      printRun(s);
      if (s.status === "failed") process.exitCode = 1;
      return;
    }
    console.error('usage: tfab ops targets | run <runbook> [--target prod] | deploy <env> [--revision sha] | metrics [--days 30]');
    process.exit(2);
  }

  if (cmd === "incident") {
    const { triageIncident } = await import("./ops");
    const since = Number(typeof flags.since === "string" ? flags.since : 24);
    const rep = triageIncident(ledger, cfg, since);
    if (flags.json) return console.log(JSON.stringify(rep, null, 2));
    for (const l of rep.summary) console.log(l);
    if (!rep.total) return;
    if (flags.act) {
      if (!rep.proposed) { console.log(C.dim("no runbook matches these events (set ops.runbooks.<name>.on keywords)")); return; }
      const target = typeof flags.target === "string" ? flags.target : "prod";
      const id = await foreman.start({
        goal: `incident: run "${rep.proposed}" on ${target} (triage of last ${since}h)`,
        repo: resolve(typeof flags.repo === "string" ? flags.repo : "."),
        testCmd: "true", testDir: ".", env: target === "prod" ? "prod" : "dev",
        ops: { action: rep.proposed, target },
      });
      console.log(C.sig(`⏸ run ${id} — waiting at G3 · tfab approve <gate>`));
      const s = await foreman.run(id);
      return printRun(s);
    }
    return;
  }

  if (cmd === "audit") {
    const { exportAudit, verifyAudit } = await import("./audit");
    const sub = pos[1] ?? "export";
    if (sub === "export") {
      const out = typeof flags.out === "string" ? flags.out : undefined;
      if (out) cfg.audit.outDir = resolve(out);
      const r = exportAudit(ledger, cfg);
      const v = verifyAudit(r.dir, cfg.audit.signingKey);
      if (flags.json) return console.log(JSON.stringify({ ...r, verify: v }, null, 2));
      console.log(`${C.bold("audit export")} → ${r.dir}`);
      console.log(`  ${r.manifest.events} events · head ${r.manifest.head.slice(0, 12)}… · prev_head ${String(r.manifest.prev_head).slice(0, 12)}…${r.manifest.sig ? " · signed " + r.manifest.sig.slice(0, 24) + "…" : " · unsigned (set audit.signing_key)"}`);
      console.log(`  verify: ${v.ok ? C.bold("ok") : C.sig("BROKEN: " + (v.error ?? `at event ${v.brokenAt}`))}`);
      if (!v.ok) process.exitCode = 1;
      return;
    }
    if (sub === "verify") {
      const dir = pos[2] ? resolve(pos[2]) : cfg.audit.outDir;
      const v = verifyAudit(dir, cfg.audit.signingKey);
      if (flags.json) return console.log(JSON.stringify(v, null, 2));
      console.log(v.ok ? `audit bundle verified · ${v.count} events${v.sigOk ? " · signature ok" : ""}` : C.sig(`audit bundle BROKEN: ${v.error ?? `at event ${v.brokenAt}`}`));
      if (!v.ok) process.exitCode = 1;
      return;
    }
    console.error("usage: tfab audit export [--out dir] | tfab audit verify <dir>");
    process.exit(2);
  }

  if (cmd === "dispatch") {
    const goal = pos.slice(1).join(" ").trim();
    if (!goal) { ledger.close(); console.error('usage: tfab dispatch "<goal>" [--scope a,b] [--test cmd] [--tests dir] [--env dev|staging|prod] [--tier 0|1|2] [--json]'); process.exit(2); }
    const { dispatchTask } = await import("./dispatcher");
    const scope = typeof flags.scope === "string" ? flags.scope.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    const forceTier = typeof flags.tier === "string" && ["0", "1", "2"].includes(flags.tier) ? (Number(flags.tier) as 0 | 1 | 2) : undefined;
    const env = typeof flags.env === "string" && (flags.env === "staging" || flags.env === "prod") ? flags.env : "dev";
    try {
      const d = dispatchTask({
        goal,
        scope,
        testCmd: typeof flags.test === "string" ? flags.test : undefined,
        testDir: typeof flags.tests === "string" ? flags.tests : undefined,
        env,
        forceTier,
        history: fitnessRows(ledger),
        tiers: cfg.autopilot.tiers,
        commercial: cfg.commercial,
      });
      if (flags.json) return console.log(JSON.stringify(d, null, 2));
      console.log(`${C.bold(`tier ${d.assessment.tier} (${d.assessment.label})`)} · score ${d.assessment.score}/100 · bucket ${d.assessment.bucket} · max ${d.maxTargetFiles} file(s)`);
      console.log(`  reasons:  ${d.assessment.reasons.join("; ")}`);
      if (d.planner) console.log(`  planner:  ${d.planner}`);
      console.log(`  tester:   ${d.tester}`);
      console.log(`  builder:  ${d.builder}`);
      console.log(`  verifier: ${d.verifier}`);
      console.log(`  cascade:  ${d.escalationChain.map((e) => `T${e.tier}:${e.builder}`).join(" → ")}`);
      return;
    } finally { ledger.close(); }
  }

  if (cmd === "trace-export") {
    try {
      if (typeof flags.run !== "string") throw new Error("usage: tfab trace-export --run ID");
      const { exportLangfuse } = await import("./telemetry");
      console.log("Exported " + await exportLangfuse(ledger.events(flags.run), cfg.airgapped) + " harness spans");
      return;
    } finally { ledger.close(); }
  }

  if (cmd === "brain") {
    const { projectBrain } = await import("./brain");
    try {
      const b = projectBrain(ledger, cfg);
      if (flags.json) return console.log(JSON.stringify(b, null, 2));
      console.log(C.bold(`Factory Brain · ${b.totalObservations} observation(s) · ${b.totalFairDuels} fair duel(s) · ${b.totalDuels - b.totalFairDuels} escalation rescue(s)`));
      if (!b.profiles.length) return console.log(C.dim("  no observations yet — run `tfab drive` or `tfab eval --arms A,B`"));
      console.log(C.bold(`${"arm".padEnd(36)} ${"elo".padStart(6)} ${"runs".padStart(4)} ${"cold".padStart(5)} ${"pass".padStart(5)} ${"quant".padStart(6)} ${"Δbase".padStart(6)} ${"fairWLT".padStart(7)} ${"resc".padStart(4)} ${"act$".padStart(6)}  failures`));
      for (const p of b.profiles) {
        const fm = Object.entries(p.failureModes).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, v]) => `${k}:${v}`).join(", ") || "—";
        const wlt = `${p.duelWins}-${p.duelLosses}-${p.duelTies}`;
        const deltaStr = `${p.avgQuantDelta >= 0 ? "+" : ""}${p.avgQuantDelta.toFixed(1)}`;
        const coldStr = p.coldRuns > 0 ? `${Math.round(p.coldPassRate * 100)}%` : "—";
        console.log(`${p.arm.padEnd(36)} ${p.elo.toFixed(0).padStart(6)} ${String(p.runs).padStart(4)} ${coldStr.padStart(5)} ${(Math.round(p.passRate * 100) + "%").padStart(5)} ${p.avgQuantScore.toFixed(1).padStart(6)} ${deltaStr.padStart(6)} ${wlt.padStart(7)} ${String(p.rescues).padStart(4)} ${("$" + p.avgActualCostUsd.toFixed(2)).padStart(6)}  ${C.dim(fm)}`);
      }
      const cats = Object.entries(b.categoryBaselines).sort(([a], [c]) => a.localeCompare(c));
      if (cats.length) {
        console.log(C.dim(`  stratum baselines: ${cats.map(([k, v]) => `${k}=${v.toFixed(1)}`).join(" · ")}`));
      }
      return;
    } finally { ledger.close(); }
  }

  if (cmd === "duel") {
    const { runDuel } = await import("./brain");
    const arms = typeof flags.arms === "string" ? flags.arms.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const goal = typeof flags.goal === "string" ? flags.goal : pos.slice(1).join(" ").trim();
    const testCmd = typeof flags.test === "string" ? flags.test : "";
    if (arms.length < 2 || !goal || !testCmd) {
      ledger.close();
      console.error('usage: tfab duel --arms armA,armB --goal "<goal>" --test "<cmd>" [--repo .] [--judge armC] [--max-lines 200]');
      process.exit(2);
    }
    try {
      const rec = await runDuel(ledger, cfg, {
        repo: resolve(typeof flags.repo === "string" ? flags.repo : "."),
        taskId: typeof flags.id === "string" ? flags.id : `manual-${Date.now().toString(36)}`,
        category: typeof flags.category === "string" ? flags.category : "duel/manual",
        goal,
        prompt: typeof flags.prompt === "string" ? flags.prompt : `Goal: ${goal}\nMake \`${testCmd}\` pass with minimal, clean changes.`,
        testCmd,
        maxLines: typeof flags["max-lines"] === "string" ? Number(flags["max-lines"]) : 200,
        armA: arms[0]!,
        armB: arms[1]!,
        judgeArm: typeof flags.judge === "string" ? flags.judge : undefined,
        alwaysJudge: !!flags["always-judge"],
      });
      if (flags.json) return console.log(JSON.stringify(rec, null, 2));
      console.log(`${C.bold(`duel ${rec.id}`)} · winner: ${C.bold(rec.winner === "A" ? rec.armA : rec.winner === "B" ? rec.armB : "tie")} (confidence ${Math.round(rec.confidence * 100)}%)`);
      console.log(`  A ${rec.armA.padEnd(34)} gate=${rec.metricsA.gatePassed ? "PASS" : "FAIL"} quant=${rec.quantScoreA.toFixed(1)} final=${rec.finalScoreA.toFixed(1)} lines=${rec.metricsA.lines ?? 0} $${rec.metricsA.actualCostUsd.toFixed(2)}`);
      console.log(`  B ${rec.armB.padEnd(34)} gate=${rec.metricsB.gatePassed ? "PASS" : "FAIL"} quant=${rec.quantScoreB.toFixed(1)} final=${rec.finalScoreB.toFixed(1)} lines=${rec.metricsB.lines ?? 0} $${rec.metricsB.actualCostUsd.toFixed(2)}`);
      if (rec.judge) console.log(C.dim(`  judge (${rec.judge.judgeArm}): ${rec.judge.rationale}`));
      return;
    } finally { ledger.close(); process.exit(process.exitCode ?? 0); }
  }

  if (cmd === "eval") {
    const { runSyntheticEval } = await import("./brain");
    const arms = typeof flags.arms === "string" ? flags.arms.split(",").map((s) => s.trim()).filter(Boolean) : [];
    if (arms.length < 2) {
      ledger.close();
      console.error("usage: tfab eval --arms armA,armB[,armC,...] [--judge armJ] [--json]");
      process.exit(2);
    }
    try {
      const out = await runSyntheticEval(ledger, cfg, {
        arms,
        judgeArm: typeof flags.judge === "string" ? flags.judge : undefined,
      });
      if (flags.json) return console.log(JSON.stringify(out, null, 2));
      console.log(C.bold(`Synthetic calibration complete · ${out.duels.length} duel(s)`));
      for (const d of out.duels) {
        const w = d.winner === "A" ? d.armA : d.winner === "B" ? d.armB : "tie";
        console.log(`  ${d.taskId.padEnd(24)} ${d.armA} (${d.finalScoreA.toFixed(1)}) vs ${d.armB} (${d.finalScoreB.toFixed(1)}) → ${C.bold(w)}`);
      }
      return;
    } finally { ledger.close(); process.exit(process.exitCode ?? 0); }
  }

  if (cmd === "drive") {
    const { driveFactory } = await import("./slice-driver");
    const repo = resolve(typeof flags.repo === "string" ? flags.repo : ".");
    const liveUsage = await readProviderUsage();
    if (liveUsage.windows.length) ledger.append("quota", "quota.provider_usage", liveUsage);
    const maxJobsRaw = typeof flags["max-jobs"] === "string" ? Number(flags["max-jobs"]) : 1;
    const maxJobs = Number.isFinite(maxJobsRaw) && maxJobsRaw >= 1 ? Math.floor(maxJobsRaw) : 1;
    const stopNarration = flags.json ? () => {} : ledger.subscribe((e) => {
      const t = e.ts.slice(11, 19);
      const d = e.data ?? {};
      if (e.type === "slice.plan.started") console.log(C.dim(`[${t}] ${e.run} plan started (${d.planner})`));
      else if (e.type === "slice.plan.done") console.log(C.dim(`[${t}] ${e.run} plan ${d.ok ? "done" : "failed"} ($${Number(d.costUsd ?? 0).toFixed(2)}, ${Math.round(Number(d.ms ?? 0) / 1000)}s)`));
      else if (e.type === "slice.dispatched") console.log(C.dim(`[${t}] ${e.run}/${d.slice} dispatched T${d.tier} builder=${d.builder} reviewer=${d.reviewer}`));
      else if (e.type === "slice.escalated") console.log(C.sig(`[${t}] ${e.run}/${d.slice} escalated T${d.fromTier}→T${d.toTier} (${d.builder}): ${d.reason}`));
      else if (e.type === "slice.gate") console.log(`${d.passed ? C.bold("✓") : C.sig("✗")} ${C.dim(`[${t}] ${e.run}/${d.slice} gate #${d.try}: ${d.passed ? "PASS" : "FAIL"} (${d.lines} lines)`)}`);
      else if (e.type === "slice.review") console.log(`${d.verdict === "PASS" ? C.bold("✓") : C.sig("↻")} ${C.dim(`[${t}] ${e.run}/${d.slice} review #${d.round} (${d.reviewer}): ${d.verdict} → ${d.next}`)}`);
      else if (e.type === "slice.done") console.log(C.bold(`[${t}] ${e.run}/${d.slice} done (model=${d.model}, lines=${d.lines}, $${Number(d.costUsd ?? 0).toFixed(2)})`));
    });
    try {
      const results = await driveFactory(ledger, cfg, {
        repo,
        jobId: typeof flags.job === "string" ? flags.job : undefined,
        maxJobs,
        dryRun: !!flags.dry,
        noMerge: !!flags["no-merge"],
        noCi: !!flags["no-ci"],
        ...(flags["allow-signature"] ? { noSignature: false } : {}),
      });
      if (flags.json) {
        console.log(JSON.stringify(results, null, 2));
        if (results.some((r) => r.status === "needs-human")) process.exitCode = 1;
        return;
      }
      if (!results.length) {
        console.log(C.dim(`No runnable jobs in ${join(repo, "factory", "backlog.md")} or ${join(repo, "factory", "board.json")}.`));
        return;
      }
      for (const r of results) {
        console.log(`${C.bold(r.jobId)} · ${r.status}${r.mergeCommit ? ` (${r.mergeCommit.slice(0, 10)})` : ""} · $${r.totalCostUsd.toFixed(2)}`);
        for (const s of r.slices) {
          console.log(`  ${s.id.padEnd(6)} T${s.tier} ${s.status.padEnd(11)} model=${s.model.padEnd(18)} lines=${String(s.lines).padStart(4)} gate=${s.gateTries} rev=${s.reviewTries}${s.escalations ? ` esc=${s.escalations}` : ""}`);
        }
        for (const rk of r.risks) console.log(`  Risk: ${rk}`);
        if (r.decision) console.log(C.sig(`  needs-human: ${r.decision}`));
      }
      if (results.some((r) => r.status === "needs-human")) process.exitCode = 1;
      return;
    } finally { stopNarration(); ledger.close(); process.exit(process.exitCode ?? 0); }
  }

  if (cmd === "autopilot" || cmd === "next") {
    const isNext = cmd === "next";
    const sub = isNext ? undefined : pos[1];
    if (sub && sub !== "run") {
      ledger.close();
      console.error(`unknown autopilot subcommand "${sub}" (expected: tfab autopilot [install|run] [--repo dir] [--backlog file])`);
      process.exit(2);
    }
    const repo = resolve(typeof flags.repo === "string" ? flags.repo : ".");
    const { runAutopilot } = await import("./autopilot");
    const backlogPath = resolve(typeof flags.backlog === "string" ? flags.backlog : join(repo, ".taktfab", "autopilot.json"));
    const maxTasks = isNext ? 1 : typeof flags.max === "string" ? Number(flags.max) : undefined;
    try {
      const report = await runAutopilot(foreman, ledger, cfg, {
        repo,
        backlogPath,
        maxTasks: Number.isFinite(maxTasks) && (maxTasks as number) > 0 ? maxTasks : undefined,
        dryRun: !!flags.dry,
        ...(flags["allow-signature"] ? { noSignature: false } : {}),
      });
      if (flags.json) { console.log(JSON.stringify(report, null, 2)); if (report.haltedByCircuitBreaker || report.haltedByAndon) process.exitCode = 1; return; }
      const badge = report.haltedByAndon ? C.sig(" · HALTED (Andon)") : report.haltedByCircuitBreaker ? C.sig(" · HALTED (circuit breaker)") : "";
      const label = isNext ? (report.dryRun ? "next (dry-run)" : "next") : (report.dryRun ? "autopilot dry-run" : "autopilot");
      console.log(`${C.bold(label)} · ${report.repo} · ${report.processed.length} task(s)${badge}`);
      if (!report.processed.length) {
        console.log(C.dim(`  no ready pending tasks in ${backlogPath}. Add one with \`tfab backlog add "<goal>"\` or \`tfab backlog import <BACKLOG.md>\`.`));
      }
      for (const t of report.processed) {
        console.log(`  ${t.id.padEnd(6)} T${t.tier} (${String(t.score).padStart(2)}) ${t.status.padEnd(9)} builder=${t.builder} tester=${t.tester}${t.escalations ? ` esc=${t.escalations}` : ""}${t.commit ? ` ${t.commit.slice(0, 10)}` : ""}${t.error ? ` — ${t.error}` : ""}`);
      }
      if (report.haltedByCircuitBreaker || report.haltedByAndon) process.exitCode = 1;
      return;
    } finally { ledger.close(); }
  }

  if (cmd === "up") {
    const host = typeof flags.host === "string" ? flags.host : cfg.server.host;
    const port = Number(typeof flags.port === "string" ? flags.port : cfg.server.port);
    for (const f of lintConfig(cfg)) console.log(`${f.level === "error" ? C.sig("error") : C.dim("warn ")} ${f.id} ${C.dim(f.message)}`);
    const srv = serve(foreman, cfg, port, commentator, growth, host);
    console.log(`${C.bold("taktfab cockpit")} → http://${srv.hostname}:${srv.port}  ${C.dim(`(driver ${cfg.driver} · ledger ${cfg.ledgerPath})`)}`);
    if (cfg.auth.tokens.length) console.log(C.dim(`auth: ${cfg.auth.tokens.map((t) => `${t.name}:${t.role}`).join(", ")} — open with #token=<token> in the URL (roles: viewer < approver < admin)`));
    return;
  }

  console.error(`unknown command "${cmd}"\n\n${HELP}`);
  process.exit(2);
}

main().catch((e) => {
  console.error(C.sig(String(e?.message ?? e)));
  process.exit(1);
});
