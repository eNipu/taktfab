# Decision log

Short records of the big choices: what was chosen, why, and what would make us change our minds.

---

## D1 — First target user: the solo builder · *Accepted 2026-11-27*

**Decision.** v1 is for one person on one machine (Mac first). That person probably has one or more AI subscriptions, may run a local model, and wants to ship and run a real product.

**Why.**
- Solo builders are the fastest feedback loop: you are one, so dogfooding starts on day one.
- They need no sales cycle, SSO, or compliance work.
- They feel AI-spend pain directly, which makes our cost-routing value easy to see.
- Every enterprise feature (RBAC, audit, swarm) is an *addition* to a single-user core, so starting here closes off nothing.

**Defaults this implies:**
- SQLite rather than Postgres.
- An in-process queue rather than NATS.
- One `taktfab up` command.
- Subscriptions through vendor CLIs plus local models first.
- Few, high-signal approvals, pushed to the phone.

**Revisit if** most early paying users turn out to be teams of 3–10. Team mode is the M3 path anyway.

---

## D2 — Core language: TypeScript on Bun · *Accepted 2026-11-27*

**Why.**
- The ACP SDK, MCP SDK, Claude Agent SDK, and `pi-ai` are all TypeScript-first.
- The cockpit UI uses the same language, so types are shared end to end.
- `bun build --compile` produces one binary.
- The pool of contributors is large.

**Escape hatch.** Hot paths (the egress proxy, the bay agent inside VMs) may be written in Go or Rust as separate small binaries. Python tools (Cognee, LiteLLM, the eval suites) run as sidecar services and are never imported into the core.

---

## D3 — Superplane: own the core, integrate as a channel · *Accepted 2026-11-27*

**The question.** Should we fork or extend Superplane and sell the result, or build our own core?

**What the license allows.** Superplane is Apache-2.0. That means you *may* fork it, modify it, host it, and sell it commercially. You must keep the license and NOTICE files and mark your changes. **You may not use the SuperPlane name or logo**: Apache-2.0 §6 grants no trademark rights. So "selling it as Superplane" is not an option in any scenario. Whatever we ship is sold under our own brand. A factual line such as "integrates with SuperPlane" is fine.

**Weighing it carefully:**

| Factor | Build on Superplane | Own core + integrate |
|---|---|---|
| Time to first demo | Faster for the canvas and integrations | Slower for those; equal for the agent loop, which is what matters |
| Commercial position | You compete with **SuperPlane Inc.** on its own code. It is VC-backed ($2.6M pre-seed), founded by the Semaphore CI team, and runs its own managed cloud (beta since mid-2026). It controls the roadmap and can ship your best feature next quarter. | Your value is yours. Superplane becomes a *distribution channel* rather than a landlord |
| Target user | It orchestrates a team's *existing* stack (GitHub, CI, Datadog…), which suits teams | Our first user (D1) has *no* stack and needs batteries included |
| Language | Go, which conflicts with D2 | TypeScript, consistent with D2 |
| Maintenance | Your fork drifts, merges get more expensive, and you inherit their architecture decisions | You carry the full maintenance load, but on a small, focused core |
| Differentiation story | "Superplane plus extras" is hard to sell | "The factory that learns which model is best for your code" is a clear new category |
| Exit and fundraising | A fork of a funded company's product is a weak story for investors and acquirers | Clean IP; you own the core, with only an integration toward Superplane |

**Decision.** Build our own small core. Then:
1. **Borrow ideas:** the event-driven triggers, the visual canvas for workflows, Git-backed apps, and the integration catalogue.
2. **Integrate:** ship a SuperPlane component ("Run Taktfab task") and consume SuperPlane events. Their users become our users.
3. **Don't compete on their turf.** CI/CD orchestration for existing enterprise stacks is their game. Ours is the agent workforce, the routing brain, memory, and gates.

**Revisit if** SuperPlane ships learned routing, sealed contracts, and solo-first local mode, which would close the gap. Partnering would then make more sense than competing.

---

