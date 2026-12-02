# Autonomous Execution Loop (`tfab autopilot`): Architecture & Inspirations

Recorded: 2026-12-02 · Related: [BLUEPRINT.md](../BLUEPRINT.md), [docs/brain.md](brain.md), [docs/team-oneclick-backlog.md](team-oneclick-backlog.md)

This document answers two questions:
1. **Can we build truly autonomous agents** covering planning, implementation, verification, testing, and ongoing execution?
2. **Where should we look for inspiration** — and what should we adopt directly into Taktfab?

---

## 1. The Honest Answer: Yes — With a Deterministic Outer Loop, Not One "Forever Agent"

Teams fail at autonomous coding when they keep a **single long-lived LLM conversation** running for hours: context rots, the agent forgets constraints, edits tests to make them pass, or loops on the same error burning $50.

Autonomous software factories that actually work in production all converge on the same pattern:
> **A deterministic outer state machine owns the queue, state, budgets, and retries; fresh, narrowly-kitted agent sessions execute one bounded phase at a time; git + tests + an independent verifier act as the ground truth between sessions.**

**Taktfab already has ~75% of this engine built** (`Foreman`, sealed tests, cross-family tester/builder, Fitness Ledger bandit + cascade, Jidoka gates, Andon kill switch, Cortex memory, Kaizen night shift, Patch Pilot). What’s missing to make it **end-to-end ongoing autonomous** are five specific outer-loop pieces.

---

## 2. Five Battle-Tested Inspirations to Borrow From

| Source / Pattern | Core Idea That Works | What to Adopt into Taktfab | What to Skip |
|---|---|---|---|
| **Anthropic — *Effective Harnesses for Long-Running Agents*** (Initializer + Coding Agent) | Split autonomy into an **Initializer** that writes a structured, git-tracked `features.json` / backlog + setup script, and a **Coding Agent** that boots clean every session, reads `git log` + progress state, completes **one** feature with end-to-end verification, commits cleanly, and exits. | Git-tracked structured backlog (`work/backlog.json` or `.taktfab/queue.json`) + mandatory clean-session boot protocol so zero context carries across tasks. | Free-form unstructured progress markdown without ledger provenance (Taktfab’s hash-chained ledger is strictly stronger). |
| **The "Ralph Wiggum" Outer Loop** (Fresh-Context Loop Until Verified) | A tiny deterministic outer loop spawns a **brand-new agent process** per iteration against a spec + failing test suite until an external verifier passes or max iterations hit. Defeats context rot completely. | Make every retry/attempt in `Foreman` a clean-context invocation fed *only* the Task Contract, sealed test hashes, git diff, and compact failure digest — plus a **circuit breaker** that trips if the same error signature repeats 2×. | Blindly retrying without a loop detector, budget cap, or escalation gate (Taktfab’s Jidoka + cascade beat raw Ralph loops). |
| **OpenAI Symphony / GitHub Copilot Agent / Sweep** (Event-Driven PR & CI Reaction Loop) | Autonomy is **ongoing** when triggered by real team events: issue labeled `taktfab` → plan → PR opened → **watch CI checks & human PR review comments** → automatically spawn a follow-up fix commit on the same branch → notify Slack only when green or stuck. | Add a `tfab daemon` / webhook poller (GitHub Issues + PR review comments + CI failure reactions) using Taktfab’s existing `reactions:` DSL (`factory.example.yaml`). | Heavy multi-tenant cloud orchestration before single-node teams retain. |
| **Stripe Minions / Factory.ai Droids / SWE-agent** (Inner-Loop Fast Feedback + Adversarial Diff Gate) | Give builders fast deterministic inner checks (`tsc --noEmit`, linter, targeted unit tests) inside the sandbox, then run an **independent adversarial verifier** (different model family) that audits the full `git diff` against acceptance criteria — catching "tests pass by hardcoding" and unintended edits. | Add an explicit `verify_diff` adversarial reviewer step between `build` and `gate` (using a different model family from the builder, just like `seal`). | Proprietary single-vendor harnesses (stay vendor-neutral via ACP/CLI). |
| **Temporal / Restate / Gas Town (Beads)** (Durable DAG & Cron Autonomy) | Long-running work is a **DAG of dependent tasks** with durable timers, heartbeats, dead-letter queues, and scheduled maintenance (`Kaizen`, `Patch Pilot`, `fitness --observe`). | Implement a minimal **Heijunka DAG scheduler** on top of SQLite/Postgres (`depends_on` edges between tasks + cron ticks inside `tfab up` / `tfab daemon`), graduating to `Bun.sql` `SKIP LOCKED` in Sprint 3. | Running a full Temporal cluster (violates Taktfab’s one-click small-footprint rule). |

---

## 3. The 5 Gaps Between Current Taktfab and Ongoing Autonomy

| Capability | Today in Taktfab | Needed for Ongoing Autonomy (`tfab autopilot`) |
|---|---|---|
| **1. Planning (Epic → Tasks)** | Human passes a fully specified `tfab task "<goal>" --test ... --scope ...` | **Planner station (`plan` step / `tfab plan`):** reads an issue or backlog item, outputs a strict JSON Task Contract (`target_files`, `test_files`, `acceptance_criteria`, `depends_on`), gated at `G1` if ambiguity/risk is high. |
| **2. Implementation + Sealed Tests** | Built (`seal` → `build` → `verify` in `src/foreman.ts`) | Keep as-is; add fast inner-loop typecheck/lint feedback and a **loop detector** (same error signature 2× → escalate model via cascade or open human gate). |
| **3. Independent Verification** | Runs tests + security scanners (`gitleaks`/`semgrep`/`osv`/`trivy`) | Add **Adversarial Diff Verifier** (cross-family model reading `git diff` + sealed hashes + acceptance criteria) before opening the PR / G2 gate. |
| **4. Ongoing Execution Daemon** | One-shot CLI (`tfab task`) or manual `tfab worker` | **`tfab daemon` (or built into `tfab up`):** polls/receives triggers on a loop — (a) next unblocked backlog task, (b) GitHub issue label `taktfab`, (c) PR review comments / CI failures on open Taktfab PRs, (d) cron schedules (`fitness --observe`, `kaizen`, `patch`). |
| **5. Human-on-the-Loop Controls** | Jidoka gates + Andon + daily budget | Add **circuit breakers** (max consecutive failed tasks stops the line automatically), **concurrency cap** (`max_parallel_bays`), and **Slack interactive cards** ("Approve PR", "Retry with Opus", "Andon"). |

---

## 4. Dogfooding Strategy: Prove It on Sprint 0–2 First, Then Ship It as `tfab autopilot`

Instead of building `tfab autopilot` in the abstract:
1. **Now (Dogfooding in Antigravity):** Run Sprint 0–2 of [team-oneclick-backlog.md](team-oneclick-backlog.md) using the exact 4-role autonomous pipeline (`factory-planner` → `factory-tester` → `factory-builder` → `factory-verifier` with sealed SHA-256 test hashes, fresh context per phase, and a 2× repeated-error circuit breaker).
2. **Measure what actually works vs. what breaks:** Track first-pass accept rate, verifier false positives, retry loops, and where human intervention was truly needed.
3. **Port the proven loop directly into `src/autopilot.ts`:** Once the workflow reliably ships Sprint 0–2 PRs on Taktfab itself, promote the exact same state machine (`plan → seal → build → verify_diff → pr/gate → watch_ci_and_reviews`) into Taktfab as a first-class feature for teams.
