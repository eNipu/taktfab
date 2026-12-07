# Taktfab Architecture & Recent Upgrades

*Last updated: 2026-12-03*

This document explains how Taktfab (`tfab`) actually runs today in plain English, documents all recent upgrades (multi-vendor harnesses, accurate token/cost accounting, the 5-stage Cockpit pipeline, and the de-biased Factory Brain), and maps each concept to the live code.

---

## 1. Plain-English Overview

Taktfab is a **deterministic factory floor for AI coding agents**. Instead of trusting one AI model with an entire repository, Taktfab breaks every job into small, verifiable slices and runs each slice through a strict, auditable pipeline:

1. **Plan & Classify**: Score task complexity (`Tier 0 Easy`, `Tier 1 Standard`, `Tier 2 Complex/High-Risk`) and check which AI platforms are installed, authenticated, and within quota.
2. **Choose Models Intelligently (Factory Brain)**: Rank the configured candidate models for that difficulty tier using real performance learned from past runs and controlled head-to-head duels—while strongly preferring flat-rate subscriptions and free tiers over per-token paid APIs.
3. **Build in Isolation**: Run the chosen builder model inside an isolated git worktree, auto-format, and create an unsigned commit with zero AI trailers.
4. **Deterministic Gate**: Run automated verification (diff scope, protected-file guard, tests, linters/clippy) with zero AI tokens. If the gate fails, automatically rework or escalate to a different model.
5. **Cross-Family Review**: Always assign a reviewer from a **different model vendor family** than the builder so two models do not share the same blind spots.
6. **Clean Merge & Learn**: Verify base-branch safety (L26 guard) and zero-signature policy (Layer 3), merge cleanly, tick the backlog, and feed all quantitative metrics back into the hash-chained SQLite ledger and Factory Brain.

---

## 2. End-to-End Factory Architecture Flowchart

```mermaid
flowchart TD
    Backlog["Backlog & Job Board<br/>(backlog.md + board.json)"] --> Driver["Slice Driver<br/>(src/slice-driver.ts)"]
    Config["factory.yaml<br/>Tiers, Candidates, Quotas, Pricing"] --> Driver

    Driver --> Probe["Availability & Quota Filter<br/>(probeAvailableArms + quota.ts)"]
    Probe --> BrainRank["Factory Brain Ranking<br/>(src/brain.ts · Same-Stratum Only)"]
    Ledger[("Hash-Chained SQLite Ledger<br/>.taktfab/ledger.db")] --> BrainRank

    BrainRank -->|"Best Builder + Cross-Family Reviewer"| HarnessPlane["Multi-Vendor Harness Plane<br/>(src/harness.ts + src/acp.ts)"]

    subgraph Harnesses["Connected AI Platforms"]
        H1["Codex CLI<br/>gpt-6.2-sol:medium (ChatGPT sub)"]
        H2["Antigravity ACP (agy-acp)<br/>gemini-4-neon-medium (Sub)"]
        H3["OpenCode<br/>Free models + OpenCode Go (Sub)"]
        H4["Mistral Vibe (vibe / vibe-acp)<br/>Vibe Free + Mistral Large/Med (API)"]
        H5["Claude Code<br/>Haiku / Sonnet / Opus (Sub)"]
    end

    HarnessPlane --> Harnesses
    Harnesses --> S1

    subgraph Pipeline["5-Stage Deterministic Slice Pipeline"]
        S1["1. PLAN<br/>spec.md + plan.json + slice prompts"]
        S2["2. BUILD<br/>Isolated worktree + auto-fmt + unsigned commit"]
        S3["3. GATE<br/>verify.py: scope, tests, clippy/lint"]
        S4["4. REVIEW<br/>Cross-family adversarial review.md"]
        S5["5. MERGE<br/>L26 base guard + Layer-3 clean-commit check"]
        S1 --> S2 --> S3
        S3 -->|"PASS"| S4
        S3 -->|"FAIL: rework / escalate distinct arm"| S2
        S4 -->|"VERDICT: PASS"| S5
        S4 -->|"VERDICT: CHANGES"| S2
    end

    S2 -.->|"tokens, latency, status"| Ledger
    S3 -.->|"pass/fail, lines, failure modes"| Ledger
    S4 -.->|"review verdict, lessons"| Ledger
    S5 -.->|"merged commit, backlog tick"| Ledger

    Ledger --> Pricing["Pricing & Platform Accounting<br/>(src/pricing.ts)"]
    Ledger --> BrainProj["Factory Brain Projection<br/>(Elo, Stratum Δbase, Failure Modes)"]
    Pricing --> Cockpit["Live Taktfab Cockpit<br/>http://127.0.0.1:7070 (src/server.ts)"]
    BrainProj --> Cockpit
```