## D4 — License: Apache-2.0 core + commercial cloud/enterprise layer, with a CLA · *Proposed*

See [business.md](business.md) §2 for the full reasoning. In short: adoption is the solo founder's real bottleneck, and OSI open source gets distribution that source-available licenses don't. The moat is the hosted service, the community data network, and the brand rather than the code.

---

## D5 — Never relay subscription credentials · *Accepted 2026-11-27*

Subscriptions are used only by the vendor's own CLI inside a bay. Taktfab never extracts, stores, or proxies their OAuth tokens. A `commercial: true` workspace flag disables subscription mode entirely. **Why:** Anthropic banned third-party use of subscription OAuth in 2026, and other vendors can change their terms at any time. Our brand has to be "the safe one."

---

## D6 — Avoid AGPL and single-vendor-controlled foundations in the core · *Accepted 2026-11-27*

The core links only to MIT/Apache/BSD components. Anything AGPL runs as a separate network service, never linked into the core. Optional drivers for vendor products (Daytona Cloud, E2B Cloud, Modal) are fine. **Why:** Daytona's move from open source toward private development in 2026 shows the risk, and AGPL obligations would complicate our hosted business.

---

## D7 — Name: Taktfab, with lean manufacturing feature names · *Accepted 2026-11-27*

**Decision.** The product is **Taktfab**. Tagline: *"Your AI team, on takt."* The CLI is `taktfab`, with the alias `tfab` (not `tf`, which clashes with Terraform).

**Meaning.** *Takt* (German "beat", from the Latin *tactus*, "touch") is lean manufacturing's production rhythm. *Fab* (from the Latin *fabrica*, "workshop") is a fabrication plant. Read through the Latin roots, it is a workshop with a human touch, which matches our human-in-the-loop design.

**Feature names**, all lean terms used descriptively:
- **Jidoka**: risk-scored gates.
- **Andon**: the stop-the-line / kill switch.
- **Gemba**: the live floor view.
- **Kaizen**: the night-shift improvement agent.
- **Takt**: the scheduler's pacing.

**Rejected:**
- **"0Factory"**: too close to Factory.ai, an existing commercial AI-coding brand.
- **"Jidoka" as the brand**: Appian's former RPA brand, an Indian AI-inspection company (Jidoka Technologies), a "JidokaHQ" GitHub org created in April 2026, all main domains registered, npm name taken, and a common term that is hard to trademark.
- **Swarmwright, Foremind**: existing companies.
- **Polyfab**: an existing fabrication company.
- **Zerofab**: "zero" reads as "zero humans," which works against the human-in-the-loop message.

**Availability check (2026-11-27).**
- `taktfab.com`, `.dev`, `.ai`, and `.io` showed no DNS records, which suggests they are unregistered but is not a guarantee.
- The npm package `taktfab` and the GitHub name `taktfab` were free.
- Web search found no product with this name.

**Open actions for the founder:**
- Register the domains (at minimum `.com` and `.dev`).
- Claim the npm package and the GitHub org.
- Run a trademark search (USPTO, EUIPO, WIPO) before launch.

**Not renamed:** the local folder `0Factory/`. Rename it whenever convenient; nothing depends on the folder name.

---

## D8 — Harnesses: pluggable, with a native harness on the Pi SDK · *Accepted 2026-11-27*

**Decision.** Every harness implements one `Harness` contract and declares a control tier (L0 headless → L3 native).
- **Native harness (L3):** built on the Pi SDK (MIT, TypeScript, minimal prompt, extension system), so Taktfab fully controls context, tools, and tokens.
- **OpenCode** is the main external harness (L2, `opencode serve`).
- **Claude Code, Codex, and Gemini CLI** connect over ACP (L1), each with its own auth.
- **Anyone can bring their own harness** through a manifest plus a conformance suite.
- **The ledger picks the winner per task class.**

**Why.** One harness means lock-in and too little control over context. A loop built from scratch would rebuild what Pi already does. **Revisit if** Pi stalls upstream (fork it, since it's MIT, or move the native tier onto OpenCode's server). Details: [harnesses.md](harnesses.md).

