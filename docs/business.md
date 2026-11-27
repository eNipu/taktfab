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

## 3. Revenue streams, ranked for a solo founder

### 3.1 Phase A (months 0–6): cash and learning
1. **Founding-member Pro**, a discounted annual plan sold to early fans before every feature exists. It validates willingness to pay.
2. **"Factory setup" services:** paid installs and custom roles for small agencies and startups. The margin is low, but it gives you **cash, testimonials, and real requirements**. Stop once Pro grows.

### 3.2 Phase B (months 6–18): the product business

| Tier | Price (initial hypothesis) | Who | What's included |
|---|---|---|---|
| **Community** | Free, OSS | Everyone | Full local factory: all roles, sandboxes, router, ledger, memory, cockpit on localhost |
| **Pro** | ~$29/mo (or $290/yr) | Solo builders | Cockpit reachable from anywhere + **mobile approvals**, encrypted cloud backup/sync of ledger and memory, **Community Fitness Index** priors, curated Patch Pilot feeds, premium skill packs, managed burst runners (usage-billed) |
| **Team** | ~$39/user/mo | 2–50 people | Shared factory, roles and permissions, shared memory, approval routing, Slack/Teams, Postgres/NATS swarm mode |
| **Enterprise** | Custom (typically $20k+/yr) | Regulated or large companies | SSO/SAML/SCIM, audit export, policy packs (SOC 2/ISO/HIPAA mappings), air-gapped/local-only mode, data-residency routing, Patch Pilot SLA, support |
| **Runners** | Usage (per vCPU-second, with markup) | Any paid tier | Hosted microVM capacity for burst or overnight runs |

**Pricing logic.** Competitor anchors, from third-party sources (2026, check before launch): Cursor Pro $20, Pro+ $60, Ultra $200, Teams $40/user; Devin Pro $20, Max $200, Teams $80 + $40/seat. Taktfab is **BYO models**: users already pay vendors for tokens and subscriptions, so we charge for *orchestration and outcomes*, not compute.
- The headline pitch: "**$29 to make the $20–$200/month you already spend go 3× further.**"
- **Don't resell tokens** as a core business. The margin is thin, the terms risk is real, and it puts us in competition with OpenRouter.

### 3.3 The data network effect: the Community Fitness Index
This is the most defensible asset in the plan.
- Users who **opt in** share **anonymized, aggregate outcome statistics** from their Fitness Ledger, for example "harness X + model Y, task type 'Python refactor', medium size: 71% accepted, $0.42 median." **No code, prompts, or repo names are shared.** Enforce k-anonymity (only publish buckets with ≥ k contributors) and document it publicly.
- **Free and public:** a weekly **"Real-World Model Fitness Report"**, a living leaderboard of how models perform on *real* work rather than benchmarks. It is a marketing engine that brings people back every week.
- **Pro:** the full granular priors feed into your router, so a new install routes well **from day one** instead of needing weeks of its own data.
- The more users there are, the better the routing gets, which attracts more users. A fork starts with zero data.

### 3.4 Phase C (18+ months)
- A **marketplace** for roles, skills, policy packs, and integrations, with a 20–30% revenue share.
- **Certified partners**: agencies that build products *with* Taktfab and get listed.
- **OEM / white-label** licensing for IDE vendors and platforms that want a factory inside their product.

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
