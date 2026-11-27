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