---

## 3. Factory Brain & Bias-Free Evaluation Engine

The **Factory Brain** ([src/brain.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/brain.ts)) is Taktfab's private, persistent performance memory. Its ratings, failure histograms, and duel results are stored inside `.taktfab/ledger.db` and **never passed into worker model prompts**.

### How Evaluation Works (Deterministic + Blind AI Judge)

```mermaid
flowchart LR
    subgraph Sources["Two Evidence Sources"]
        Prod["Production Slice Runs<br/>(tfab drive / tfab task)"]
        Duels["Controlled Head-to-Head Duels<br/>tfab duel (real task) & tfab eval (synthetic)<br/>Identical base commit · Clean isolated worktrees"]
    end

    Prod --> Quant["Deterministic Quantitative Scorer<br/>scoreQuantitative (0-100)<br/>Gate pass, 1st-shot, line cap, tokens,<br/>actual vs API cost, latency, failure modes"]
    Duels --> Quant

    Duels --> Judge["2-Pass Blind 3rd-Family AI Judge<br/>(judgeDuel)<br/>Different vendor family from A & B<br/>Anonymized Candidate 1 vs Candidate 2<br/>Pass 1: (A,B) · Pass 2: (B,A)"]

    Quant -->|"60% Weight"| Combine["Deterministic Score Combiner<br/>combineDuelScores"]
    Judge -->|"40% Weight<br/>(correctness, edgeCases,<br/>maintainability, scopeDiscipline)"| Combine

    Quant --> Stratum["Per-Stratum Knowledge Base<br/>slice/T0 · slice/T1 · slice/T2 · synthetic/*<br/>Stratum Baselines & Δbase"]
    Combine --> FairElo["Fair Elo Ratings (K=32, base 1500)<br/>Global + Per-Category Elo"]

    Stratum --> Router["Brain-Driven Router<br/>rankCandidatesWithBrain"]
    FairElo --> Router
```

### How Bias & Unfairness Are Eliminated

1. **No Cross-Tier Difficulty Confounding (Easy vs. Hard Tasks)**
   - *The trap:* If a lightweight model (e.g. `GLM 5.3 Flash`) gets easy `Tier 0` tasks and scores 85/100 while a frontier model (e.g. `Codex 6.2 Sol`) tackles hard `Tier 2` Rust UI tasks and scores 45/100, a naive global average would falsely rank the lightweight model higher.
   - *The fix:* `rankCandidatesWithBrain()` compares models **strictly within the same difficulty stratum** (`slice/T0`, `slice/T1`, `slice/T2`, or `synthetic/<task>`). High scores on easy `T0` tasks **never bleed into `T2` routing**. For global reporting, the Brain computes each stratum's baseline mean (`categoryBaselines`) and reports every model's difficulty-normalized **`Δbase`** (`model_score - stratum_baseline`).
2. **No Warm-Start Escalation Handoff Bias**
   - *The trap:* When Model A starts cold from an empty worktree, writes 95% of a feature, and misses a check by a few lines, Model B steps into the *same worktree* with Model A's code and the exact error log, tweaks 20 lines, and passes. Counting that as a head-to-head Elo win unfairly crushes Model A.
   - *The fix:* **Fair Elo ratings ONLY update from identical-starting-state duels** (`tfab duel` / `tfab eval` on clean isolated worktrees). Warm-start escalation fixes are tracked separately as diagnostic **`rescues` / `handedOff`** alongside **`coldPassRate`** (starting from scratch).
3. **No Judge Position Bias or Vendor Self-Preference**
   - *The trap:* LLMs often prefer whichever answer appears first ("Candidate 1") or favor code written in their own model family's style.
   - *The fix:* `pickBlindJudgeArm()` requires a **3rd vendor family** (neither A's nor B's family), strips all model/platform names, and runs **2-pass swapped judging by default**: Pass 1 evaluates `(A=1, B=2)` and Pass 2 evaluates `(B=1, A=2)`. Both un-swapped rubrics are averaged; if the judge contradicts itself across the swap, `positionConsistent` is marked `false`, confidence is halved, and the verdict neutralizes to a tie.
