# The Brain: Heijunka (planner) + Kitting (context engine)

Two lean-manufacturing ideas, applied to tokens:
- **Heijunka** (production levelling): break work into pieces of the right size, then route, budget, and pace them.
- **Kitting**: deliver *exactly* the parts each station needs, as a kit, so workers never go searching through the warehouse. For us, a kit is the files, symbols, memories, skills, and tools a task needs, and **nothing else**.

```
intake ─▶ ANALYZE ─▶ SPLIT? ─▶ KIT ─▶ ROUTE ─▶ BUDGET ─▶ execute ─▶ LEARN
           (profile)  (DAG)    (context)  (Switchboard) (takt)        (ledger)
```

Every knob below runs automatically, and every decision can be inspected and overridden. The cockpit's **"Why?"** panel shows, for any run, *why this model, why this split, why each kit item was included or left out*.

---

## 1. ANALYZE: the task profile

A cheap pass (local model + static analysis, under 2 seconds) produces:

```ts
TaskProfile {
  intent: "feature" | "bugfix" | "refactor" | "test" | "docs" | "research" | "ops" | "growth",
  scope: { packages: string[], est_files: number, est_symbols: number, cross_package: boolean },
  ambiguity: 0..1,          // vague spec → higher (send to architect first)
  novelty: 0..1,            // few memory/ledger hits for similar tasks → higher
  risk: 0..100,             // Jidoka score
  est_context_tokens: number,  // size of the relevant slice (from the repo graph)
  verifiability: 0..1,      // tests exist / can be sealed?
  complexity: "XS" | "S" | "M" | "L" | "XL",
  uncertainty: 0..1         // how sure the analyzer is; high → be conservative
}
```

**Complexity** combines scope, cross-package edges, ambiguity, novelty, and verifiability. It is calibrated weekly against the ledger: tasks scored "S" that actually took 5 retries are evidence the scorer is miscalibrated.

---

## 2. SPLIT: decomposing work to fit context windows

**Effective window, not nominal window.** Models degrade well before their advertised limit ("context rot", "lost in the middle"). Each model gets a **profile** measured on our own Replay Bench:

```yaml
model: some-frontier-model
window_nominal: 1_000_000
window_effective: 180_000      # where recall/accuracy stays within 5% of short-context performance
cache: { supported: true, read_discount: 0.9 }
cost: { in: ..., out: ... }
strengths: [planning, rust, refactor]   # learned from ledger
```

**Split rules** (all configurable):
1. **Context fit.** If `est_context_tokens > 0.4 × window_effective` of the best affordable model, split the task.
2. **Seams only.** Split only along **interface boundaries**: packages, modules, API contracts. Never split one coherent change across agents. The architect writes the contract between the pieces first, and the pieces are built in parallel against sealed contracts.
3. **Parallelism versus coherence.** More splits mean more parallel speed but more integration risk. Each split adds an integration subtask and an integration test.
4. **Ambiguity first.** If `ambiguity > 0.5`, the first subtask is always "clarify spec", done by the architect, possibly with a G1 question to the human.
5. **Cascade.** Try the cheapest adequate model first. On failure, escalate to a stronger model *with the failure notes attached*: `local → mid → frontier → human`.

The output is a **DAG of subtasks**. Each node carries its own envelope, kit, budget, and route. Hand-offs between nodes use short **hand-off notes** (decisions, open questions, files touched), never raw transcripts.

---

## 3. KIT: the context engine

### 3.1 Inventory
Candidate items for a task:

| Kind | Source |
|---|---|
| Files and symbols | Repo graph (tree-sitter / LSP / SCIP), ranked like Aider's repo map |
| Interface stubs | Public API surface of dependencies (`.d.ts`, signatures, OpenAPI), **not their full source** |
| Instructions | `AGENTS.md` hierarchy (§4) |
| Memories | Cortex (project, agent, org scope) |
| Skills | Toolcrib, matched by `applies_to` (paths, languages, frameworks, intents) |
| MCP tools / tools | Toolcrib, matched by role ∩ task ∩ path scope |
| Prior runs | Hand-off notes and similar successful trajectories (as short summaries) |

