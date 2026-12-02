# Workstreams: ranked, with tasks, tools, improvements, and metrics

Each workstream is a part of the system we design and build. They are ranked by four criteria, each scored 1–5:

- **Dependency**: does everything else need it first?
- **Moat**: how hard would it be for others to copy?
- **Sellability**: does a buyer *see* it in a demo?
- **Cost**: effort for one person. Here 5 means cheap.

Each workstream below follows the same layout:
- **Why this rank**
- **Tasks**: each has a done-criterion you can check
- **Use**: tools we run as-is
- **Inspire**: tools we only learn from
- **How we improve on them**
- **Metrics**: what we measure, with target values
- **Sales line**

---

## Ranking

| Rank | Workstream | Dependency | Moat | Sellability | Cost | Phase |
|---|---|---|---|---|---|---|
| **1** | W1 Foreman: workflow, sealed contracts, gates | 5 | 4 | 4 | 3 | M0 |
| **2** | W2 Bays: sandboxes, egress, package mirror | 5 | 2 | 3 | 4 | M0 |
| **3** | W3 Switchboard: harness adapters, token router, Fitness Ledger | 4 | **5** | 5 | 3 | M0 capture → M1 learning |
| **4** | W4 Cockpit UX | 3 | 3 | **5** | 3 | M0 minimal → M1 full |
| **5** | W5 Evals: Replay Bench + public benchmark harness | 3 | 4 | 4 | 4 | M1 |
| **6** | W6 Memory + Skill Foundry | 2 | 3 | 3 | 3 | M1–M2 |
| **7** | W7 Security reviewer + Patch Pilot | 2 | 3 | 4 | 3 | M1–M2 |
| **8** | W8 Ops / SRE | 1 | 2 | 3 | 2 | M2 |
| **9** | W9 Marketing + Sales roles | 1 | 3 | 4 | 3 | M3 |
| **10** | W10 Team / swarm / enterprise | 1 | 2 | 2 | 2 | M3+ |

**How to read it.**
- W1 and W2 are the floor; nothing runs without them.
- W3 is the moat. **Its data capture ships in M0 even though the learning ships in M1**, because ledger data can't be collected retroactively.
- W4 is what sells.
- W5 is what lets us *prove* we're better, both to ourselves and to buyers.

---

## W1 — Foreman (workflow engine, sealed contracts, gates) · Rank 1

**Why this rank.** Every other workstream plugs into it. "Deterministic skeleton, intelligent muscles" is also our reliability claim.

**Tasks**

| # | Task | Done when |
|---|---|---|
| 1.1 | Define the **Task Envelope** schema (goal, repo, base commit, contracts, sealed test hashes, budget, risk, role, memory refs, parent run) | JSON Schema + TS types; validated on every step |
| 1.2 | Event-sourced ledger on SQLite (append-only `events` table + projections) | Rebuilding any run's state from events reproduces the UI exactly |
| 1.3 | State machine for the default pipeline: `intake → design → G1 → seal-tests → build ∥ → verify → security → document → G2 → merge` | Runs end-to-end on a sample repo; a crash and restart resumes at the same step |
| 1.4 | **Sealed contracts**: tester commits tests, Foreman stores hashes, builder bay mounts them read-only, verify step re-hashes | Deliberately tampering with a test fails the run with a "seal broken" event |
| 1.5 | **Risk scorer** v1 (see formula below) | Unit-tested against 20 hand-labelled example changes |
| 1.6 | Jidoka gates + approval channels (web, ntfy push, Telegram) with one-tap approve/reject and a "why" field | A gate can be approved from a phone in under 10 seconds |
| 1.7 | Failure policy: retry with a different model → escalate to human after N; loop detector (same error signature ×3) | No run loops forever; every stuck run reaches a human |
| 1.8 | Budgets: per run, per day; on exceed → gate / stop / downgrade | Spend never exceeds the cap by more than one step's cost |
| 1.9 | Pipeline-as-code: `factory.yaml` pipelines with custom steps | A user adds a "lint" step without touching core code |