4. **No Small-Sample Hijacking or Legacy Fallback Leaks**
   - Bayesian shrinkage (`priorWeight = 2`, conservative `quantPrior = 42`) and a same-stratum minimum observation count (`minObservations = 3`) prevent one lucky run from overriding proven performers.
   - Arms failing with `auth_error` (and 0 passes) receive a heavy demotion penalty (`-30`).
   - When `factory.yaml` explicitly defines `candidates` for a tier, `dispatchSlice()` keeps Brain ranking strictly inside those configured candidates so unconfigured/broken fallback arms never hijack dispatch.

### Brain CLI Commands
- `tfab brain [--json]` — View per-model Elo, cold-start pass rate, raw quant score, difficulty-adjusted `Δbase`, fair duel `W-L-T`, escalation `rescues`, actual cost, failure modes, and stratum baselines.
- `tfab eval --arms <armA>,<armB> [--judge <armC>]` — Run built-in synthetic ("unreal") calibration tasks (`synth-algo-intervals`, `synth-sec-safepath`) head-to-head in clean temp directories and record `brain.duel` events.
- `tfab duel --arms <armA>,<armB> --goal "<goal>" --test "<cmd>" [--repo <path>] [--judge <armC>]` — Pit two models head-to-head on any real repository task from the exact same `HEAD` commit.

---

## 4. Multi-Vendor Harnesses, Effort Suffixes & Quotas

Taktfab connects all installed AI coding platforms under one unified routing and quota layer:

| Platform / Harness | Transport | Reasoning Effort & Model Format | Billing Source | Quota Pool |
|---|---|---|---|---|
| **Codex CLI** (`codex`) | Headless CLI (`codex exec`) | `codex@gpt-6.2-sol:medium` → `-c model_reasoning_effort="medium"` | Flat-rate subscription (`$0.00` billed) | `chatgpt` |
| **Antigravity ACP** (`agy-acp`) | ACP JSON-RPC (`agy acp`) | `agy-acp@gemini-4-neon-medium` (`accept-edits`, `session/set_model`) | Flat-rate subscription (`$0.00` billed) | `antigravity` |
| **OpenCode** (`opencode:...`) | Headless CLI (`opencode run`) | `opencode:opencode/<free>` and `opencode:opencode-go/<model>` | Free (`local`) or Go subscription (`$0.00`) | `opencode-free`, `opencode-go` |
| **Mistral Vibe** (`vibe` / `vibe-acp`) | Headless CLI or ACP JSON-RPC | `vibe-acp@zai-glm-5-3-flash-vibe-free`, `vibe-acp@mistral-large-4-0:high` | Free (`local`) or paid API (per-token `$`) | `vibe-free`, `mistral-vibe` |
| **Claude Code** (`claude-code` / `claude-acp`) | Headless CLI or ACP | `claude-code@haiku|sonnet|opus` | Flat-rate subscription (`$0.00` billed) | `claude` |

Key recent hardening fixes:
- **Effort parsing (`splitModelEffort`)**: Cleanly separates `:none|minimal|low|medium|high|xhigh|max|ultra` suffixes without breaking version/date tags.
- **OpenCode exit-0 error detection**: Catches `"Error: Free usage limit reached..."` / `"OpenCode Go ... usage limit reached"` even when the CLI exits with status `0`, automatically recording quota cooldowns and failing over.
- **Live catalog & binary probing (`probeAvailableArms`)**: Checks which CLIs are installed and queries `opencode models` so missing tools/models are skipped before dispatch.
- **Distinct-arm escalation**: Stepping `T1 → T2` automatically skips the previous builder arm so retries try a fresh model instead of repeating the same failure.

---

## 5. Accurate Token, Cost & Timeout Accounting

Implemented in [src/pricing.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/pricing.ts) and surfaced in the Cockpit ([src/server.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/server.ts)):