### 3.2 Score
```
score(item) = relevance(semantic similarity to task)
            × proximity(graph distance from touched code)
            × usefulness(how often this item was actually used in similar accepted runs; from the ledger)
            × trust(provenance)
            − staleness
```

### 3.3 Pack
The kit is a **knapsack under a token budget**: `kit_budget = 0.35 × window_effective` by default, with the rest reserved for working memory and output. High-score items go in whole; mid-score items go in as summaries or stubs; low-score items stay out but are **listed in an index** the agent can see.

### 3.4 Order for the prompt cache
Stable items go first: system prompt, skills, root instructions, repo map. Volatile items go last: the task, the diff so far, failures. A stable prefix means more **prompt-cache hits**, which on providers that support caching makes repeated steps much cheaper.

### 3.5 Just-in-time context, which also teaches the engine
Agents get one tool: `request_context(what, why)`. The Kitting engine grants it (logged and policy-checked) from the excluded index or the repo.
- **Frequent requests** for an item mean *under-kitting*: include it next time for similar tasks.
- **Kit items never read or used** mean *over-kitting*: drop them next time.

That feedback loop makes the kits sharper every week.

### 3.6 Tool and skill exposure
Too many tools hurt agent accuracy and burn tokens, because every MCP tool definition costs context.
- Expose at most **k tools** (default 12), chosen from role allowlist ∩ task relevance ∩ path scope.
- Everything else is reachable through a single `find_tool` meta-tool (deferred loading).
- Skills load **only** when `applies_to` matches. An unrelated skill never enters the window.

---

## 4. Monorepos: one hierarchy, only the relevant branch

**Repo graph:** workspaces and packages (pnpm/npm/yarn workspaces, Nx, Turborepo, Bazel, Pants, moon, Cargo, Go workspaces), the dependency edges between them, `CODEOWNERS`, test-to-code mapping, and a symbol index.

**The context spine.** For a task touching `services/billing/invoices`, the kit includes:

```
AGENTS.md                         (root: short, global rules)       ✅
services/AGENTS.md                (domain rules)                     ✅
services/billing/AGENTS.md        (package rules)                    ✅
services/billing/invoices/…       (the touched code)                 ✅
packages/money/  → interface stub only (dependency)                  ✅ stub
services/payments/  (sibling, unrelated)                             ❌ excluded
apps/marketing-site/  (unrelated)                                    ❌ excluded
```

1. **Resolve scope:** task → candidate packages (retrieval + ownership + graph). For interface changes, add the **affected closure** (dependents, à la `nx affected` / `turbo --filter=...[dependents]`).
2. **Compile instructions.** Tools disagree on nested `AGENTS.md`: the spec says "nearest wins", but some tools concatenate every file. Taktfab **compiles one resolved file per task**: it walks root → leaf along the spine, lets child rules override parent rules, drops sibling branches, and writes the result as the harness's native file. There are no conflicting rules and no irrelevant ones.
3. **Sparse workspace.** The bay gets a `git sparse-checkout` (cone mode) of the spine, plus dependency stubs. Unrelated packages *physically aren't there*. This works the same for black-box harnesses.
4. **Path-scoped capabilities.** Skills, MCP servers, and secrets are tagged by path. The Postgres MCP server exists only for tasks under `packages/db`, and the payments sandbox key only under `services/payments`.
5. **Ownership-aware gates.** Touching another team's package (per `CODEOWNERS`) raises the Jidoka risk score and can route approval to that owner (team mode).

---

## 5. BUDGET and pace (Takt)

