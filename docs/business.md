# Business: how Taktfab makes money, and how it wins

Written for a first-time founder. Every recommendation here is a default you can change; the reasoning is spelled out so you can judge it yourself.

---

## 1. The core question: how can open source make money?

The code being free does not make the *product* free. Successful open-source companies (Sentry, PostHog, GitLab, Supabase, n8n, Grafana) sell things the code alone can't give you:

| What people pay for | Why the free code doesn't replace it |
|---|---|
| **Convenience:** hosted, always-on, nothing to maintain | Running it yourself takes time and machines |
| **Other people:** team features, shared state, permissions | A single-user tool doesn't need them; companies do |
| **Other machines:** phone approvals, remote runners, sync | Your laptop can't be everywhere and is sometimes closed |
| **Data you don't have:** aggregated knowledge from many users | No single installation can produce it |
| **Guarantees:** SLA, support, compliance, security response | Companies need someone accountable |

**The Taktfab rule for free vs. paid** (simple enough to put on the pricing page):
> **Everything one person needs on their own machine is free and open source, forever.**
> You pay when you need **other people** (team), **other machines** (cloud, mobile, remote runners), **other users' data** (global routing intelligence), or **guarantees** (SLA, compliance).

The rule is honest, easy to explain, and the community won't feel tricked by it. Most open-core backlash comes from moving the line later, which is why this line needs to be drawn now and kept.

---

## 2. License recommendation

| Option | Used by | Pros | Cons |
|---|---|---|---|
| **Apache-2.0 core + commercial `ee/` and cloud** ✅ | PostHog, GitLab, Cal.com (pattern) | OSI-approved, so developers trust it, it spreads fastest, and it qualifies for "open source" distribution channels (HN, awesome-lists, CNCF-adjacent) | Someone could host the core and compete with you, which in practice rarely matters for a small product |
| FSL (Functional Source License → Apache after 2 years) | Sentry | Blocks direct competitors for two years | Not OSI "open source"; some developers distrust it; slower community growth |
| AGPL core | Grafana | Strong copyleft deters cloud cloning | Many companies ban AGPL internally, which hurts enterprise adoption |
| Fully closed | Devin, Factory.ai | Full control | No community distribution; you must fund all marketing |

**Recommendation: Apache-2.0 for the core, plus a separate commercial layer.** For a solo founder, **obscurity is a much bigger risk than cloning.** Nobody clones a project nobody uses.

Three things protect you more than the license does:
1. **Trademark.** Register **Taktfab**, because forks can't use a registered name (see decisions.md D7 for why we dropped "0Factory"). Search USPTO, EUIPO, and the WIPO Global Brand Database first, register the domains and the npm/GitHub names, and add a `TRADEMARKS.md` file. Lean feature names (Jidoka, Andon, Gemba, Kaizen) are common words, so we use them descriptively and don't try to trademark them.
2. **CLA (Contributor License Agreement)** from the first outside contribution (e.g. using CLA Assistant). It keeps your option to relicense or dual-license later. Adding one after you already have contributors is painful.
3. **The things that can't be forked:** the hosted service, the Community Fitness Index (§3.3), your brand, and your speed.

---

## 3. Revenue streams, ranked for a solo founder (Updated 2026-12-02 · D16)

> **Adversarial review update (D15/D16):** Pivoting the initial commercial wedge from `$29/mo` solo builders to a **One-Click Software Factory for Teams** raises ACV 10–30× and turns stack integration complexity (Cockpit + bays + GitHub PRs + Slack + optional Langfuse OSS) into a defensible product. Months 0–3 focus strictly on **two bets**; everything else is deferred until 5–10 paying teams retain.

### 3.1 Phase A (months 0–3): the two bets to first revenue
1. **Bet #1 — "Factory in a Week" Paid Pilots (`$2,500–$5,000` fixed fee) → Founding Team (`$299–$499/mo`):**
   - Scope strictly to the core PR machine: single-node Taktfab Docker Compose + GitHub PR workflow + Slack gate notifications + optional BYO OTLP/Langfuse push (do **not** bundle heavy 6-container Langfuse v3 unless the customer runs ≥16 GB RAM and explicitly asks for `--profile langfuse`).
   - Run a measured 30-day pilot on 2–3 real repos tracking cost/merged PR, seal-tamper catches, and review time. Converts into Founding Team recurring revenue and funds Phase 2 hardening.