- **Two distinct dollar metrics (never conflated):**
  1. **Total Token Cost (API-equivalent $)**: What the exact `tokensIn`, `tokensOut`, and `tokensCached` would cost at standard API per-million-token rates (configurable under `pricing:` in `factory.yaml`). Useful for measuring raw compute efficiency across platforms.
  2. **Actual Billed Cost ($)**: Real money charged to your wallet—`$0.00` for flat-rate subscriptions (`chatgpt`, `antigravity`, `opencode-go`, `claude`) and free tiers (`opencode-free`, `vibe-free`), and real per-token `$` for metered APIs (`mistral-vibe`, `api:*` models).
- **Accurate token capture across harnesses**: Captures `tokensIn`, `tokensOut`, and `tokensCached` from Claude JSON output, Codex `tokens used` lines, and ACP `usage_update` notifications, plus logs planner and reviewer calls so nothing is missed.
- **Accurate stage timers & quota resets**: Tracks each active stage's configured `timeoutMs` (e.g. `15m` from `factory.yaml`), live elapsed time, and full date + time quota reset stamps (so multi-day or monthly resets like `Jan 1, 2027` are never confused with "today at 1:00 AM").

---

## 6. Four-Tier Memory Architecture (Cortex + Cognee)

Taktfab's memory engine ([src/memory.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/memory.ts)) stores every memory as a versioned Markdown file in a local git repo (`.taktfab/memory/`) and mirrors it into a local **Cognee** knowledge-graph & semantic-search server ([src/cognee.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/cognee.ts), running on `http://127.0.0.1:8020` with 100% local Ollama embeddings & LLM at `$0.00`). If Cognee is offline, Taktfab falls back cleanly to BM25 without losing a single memory.

```mermaid
flowchart LR
    subgraph Scopes["4 Isolated Memory Tiers (Git Source of Truth + Cognee Datasets)"]
        S1["1. Session Memory (private)<br/>session/&lt;jobId&gt;/role-&lt;role&gt;/*.md<br/>Cognee: taktfab-session-&lt;jobId&gt;-&lt;role&gt;<br/>7-day TTL"]
        S2["2. Shared Session Memory<br/>session/&lt;jobId&gt;/shared/*.md<br/>Cognee: taktfab-shared-session-&lt;jobId&gt;<br/>7-day TTL"]
        S3["3. Persistent Agent Memory<br/>agent/&lt;role&gt;/*.md<br/>Cognee: taktfab-agent-&lt;role&gt;"]
        S4["4. Persistent Project &amp; Org Memory<br/>project/&lt;key&gt;/*.md · org/*.md<br/>Cognee: taktfab-project-&lt;key&gt; · taktfab-org"]
    end

    S1 -->|"Only this role in this session"| Recall["Budgeted Recall<br/>(budget_tokens: 1200)<br/>Cognee Semantic + Recency + Trust"]
    S2 -->|"All roles in this job<br/>(Planner ↔ Builder ↔ Reviewer)"| Recall
    S3 -->|"Cross-session role tactics"| Recall
    S4 -->|"Cross-session repo &amp; org lessons"| Recall
    Recall --> Prompt["Injected into Planner / Builder / Reviewer Prompts"]
```

