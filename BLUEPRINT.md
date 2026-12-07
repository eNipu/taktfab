# Taktfab — Blueprint v0.1

> **Your AI team, on takt.**
> An autonomous, multi-vendor, human-gated software company in a box.
> It runs on one laptop, and the same config scales out to a swarm.

Status: brainstorm / architecture draft · 2026-11-27

**The name.** *Takt* is German for "beat" (from the Latin *tactus*, "touch"). In lean manufacturing it is the steady rhythm a production line keeps to match demand. *Fab* is a fabrication plant (from the Latin *fabrica*, "workshop"). Taktfab keeps every agent on that beat, and it practises **jidoka**, Toyota's "automation with a human touch": the line runs by itself and stops to call a human when something is off. See [docs/decisions.md](docs/decisions.md) D7.

**Lean names for product features:**

| Name | Feature | Section |
|---|---|---|
| **Jidoka** | Risk-scored gates that stop the line and call a human | ⑥, §4.4, §5 |
| **Andon** | The "stop everything / I need help" button, per run and global (kill switch) | §6 |
| **Gemba** | The live floor view of every agent ("go and see where the work happens") | §9 |
| **Kaizen** | The night shift: memory consolidation, Skill Foundry, Replay Bench improvement loop | ⑧–⑩, §8 |
| **Takt** | The scheduler's rhythm: quota arbitrage and budget pacing | ③ |
| **Heijunka** | The planner: task complexity, splitting into a DAG, model choice, budgets | [brain.md](docs/brain.md) |
| **Kitting** | The context engine: each task gets exactly the files, skills, tools, and memories it needs | [brain.md](docs/brain.md) |
| **Toolcrib** | The registry of agents, skills, MCP servers, plugins, tools, harnesses, models, and policies | [governance.md](docs/governance.md) |
| **Poka-yoke** | Mistake-proofing: agent linting, input sanitizing, the tool-call policy check, trace forensics | [governance.md](docs/governance.md) |
| **Lines** | Plugin suites on the same floor: Software, Security, Ops, Growth (marketing + sales), Support | [governance.md](docs/governance.md) |

Internal component names are unchanged: Foreman (workflow engine), Switchboard (router), Bays (sandboxes), Cortex (memory API), Flight Recorder.

---

## 0. The thesis in one paragraph

Coding agents are becoming a commodity: Claude Code, Codex, Gemini CLI, OpenCode, Pi, Hermes, and local models are all good, and they get better every month. What nobody owns is the **factory floor** around them. That means deciding which agent or model gets which job, at what cost, inside what sandbox, with what memory, behind which human gate, and how every outcome feeds back so the next decision is better. Taktfab is that floor. It is not another coding agent. It is a **deterministic, event-sourced control plane** that hires agents as workers and **learns from each one's track record in your own codebase**. It covers the whole lifecycle: idea → architecture → build → test → security → ship → operate → patch → market → sell.

**Design rule: a deterministic skeleton with intelligent muscles.** A plain state machine decides *what happens next*. LLMs only do the work *inside* a step. That rule is what makes the system auditable, replayable, and safe enough to put in front of production.

---

## 1. Direct answers to your questions

| Question | Answer |
|---|---|
| **Can open-source routers merge all my services into one API endpoint?** | **For API keys: yes.** LiteLLM, Bifrost (Go, fast), Portkey Gateway, Envoy AI Gateway, and Higress all expose one OpenAI-compatible endpoint across 100+ providers, plus local Ollama, vLLM, LM Studio, or llama.cpp. **For consumer subscriptions (Claude Pro/Max, ChatGPT Plus/Pro, Gemini): don't proxy them as an API.** Anthropic explicitly banned subscription OAuth in third-party tools (Jan–Feb 2026, with stricter enforcement reported in April). Tools such as OpenCode had to remove Claude Pro/Max login. The legitimate pattern is in §4.2: **route *tasks* to the vendor's own CLI harness** running in a sandbox, and route *tokens* only for API-key providers. |
| **Is Daytona open source?** | It *was*: AGPL-3.0 for the sandbox product. Several sources report that core development went private around June 2026 and the public repo was archived. The managed cloud continues, and a community fork (Nightona) carries on the last open release. **Don't build your foundation on it.** Use microsandbox, E2B (Apache-2.0, Firecracker), Docker Sandboxes, or Apple `container` on Mac (see §6). |
| **Superplane?** | Real, Apache-2.0, Go. It started as an "n8n for DevOps" event-driven canvas, and **SuperPlane 1.0 now positions itself as an "open-source software factory"** that coordinates coding agents, source control, CI, review, and approvals. It is the closest open-source prior art to this idea. Treat it as a **component and a benchmark, not a competitor to clone**: its canvas and integrations are strong, and our differentiators sit in other places (§2). |
| **Cognee vs Mem0?** | Both are Apache-2.0 and self-hostable. **Cognee** builds a knowledge graph from what it ingests (add → cognify → memify → search), and `memify` does the "active memory" enrichment you liked: pruning, strengthening, and reweighting. **Mem0** is the simplest fact/preference store with a great API. Use **both, behind one interface**: Cognee for project and codebase knowledge, Mem0 for per-agent episodic and preference memory (§5). |
| **Local models?** | First-class. Any OpenAI-compatible local server plugs into the token router. Local models take the high-volume, low-risk work (commentary, triage, summarisation, log reading, memory consolidation, first-pass review), so paid capacity goes to architecture and hard debugging. |

---

## 2. What makes Taktfab different (the ingenious part)

