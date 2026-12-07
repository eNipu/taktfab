# Harness strategy: which agent runs the work?

**Short answer.** Harnesses are **pluggable**, and developers can bring their own. Taktfab also ships a **native harness** built on **Pi's SDK**, because that is the only way to fully control the context window, the tools, and every token. **OpenCode** is the best *external* worker, driven through its server API. Claude Code, Codex, and Gemini CLI run through **ACP**, each with its own auth. Every harness is one more option in the Switchboard bandit, so **the ledger decides which harness wins each kind of task**. No single harness is hard-coded.

---

## 1. Why one harness is the wrong question

| If we pick one harness… | Problem |
|---|---|
| Claude Code only | Vendor lock-in; a subscription can't legally be proxied; no local models |
| OpenCode only | Its opinions (built-in agents, tools, sessions) limit how far we can shape context |
| Our own loop from scratch | Months spent rebuilding what Pi already does well in ~4 tools |

So we use **one contract and several tiers of control**:

| Tier | How we drive it | What Taktfab controls | Harnesses |
|---|---|---|---|
| **L3 Native** | In-process SDK | *Everything*: system prompt, tool list, every token in context, compaction, retries, per-step model switching | **Taktfab Native** (Pi SDK `createAgentSession()` + our extensions) |
| **L2 Server** | HTTP/OpenAPI + event stream | Sessions, agent definitions, tool and MCP config, model choice, live events | **OpenCode** (`opencode serve`, `@opencode-ai/sdk`) |
| **L1 Protocol** | ACP (JSON-RPC over stdio) | Prompts, plan/tool/diff stream, permission requests; context shaped **only through files** in the bay | **Claude Code** (Zed's adapter), **Codex** (`codex-acp`), **Gemini CLI** (native), Goose, others in the ACP registry |
| **L0 Headless** | CLI args + stdout | Prompt in, result out; context shaped only through files | Anything with `-p` / `exec` / `run` (Aider, Hermes, custom scripts) |

**Key insight: even black-box harnesses get pruned context.** The Kitting engine (see [brain.md](brain.md)) builds the bay's workspace so that **only the relevant files, skills, and MCP servers physically exist inside it**. That means a sparse checkout, a compiled `AGENTS.md`/`CLAUDE.md`, a filtered skills folder, and a filtered `.mcp.json`. A harness can't load what isn't there. We call this **least context by construction**: the same idea as least privilege, applied to tokens.

---

## 2. The candidates compared (Nov 2026)

| Harness | License / language | Integration | Strengths | Weaknesses | Role in Taktfab |
|---|---|---|---|---|---|
| **Pi** (pi-mono, now under `@earendil-works`) | MIT · TypeScript | SDK in-process, RPC over stdio | Minimal (read/write/edit/bash), system prompt under 1k tokens, TS extension system, Agent Skills, `pi-ai` multi-provider layer | Small team; npm scope moved (`@mariozechner` → `@earendil-works`); not sandboxed by default | **Native harness core (L3)** |
| **OpenCode** | MIT · TS/Go | `opencode serve` (OpenAPI 3.1, JS SDK), `run --attach` | Full product, 75+ providers, agents, MCP, LSP, strong community | Heavier and opinionated; harder to fully control context | **First-class external (L2)** |
| **Claude Code** | Proprietary | ACP (Zed adapter), headless `-p`, hooks | Top-tier coding quality, skills, subagents, hooks | Vendor-only models; subscription usable only inside Claude Code itself | External (L1), "own-subscription" mode |
| **Factory Droid** | Factory CLI | `droid exec` | Select with `tfab task ... --builder droid` after signing in to Droid. Use `droid@<model>` to pin the model. | File tools only, no request_context MCP | External CLI |
| **Codex CLI** | Apache-2.0 · Rust | `codex-acp`, `codex exec` | Strong on long tasks; open source | OpenAI-centric | External (L1) |
| **Gemini CLI** | Apache-2.0 · TS | Native ACP | Huge context window, generous free tier | Google-centric | External (L1); good for "read the whole monorepo" research steps |
| **Hermes Agent** | MIT · Python | Headless | Self-improving memory and skills | Personal-assistant focus; Python | External (L0); a source of ideas for Kaizen |
| **Goose** | Apache-2.0 · Rust | ACP, headless | MCP-native, extensible | Less coding-specialised | External (L1) |
| **OpenHands SDK** | MIT · Python | SDK/API | Research-grade software agent, good benchmark results | Python; heavier runtime | Optional external |
| **mini-swe-agent** | MIT · Python | CLI | Tiny, bash-only, neutral | Deliberately minimal | **Neutral baseline** for "bare vs factory" evals |

---

## 3. Why Pi is the native core and OpenCode isn't

1. **Context control is the product.** Pi's tiny default prompt and four tools leave almost the entire context window for the Kitting engine's kit. OpenCode adds its own prompt, agents, and tools, which is good for humans and less good for precise kitting.
2. **It's TypeScript, an SDK, and MIT** (matches D2). `createAgentSession()` takes a *resource loader*, so Taktfab hands it exactly the skills, extensions, and prompt templates chosen for this task, and nothing else.
3. **Extensions are our hooks.** We register Taktfab tools as Pi extensions: `request_context`, `report_progress`, `ledger_note`, `ask_human`. Every tool call passes through our Poka-yoke policy check before it runs.
4. **`pi-ai` gives one provider API** for Anthropic, OpenAI, Google, OpenRouter, and local models, all routed through our token router.
5. **Risk handling.** Pin versions. Wrap Pi behind our `Harness` interface, so swapping it out is a contained change. MIT allows a fork if upstream stalls. Pi's lack of sandboxing doesn't matter, because it always runs inside a bay.

**OpenCode's role:** the best *drop-in worker* for people who already use it. Its server mode gives us sessions and an event stream without screen-scraping. We run it as a well-behaved employee rather than as the factory's nervous system.

---

## 4. The Harness contract

```ts
interface Harness {
  manifest: HarnessManifest
  prepare(bay: Bay, kit: ContextKit): Promise<void>       // compile kit into native formats inside the bay
  run(task: TaskEnvelope, bay: Bay): AsyncIterable<AgentEvent>   // plan | tool_call | diff | message | cost | done
  respond(permission: PermissionRequest, decision: "allow" | "deny" | "ask_human"): Promise<void>
  quota?(): Promise<QuotaWindow | null>                    // for subscription harnesses
  cancel(): Promise<void>                                  // Andon
}
```

```yaml
# harness manifest (what a bring-your-own harness declares)
id: my-harness
version: 0.3.1
tier: L1                       # L0 | L1 | L2 | L3
transport: acp                 # acp | http | sdk | headless
auth: api-key-via-token-router # own-subscription | api-key-via-token-router | local
context_inputs:                # which kit formats it reads
  - agents_md
  - skills_dir: .agents/skills
  - mcp_json: .mcp.json
emits: [plan, tool_call, diff, cost]   # what it reports (more = better traceability score)
supports: { permissions: true, resume: true, otel: true }
image: ghcr.io/me/my-harness:0.3.1     # bay image with the harness preinstalled
```

**Compiling the kit per harness:**

| Kit element | Native (Pi) | OpenCode | Claude Code | Codex / Gemini / other |
|---|---|---|---|---|
| Instructions | System prompt, built directly | Agent definition via API | Compiled `CLAUDE.md` | Compiled `AGENTS.md` |
| Skills | Resource loader, only kitted skills | Agent config | `.claude/skills/` (filtered) | `.agents/skills/` (filtered) |
| Tools / MCP | Pi extensions + MCP via our gateway | Tool config via API | `.mcp.json` (filtered, pointing at our MCP gateway) | `.mcp.json` / settings |
| Files | Sparse workspace | Sparse workspace | Sparse workspace | Sparse workspace |
| Permissions | Our policy engine inline | Permission events → Poka-yoke | ACP permission requests + hooks → Poka-yoke | ACP permission requests |

---

## 5. Bring your own harness (BYOH)

1. Write a manifest (above), or use the generic ACP or headless adapter.
2. Run `tfab harness add ./manifest.yaml`. Poka-yoke lints and scans the image (W12).
3. Run the **conformance suite**: 10 standard tasks covering edits, tests, a permission round-trip, cancel, cost reporting, and a sealed-test tamper attempt that must be refused.
4. A harness that passes gets a **"Taktfab-certified"** badge and becomes a routing option. It starts with low traffic, and the bandit gives it more as the ledger shows it earning it.
5. Certified harnesses can be listed in the Toolcrib marketplace (see governance.md).

---

## 6. Cold-start routing (before the ledger has data)

| Task class | First choice | Second | Why |
|---|---|---|---|
| Architecture / spec | Native + frontier reasoning model | Claude Code | Needs a tight, kitted context and the strongest reasoning |
| Feature build (well specified) | Ledger bandit across Claude Code / Codex / OpenCode / Native | — | This is exactly what the ledger learns |
| Tests (sealed) | A **different family** from the builder | — | Cross-family rule |
| Whole-repo research / "where is X?" | Gemini CLI (large window) or Native + repo map | — | Breadth over depth |
| Commentary, triage, summaries | Native + local model | — | Cheap and private |
| Kaizen night shift | Native + local model | — | Off-peak, free |

The ledger replaces this table as soon as it has data.

## Usage and quota

The cockpit shows TFAB-recorded calls and token counters by platform and agent model. Codex and Droid use their structured CLI events, and ACP adapters use usage fields returned by the agent. A missing-counter marker means some calls did not report usage. API costs may be estimates and exclude subscription fees.

Run `bun src/cli.ts quota --live` for current Codex and Antigravity account windows. The cockpit refreshes these windows every minute. Antigravity reports separate quota for Gemini and Claude/GPT. On a live drive, TFAB reads both providers at startup and skips pools that report zero remaining with a future reset. Other reset dates come from provider errors, manual limits, or TFAB's estimated windows. Factory Droid and Droid Core have separate ledger pools. For Factory account-wide quota, use Droid's `/limits`.

The local `factory.yaml` includes Factory Droid’s account default, Droid Core DeepSeek V4 Pro, Pi DeepSeek V4 Pro, Antigravity Claude, and Mistral Vibe GLM 5.3. The GLM 5.4 arm requires both a Vibe ACP model entry and a Mistral credential with access to `zai-glm-5-4`.

Vibe subscription runs use the `mistral-vibe` pool. TFAB shows the API-equivalent token value for those runs. The dedicated GLM 5.4 route uses the `mistral-api` pool and appears as API usage. It is eligible for complex builds when `TF_MISTRAL_API_KEY` contains a Mistral Console API key. The API route starts Vibe with a temporary profile, keeping its model setup separate from the normal Vibe login. TFAB does not receive the account-wide EUR balance or enforce the provider's included credit limit.
