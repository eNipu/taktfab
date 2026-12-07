# Inspiration: iii (iii.dev)

Reviewed 2026-11-27, from iii.dev, iii.dev/docs and the github.com/iii-hq/iii README. The claims below are the project's own and have not been verified independently.

## What iii is
A self-hosted engine, written in Rust, that turns everything into a **Function**, run through two operators:
- **`call(a)`**: run `a` now.
- **`observe(a, b)`**: whenever `a` runs, run `b`. Observers can carry filters, e.g. `{ 'input.total': { $gte: 500 } }`.

**Workers** host functions anywhere (Docker, Kubernetes, edge, browser tab, microVM) and connect to a central **engine** that routes every call. Every capability is itself a worker from a registry: http, queue, cron, state, sandbox, llm-router, harness, and others.

Other notable claims:
- One trace follows each execution across languages and machines, exported over OTLP.
- Agents are just workers whose tools are functions.
- A live directory (`directory::search_functions`) lets agents discover what they can call.
- Motia, a backend framework, now runs on iii.

**License.** The engine and CLI are under the **Elastic License 2.0** (source-available, and it forbids offering the engine as a managed service). Workers and SDKs are Apache-2.0. The project is at v0.x; v0.11 (April 2026) changed its primitives in a breaking way.

## Decision: borrow ideas, don't build on it (see D13)
- **The license clashes with our business.** ELv2 would block Taktfab Cloud from hosting the engine, and it clashes with D6 (no single-vendor-controlled foundations in the core).
- **It is pre-1.0**, with recent breaking changes to its core primitives.
- **Integration is still worthwhile as an optional Line.** iii functions can appear in the Toolcrib as callable tools (through its directory or MCP), and a Taktfab bay could run as an iii worker for teams that already use iii.

## Ideas worth taking

| # | Idea from iii | What it becomes in Taktfab | Where |
|---|---|---|---|
| 1 | **One primitive + `observe` with filters** | **Reactions**: one extension rule, `when <event> [where <filter>] → do <step>`. Jidoka gates, Patch Pilot lanes, Growth Line triggers and Kaizen jobs all become reactions in `factory.yaml`. Example: `when cve.matched where cvss>=9 and kev → patch::emergency` | brain/governance, Settings screen |
| 2 | **Live directory of callable functions** | The Toolcrib exposed to agents as a searchable directory (`find_tool` / `toolcrib.search`) with semantic search, so agents discover capabilities instead of loading them all | governance §1 (strengthens it) |
| 3 | **Workers with status (`compose --up`)** | A **Plant** view: every Taktfab service (token router, MCP gateway, egress proxy, mirror, bays, OTel, memory) shown as a worker with health, latency, version and location. A matching `tfab up` terminal output | new screen + onboarding |
| 4 | **Span labels with language and location**; logs attached to the span that wrote them; p50/p95/p99 readouts | Trace spans labelled `harness · model · where` (local / cloud region). Expand a span to see its logs and the lineage record. Latency percentiles per step type | Run inspector |
| 5 | **ADE chat with inline tool calls, @mentions, /commands** | An **"Ask the factory"** command bar (⌘K) on every screen: "why is BIL-142 over budget?", `/plan`, `@Builder-1 pause`, with answers citing traces and inline tool calls | Nav |
| 6 | **Per-section "Motion off" toggle** | A Motion toggle next to Night shift, on top of respecting the system's reduced-motion setting | Nav |
| 7 | **llms.txt and "Ask about iii" buttons for ChatGPT, Claude, etc.** | Docs ship `llms.txt`, plus "Ask about Taktfab" links. Cheap distribution, now that people research tools through assistants | business.md (go-to-market) |
| 8 | **Scroll story with a letter per principle (C.O.D.E.R.)** | A landing-page story built on our own lean words: **T**akt · **A**ndon · **K**itting · **T**race, or the Jidoka → Kaizen loop | future marketing site |
| 9 | **Positioning line** ("not an agent framework, the engine underneath both") | "Taktfab isn't a coding agent. It's the factory around all of them." | business.md §4 |

## Not adopting
- **Microsecond call benchmarks as headline marketing.** Our proof points are outcomes (accept rate, cost per task, CVE time-to-fix), not raw speed.
- **Unsourced statistics on landing pages** (e.g. "70% of development time"). Rule kept: publish only what the ledger can back up.

---

## Multi-Component UI Analysis (iii.dev / iii-console) & Adaptation for Taktfab Cockpit

Reviewed 2026-12-03 against `https://iii.dev/` and `iii-console` (ADE).

### What makes iii's UI effective
1. **Modular multi-component workspace shell**: Instead of a single vertically stacked dashboard, `iii-console` uses a tab/rail workspace (`Chat`, `Traces`, `Workers`, plus dynamically registered capability panes) so each operational concern stays focused and uncluttered.
2. **Dark-first high-contrast developer aesthetic**: Deep charcoal canvas (`#0b0b0b`), subtle translucent chrome, crisp 1px borders, monospace tabular metrics, and pixel/geometric accents with explicit motion-off support.
3. **Trace-native split inspector**: Clicking any worker, span, or event opens an inline detail pane with logs, latency percentiles (`p50`/`p95`/`p99`), and causal trace hierarchy rather than forcing log scraping.
4. **Capability-driven component registration**: Only active/connected workers inject UI views — unused subsystems never add empty boilerplate cards.

### How we adapt it to Taktfab (without React/build bloat or ELv2 lock-in)
Keep Taktfab's zero-dependency single-binary cockpit (`src/server.ts`) while incrementally adopting the layout architecture:
- **UI-1 — Tabbed Workspace Shell & Capability-Gated Nav Rail**: Replace the long vertical scroll with left/top tabs (`Pipeline`, `Platforms & Costs`, `Plant / Harnesses`, `Traces & Ledger`, `Gates`, `Ops`, `Growth`, `Memory`), hiding unconfigured modules (e.g. `Ops`, `Growth`) behind a compact toggle.
- **UI-2 — Split-Pane Stage & Artifact Inspector**: Clicking any slice (`227a`/`227b`/`227c`) or ledger event opens a right-hand inspector drawer showing `gate.md` failures, `review.md` risks/verdict, escalation history, and per-call token/cost details.
- **UI-3 — Live Plant / Harness Health View**: Surface live provider connectivity (Codex, Mistral Vibe, OpenCode free/Go, Antigravity, Claude, local models, scanners) with real-time status, latency `p50`/`p95`, billing mode (`API`/`SUB`/`FREE`), and quota countdowns.
- **UI-4 — ⌘K Command Palette & Motion Toggle**: Keyboard-first bar for jumping to jobs/slices, approving/rejecting Jidoka gates, toggling Andon, starting `tfab drive` / `tfab task`, and toggling reduced motion + dark/light theme.
- **UI-5 — Trace Waterfall View**: Render each job/slice as an interactive horizontal timeline waterfall (Plan → Build tries → Gate → Review rounds → Merge) showing where wall-clock time and token dollars were spent.