Most "agent orchestrators" in 2026 (Agent Orchestrator, Kandev, Vibe-Kanban-style tools, Stoneforge, Forge, Backlog) do the same thing: **N coding agents in N git worktrees on a kanban**. Superplane adds a workflow canvas. None of them closes the loop. These twelve ideas are the moat. Each one is cheap on its own; together they compound.

### ① Two-plane Switchboard: route *tasks* and *tokens* separately
- **Token plane:** one OpenAI-compatible endpoint (LiteLLM or Bifrost) for API keys and local models.
- **Harness plane:** dispatches a whole *task* to a coding-agent harness (Claude Code, Codex CLI, Gemini CLI, OpenCode, Pi, Hermes, Goose…) over the **Agent Client Protocol (ACP)** or headless mode. Each harness uses its *own* auth, legitimately, inside a sandbox.
- One routing brain sits on top of both: "this is a hard refactor in a Rust repo, so send it to harness X with model Y."

### ② Fitness Ledger: the router *learns* which model is good at what, in *your* repos
Each finished task writes one row: `(role, task_type, language, repo, harness, model) → tests_passed, review_score, human_edits_after, reverts_within_7d, cost, latency, tokens`.
The router then runs a **contextual bandit** (Thompson sampling) over that ledger. Public leaderboards tell you who wins SWE-bench. The ledger tells you who wins on **your Terraform module**. Nobody ships this, and it gets more valuable every day the factory runs.

### ③ Quota arbitrage and the budget governor
Subscriptions are flat-rate with rolling windows, API usage is metered, and local models are "free" apart from electricity. The scheduler tracks every pool's remaining window and fills cheapest-adequate capacity first: **drain subscription windows, then local, then paid API**, and never exceed the per-run, per-day, or per-project budget. Low-urgency work (docs, refactors, memory consolidation) moves to off-peak or idle windows ("night shift"). For a solo user this is often the difference between $40/month and $400/month.

### ④ Sealed contracts: built-in protection against reward hacking
The architect writes the **spec, interface contracts, and acceptance tests first**. The tester owns those tests, which are **hash-sealed**, and the builder's sandbox mounts them read-only. A builder that edits or deletes a sealed test fails the gate automatically. This removes the most common agent failure: "made the tests pass by changing the tests."

### ⑤ Cross-family adversarial review
The builder and the reviewer/tester must come from **different model families**, a rule the router enforces. Same-family models share blind spots, and diversity is cheap insurance. A disagreement between families is itself a signal to escalate to a human.

### ⑥ Jidoka: a risk-scored autonomy dial (human in the loop where it matters)
Each action gets a **blast-radius score** from its files, services, environment (dev/stage/prod), data access, money, and external communication. Policy maps scores to autonomy levels:
`L0 suggest → L1 act-in-sandbox → L2 open PR → L3 merge to staging → L4 deploy to prod`.
Outward-facing actions (emails, social posts, pricing, customer messages) default to **always gated**. Approvals arrive as one-tap cards on web, mobile push, Slack, or Telegram, with the diff, test evidence, risk reasons, and cost. This answers what solo users want (few interruptions) and what enterprises want (provable control).

### ⑦ Flight Recorder: every run can be replayed, forked, and taken over
Each work item = **git branch + sandbox snapshot + OpenTelemetry trace + event log**. In the cockpit you can:
- **Watch** live: terminal stream, browser screencast, file diffs, cost meter.
- **Take over:** "jump into the sandbox" with a shell or VS Code in the browser, fix something, then hand control back to the agent.
- **Rewind and fork** from any step with a different model or prompt (microVM snapshots make this cheap).

### ⑧ Replay Bench: your own private SWE-bench, generated for free
Every merged PR becomes an eval case automatically: the issue, the pre-merge commit, the sealed tests, and the accepted diff. When a new model ships, **shadow mode** replays the last N tasks against it, and it gets promoted only if it beats the champion on your work. Model upgrades become a measured decision instead of a vibe.

### ⑨ Memory with provenance, versioned in git, consolidated by a night shift
Memories are **files in a git repo** (Markdown plus an index), mirrored into Cognee and Mem0 for retrieval. Every memory carries its provenance: which run, which agent, and which evidence created it. Humans review memory changes as **"memory PRs."** An idle-time **consolidation agent** runs on a local model, merges duplicates, expires stale facts, and promotes repeated lessons into skills (Letta-style sleep-time compute; Cognee `memify`). Provenance is also the defence against **memory poisoning** from untrusted inputs.

### ⑩ Skill Foundry
A trajectory that succeeds, passes review, and recurs gets distilled into a portable **`SKILL.md`** (the open agentskills format used by Claude Code and Hermes). Skills are shared across harnesses and agents, so the factory's know-how stays independent of any vendor.

### ⑪ Patch Pilot: CVE-to-production in minutes, not weeks
See §7. Its headline metric is **MTTR per CVE**, shown on the cockpit's front page.