- **Private Session Memory (`scope: "session"`)**: Private to one role inside one active job (e.g., Builder's own gate retry notes). Never leaks to other roles or other jobs.
- **Shared Session Memory (`scope: "shared-session"`)**: Shared across Planner, Builder, escalated Builders, and Reviewer inside the *same* job (plan contracts, gate failure root causes, review findings, completed-slice summaries), while staying isolated from other jobs.
- **Persistent Memory (`scope: "agent" | "project" | "org"`)**: Long-lived knowledge across sessions (distilled lessons from `lessons.md`, reviewer lessons, merged job summaries, org rules), protected by trust weights (`human > evidence > model`) and memory PRs for untrusted writes.
- **CLI Commands**:
  - `./scripts/cognee-up.sh` — Start local Cognee (`127.0.0.1:8020`, Ollama `nomic-embed-text` + `gemma4:26b`, `$0.00`).
  - `tfab memory seed --repo <path>` — Seed existing `factory/lessons.md` into Cortex + Cognee.
  - `tfab memory list` / `tfab memory search "<query>" [--session <id>] [--role builder] [--repo <path>]` / `tfab memory reindex`.

---

## 7. Live Cockpit UI & Token-Efficient Execution

Served locally via `tfab up --port 7070` ([src/server.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/server.ts)):

- **5-Stage Job Pipeline Cards**: Every active/recent job displays a clear visual stage progression (`PLAN → BUILD → GATE → REVIEW → MERGE`), active slice, current builder/reviewer pair, live elapsed time vs. stage timeout, and escalation count.
- **KPI Strip**: Active jobs, total tokens (in/out/cached), API-equivalent token cost, and actual billed spend.
- **Factory Brain · Model Intelligence & Arena (`/api/brain`)**: Live leaderboard of Elo ratings, pass rates, difficulty-normalized `Δbase`, recent duels, and top failure modes.
- **Platforms · Tokens, Actual Cost & Quotas**: Per-platform breakdown separating API-equiv cost vs. actual billed `$` and showing accurate quota cooldown dates.
- **Token-Efficient Operations**: Run `./scripts/cognee-up.sh`, `tfab up --port 7070`, and `tfab drive --repo <path> --max-jobs 20` directly in a terminal or `tmux` session rather than inside an interactive LLM chat thread. That burns **0 orchestrator chat tokens** while Taktfab drives the factory deterministically; only open a short chat session when editing Taktfab or resolving a `needs-human` gate.
- **Incremental UI Backlog (`UI-1`–`UI-5`)**: Analysis of `iii.dev`'s multi-component UI and planned modular cockpit upgrades are tracked in [docs/inspiration-iii.md](file:///Users/lamda/Documents/GitHub/0Factory/docs/inspiration-iii.md) and [docs/team-oneclick-backlog.md](file:///Users/lamda/Documents/GitHub/0Factory/docs/team-oneclick-backlog.md).

---

## 8. Codebase Map of Recent Changes

| File | Responsibility |
|---|---|
| [src/brain.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/brain.ts) | Deterministic quantitative scorer, 2-pass blind 3rd-family AI judge, per-stratum Elo & `Δbase` projection, same-stratum Brain router, `runDuel()` & `runSyntheticEval()` |
| [src/pricing.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/pricing.ts) | Model token-rate catalog, API-equivalent vs. actual billed cost calculator, per-platform cost aggregator |
| [src/slice-driver.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/slice-driver.ts) | Continuous backlog/job driver, `probeAvailableArms()`, Brain-ranked multi-vendor dispatch, cross-family review enforcement, L26 & zero-signature merge guards |
| [src/harness.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/harness.ts) | `splitModelEffort()`, Codex reasoning effort + token parsing, Vibe headless harness, OpenCode exit-0 error detection, cached token capture |
| [src/acp.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/acp.ts) | `agy-acp` and `vibe-acp` adapters, `accept-edits` mode handling, `thought_level` config options, `usage_update` token capture, model-aware families |
| [src/quota.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/quota.ts) & [src/fitness.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/fitness.ts) | Multi-vendor quota pools (`antigravity`, `mistral-vibe`, `vibe-free`, `opencode-go`, `opencode-free`) and billing source classification |
| [src/dispatcher.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/dispatcher.ts) & [src/config.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/config.ts) | Complexity tier scoring (`easy`/`standard`/`complex`) with per-tier `candidates` & `reviewer_candidates` and custom `pricing:` overrides |
| [src/server.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/server.ts) & [src/cli.ts](file:///Users/lamda/Documents/GitHub/0Factory/src/cli.ts) | 5-stage Cockpit UI, `/api/brain`, per-platform cost & quota panels, `tfab brain`, `tfab duel`, `tfab eval`, updated `tfab doctor` |
| [factory.yaml](file:///Users/lamda/Documents/GitHub/0Factory/factory.yaml) | Subscription-first multi-vendor complexity routing config (`timeout: 15m`, `commits.no_signature: true`) |
| [test/brain.test.ts](file:///Users/lamda/Documents/GitHub/0Factory/test/brain.test.ts), [test/pricing.test.ts](file:///Users/lamda/Documents/GitHub/0Factory/test/pricing.test.ts), [test/acp.test.ts](file:///Users/lamda/Documents/GitHub/0Factory/test/acp.test.ts), [test/slice-driver.test.ts](file:///Users/lamda/Documents/GitHub/0Factory/test/slice-driver.test.ts) | Unit and end-to-end test suite covering Brain fairness/anti-bias rules, 2-pass swapped judge, pricing accounting, ACP adapters, and slice driving |