---

## D9 — Sales and marketing: a first-party plugin "Growth Line" · *Accepted 2026-11-27*

**Decision.** Marketing and sales for the products users build ship as an optional, first-party **Line** (plugin suite) that shares the same floor: event stream, gates, trace, memory, and budgets. It is neither core nor a separate product.

**Why.** It keeps the core lean. GTM tools vary, so adapters belong in plugins. Outbound marketing carries legal and brand risk that needs its own policy pack, and it gives us a clean upsell. A separate product would lose the shared events and the demand-signal loop, which are where the value lies. Details: [governance.md](governance.md) §4.

---

## D10 — Least context by construction, plus three chokepoints · *Accepted 2026-11-27*

**Decision.**
1. Each bay contains **only** what its task needs: a sparse checkout of the monorepo spine, dependency stubs, one compiled instructions file, and filtered skills and MCP config. That way even black-box harnesses can't load irrelevant context.
2. All outbound data passes through **the token router, the MCP gateway, or the egress proxy**. Each call leaves a lineage record, data labels follow the data, and the audit log is a hash chain.

**Why.** Physically removing irrelevant context beats asking a model to ignore it, and it works with any harness. With three chokepoints, the answer to "where did my data go?" is complete instead of a best guess. Details: [brain.md](brain.md) §4 and [governance.md](governance.md) §3.

---

## D11 — Requirements and ADRs are first-class; the board is a view, not a Jira · *Accepted 2026-11-27*

**Decision.**
- Work is a hierarchy: goal → epic → story → task → run. Humans own goals and epics; the architect drafts stories, requirements, and ADRs; Heijunka creates tasks.
- Requirements and ADRs live as Markdown in git with stable IDs. Acceptance criteria map one-to-one to sealed tests (Poka-yoke rule PY011).
- The board is a projection of the event ledger, synced both ways with GitHub Issues, Linear, or Jira.

**Why.** They are the best structured context for agents, and they give a traceability thread from requirement to production. Building yet another issue tracker would add nothing. Details: [workitems.md](workitems.md).

---

## D12 — Emergency lane: critical exploited flaws are patched without waiting · *Accepted 2026-11-27*

**Decision.** For critical, exploited or KEV-listed, reachable vulnerabilities in deployed software (e.g. a PHP remote-code-execution bug on a production server), Patch Pilot runs an automatic cycle:

`notify → mitigate → backup (verified restorable) → patch → verify → canary rollout with auto-rollback → report`

A human is notified at the start and at the end, can stop it with Andon at any step, and can undo with one tap. Everything else still goes through the normal gates.

**Why.** The exposure window of an exploited critical flaw is measured in hours; a gate that waits for a sleeping solo founder makes the system less safe, not more. Making a verified, restorable backup a hard precondition, plus canary rollout and auto-rollback, keeps the downside bounded and reversible.

**Guardrails.**
- No verified backup → no change.
- Blast-radius caps and a cooldown per service.
- Any failed step falls back to "mitigated, waiting for a human" and pages you.
- Opt-in per environment.
- A second approver can be required for regulated teams.

Details: [BLUEPRINT.md](../BLUEPRINT.md) §7.1.

---

## D13 — iii: borrow ideas, integrate optionally, don't build on it · *Proposed 2026-11-27*

**Decision.** Adopt iii's best ideas:
- **Reactions:** `observe` with filters becomes one extension rule.
- **Toolcrib directory:** a searchable directory of capabilities that agents can query.
- **Plant view:** services shown as workers with health and status.
- **Trace upgrades:** spans labelled with harness, model and location, with logs attached.
- **Command bar:** an "Ask the factory" bar on every screen.
- **Motion toggle.**

Offer iii only as an optional integration Line.

**Why.** The iii engine is under the Elastic License 2.0, which forbids offering it as a managed service. That conflicts with Taktfab Cloud and with D6. It is also pre-1.0, with breaking changes to its core primitives in April 2026. Details: [inspiration-iii.md](inspiration-iii.md).