**Risk score v1** (0–100):
```
risk = 25·env(prod=1, staging=0.4, dev=0)
     + 20·sensitive_paths_touched (auth, payments, infra, migrations, secrets)
     + 15·min(1, files_changed/30)
     + 15·external_effect (email, post, payment, customer data)
     + 10·new_dependencies
     + 10·(1 − test_coverage_of_diff)
     +  5·cross_family_disagreement
```
The weights are config. Later we calibrate them against escaped defects: changes that caused reverts should have had high scores.

**Use:** SQLite (bun:sqlite) · Zod / JSON Schema · ntfy (open-source push notifications) · Telegram Bot API · XState (optional, for statecharts) · git.

**Inspire:**
- Temporal / Restate / DBOS: durable execution semantics
- LangGraph: interrupts and checkpoints for human in the loop
- HumanLayer: approval UX
- SuperPlane: event-driven canvas, run inspection
- MetaGPT / ChatDev: role pipelines
- GitHub Actions: pipeline syntax people already know

**How we improve:**
- Sealed tests and cross-family rules are **enforced by the engine**, not left to prompt etiquette.
- Gates are **risk-scored**, not fixed. Solo users see roughly 1 approval per task instead of 5.
- Every gate decision feeds back into calibrating the risk weights.

**Metrics**