2. **Bet #2 — One-Click Team BYOC License (`$299–$999/mo` per factory, or `$49/active operator seat`, `$299/mo` minimum):**
   - One-click deploy into the customer’s own VPC/VPS (Docker Compose / Terraform / Coolify / Railway / AWS Marketplace). Source code, secrets, and LLM API keys never leave their infrastructure — eliminating multi-month SaaS security reviews and keeping gross margins near 95%+.
   - For early teams demanding "managed," provision a single-tenant Fly/Hetzner/Railway box manually before building multi-tenant SaaS infrastructure.

### 3.2 Phase B (months 4–12): scaling the team product

| Tier | Price (hypothesis) | Who | What's included |
|---|---|---|---|
| **Community** | Free, Apache-2.0 | Solo builders & OSS self-hosters | Full single-factory core in `src/`: all roles, sandboxes, router, ledger, memory, local/single-node cockpit, OTLP/Langfuse push |
| **Team (BYOC / Cloud)** | **`$49/active operator/mo`** (`$299/mo` min) | 3–50 person engineering teams | One-click BYOC installer & auto-upgrades, **hosted GitHub App + Slack/Teams interactive approval relay** (no customer ingress/app registration), shared project graph, Replay Bench CI, cold-start Fitness priors, optional `--profile langfuse` stack |
| **Burst Runners** | Usage (per microVM-minute, 40–60% margin) | Any Team/Enterprise tier | Managed ephemeral microVM bays with warm build caches and anti-slopsquatting package mirrors |
| **Enterprise** *(post-PMF)* | Custom (`$25k+/yr`) | Regulated or multi-org companies | Multi-org workspace isolation (agencies/business units), vetted SAML/SCIM + Postgres RBAC, **separation of duties** (`author !== approver`), WORM/SIEM streaming (S3 Object Lock, Datadog, Splunk), managed short-lived secret broker, Patch Pilot SLA, vendor SOC 2 Type II |

**Pricing & packaging guardrails (from adversarial review):**
- **Price per active operator/committer (+ metered runner minutes), NOT per-bay alone:** Pure per-bay pricing invites 15-person teams to queue behind 1–2 bays for `$199/mo`. Keep human viewers/approvers frictionless while tying base price to active contributors/workspaces.
- **Clean open-core boundary (never claw back Apache-2.0):** Existing M4 code in `src/` stays Apache-2.0. Build **new** commercial features in a separate `ee/` / `taktfab-cloud` layer (hosted GitHub/Slack relay, multi-org isolation, secret broker, WORM/SIEM export, BYOC lifecycle operator).
- **Commercial ToS honesty (D5):** For `commercial: true` teams, **do not** pitch consumer-subscription arbitrage. The team headline pitch is: ***"Sealed-test AI PRs, Slack-gated merges, and learned model routing (Haiku/Sonnet/local vs frontier everywhere) — deployed in your own VPC in one click."***
- **Don't resell raw LLM tokens** as a core business (thin margin, ToS risk, fights OpenRouter), and **don't white-label Langfuse** (credit MIT Langfuse OSS visibly as an optional companion).

### 3.3 The data network effect: the Community Fitness Index
- Users who **opt in** share **anonymized, aggregate outcome statistics** from their Fitness Ledger (e.g., "harness X + model Y, task type 'Python refactor', medium size: 71% accepted, $0.42 median"). **No code, prompts, or repo names are shared.** Enforce k-anonymity (≥ k contributors per bucket).
- **Distribution engine, NOT a standalone paid SKU:** Because local repo history overtakes global priors after ~4–10 runs (`PRIOR_WEIGHT = 4` in `src/router.ts`), teams will not buy priors as a standalone `$200/mo` subscription. Instead, publish the weekly **"Real-World Model Fitness Report"** free for viral developer distribution, and bundle granular cold-start priors into Team tiers as a retention perk.

### 3.4 Deferred to Phase C (12+ months, post-PMF)
- **Vertical Factory Blueprints** (Fintech, Legacy Modernization, CVE Factory) — only package after 5+ teams retain on the core PR loop.
- **Agency / Consultancy Multi-Factory Program** — sell to dev shops as pilot customers in Phase A first; launch a partner program only after workspace-scoped memory isolation (fixing cross-project `agent/<role>/` sharing) ships in `ee/`.
- **Marketplace** for community roles, skills, and integrations (20–30% rev share) & **OEM / white-label** licensing.