---

## D14 — Observability: OTLP-first with durable outbox; Langfuse OSS opt-in, no paid gateway · *Accepted 2026-12-02*

**Decision.** Integrate open-source **Langfuse (MIT)** without any paid LLM gateway or Langfuse Enterprise license, using a three-tier model:
1. **Default One-Click Team stack ships zero extra telemetry containers.** Taktfab’s own Gemba cockpit, `flow`, `fitness`, and `ops` views cover day-one team visibility in <500 MB RAM.
2. **External / BYO OTLP + Langfuse push (`src/telemetry.ts`)** backed by a **durable outbox cursor** (`last_exported_seq` in the ledger store, drained by a worker/daemon plus explicit `flush()` on CLI exit) — never fire-and-forget `Ledger.subscribe()`. Emits standard OTLP/HTTP JSON (`POST /api/public/otel/v1/traces`) with deterministic W3C 32-char lowercase hex `traceId = sha256(runId).slice(0, 32)`, plus idempotent Langfuse score upserts (`POST /api/public/scores` with `id: "${runId}:${role}:reward"`) when Langfuse is configured.
3. **Self-hosted Langfuse OSS via opt-in profile (`docker compose --profile langfuse up`)**, using Langfuse’s headless initialization (`LANGFUSE_INIT_ORG_*`, `LANGFUSE_INIT_PROJECT_*`, `LANGFUSE_INIT_PROJECT_PUBLIC_KEY`, `LANGFUSE_INIT_PROJECT_SECRET_KEY`) on a dedicated port (`:3030`, avoiding Postiz `:3000`) with ClickHouse memory caps and a dedicated Postgres database.

**Why (adversarially verified across three reviewer models).**
- **No paid gateway needed:** Langfuse OSS (MIT) includes tracing, spans/generations, prompts, datasets, evals, org-level SSO/RBAC, and native `/api/public/otel` + `/api/public/ingestion` with no volume or seat limits. Moreover, subscription/vendor CLIs (`claude-code`, `codex-acp`, `gemini-cli`) bypass any LLM gateway per D5, so tracing must originate from the Foreman/Ledger anyway.
- **Why not bundle 6-container Langfuse v3 by default:** Langfuse v3 requires Web, Worker, Postgres, ClickHouse (8 GiB RAM recommended), Redis/Valkey, and MinIO (~12–16 GB RAM recommended), splits backups across three engines, and creates an auth/SCIM/audit split-brain because Langfuse MIT lacks SCIM, project RBAC, and read-audit logs. Taktfab Cockpit remains the primary governance/SSO/audit control plane and links to Langfuse traces by `traceId`.
- **Privacy & Poka-yoke:** All exported payloads pass through `redact()`, `observability.*` URLs are validated by `airgapViolations()` (`PY026`), and `pii`/`secret`-tainted runs default to metadata-only export.
- **TokenRouter scope:** Do not turn `src/tokenrouter.ts` into a LiteLLM clone (coding CLIs use Anthropic `/v1/messages` or OpenAI `/v1/responses` + SSE + tool calls). Keep `TokenRouter` minimal for local/native calls; teams needing a full API proxy can run LiteLLM or Bifrost as an optional sidecar.

---

## D15 — One-click Team MVP: single-node Compose + GitHub PR + Slack first; replace custom wire clients before swarm scale · *Accepted 2026-12-02*