| Metric | Target (M1) |
|---|---|
| Resume-after-crash success | 100% |
| Seal-tamper detection | 100% of injected tampering tests |
| Approvals per accepted task (human interrupts) | ≤ 1.5 |
| Stuck runs reaching a human within 15 min | 100% |
| Median approval latency | < 5 min (it's a phone tap) |

**Sales line:** "Agents can't cheat their way to a green build, and you approve from your phone only when it matters."

---

## W2 — Bays (sandboxes, egress, package mirror) · Rank 2

**Why this rank.** No safe autonomy without isolation. It's mostly composition of existing tools, so it's cheap, but it must exist first.

**Tasks**

| # | Task | Done when |
|---|---|---|
| 2.1 | `Bay` interface: create / exec / stream / snapshot / fork / destroy | Two drivers pass the same conformance test suite |
| 2.2 | Driver: **Apple `container`** (macOS 26+) | Boots a bay from an OCI image in under 3 s on Apple Silicon |
| 2.3 | Driver: **Docker** (+ gVisor `runsc` on Linux) as the universal fallback | Works on Linux and on Docker Desktop/OrbStack |
| 2.4 | Egress proxy with allowlist (router, forge, mirror only) + log of blocked attempts | `curl evil.com` from a bay is blocked and appears in the cockpit |
| 2.5 | Package mirror with **minimum package age** (pnpm `minimumReleaseAge`, uv `exclude-newer`, Verdaccio/devpi) | Installing a package published yesterday is refused by default |
| 2.6 | Secret broker: short-lived scoped tokens injected per run, never written to disk | Grepping a finished bay's filesystem finds no long-lived secret |
| 2.7 | Bay recorder: terminal (asciinema cast), process tree, file diffs, egress log → OTel | Any run is replayable in the cockpit |
| 2.8 | Take-over: open a shell / openvscode-server in a live bay from the cockpit | A human edits a file mid-run and the agent resumes with that edit |
| 2.9 | Driver: **microsandbox** (Linux/KVM), with snapshot/fork | Fork from a step in under 2 s |

**Use:** Apple `container` · Docker / OrbStack · gVisor · microsandbox · E2B self-host (later) · Kata (swarm) · Verdaccio · devpi · Athens · Smokescreen or Envoy as egress proxy · openvscode-server · asciinema format.

**Inspire:**
- Docker Sandboxes: microVM per agent
- Dagger container-use: environment-per-agent with git branches
- E2B: SDK ergonomics
- Daytona: devcontainer-style workspaces
- Brig: monitoring outside the VM boundary
- Firecracker: snapshot and restore

**How we improve:**
- **One interface from laptop to cluster.** The same run moves from Apple container on a Mac to Kata in k8s with a config change.
- **Supply-chain defence by default** (age gate + mirror). Almost no agent sandbox ships this.
- **Human take-over** is built in, not an afterthought.

**Metrics**

| Metric | Target |
|---|---|
| Bay cold start p50 (Mac) | < 3 s |
| Fork-from-step time (microVM driver) | < 2 s |
| Blocked egress attempts surfaced | 100% |
| Secret leakage in bay artifacts (scanned with Gitleaks) | 0 |
| Escape test suite (known container-escape probes) | 100% blocked on VM drivers |

**Sales line:** "Every agent works in its own throwaway VM. It can't touch your laptop, your secrets, or an npm package published yesterday."

---

## W3 — Switchboard (harness adapters, token router, Fitness Ledger) · Rank 3, the moat

**Why this rank.** It is the hardest piece to copy and the clearest economic value. It ranks below W1 and W2 only because it needs them to run.

**Tasks**

| # | Task | Done when |
|---|---|---|
| 3.1 | `Harness` interface + **ACP client** | Gemini CLI (native ACP) runs a task and streams plan, tool, and diff events |
| 3.2 | Adapters: Claude Code (Zed's ACP adapter / headless `-p`), Codex (`codex-acp` / `exec`), OpenCode, Pi (headless), Hermes | Each passes a 10-task adapter conformance suite |
| 3.3 | Token router sidecar (LiteLLM default, Bifrost optional) with per-run virtual keys and caps | Bays use only virtual keys; a revoked key kills access instantly |
| 3.4 | **Fitness Ledger capture** (ships in M0): one row per task attempt | Every run writes `context → outcome` rows (schema below) |
| 3.5 | Task classifier: `task_type`, language, size, repo tags (a cheap local model + heuristics) | ≥ 85% agreement with hand labels on 100 tasks |
| 3.6 | **Thompson-sampling router** over `(harness, model)` per context bucket, with hard constraints (residency, diversity, budget) | On Replay Bench, beats "always one model" on quality per dollar |
| 3.7 | **Quota tracker**: per-subscription window estimates (from CLI status output, usage logs, and observed rate limits) | Predicts "window exhausted" within ±10% |
| 3.8 | Spend order `subscription → local → API` + off-peak scheduling of low-urgency work | Paid-API share falls with no drop in accept rate |
| 3.9 | Champion/challenger shadow mode for new models | A new model gets promoted only with a statistically significant win on Replay Bench |
| 3.10 | Community Fitness Index client (opt-in, aggregate, k-anonymous) | Privacy review passes; no code or prompts leave the machine |

**Fitness Ledger row (v1)**
```ts
{
  run_id, step, role, task_type, language, size_bucket, repo_tags[],
  harness, model, model_family, transport,
  outcome: {
    tests_passed: bool,
    seal_intact: bool,
    review_score: 0..1,           // cross-family reviewer
    accepted: bool,               // merged
    human_edit_ratio: 0..1,       // human-changed lines / agent lines within 7d
    reverted_7d: bool
  },
  cost_usd, cost_source: "subscription" | "local" | "api",
  tokens_in, tokens_out, wall_ms, retries
}
```
**Reward** = `accepted × (1 − human_edit_ratio) × (1 − reverted_7d)`, which lies between 0 and 1. The router maximizes `E[reward] − λ·cost − μ·latency`.

**Use:** LiteLLM · Bifrost · ACP TypeScript SDK · Zed's Claude Code adapter · `codex-acp` · Ollama / LM Studio / MLX / vLLM.

**Inspire:**
- RouteLLM (lm-sys): learned strong/weak routing
- Arch-Router: preference-based routing with a small model
- Not Diamond / Martian / OpenRouter auto: commercial routers
- ccusage: subscription usage tracking
- Public leaderboards (Terminal-Bench, SWE-bench Pro, Aider polyglot): cold-start priors

**How we improve:**
- Existing routers route **requests** and learn from **benchmarks or preferences**. We route **tasks to whole agents** and learn from **real outcomes in your repo**: merged, edited, reverted.
- We account for **flat-rate subscription capacity** as a real cost tier. No router does this.
- Community priors solve cold start without sharing code.

**Metrics**

| Metric | Definition | Target |
|---|---|---|
| Router regret | (oracle reward − router reward) on Replay Bench, at equal budget | ↓ every month; < 10% by M2 |
| Cost per accepted task | total $ / accepted tasks | −50% vs single-frontier baseline |
| Paid-API share of spend | api $ / total $ | ↓, with accept rate held constant |
| P(success) calibration | Brier score of predicted vs actual | < 0.2 |
| Quota prediction error | predicted vs actual window exhaustion | ±10% |

**Sales line:** "It learns which AI is best for *your* code, and burns your flat-rate subscriptions before your credit card."

---

## W4 — Cockpit UX · Rank 4

**Why this rank.** Buyers judge with their eyes. The data comes from W1–W3, so this is a projection layer and can follow them closely.

**Tasks**

| # | Task | Done when |
|---|---|---|
| 4.1 | **Gemba (floor view)**: live card per agent (role, harness/model, step, Commentator one-liner, cost, elapsed) | Updates within 1 s over SSE |
| 4.2 | **Run view**: timeline of events, trace, diff (Monaco), terminal replay (asciinema player), *Take over* and *Fork from here* | Any past run fully inspectable |
| 4.3 | **Approvals inbox**: risk-sorted cards with evidence (tests, scans, diff stats, cost, why it was flagged) | Matches the mobile push card exactly |
| 4.4 | **Ledger view**: heatmap role × task type × model (accept rate, $/task), quota bars per subscription | A user can answer "who's best at Python tests?" in 5 s |
| 4.5 | **Intake**: one text box, "describe what you want" → architect drafts spec → G1 | Idea → first running agents in < 2 min |
| 4.6 | `taktfab` CLI parity (alias `tfab`): `up`, `hire`, `task`, `approve`, `watch`, `fork`, `ledger` | Every UI action is scriptable |
| 4.7 | Config round-trip: UI edits write commits to `factory.yaml` | `git log` shows every config change |
| 4.8 | Security and CVE view (with W7); Ops view (with W8) | — |
| 4.9 | **Andon** button: stop one run or the whole factory from the cockpit, CLI (`tfab andon`), or a phone notification | All bays paused within 2 s; resumable |

**Use:** React + shadcn/ui · React Flow (xyflow) for pipeline canvas · Monaco diff · xterm.js / asciinema-player · SSE · Phoenix embeds for traces.

**Inspire:**
- Vibe Kanban, Conductor, Sculptor, Claude Squad: parallel-agent UX
- OpenHands UI
- SuperPlane canvas
- Linear: speed and keyboard-first design
- Vercel deployments: status clarity
- Temporal UI: event history
- Langfuse: trace views

**How we improve:**
- **Narrated**: the Commentator turns raw events into plain-language status, so you understand the floor at a glance.
- **Money-aware**: cost and quota are first-class on every card.
- **Take over / fork** from any moment.
- The cockpit shows **why** a gate fired, not just that it did.

**Metrics**

| Metric | Target |
|---|---|
| Time-to-first-PR (fresh install) | < 10 min |
| Time to answer "what is my factory doing?" (user test) | < 10 s |
| Approval from push notification → decision | < 10 s median |
| SUS usability score (5-user test) | ≥ 80 |

**Sales line:** "Watch your AI team work like a live control room, and step in at any moment."

---

## W5 — Evals: Replay Bench + public benchmark harness · Rank 5

**Why this rank.** Without it, every claim in W1–W4 is a vibe. It is also our marketing proof (see business.md §4.2).

**Tasks**

| # | Task | Done when |
|---|---|---|
| 5.1 | Replay Bench generator: every merged task becomes `(issue, base commit, sealed tests, accepted diff)` | Runs automatically after each merge |
| 5.2 | Replay runner: rerun N cases with any `(harness, model, config)` in bays, score with sealed tests + reviewer | 30-case replay finishes overnight on one Mac |
| 5.3 | Public benchmark adapter: SWE-bench Verified/Pro subset + Terminal-Bench 2 (Harbor) | Reproducible script; results published with config |
| 5.4 | **"Bare vs. factory" experiment**: the same harness + model run alone vs inside Taktfab | Uplift (or no uplift) reported honestly, with confidence intervals |
| 5.5 | Role evals with promptfoo (architect spec quality, commentator accuracy, marketing tone) | CI fails if a prompt or config change regresses |
| 5.6 | Red-team suite: prompt injection in issues and web pages, poisoned memory, slopsquatting packages (garak / promptfoo red-team) | Pass rate tracked per release |
| 5.7 | Factory-config CI: any change to `factory.yaml` runs a quick replay before it applies | Bad config can't silently degrade the factory |

**Use:** Inspect AI · promptfoo · DeepEval · Harbor/Terminal-Bench 2 · SWE-bench harness · mini-swe-agent (as neutral baseline) · Phoenix evals.

**Inspire:**
- SWE-bench Pro: identical scaffold for every model, which isolates model capability
- Aider polyglot leaderboard
- LiveCodeBench: contamination-aware

**How we improve:**
- **Your own history is the benchmark.** It is private, uncontaminated, and grows automatically.
- We publish a "factory uplift" number, not just model scores.

**Metrics**

| Metric | Target |
|---|---|
| Replay Bench size | grows with every merge; ≥ 50 cases by M2 |
| Factory uplift vs bare harness | measured and published; aim for +5–10 points on a public subset (hypothesis, not a promise) |
| Red-team pass rate | ≥ 95% |
| Eval runtime for 30 replays | < 8 h on one Mac (overnight) |

**Sales line:** "We don't ask you to trust us. Here is the benchmark, the config, and the script to rerun it."

---

## W6 — Memory + Skill Foundry · Rank 6

**Why this rank.** It adds real value over time, but strong open-source projects (Mem0, Cognee, Letta) exist. Our value is the *wiring and governance*, not storage.

**Tasks**

| # | Task | Done when |
|---|---|---|
| 6.1 | Memory file format: Markdown + YAML front-matter (`scope`, `role`, `provenance.run_id`, `evidence[]`, `trust`, `expires`) in a `memory/` git repo | Humans can read and edit every memory |
| 6.2 | Cortex API: `remember / recall / forget / improve`, with backends Mem0 (agent scope) and Cognee (project graph) | Backends are swappable; indexes can be rebuilt from git |
| 6.3 | Retrieval with token budget: relevance × recency × trust | Context injection never exceeds budget |
| 6.4 | Provenance + trust: untrusted-derived memories can't reach org scope without review | Poisoning red-team (W5.6) passes |
| 6.5 | **Kaizen night shift** (local model): dedupe, decay, contradiction resolution → memory PR | One nightly PR, reviewable in < 2 min |
| 6.6 | **Skill Foundry**: a recurring successful trajectory (≥ 3 similar accepted runs) → draft `SKILL.md` → review → shared across harnesses | Skills load in Claude Code, Hermes, and Pi |
| 6.7 | Memory ablation eval: replay with vs without memory | Uplift measured |

**Use:** Mem0 / OpenMemory · Cognee (`memify`) · agentskills `SKILL.md` format · git.

**Inspire:**
- Letta: sleep-time compute
- Zep/Graphiti: temporal knowledge graph (facts with validity time)
- Basic Memory: Markdown memory over MCP
- Hermes Agent: periodic memory review and self-written skills
- Claude Code: `CLAUDE.md` conventions
- Supermemory

**How we improve:**
- **Git is the source of truth.** Memory is reviewable, diffable, revertible, and vendor-neutral.
- **Provenance and trust levels** stop memory poisoning, a real gap in most memory tools.
- **Memory value is measured** by ablation, not assumed.

**Metrics**

| Metric | Target |
|---|---|
| Memory uplift (accept rate with vs without, on replay) | > 0 and statistically significant, or we simplify |
| Retrieval precision@5 (LLM-judged + spot checks) | ≥ 0.7 |
| Contradictions / stale memories found per nightly pass | trending ↓ |
| Poisoning attempts reaching org memory | 0 |
| Skills reused per week | ↑ |

**Sales line:** "Your AI team remembers your codebase and gets better every night. You can read and edit everything it remembers."

---

## W7 — Security reviewer + Patch Pilot · Rank 7

**Why this rank.** The scanners are commodity; the *closed loop* to production is rare and sells well. It needs W1–W3 first.

**Tasks**

| # | Task | Done when |
|---|---|---|
| 7.1 | Security step: Semgrep CE/Opengrep, Gitleaks, OSV-Scanner, Trivy (fs + IaC), with results normalised to SARIF | All findings shown on the PR card |
| 7.2 | LLM triage of findings (local model): dedupe, explain, rate exploitability | False-positive rate ↓ vs raw scanners |
| 7.3 | SBOM per build (Syft) stored in ledger; OWASP Dependency-Track optional | Every deployed artifact has an SBOM |
| 7.4 | Feed watcher: OSV, GHSA, CISA KEV, EPSS scores, every 15 min | A new CVE matched to deployed SBOMs within 15 min |
| 7.5 | Reachability: govulncheck (Go), OSV-Scanner call analysis, Semgrep reachability rules | Priority = CVSS × EPSS × KEV × reachable × exposure |
| 7.6 | Auto-patch run: bump / backport / mitigation → sealed tests → rescan → OpenVEX statement → gate | End-to-end CVE demo works |
| 7.7 | Minimal base images (Wolfi/Chainguard/distroless) as defaults in generated projects | Fewer CVEs at birth |
| 7.8 | Signing (cosign) + provenance attestation | Artifacts verifiable |

**Use:** Semgrep CE / Opengrep · Gitleaks · TruffleHog · OSV-Scanner · Trivy · Grype · Syft · Dependency-Track · Renovate · cosign · OpenVEX · CISA KEV · FIRST EPSS · ZAP/Nuclei (DAST, later).

**Inspire:**
- Snyk, Socket.dev: supply-chain UX
- GitHub Dependabot + Copilot Autofix
- Chainguard: CVE-free images

**How we improve:**
- **Feed → reachability → fix → test → canary → prod, in one loop**, with a time-to-fix clock on the front page.
- Scanners plus an LLM reviewer from a different model family cut false positives.

**Metrics**

| Metric | Target |
|---|---|
| CVE → matched to deployment | < 15 min |
| CVE MTTR (critical, reachable) | < 4 h with a human gate; < 1 h auto (policy permitting) |
| SBOM coverage of deployed artifacts | 100% |
| Security reviewer false-positive rate (on labelled set) | < 20% |
| Secrets committed | 0 |

**Sales line:** "A critical CVE drops at 2 a.m. By breakfast, a tested fix is waiting for your one-tap approval."

---

## W8 — Ops / SRE · Rank 8

**Why this rank.** A solo builder needs "deploy and keep it up," not a full SRE organisation. Start with simple deploy targets.

**Tasks**

| # | Task | Done when |
|---|---|---|
| 8.1 | Deploy adapters: Kamal (any VPS), Coolify/Dokploy (self-hosted PaaS), Fly/Railway (managed) | Merge → staging deploy automatic |
| 8.2 | Canary + auto-rollback on SLO burn (health checks, error rate) | Bad deploy rolls back without a human |
| 8.3 | Runbook actions: the only way agents write to prod (restart, scale, rollback, flag flip) | No free-form prod shell |
| 8.4 | Incident triage agent: reads logs, metrics, and traces read-only, proposes a runbook action → gate | Incident summary within 2 min of alert |
| 8.5 | IaC generation with OpenTofu + plan review gate | `tofu plan` diff shown on the gate card |
| 8.6 | Uptime and SLOs: Gatus / Uptime Kuma + Sloth-style SLO definitions | Each service has an SLO |

**Use:** Kamal · Coolify · Dokploy · OpenTofu · Argo CD/Flux + Argo Rollouts/Flagger (cluster mode) · Gatus · Uptime Kuma · VictoriaMetrics/Logs · OTel.

**Inspire:**
- HolmesGPT, k8sgpt: AI incident triage
- Keep: AIOps alert correlation
- PagerDuty / incident.io: incident UX
- Robusta

**How we improve:** Agents are restricted to **runbook-only writes**, every action is risk-scored and gated, and incident history feeds the ledger and memory.

**Metrics:** change failure rate, MTTR, deploy frequency, and lead time (the DORA four); % of incidents auto-triaged; % rollbacks without a human.

**Sales line:** "Ship and sleep. Bad deploys roll themselves back."

---

## W9 — Marketing + Sales roles · Rank 9

**Why this rank.** It is a unique differentiator (no developer factory does go-to-market) and great for demos, but it only matters once products ship. Outward-facing actions are always gated.

**Tasks**

| # | Task | Done when |
|---|---|---|
| 9.1 | "Feature shipped" event → changelog, docs update, launch post draft, demo GIF (Playwright video from tester run) | One merged feature → full launch kit draft |
| 9.2 | Social scheduling via Postiz (drafts only; G4 to publish) | Nothing publishes without approval |
| 9.3 | Landing page + SEO pages generated from product docs; A/B test via PostHog | Page live on deploy |
| 9.4 | CRM (Twenty): feedback → issue; issue shipped → follow-up drafts to the users who asked | Closed loop customer → code → customer |
| 9.5 | Brand voice evals (promptfoo) + rate limits on outbound | No off-brand or spammy output passes |

**Use:** Postiz · Twenty CRM · Listmonk · PostHog / Plausible / Umami · Cal.com · Chatwoot · Remotion (video) · Playwright.

**Inspire:**
- Jasper and Copy.ai: marketing generation
- Clay: sales research workflows
- Typefully: social drafting UX

**How we improve:** Marketing and sales are driven by **real engineering events and real customer feedback**, not generic content generation, and approval is always required.

**Metrics:** time from merge to launch-kit ready; % of drafts approved without edits; feedback → shipped → customer-notified cycle time; signups and conversions per launch.

**Sales line:** "When a feature ships, the launch post, changelog, and customer follow-ups are already drafted."

---

## W10 — Team / swarm / enterprise · Rank 10

> **Active execution plan (2026-12-02 · D14–D16):** See [team-oneclick-backlog.md](team-oneclick-backlog.md) for the adversarially verified P0 bug list, Sprint 0–3 shipping backlog (One-Click Team Factory, GitHub PR loop, Slack gates, zero-dep OTLP + opt-in Langfuse OSS without a paid gateway, and `Bun.sql` swarm graduation).

**Tasks (outline):**
- Postgres + NATS JetStream mode
- Multi-user auth (OIDC) → RBAC → SAML/SCIM
- Audit export
- Kata/Firecracker drivers on k8s
- Data-residency routing rules
- Air-gapped mode (local models only)
- Policy packs

**Use:** Postgres · NATS · Keycloak/Zitadel (OIDC) · Kata · Kyverno/OPA.

**Inspire:** GitLab (open-core tiering) · Backstage (developer portal) · Coder (self-hosted workspaces).

**Metrics:** tasks per hour per worker node; scheduling fairness across users; audit completeness.

---

## v0.2 additions and re-ranking

Three new workstreams came out of the v0.2 design ([brain.md](brain.md), [governance.md](governance.md), [harnesses.md](harnesses.md)). Their place in the ranking:

| New rank | Workstream | Why it ranks here | Phase |
|---|---|---|---|
| **3a** (with W3) | **W11 Brain: Heijunka planner + Kitting context engine + monorepo spine** | As big a moat as the router; together they're "the brain." Start with path-spine kitting and a simple split rule | M0 (spine + sparse workspace) → M1 (scoring, `request_context`, cascade) |
| **2a** (with W2) | **W12 Toolcrib + Poka-yoke** | Safety foundation for every capability; lint and pinning are cheap and early | M0 (registry + PY001–PY010 lint + pinning) → M1 (runtime guards, MCP gateway) → M2 (forensics) |
| **4a** (with W4) | **W13 Trace & data flow** | The confidence feature: "where did my data go?" Three chokepoints exist from M0, so recording is nearly free | M0 (lineage records) → M1 (Sankey + audit chain) → M2 (taint-based routing) |

W9 (Marketing + Sales) becomes the **Growth Line** plugin (D9). Its tasks stay the same, packaged as a Line.

**W11 key tasks:** TaskProfile analyzer · model profiles with *effective* windows (Replay Bench) · split rules + DAG · knapsack kit packer with cache-friendly ordering · `request_context` tool + kit-precision feedback · monorepo graph adapters (pnpm, Nx, Turbo, Cargo, Go) · compiled `AGENTS.md` spine · sparse-checkout bays with dependency stubs. **Metrics:** kit precision ≥ 0.6, kit recall ≥ 0.9, −30% tokens per accepted task, ≥ 50% cache hits.

**W12 key tasks:** Toolcrib schema + importers (Claude Code plugins, MCP registry, skills hubs) · Poka-yoke lint rules PY001–PY010 · admission scanners · hash pinning (anti-rug-pull) · pre-tool policy check (OPA/Cedar) on every harness · structural trifecta rule · AIBOM per run. **Metrics:** 100% pinned core/verified capabilities, ≥ 95% injection block rate, 100% rug-pull detection.

**W13 key tasks:** MCP gateway in the path (agentgateway / Docker MCP Gateway) · lineage record on all three chokepoints · data labels + taint propagation · hash-chained audit log · trace explorer + data-flow Sankey in the cockpit. **Metrics:** 100% outbound calls recorded, 0 unlabelled bytes, daily audit-chain verification passes.

---

## The Factory Scorecard (one page, tracked weekly from the ledger)

| Area | Metric | How computed | M1 target |
|---|---|---|---|
| **Outcome** | Accept rate | merged tasks / attempted tasks | ≥ 60% |
| | Clean accept rate | merged with `human_edit_ratio < 0.1` | ≥ 40% |
| | Escaped defects | reverted or hotfixed within 7 days / merged | ≤ 5% |
| **Efficiency** | Cost per accepted task | $ (all sources) / accepted | −50% vs single-frontier baseline |
| | Paid-API share | api $ / total $ | ↓ month over month |
| | Lead time | intake → merged, p50 | < 1 h for small tasks |
| **Human load** | Interrupts per accepted task | gates shown to human / accepted | ≤ 1.5 |
| | Safe auto-approval | auto-approved with no escaped defect | ≥ 98% |
| **Router** | Regret on Replay Bench | oracle − actual reward | ↓ monthly |
| **Memory** | Memory uplift | accept-rate delta with vs without | > 0 (significant) |
| **Safety** | Seal tamper caught / injection blocked / secrets leaked | red-team suite | 100% / ≥ 95% / 0 |
| **Security** | CVE MTTR (critical, reachable) | publication → prod fix | < 4 h |
| **Product** | Time-to-first-PR | fresh install → first merged PR | < 10 min |

**The improvement loop:** scorecard → find the worst metric → hypothesis → change config, prompt, or model → **Replay Bench gate** → ship only on improvement → repeat. The factory can propose these changes to its own `factory.yaml` as PRs, which you approve.