---

## 4. Positioning: how to present it as better than the others

### 4.1 Category and one-liner
- **Category:** *The vendor-neutral AI software factory.* Don't say "another coding agent." That is a crowded market where you'd fight Cursor and Devin head-on.
- **One-liner:** *"Hire every AI you already pay for as one team. Taktfab learns which one is best for your code, runs them safely in sandboxes, and only asks you when it matters."*
- **For whom (v1):** solo builders and indie hackers who use more than one AI tool and want to ship *and run* real products.

### 4.2 The three claims we sell, each backed by a public metric

| Claim | Proof (published, reproducible) |
|---|---|
| **"Same models, better results."** | Run a public benchmark subset (SWE-bench Verified/Pro, Terminal-Bench 2) with a bare harness, then with the *same harness and model* inside Taktfab (sealed tests + cross-family review + memory). Third-party reports say scaffolding alone can move the same model's score by several points on Terminal-Bench. We measure our own uplift and publish only what we actually get. |
| **"Same results, a fraction of the cost."** | Cost per accepted task: routing vs. "always use the frontier model," on the Replay Bench and on public tasks |
| **"Nothing reaches production without passing gates you control."** | Live demos: a sealed-test violation caught, an injection attempt blocked, a CVE patched end-to-end with time-to-fix shown |

**Rule: never publish a claim the ledger can't back up.** Publish methodology and harness code so anyone can rerun the numbers. In a market full of hype, credibility is itself the differentiator.

### 4.3 Honest comparison table (re-verify every cell at launch)

| | Taktfab | Devin / Factory.ai | Cursor agents | SuperPlane | OSS orchestrators (Agent Orchestrator, Kandev…) |
|---|---|---|---|---|---|
| Use the subscriptions you already have | ✅ via vendor CLIs | ❌ | ❌ | partial | ✅ |
| Local models first-class | ✅ | ❌ | limited | via integrations | varies |
| Learns which model is best for *your* code | ✅ Fitness Ledger | ❌ | ❌ | ❌ | ❌ |
| Sealed tests / cross-family review | ✅ | ❌ (not documented) | ❌ | ❌ | ❌ |
| Replay, fork, take over any run | ✅ | partial | partial | run inspection | partial |
| Beyond code: ops, CVE, marketing, sales | ✅ | code-focused | code-focused | DevOps-focused | code-focused |
| Self-host / fully local | ✅ | ❌ | ❌ | ✅ | ✅ |
| Open source | ✅ Apache-2.0 | ❌ | ❌ | ✅ Apache-2.0 | ✅ |

Never trash competitors in public. Say "use Claude Code *inside* Taktfab." They are our workers, not our enemies, and their users are our market.

### 4.4 Go-to-market playbook (solo-founder edition)
1. **Build in public.** Taktfab builds Taktfab. Publish its own cockpit as a public page: tasks done, cost, models used, CVEs patched. Call them "factory receipts."
2. **A demo that sells itself.** A 60-second GIF: one idea typed in → architect, tester, and builder working in parallel sandboxes → phone approval → live URL. Then make the YouTube version: "An AI team built and launched a SaaS overnight on a Mac mini, for $X."
3. **Launch moments:** Show HN (lead with the open-source angle and the benchmark numbers), Product Hunt, r/LocalLLaMA (local-first angle), and the communities around each harness (OpenCode, Pi, Hermes, Claude Code).
4. **Integrations as distribution:** listings in the ACP agent registry, the MCP registry, the SuperPlane component catalogue, a Homebrew formula, and a Docker Hub image. Every listing is a free channel.
5. **The weekly Model Fitness Report** (§3.3): content that writes itself and gets shared every week.
6. **Community:** Discord, "good first issue" labels, and a marketplace for community roles and skills.

### 4.5 Business metrics to track

| Metric | Why it matters |
|---|---|
| Time-to-first-PR (install → first merged agent PR) | The activation moment; target under 10 minutes |
| Weekly active factories | Real usage, not stars |
| Accepted tasks per factory per week | **North star**: value delivered |
| D30 retention | Whether people keep using it |
| Free → Pro conversion | Willingness to pay; freemium dev tools typically land in the low single-digit % range |
| Fitness Index opt-in rate | Health of the data moat |
| GitHub stars and contributors | Distribution signal (vanity on its own) |