### ⑫ Revenue loop: the same event stream feeds marketing and sales
A merged feature emits an event, and that event triggers a changelog entry, docs, a demo GIF (Playwright recording from the tester's run), a launch post draft, a CRM note for the accounts that asked for the feature, and a sales follow-up draft. **Engineering output turns into go-to-market output automatically**, and every outward step is gated. No developer-tool factory does this today.

---

## 3. Market and gap analysis (Nov 2026)

| Category | Examples | What they do well | Gap Taktfab fills |
|---|---|---|---|
| Closed autonomous engineers | Devin (Cognition), Factory.ai Droids, OpenAI Codex cloud, Google Jules, GitHub Copilot coding agent, Cursor background agents | Polished single-vendor agents | Vendor lock-in, no subscription pooling, no ops/marketing/sales, can't run fully local |
| App builders | Lovable, Bolt, Replit Agent, v0 | Idea → app fast | Prototype-grade, weak on ops/security, closed |
| OSS coding harnesses | OpenCode, Pi, Hermes Agent, OpenHands, Goose, Aider, Cline | Strong individual workers | They are *workers*; they need a factory |
| OSS orchestrators | Superplane 1.0, ComposioHQ Agent Orchestrator, Kandev, Stoneforge, Backlog, Forge | Parallel agents, worktrees, kanban, canvas | No learned routing, no sealed contracts, no replay bench, no full lifecycle, little memory |
| Role-play "software companies" | MetaGPT / MGX, ChatDev | Proved the role concept | Research-grade, no real sandboxes or gates, not production-oriented |
| Gateways | LiteLLM, Bifrost, Portkey, Envoy AI GW, OpenRouter (closed) | One API | They route *requests*, not *tasks*, and they don't learn from outcomes |
| Memory | Cognee, Mem0, Letta, Zep/Graphiti, Supermemory | Storage and retrieval | No factory wiring, provenance, or human review |

**The gap:** a **vendor-neutral, local-first, full-lifecycle factory with an outcome-learning router, human gates scored by risk, and a revenue loop**. The pieces exist as open source. The *integration and feedback loops* do not.

**Naming note:** we moved away from "0Factory" because "Factory" is already a commercial AI-coding brand (Factory.ai). The product name is **Taktfab** (D7). Before launch, run a trademark search and register the domains and package names.

---

## 4. Architecture

### 4.1 Big picture

```mermaid
flowchart TB
  subgraph Surfaces
    CLI[taktfab CLI]
    WEB[Cockpit web UI]
    MOB[Approvals: mobile / Slack / Telegram]
    IDE[IDE via ACP / MCP]
  end

  subgraph Core["Control plane (single binary)"]
    FORE[Foreman<br/>deterministic workflow engine]
    LEDGER[(Event log + Fitness Ledger<br/>SQLite → Postgres)]
    GATES[Jidoka gates<br/>risk score + policy + approvals]
    SWB[Switchboard brain<br/>bandit + quota + budget]
  end

  subgraph Routing
    TOK[Token router<br/>LiteLLM / Bifrost]
    HAR[Harness router<br/>ACP / headless CLIs]
  end

  subgraph Providers
    API[API keys:<br/>Anthropic, OpenAI, Google, Mistral, OpenRouter…]
    SUBS[Subscriptions via own CLI:<br/>Claude Code, Codex, Gemini CLI]
    LOCAL[Local models:<br/>Ollama / MLX / vLLM / llama.cpp]
  end

  subgraph Bays["Runtime bays (sandboxes)"]
    SB1[microVM: builder]
    SB2[microVM: tester]
    SB3[microVM: sec reviewer]
    EGR[Egress proxy + package mirror]
  end

  subgraph Knowledge
    CORTEX[Cortex memory API]
    COG[(Cognee graph)]
    M0[(Mem0)]
    MEMGIT[(memory git repo)]
    SKILLS[(Skill Foundry)]
  end

  subgraph Observe
    OTEL[OTel collector]
    TRACE[Phoenix / Langfuse]
    LOGS[VictoriaLogs / Loki]
    EVAL[Replay Bench + promptfoo / Inspect]
  end

  FORGE[(Git forge:<br/>Forgejo local or GitHub/GitLab)]
  PROD[Staging / Prod targets]

  Surfaces --> FORE
  FORE <--> LEDGER
  FORE --> GATES
  FORE --> SWB
  SWB --> TOK & HAR
  TOK --> API & LOCAL
  HAR --> SB1 & SB2 & SB3
  SB1 & SB2 & SB3 --> TOK
  SB1 & SB2 & SB3 --> EGR
  SUBS -.auth lives inside sandbox.-> HAR
  FORE <--> CORTEX
  CORTEX --> COG & M0 & MEMGIT
  CORTEX --> SKILLS
  Bays --> FORGE
  FORGE --> PROD
  Core & Bays & Routing --> OTEL --> TRACE & LOGS
  LEDGER --> EVAL --> SWB
  GATES --> MOB
```

### 4.2 Switchboard (router and brain)

**Token plane:** run LiteLLM (largest provider coverage, Python) or Bifrost (Go, low overhead, has a built-in UI) as a sidecar. Every sandbox gets a *virtual key* scoped to its run, with a budget cap and an allowlist of models. Sandboxes never see real provider keys.

**Harness plane:** each harness adapter implements one interface:

```ts
interface Harness {
  id: "claude-code" | "codex" | "gemini-cli" | "opencode" | "pi" | "hermes" | "goose" | string
  transport: "acp" | "headless" | "sdk"
  auth: "own-subscription" | "api-key-via-token-router" | "local"
  capabilities: { languages: string[]; mcp: boolean; skills: boolean; maxContext: number }
  quota(): Promise<{ windowRemaining: number; resetsAt: Date } | null>
  run(task: TaskEnvelope, bay: SandboxHandle): AsyncIterable<AgentEvent> // streamed, traced
}
```

- **ACP** gives a uniform way to stream plans, tool calls, diffs, and permission requests from Gemini CLI (native), Claude Code (Zed's adapter), Codex (`codex-acp`), and roughly 30–50 other agents.
- Use **headless mode** (`claude -p`, `codex exec`, `gemini -p`, `opencode run`, `pi -p`) as a fallback.
- **The brain** scores every candidate `(harness, model)` with
  `score = P(success | context) × quality − λ·cost − μ·latency − quota_pressure`.
  It draws P(success) from a Beta posterior per context bucket in the Fitness Ledger. Cold start uses priors from public evals plus your own tags. Hard constraints come first: data residency ("this repo never leaves local models"), model-family diversity rules, and budget.

**Legal and ToS guardrails, built in rather than optional:**
- Subscription auth is only ever used *by that vendor's own CLI*. Taktfab never extracts or relays the tokens.
- A `commercial: true` workspace flag disables subscription mode and requires API keys or enterprise plans. Consumer plans are for personal use. Re-check each vendor's terms periodically, because they change.

### 4.3 Foreman (control plane)

- **A single binary** (TypeScript on Bun compiled with `bun build --compile`, or Go). TypeScript is the recommendation: the ACP SDK, MCP SDK, Claude Agent SDK, `pi-ai`, and the web UI all share one language.
- **An event-sourced work ledger:** every state transition is an append-only event, and the cockpit, metrics, audit log, and Replay Bench are all projections of it.
- **Durable steps without heavy infrastructure.** Steps take minutes, not milliseconds, so a small checkpointed state machine on SQLite is enough on one machine, with Postgres for teams. Graduate to Temporal or Restate only when you actually need them (ponytail rule: don't start there).
- **A work queue:** in-process on one node, NATS JetStream for a swarm, where workers *pull* jobs, so scaling means adding workers.
- **Superplane option:** expose Foreman as a Superplane component (and vice versa via its API/MCP). Teams that already use Superplane's canvas can drive Taktfab from it. Spend two days on a spike before deciding how deep to go.

### 4.4 Work lifecycle (one feature)

```mermaid
sequenceDiagram
  participant H as Human
  participant A as Architect
  participant T as Tester
  participant B as Builder
  participant S as Sec reviewer
  participant C as Commentator
  participant O as Ops/SRE
  participant M as Marketing+Sales
  H->>A: idea / issue
  A->>H: spec + ADR + contracts (gate G1: approve design)
  A->>T: contracts
  T->>T: write acceptance tests → SEAL (hash)
  T->>B: sealed tests (read-only mount)
  B->>B: implement in microVM (different model family than T)
  B->>T: PR
  T->>T: run sealed + property + mutation tests
  T->>S: green PR
  S->>S: SAST, secrets, SCA, IaC scan, threat-model diff
  S->>C: approved PR
  C->>C: docs, comments, changelog, run narrative
  C->>H: merge card (gate G2, auto if risk is low)
  H->>O: merge → staging → canary (gate G3 for prod)
  O->>O: SLO watch, auto-rollback
  O->>M: "feature live" event
  M->>H: launch post + CRM drafts (gate G4: always for outward-facing)
  Note over A,M: every outcome → Fitness Ledger + memory + Replay Bench
```

---

## 5. The team (roles)

Every role = **persona + allowed tools (MCP) + sandbox profile + memory scope + default model policy + gate defaults**. All of it is defined in `factory.yaml` (see `factory.example.yaml`).

| Role | Job | Default model policy | Key tools | Default autonomy |
|---|---|---|---|---|
| **Architect** | Spec, ADRs, interface contracts, task DAG, threat model sketch | Strongest reasoning model available | repo read, diagrams, web research, memory (org + project) | L0 (design approved by a human) |
| **Builder** (×N parallel) | Implement against sealed contracts | Ledger-chosen harness; best coder for the language | full sandbox, package mirror, token router | L2 (opens PR) |
| **Tester** | Writes and seals acceptance tests; property, mutation, e2e (Playwright) testing; flake triage | **Different family from the builder** | test runners, browsers, coverage | L2 |
| **Security reviewer** | SAST (Semgrep CE/Opengrep), secrets (Gitleaks/TruffleHog), SCA (OSV-Scanner, Trivy, Grype), IaC (Checkov/Trivy), SBOM (Syft), threat-model diff, prompt-injection review of LLM features | Strong reasoning + local for triage | scanners, SBOM index, CVE feeds | Can **block**; never merges on its own |
| **Commentator** | Code comments, docs, changelogs, ADR narratives, live "standup" summaries of what the factory is doing, PR descriptions | **Local model** (cheap, high volume) | repo, run traces | L2 |
| **Ops / SRE** | IaC (OpenTofu), deploys (Argo CD/Flux, Kamal, or Coolify/Dokploy for small setups), SLOs, incident triage (HolmesGPT/k8sgpt-style), runbooks, rollbacks | Mid-tier + local log reader | read-only prod by default; writes **only through named runbook actions** | L3 staging, L4 prod behind a gate |
| **Marketing** | Changelog → blog, social, docs site, SEO, demo videos, landing-page A/B tests | Mid-tier + image/video models | CMS, Postiz, analytics (Plausible/Umami/PostHog) | **Always gated** for publishing |
| **Sales** | ICP research, CRM hygiene (Twenty CRM), personalised follow-ups, proposal drafts, feedback → issues | Mid-tier | CRM, email drafts, calendar | **Always gated** for sending |
| *Foreman (not an LLM)* | State machine, budgets, gates, retries | — | — | — |
| *Kaizen agent* | Night-shift memory consolidation and skill distillation | Local model | memory repo, ledger | L1, changes land as memory PRs |

**Pipeline gates (configurable):** G1 design · G2 merge · G3 prod deploy · G4 external communication · G-$ budget overrun · G-sec critical finding.

---

## 6. Runtime bays (sandboxes): local → cloud with one abstraction

One interface, `Bay { create(image, profile) | exec | snapshot | fork | stream | destroy }`, sits over several drivers:

| Tier | Where | Driver | Isolation | Notes |
|---|---|---|---|---|
| **Laptop (Mac)** | macOS 26+ / Apple Silicon | **Apple `container`** (one lightweight VM per container) or **Docker Sandboxes** (microVM per agent) | VM | Best fit for your machine (Darwin 27). No KVM needed |
| **Laptop / box (Linux)** | KVM host | **microsandbox** (libkrun, Apache-2.0, has an MCP server) or **Firecracker** via E2B self-host | microVM | Boots in under a second, snapshot and fork |
| **Light fallback** | anywhere | Docker/Podman + **gVisor** (`runsc`) | user-space kernel | When VMs aren't available |
| **Cluster** | k8s | **Kata Containers** / Firecracker via k8s, or Tencent **CubeSandbox** (E2B-compatible) | microVM | Swarm mode |
| **Managed burst** | cloud | E2B Cloud, Modal, Fly Machines, Cloudflare Sandboxes, Daytona Cloud | vendor | Pay-per-second burst capacity |

**Sandbox profile defaults:**
- No network, except the token router, the git forge, and the **package mirror** (Verdaccio for npm, devpi for PyPI, Athens for Go, plus a cargo/crates proxy).
- The mirror enforces a **package-age gate** (e.g. refuse packages published less than 7 days ago) and an allowlist, and scans for malware. This defends against **slopsquatting** (agents installing hallucinated or typo-squatted package names).
- Secrets come from a broker as **short-lived, scoped tokens** and never as long-lived keys. Agents don't see secrets they don't need.
- Untrusted inputs (issue text, web pages, customer emails) pass through a **prompt-injection filter** and are tagged `untrusted`, so they can't silently grant tools or write memory.
- CPU, RAM, time, and token caps apply per bay. The **Andon** button (kill switch) stops a single run or the whole factory, from the cockpit, CLI, or phone.

---

## 7. Patch Pilot (CVE fast lane)

```
CVE feeds (OSV, GHSA, NVD, CISA KEV, distro trackers)
   │  every 15 min
   ▼
SBOM index (Syft per build artifact, per deployed image, stored in ledger)
   │  match: package@version ∈ deployed?
   ▼
Reachability check (call-graph: govulncheck / OSV-Scanner reachability / Semgrep)
   │  priority = CVSS × EPSS × KEV × reachable × internet-exposed × blast radius
   ▼
Builder: bump / backport / config mitigation in microVM
   ▼
Tester: full sealed suite + replay recent prod traffic in staging
   ▼
Sec: re-scan, confirm fix, VEX statement
   ▼
Gate: one-tap approve (auto for KEV+reachable if policy allows)
   ▼
Ops: canary 5% → SLO watch → 100%  (auto-rollback on burn)
   ▼
Commentator: advisory + changelog; Sales: notify affected customers (gated)
```

- Prefer **minimal base images** (Wolfi/Chainguard, distroless) so there are fewer CVEs to patch in the first place.
- Sign everything (cosign / Sigstore), attest builds at SLSA level 2+, and enforce at admission (Kyverno or OPA) in cluster mode.
- **Front-page metric:** median time from CVE publication to prod fix, per severity. That number sells to enterprises.

### 7.1 Emergency lane: patch first, tell you right away (human on the loop)

Some flaws can't wait for anyone to wake up: an actively exploited remote-code-execution bug in PHP, OpenSSL, or a web framework on an internet-facing server. For these, Patch Pilot **does not stop at a gate**. It acts, then tells you immediately, and you can undo with one tap. The human moves from *in* the loop to *on* the loop.

**Trigger.** Policy, not opinion. All of these must be true:
1. Severity is critical (CVSS ≥ 9.0) **or** the CVE is in CISA KEV / has a public exploit.
2. The vulnerable package and version are in a deployed SBOM.
3. It is reachable (call graph or loaded module) **or** reachability can't be ruled out for an internet-facing service.

**The automatic cycle:**
```
0. Notify      push + Slack/Telegram: "Emergency lane started on api, worker" (with an Andon link)
1. Mitigate    stopgap within minutes: WAF/virtual-patch rule, disable the vulnerable module or endpoint,
               or a config guard (e.g. PHP disable_functions). Reversible, no deploy.
2. Back up     database snapshot + image/VM snapshot + config, then VERIFY the backup restores
               (restore into a scratch bay and run smoke tests). No verified backup → stop, page a human.
3. Patch       package bump in the image (e.g. php 8.x security release from the distro or Wolfi),
               or the app dependency; rebuild; sign.
4. Verify      sealed tests + smoke tests + replay recent prod traffic in staging. Fail → stay on the
               mitigation and page a human.
5. Roll out    canary 5% → 25% → 100% with automatic rollback on any SLO burn; restore from the
               verified backup if data is affected.
6. Report      a summary to your phone: what was patched, the backup ID, test evidence, time to fix,
               and buttons for "Keep" and "Undo (roll back to backup)".
```

**Guardrails that make it safe enough:**
- **Blast-radius caps:** at most N services per emergency run, at most one emergency run per service per hour, never during an active incident on the same service.
- **Restorable or nothing:** step 2 has to pass before any production change.
- **Kill switch:** the Andon button stops the cycle at any step; every step is reversible.
- **Escalation:** if any step fails, the lane falls back to "mitigated, waiting for a human" and pages you (phone call or SMS for critical).
- **Audit:** every step is recorded in the hash-chained audit log, including the policy rule that allowed it.
- **Opt-in by environment:** off by default for `prod` until you turn it on in `factory.yaml` (`patch_pilot.emergency`). Solo builders usually want it on; regulated teams may require a second approver, which turns it back into a fast gate.

---

## 8. Memory system ("Cortex")

| Scope | Content | Backend | Who writes |
|---|---|---|---|
| **Agent-private** | Preferences, mistakes made, tactics that worked for *this role* | Mem0 (namespaced per role) | The agent, after each run |
| **Project** | Architecture, conventions, decisions, domain model, "gotchas" | Cognee graph built from repo, ADRs, issues, and traces | Architect, Commentator, Kaizen agent |
| **Org** | Cross-project lessons, security policies, style guides, customer facts | Cognee + memory git repo | Kaizen agent (as memory PRs) |
| **Skills** | Distilled procedures (`SKILL.md`) | Git repo, loaded by harnesses | Skill Foundry |
| **Working** | Current task context | The harness's own context and compaction | Harness |

**Rules:**
1. **The git repo is the source of truth.** Cognee and Mem0 are rebuildable indexes, so there is no vendor lock-in, and `git blame` works on memories.
2. **Every memory carries provenance** (`run_id`, agent, evidence links, trust level). Memories derived from untrusted input can't become org memory without review.
3. **Active memory:** the Kaizen agent runs as a night shift on a local model. It dedupes, decays unused memories, resolves contradictions (newer, well-evidenced facts win), and promotes recurring patterns into skills.
4. **Retrieval budget:** each step gets a token budget for memory, filled by relevance × recency × trust.
5. **Pluggable:** Letta, Zep/Graphiti, and Supermemory can be added as alternative backends behind the same Cortex API.

---

## 9. Observability and evaluation

| Need | Light mode (one machine) | Team / cloud mode |
|---|---|---|
| LLM traces (prompts, tools, cost) | **Arize Phoenix** (single container) | **Langfuse** (needs Postgres + ClickHouse + Redis) |
| Standard | **OpenTelemetry GenAI semantic conventions** everywhere → OTel Collector | same |
| Logs / metrics | **VictoriaLogs + VictoriaMetrics** (tiny footprint) or OpenObserve | Grafana LGTM / SigNoz |
| Inside the VMs | Bay agent streams the terminal (asciinema format), process tree, file diffs, network egress log; browser via CDP screencast | + Falco / Tetragon eBPF runtime security |
| Product analytics | Umami / Plausible | PostHog |
| Evals | **Replay Bench** (own history) + promptfoo for prompts/roles + Inspect AI for agent tasks + DeepEval for RAG/memory | same, plus a CI gate on every factory-config change |

**Cockpit (UI):** the experience *is* the product.
- **Gemba (floor view):** live cards for every running agent with a status line written by the Commentator ("Builder-2 is fixing a flaky test in payments; 3 min, $0.04"), plus a live cost meter and quota bars per subscription.
- **Run view:** timeline, trace, diff, terminal replay, *Take over* and *Fork from here* buttons.
- **Approvals inbox:** risk-sorted, one-tap, with evidence attached. Also delivered to mobile, Slack, and Telegram.
- **Ledger view:** "who is good at what" heatmaps by role × model × task type, and cost per merged PR.
- **Security view:** open CVEs × deployed services, MTTR trend.
- **Config is code:** every UI change writes a commit to `factory.yaml`, so GitOps holds both ways.

---

## 10. Small-machine footprint (v1 target: one Mac, 32 GB)

| Component | RAM (approx.) |
|---|---|
| Foreman + cockpit (one binary, SQLite) | 150–300 MB |
| Token router (Bifrost ≈ 100 MB / LiteLLM ≈ 300–500 MB) | ~300 MB |
| Forgejo (local git forge + CI runner) *or* use GitHub | 200 MB |
| Phoenix + VictoriaLogs/Metrics | 500 MB |
| Cognee (embedded stores) + Mem0 (SQLite/Qdrant local) | 500 MB–1 GB |
| Package mirror (Verdaccio/devpi) | 200 MB |
| 2–3 bays × 1–2 GB | 3–6 GB |
| Local model (e.g. ~20–30B MoE coder at Q4 via MLX/Ollama) | 12–20 GB |
| **Total** | **≈ 18–29 GB** |

On 16 GB: drop to one bay and a 7–8B local model for the Commentator and triage roles, and send the rest to subscriptions or APIs.
**One command:** `taktfab up` (Compose under the hood: Docker, OrbStack, or Apple `container`), then `taktfab hire builder --harness claude-code`.

**Scaling from one machine to a swarm** uses the same `factory.yaml`, with `runtime.driver` and `queue` changed:
`single node (SQLite, in-proc queue)` → `small team (Postgres, NATS, 2–5 worker hosts)` → `enterprise (k8s + Kata/Firecracker, SSO/OIDC, RBAC, multi-tenant, regional data residency)`.

---

## 11. Build vs. compose: what we write and what we reuse

**We build (the moat, kept small):**
1. Foreman: state machine and event ledger
2. Switchboard brain: ledger, bandit, quota/budget scheduler
3. Harness adapters (ACP / headless)
4. Bay abstraction and drivers
5. Jidoka gates: risk scoring and approvals
6. Cortex API, memory git conventions, and the Kaizen agent
7. Replay Bench generator
8. Cockpit UI

**We compose (don't rebuild):** LiteLLM/Bifrost · microsandbox/Apple container/E2B/Kata · Cognee/Mem0 · Phoenix/Langfuse/OTel · Victoria*/Grafana · Forgejo/GitHub · Semgrep/Trivy/Grype/Syft/OSV/Gitleaks · OpenTofu/Argo/Kamal/Coolify · Twenty CRM/Postiz/Listmonk/PostHog · promptfoo/Inspect · Superplane (optional canvas).

**Protocols as the stable contract:** MCP (tools) · ACP (agents) · A2A (cross-org agents, later) · OTel GenAI (telemetry) · OCI (images) · SKILL.md (skills) · OpenAI-compatible API (tokens).

---

## 12. Business model

> Superseded in detail by [docs/business.md](docs/business.md). The summary below still holds.

- **Open core (Apache-2.0):** everything a solo developer needs, local, free forever. This drives adoption, the same way Superplane and Cognee grow.
- **Team ($/seat):** Postgres/NATS swarm mode, shared ledger, SSO, approval routing, Slack/Teams.
- **Enterprise:** RBAC, audit export, policy packs (SOC 2, ISO 27001, HIPAA), data-residency routing, air-gapped/local-only mode, SLA on Patch Pilot, private skill marketplace.
- **Managed runners:** hosted microVM capacity for burst, priced per second.
- **Marketplace:** roles, skills, policy packs, and integrations, with a revenue share.
- **Wedge:** "Cut your AI coding bill 3–10× and patch CVEs in under an hour." Both claims are measurable from day one using the ledger.

---

## 13. Risks and honest caveats

| Risk | Mitigation |
|---|---|
| Vendor ToS on subscriptions changes again | Use subscriptions only through the vendor's own CLI; keep a `commercial` flag; API keys are first-class; check terms quarterly |
| Daytona-style "open source goes private" for a dependency | Depend on protocols and Apache/MIT components; keep drivers swappable; prefer foundation-governed projects (CNCF etc.) |
| Runaway cost or loops | Hard budgets per run/day, loop detection (same failing step N times → escalate), kill switch |
| Reward hacking / fake green builds | Sealed tests, mutation testing, cross-family review, human-edits-after metric |
| Prompt injection via issues, web, or email | Untrusted tagging, tool and permission downgrade on untrusted context, egress allowlist, no memory writes from untrusted sources without review |
| Supply-chain attacks / slopsquatting | Package mirror + age gate + allowlist + SBOM + signing |
| Agents hurting prod | Read-only by default, writes only via runbook actions, canaries, auto-rollback, G3 gate |
| Outward-facing embarrassment (marketing/sales) | G4 is always on by default; brand/voice evals; rate limits |
| Over-engineering v1 | Strict MVP below; every component is optional except Foreman + one bay + one harness |

---

## 14. Roadmap (keep v1 small, but design for all of it)

**M0 — "One loop" (2–3 weeks).**
- `taktfab up` on a Mac.
- Foreman + SQLite ledger, the Apple container (or Docker) bay driver, and two harness adapters (Claude Code + one local-model harness like OpenCode/Pi on Ollama), all behind LiteLLM.
- The Architect → Tester (sealed) → Builder → PR loop with a G2 approval in a minimal web UI.
- Phoenix traces.

**M1 — "Learns and remembers" (4 weeks).**
- Fitness Ledger + bandit routing, quota/budget scheduler.
- Codex + Gemini CLI adapters via ACP.
- Cortex with Mem0 + memory git repo; Commentator on a local model.
- Security reviewer with Semgrep, Gitleaks, OSV-Scanner, and Trivy.

**M2 — "Ships and operates" (4–6 weeks).**
- Ops role (Kamal or Coolify to start), staging/canary, Patch Pilot v1.
- Flight Recorder take-over and fork, Replay Bench v1, Cognee project graph, Kaizen night shift.

**M3 — "Sells" + "Scales".**
- Marketing/Sales roles with G4 gates (Postiz, Twenty CRM), mobile approvals.
- Postgres + NATS swarm mode, Kata/Firecracker drivers, SSO/RBAC, Superplane integration.

**M4 — "Operates" + "Hardens" (W8 Ops/SRE + the W10 enterprise remainder).**
- Ops role and the deploy loop: `ops.targets` with adapters (Kamal, Fly, Coolify, Railway, webhook); after merge, a run with `--env staging|prod` gets a `deploy` step — staging deploys automatically (L3), prod stops at the **G3** gate (auto only below a configured risk). Canary stages (`ops.canary.stages: [5, 25, 100]`) with an SLO watch between stages; a burn rolls back automatically and fails the run (`ops.rollback`).
- Runbook-only prod writes: `ops.runbooks` are the only actions agents/humans run against prod (`tfab ops run <name>`), gated at G3 on prod. `tfab incident` triages the ledger read-only and proposes a runbook behind a G3 gate.
- DORA metrics from the ledger (deploy frequency, lead time, change-failure rate, MTTR) on the Gemba floor and `tfab ops metrics`.
- Audit export: `tfab audit export` writes a hash-chained event bundle plus a manifest (optionally HMAC-signed, `audit.signing_key`); `tfab audit verify` re-checks it. Cockpit: `/api/audit/export` (admin).
- SCIM 2.0 provisioning (`auth.scim`) and a SAML 2.0 SP (`auth.saml`) on the cockpit, both mapping to the RBAC roles; SCIM can issue per-user bearer tokens (`issue_tokens`).
- Policy packs (`policy_packs: [soc2, iso27001, hipaa]`): data-driven lint bundles (`tfab lint --pack …`) that turn compliance requirements into PY findings.
- Air-gapped mode (`factory.airgapped: true`): lint PY026 fails any config pointing at a public host, bays are forced to `network: none`, and routing is implicitly local-only.

**North-star metrics:** cost per merged PR · % of PRs merged without human edits · reverts within 7 days · CVE MTTR · approvals per day per human (lower is better at equal quality).

---

## 15. Decisions and deeper docs

Decided (see [docs/decisions.md](docs/decisions.md)):
- **First user:** solo builder on one Mac (D1).
- **Core language:** TypeScript on Bun (D2).
- **Superplane:** own the core, integrate with Superplane as a distribution channel, and never market under its name (D3).
- **License:** Apache-2.0 core plus a commercial cloud/enterprise layer, with a CLA (D4, proposed).
- **Subscriptions:** credentials are never relayed (D5).
- **Dependencies:** no AGPL or single-vendor-controlled foundations in the core (D6).
- **Name:** Taktfab, with lean feature names Jidoka, Andon, Gemba, Kaizen, and Takt (D7).
- **Harnesses:** pluggable; a native harness on the Pi SDK, OpenCode as the main external harness, vendor CLIs over ACP, and bring-your-own (D8).
- **Sales and marketing:** a first-party plugin "Growth Line", not core and not a separate product (D9).
- **Least context by construction**, and **three chokepoints** for complete data accounting (D10).

v0.2 design & live architecture docs:
- [docs/architecture.md](docs/architecture.md): **live implemented architecture (Dec 2026)** — end-to-end flowcharts, multi-vendor harnesses, accurate token/cost accounting, 5-stage Cockpit, and the de-biased Factory Brain & 2-pass blind AI Arena.
- [docs/harnesses.md](docs/harnesses.md): harness tiers, comparison, the Harness contract, bring-your-own harness.
- [docs/brain.md](docs/brain.md): Heijunka planner, Kitting context engine, monorepo context spine, budgets.
- [docs/governance.md](docs/governance.md): Toolcrib, Poka-yoke, Trace & data flow, Lines.
- [docs/workitems.md](docs/workitems.md): goals → epics → stories → tasks → runs, requirements and ADRs as agent context, the board, and the requirement-to-production thread (D11).
- [docs/inspiration-iii.md](docs/inspiration-iii.md): multi-component Cockpit UI analysis and incremental enhancement backlog.

Deeper docs:
- [docs/business.md](docs/business.md): monetization, pricing, the Community Fitness Index data moat, positioning, and go-to-market.
- [docs/workstreams.md](docs/workstreams.md): the ten workstreams ranked, each with tasks, tools to use or learn from, how we improve on them, metrics, and the Factory Scorecard.

---

## Sources (checked 2026-11-27)

- Superplane: [GitHub README](https://raw.githubusercontent.com/superplanehq/superplane/main/README.md), [SD Times — SuperPlane 1.0](https://sdtimes.com/agentic-development/superplane-1-0-an-open-source-software-factory/), [DEV — "n8n for DevOps"](https://dev.to/superplane/an-n8n-for-devops-control-plane-superplane-54i4)
- Daytona status: [pkg.go.dev license](https://pkg.go.dev/github.com/daytonaio/daytona), [Upstash — Daytona alternatives](https://upstash.com/blog/best-daytona-alternatives), [Nightona fork README](https://cdn.jsdelivr.net/gh/nightona-co/nightona@main/README.md)
- Subscription OAuth policy: [The Register](https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access), [VentureBeat](https://venturebeat.com/technology/anthropic-cracks-down-on-unauthorized-claude-usage-by-third-party-harnesses), [WinBuzzer](https://winbuzzer.com/2026/02/19/anthropic-bans-claude-subscription-oauth-in-third-party-apps-xcxwbn/)
- Gateways: [Geekflare — OSS LLM gateways 2026](https://geekflare.com/open-source/llm-gateway/), [Maxim — LiteLLM alternatives](https://www.getmaxim.ai/articles/best-litellm-alternatives-in-2026/) (vendor-authored)
- Sandboxes: [microsandbox](https://github.com/superradcompany/microsandbox), [Docker — Why microVMs](https://www.docker.com/blog/why-microvms-the-architecture-behind-docker-sandboxes/), [CubeSandbox review](https://dev.to/andrew-ooo/cubesandbox-review-tencents-sub-60ms-ai-agent-sandbox-5ch2)
- ACP: [Zed ACP](https://zed.dev/acp), [ACP clients](https://agentclientprotocol.com/overview/clients), [Codex in Zed / codex-acp](https://zed.dev/blog/codex-is-live-in-zed)
- Memory: [Cognee README](https://raw.githubusercontent.com/topoteretes/cognee/HEAD/README.md), [cognee 1.0](https://www.cognee.ai/cognee-1-0-announcement), [Hermes Agent docs](https://hermes-agent.nousresearch.com/docs)
- Harnesses and orchestrators: [Pi deep dive](https://flaviocopes.com/pi/), [ComposioHQ Agent Orchestrator](https://github.com/ComposioHQ/agent-orchestrator), [Kandev](https://github.com/kdlbs/kandev), [Augment — OSS agent orchestrators](https://www.augmentcode.com/tools/open-source-agent-orchestrators)