**Decision.**
1. **Ship a single-node One-Click Team Factory first** (extends D1 for teams of 3–15 engineers): one `taktfab` container (Cockpit + in-proc Foreman + SQLite WAL on a persistent volume) + Docker/smolvm bays, **GitHub PR creation/merge**, **Slack gate notifications**, and zero-friction `tfab init`. Boots in <5 seconds on a $20/mo VPS or team Mac mini.
2. **Fix P0 security/correctness bugs immediately:** strip `sqlite://` in `Ledger.open()`, propagate real authenticated actor `a.by` (never hardcoded `"cockpit"`) into gate/andon/memory events, fix `PY015` commercial mode (`api:` / API-key auth), fix DinD bay path mapping & Docker `egress-allowlist` isolation, and gate/disable broken `src/saml.ts` until replaced.
3. **Relax `dependencies: 0` for database & enterprise-auth crypto in Phase 2 (Multi-Worker Swarm):** Replace hand-rolled `src/pg.ts` (broken SCRAM/MD5 binary decoding, UTF-8 framing, no TLS/mutex) and `PgBackend` (whitespace mutation corrupting hash chains + stale RAM mirror) with Bun’s built-in `Bun.sql` (`BIGSERIAL` + `pg_advisory_xact_lock` + `LISTEN/NOTIFY` + Postgres `SKIP LOCKED` job queue, eliminating NATS from Compose). Replace hand-rolled `src/saml.ts` (broken X.509 SPKI import + hex-vs-base64 XML DSig) with OIDC-first or a vetted SAML library.

**Why.** Codebase audit proved that multi-worker `PgBackend`, `PgClient`, `NatsQueue`, and `saml.ts` all have live protocol/correctness defects against real external servers, while the #1 team blocker (`README.md` known limits) is that `merge` only runs local `git merge` with no GitHub PR workflow. Shipping single-node SQLite WAL + GitHub PRs + Slack unblocks real teams in days instead of months.

**Revisit when** teams exceed ~10 concurrent runs on one host or require HA multi-replica workers (Phase 2 Backlog).

---

## D16 — Monetization pivot: Paid Pilots + One-Click BYOC first; clean commercial `ee/` boundary for new org features · *Accepted 2026-12-02*

**Decision.** Focus Months 1–3 on two high-signal revenue streams and defer four premature SKUs:
- **Bet #1 (Month 0–3 cash & proof):** Fixed-fee **"Factory in a Week" team pilots (`$2,500–$5,000`)** deploying Taktfab + GitHub PRs + Slack gates (+ optional BYO Langfuse/OTLP) onto real team repos, converting to Founding Team licenses (`$299–$499/mo`).
- **Bet #2 (Month 2–6 recurring):** **One-Click Team BYOC License (`$299–$999/mo` per factory or `$49/active operator seat`, `$299/mo` min)** deploying inside the team’s own VPC/VPS so code, secrets, and LLM keys never leave their infrastructure (optional single-tenant managed hosting for early teams that prefer hands-off).
- **Deferred (do not build before 5–10 retaining teams):** Multi-tenant Managed Cloud microVM fleet (when launched, price per active seat + metered runner minutes, not per-bay alone to avoid queue gaming); Enterprise Compliance Pack (`$25k+/yr`, waits for real SAML/SCIM, WORM/SIEM, separation of duties `author !== approver`, and vendor SOC 2 Type II); Vertical Blueprints & Agency Partner Program (sell to agencies as pilot customers first, after scoping `agent/<role>/` memory per workspace).
- **Killed as a standalone SKU:** Paid Community Fitness Index (`PRIOR_WEIGHT = 4` in `src/router.ts` means local repo history dominates after 4–10 runs). Keep the weekly Fitness Report as free distribution and bundle cold-start priors into paid Team tiers.
- **Open-core boundary:** Do not retroactively relicense existing M4 code in Apache-2.0 `src/`. Build **new** commercial features in a separate commercial `ee/` / `taktfab-cloud` layer: hosted GitHub App & Slack/Teams interactive approval relay (zero customer ingress/webhook setup), multi-org/multi-client workspace isolation, managed secret broker + WORM/SIEM export, and automated BYOC lifecycle/upgrades.
- **Commercial pitch:** For `commercial: true` teams, stop pitching consumer-subscription arbitrage (D5). Sell **sealed-test PR quality, learned model routing across API/local tiers, Slack-gated GitHub PRs, and auditability inside your own VPC**.

Details and sprint plan: [business.md](business.md) and [team-oneclick-backlog.md](team-oneclick-backlog.md).