```
budget(subtask) = base[complexity] × value_weight × (1 + risk/100)
split:  60% build · 25% verify (tests, review, security) · 15% retry reserve
caps:   per-run $, per-day $, per-subscription window, wall-clock
```
- **The verification share is protected.** The builder can't spend the tester's budget.
- **Takt pacing:** low-urgency subtasks wait for subscription windows to reset or for night hours with idle local GPU capacity. Urgent ones (an incident, a KEV CVE) take priority over everything.
- **Overrun** triggers a G-$ gate (one tap: "+$2 to finish?") or a downgrade to a cheaper model, per policy.

---

## 6. LEARN: what improves every week

| Signal | Feeds |
|---|---|
| Estimated vs actual tokens and cost | Complexity estimator, budget base table |
| Split outcome (integration failures) | Split thresholds |
| `request_context` hits / unused kit items | Kit usefulness scores |
| Accept / edit / revert per (harness, model, task class) | Switchboard bandit |
| Effective-window evals on Replay Bench | Model profiles |

## 7. Metrics

| Metric | Definition | Target (M1) |
|---|---|---|
| Kit precision | kit items actually read or used / kit items | ≥ 0.6 |
| Kit recall | 1 − (needed-but-missing items requested / items needed) | ≥ 0.9 |
| Tokens per accepted task | total tokens / accepted | ↓ 30% vs unkitted baseline |
| Prompt-cache hit rate | cached input tokens / input tokens | ≥ 50% |
| Split integrity | split tasks whose integration test passed first time | ≥ 80% |
| Estimate error | abs(est − actual) / actual, tokens | ≤ 30% |
| Irrelevant-skill loads | skills loaded but unused | → 0 |

## 8. Tools: use vs. inspire

- **Use:** tree-sitter · ast-grep · ripgrep · Serena (LSP-based semantic code tools over MCP) · SCIP indexers · `git sparse-checkout` · Nx / Turborepo / Bazel / moon graph APIs · `CODEOWNERS` parsers · optional local System-1 routers (e.g., `laya-serve` for <40ms complexity/risk triage).
- **Inspire:**
  - Aider repo map (graph-ranked context)
  - Sourcegraph / Cody (code graph retrieval)
  - Claude Code's `CLAUDE.md` hierarchy and deferred tool loading
  - The AGENTS.md spec
  - RouteLLM-style cascades
  - Research on long-context degradation

---

## 9. Implemented Factory Brain & Bias-Free Evaluation Arena (Dec 2026)

The live implementation in [src/brain.ts](../src/brain.ts) extends the ledger feedback loop with:
- **Deterministic quantitative scoring (`scoreQuantitative`, 0–100)** across gate pass/fail, first-shot pass, line-cap discipline, tokens, actual vs. API-equivalent cost, latency, and structured failure modes.
- **2-pass swapped blind 3rd-family AI judging (`judgeDuel`)** combining **60% deterministic telemetry + 40% anonymized AI rubric** (`correctness`, `edgeCases`, `maintainability`, `scopeDiscipline`) for head-to-head duels (`tfab duel` / `tfab eval`).
- **Four anti-bias guarantees**: strict same-stratum routing (`slice/T0`, `slice/T1`, `slice/T2` never cross-contaminate), difficulty-adjusted `Δbase`, fair Elo updated only from identical-starting-state duels (separate from warm-start escalation `rescues`), and Bayesian small-sample shrinkage.

See [docs/architecture.md](architecture.md) for the full plain-English architecture walkthrough and Mermaid flowcharts.

### Selective judging and trace export

Ordinary slice routing learns from recorded builder outcomes and gates. For a requested duel, the default policy calls the blind judge when both patches pass, differ, and score within five points on the 100-point scale. This margin is a heuristic. An explicit `--judge ARM` requests review of both passing patches. For manual duels, `--always-judge` also reviews failures.

To send one run to Langfuse, set `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, and `LANGFUSE_SECRET_KEY` in the shell and run `tfab trace-export --run ID`. The exporter sends role, model, timing, outcome and token counts. Run and span identifiers are deterministic across retries. Air-gapped factories disable export.
