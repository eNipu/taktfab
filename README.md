<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo-light.svg" alt="Taktfab" width="380">
  </picture>
</p>

<p align="center"><b>Your AI team, on takt.</b><br>
A vendor-neutral, human-gated software factory: coding agents from different vendors write the tests, write the code, check each other's work and stop for you when it matters.</p>

<p align="center">
  <a href="https://github.com/eNipu/taktfab/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/eNipu/taktfab/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/eNipu/taktfab?color=C93A10"></a>
  <a href="https://github.com/eNipu/taktfab/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/eNipu/taktfab?color=141414&logo=github"></a>
  <a href="https://github.com/eNipu/taktfab/network/members"><img alt="Forks" src="https://img.shields.io/github/forks/eNipu/taktfab?color=141414&logo=github"></a>
  <a href="https://github.com/eNipu/taktfab/issues"><img alt="Issues" src="https://img.shields.io/github/issues/eNipu/taktfab?color=141414"></a>
  <a href="https://github.com/eNipu/taktfab/commits/main"><img alt="Last commit" src="https://img.shields.io/github/last-commit/eNipu/taktfab?color=141414"></a>
  <br>
  <a href="https://bun.sh"><img alt="Bun" src="https://img.shields.io/badge/Bun-%E2%89%A5%201.2.21-141414?logo=bun"></a>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-141414?logo=typescript">
  <a href="package.json"><img alt="Dependencies" src="https://img.shields.io/badge/dependencies-0-C93A10"></a>
  <a href="#status-and-roadmap"><img alt="Status" src="https://img.shields.io/badge/status-M4%20alpha-C93A10"></a>
</p>

---

## Why Taktfab

AI coding agents are fast, but you can't leave them alone: they grade their own homework, quietly edit the tests, wander outside the task and burn budget. Taktfab runs them like a production line, borrowing the rules lean manufacturing uses to keep quality high without a person watching every station.

- **Tests first, then sealed.** A tester agent writes the acceptance tests before any code exists. The tests are hash-sealed, and a builder that touches them fails the run.
- **Different vendors check each other.** The tester and the builder come from different model families (Codex and Claude Code by default), so they don't share blind spots.
- **Jidoka gates.** Every change gets a risk score. Low-risk changes merge on their own; risky ones (auth, payments, infra, new dependencies, production) stop and wait for you.
- **Andon.** One command stops a single run or the whole line, and `resume` picks up exactly where it stopped.
- **A ledger you can audit.** Every step, model call and decision is an event in a hash-chained SQLite ledger. Runs survive crashes, and `tfab ledger --verify` detects any edit to history.
- **Least context, by construction.** Agents get only the `AGENTS.md` instructions on the path from the repo root to their task, and a sparse checkout of the folders they need.
- **Agents stay in their bay.** Each run works in a throwaway clone of your repo, optionally inside a smolvm microVM, Docker or an Apple `container` VM. If any agent writes into your real checkout, the run fails and names the files.
- **Bring your own agents.** Claude Code, Codex and OpenCode (including local models through Ollama) plug in today, using your own logins. Zero runtime dependencies: just Bun.

## See it run

A real run on a small demo repo, with a DeepSeek tester (through OpenCode) and a Claude Code builder:

```console
$ tfab task "Make add() in src/math.js return the sum of two numbers" \
    --test "bun test tests" --tests tests --scope src \
    --tester opencode:opencode/deepseek-v4.1-flash-free
run r-mwzfxlc6bd60 · driver local · ledger ~/demo/.taktfab/ledger.db
→ kit
→ bay
  ! PY016: bay r-mwzfxlc6bd60 uses the local driver: no sandbox isolation
→ seal
  tester (opencode:opencode/deepseek-v4.1-flash-free) attempt 1: ok · $0.00 · 17s
  sealed 1 test file(s) · f3086f95dd…
→ build
  builder (claude-code) attempt 1: ok · $0.13 · 17s
  verify attempt 1: PASS (20 ms)
→ gate
  ⏸ G2 gate: Merge "Make add() in src/math.js return the sum of two numbers" (2 files, risk 4)
  ✓ gate approved by policy (risk 4 < 30)
→ merge
✓ done
```

About 35 seconds and $0.13, end to end. The result is three commits on your branch: the sealed tests, the fix and a merge commit that names the run.

## How a run works

```mermaid
flowchart LR
    K["kit<br/><sub>compile the AGENTS.md spine</sub>"] --> B["bay<br/><sub>throwaway clone or sandbox</sub>"]
    B --> S["seal<br/><sub>tester writes tests, hash-sealed</sub>"]
    S --> D["build<br/><sub>builder implements, tests verify, retries</sub>"]
    D --> C["scan<br/><sub>secrets, SAST, new CVEs, IaC</sub>"]
    C --> G{"gate<br/><sub>risk score</sub>"}
    C -. serious finding .-> Y(["security gate"])
    G -- low risk --> M[merge]
    G -- high risk --> H(["you approve or reject"]) --> M
    D -. budget spent .-> X(["budget gate"])
    M -- "--env staging|prod" --> P["deploy<br/><sub>canary + SLO watch · G3 on prod</sub>"]
    P -. SLO burn .-> R(["auto-rollback"])
```

Every arrow is an event in the ledger. A run can stop anywhere (Andon, a crash, a gate waiting for you) and resume from the last completed step.

## Quickstart

Requires [Bun](https://bun.sh) 1.2.21 or later and git. To run real agents you also need at least one of [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex](https://github.com/openai/codex), [Gemini CLI](https://github.com/google-gemini/gemini-cli) or [OpenCode](https://opencode.ai), signed in. Codex over ACP also needs its bridge: `npm install -g @agentclientprotocol/codex-acp` (it replaces `@zed-industries/codex-acp`).

```bash
git clone https://github.com/eNipu/taktfab.git
```

```bash
cd taktfab && bun install && bun test
```

Then, in any git repository you want to work on:

```bash
bun /path/to/taktfab/src/cli.ts init
```

```bash
bun /path/to/taktfab/src/cli.ts doctor
```

```bash
bun /path/to/taktfab/src/cli.ts task "Make add() return the sum" --test "bun test tests" --tests tests --scope src
```

```bash
bun /path/to/taktfab/src/cli.ts up
```

`init` writes a `factory.yaml` and ignores `.taktfab/`. `doctor` shows which sandboxes, agents and local models are available. `up` opens a live cockpit at http://127.0.0.1:7070 with runs, open gates, an Andon button and the event feed.

### Sandboxes: smolvm

`runtime.driver: smolvm` puts each bay in its own [smolvm](https://github.com/smol-machines/smolvm) microVM: a real VM with its own Linux kernel (Hypervisor.framework on Apple silicon, KVM on Linux), with no Docker daemon. Install it with `brew install smol-machines/tap/smolvm`.

- The clone is mounted at `/work`. Tests and other checks run there with `smolvm machine exec`; a machine is ready in about a second once its image is cached. Files written inside belong to you on the host.
- Network is off by default (`runtime.defaults.network: none`). `open` allows any host. `egress-allowlist` allows only the hostnames in `runtime.defaults.egress_allow` (`*.example.com` patterns work), which smolvm enforces itself. Names such as `router` that are not hostnames are ignored, so a list without hostnames means no network.
- The machine `tf-<run>` is deleted with the bay; a resumed run finds the one it started.
- With `runtime.agents.in_bay: true`, each agent call runs in a throwaway microVM (`smolvm machine run -i`). `runtime.agents.allow_hosts` limits where agents can connect, for example `[api.anthropic.com]`: everything else is refused. Variables in `runtime.agents.env` go in with `--secret-env`, not on the command line.
- smolvm mounts folders only, not single files. Lint flags a file in `runtime.agents.mounts` (PY016).
- Images come from a registry, or from a `docker save` archive: `docker save taktfab/agents:local -o agents.tar`, then `runtime.agents.image: ./agents.tar`.

### Agents in containers

With `runtime.agents.in_bay: true` and the docker or apple-container driver, every agent CLI runs in its own container (`docker run --rm -i`) from `runtime.agents.image`, instead of on your machine:

- The bay is mounted at the same path as on the host, so prompts, ACP file paths and the MCP gateway's arguments stay valid. Taktfab's own source is mounted read-only, for the gateway.
- Agents get `runtime.agents.network` (default `bridge`), since they must reach their vendor. The container the tests run in stays on `--network none`.
- No credentials go in. Sign in to each CLI yourself and list its folder in `runtime.agents.mounts`, such as `"~/.codex:/root/.codex"`, and any API-key variables by name in `runtime.agents.env`.
- `docker/agents.Dockerfile` builds an image with bun, git and the agent CLIs: `docker build -f docker/agents.Dockerfile -t taktfab/agents:local .`

### Commands

| Command | What it does |
|---|---|
| `task "<goal>" --test <cmd> --tests <dir>` | Run one task through the line. Options: `--scope`, `--tester`, `--builder`, `--env`, `--repo` |
| `status` | Runs, their step, cost, open gates and the Commentator's status line |
| `approve <gate>` / `reject <gate> [reason]` | Decide a gate. A rejection's reason becomes a project memory |
| `andon [run]` / `resume [run]` | Stop or resume one run, or the whole line |
| `ledger [--run r] [--verify] [--jsonl]` | Read the event log, verify its hash chain, or export it as JSONL |
| `flow [--days 30] [--json]` | Where your data went: sources → agents → destinations, with data labels |
| `mcp scan` | Admission scan of `mcp.servers`: tool poisoning, and the pin for each |
| `quota [--json]` | Each pool's window: runs and tokens used, the learned limit, when it resets |
| `fitness [--observe] [--json]` | Which agent wins which kind of task: runs, reward, $/task. `--observe` first checks git for reverts and human edits |
| `memory [list \| search <q> \| add <text> \| pending \| accept <id> \| reject <id> \| forget <id> \| reindex]` | What the factory remembers, and memory PRs |
| `lint [--pack soc2,iso27001,hipaa]` | Check `factory.yaml` against the Poka-yoke rules + compliance policy packs |
| `ops targets` | Deploy targets, adapter availability, runbooks |
| `ops run <runbook> [--target prod]` / `ops deploy <env> [--revision sha]` | Run a runbook or deploy through the canary (G3 on prod) |
| `ops metrics [--days 30]` | DORA: deploys/week, lead time p50, change-failure rate, MTTR |
| `incident [--since 24] [--act]` | Read-only triage of recent failures; `--act` proposes a runbook behind G3 |
| `audit export [--out dir]` / `audit verify <dir>` | Hash-chained, optionally signed audit bundle |
| `up [--port]` | Start the local cockpit |

### Agents (harnesses)

| Spec | What runs | Notes |
|---|---|---|
| `claude-code` | `claude -p … --permission-mode acceptEdits --allowedTools Read,Edit,Write,Glob,Grep` | Your Claude Code login; file edits only |
| `codex` | `codex exec --sandbox workspace-write` | Your Codex login; Codex's own sandbox |
| `codex-acp` | `codex-acp` over ACP, in its `auto` preset | Your Codex login; Taktfab answers its permission requests |
| `gemini-cli` | `gemini --acp` | Your Google login; Taktfab serves its file reads and writes |
| `claude-acp` | `claude-agent-acp` over ACP | Your Claude login; needs `npm install -g @agentclientprotocol/claude-agent-acp`. Its model is chosen through the session (`claude-acp@<model>`), and the ledger records the model that actually answered |
| `hermes-acp` | `hermes-acp` | Uses the model provider and tools configured in Hermes |
| `junie-acp` | `junie --acp=true` | Requires a Junie login |
| `qoder-acp` | `qodercli --acp` | Requires Qoder model access |
| `commandcode-acp` | `commandcode acp` | Requires a Command Code login |
| `pi@<model>` | `pi --print --mode json` | Uses Pi’s configured provider with file tools enabled. Accepts provider/model IDs such as `pi@deepseek/deepseek-v4-pro` |
| `opencode[:model]` | `opencode run --standalone -m <model>` | Any OpenCode model, e.g. `opencode:ollama/qwen3-coder:30b` for fully local |

Any spec takes a model as `spec@model`, for example `codex-acp@gpt-5.5`. Override per task with `--tester` and `--builder`. If both come from the same model family, lint warns (PY010). A vendor CLI pointed at another family's model (Codex at a local Qwen, say) counts as that model's family.

Over [ACP](https://agentclientprotocol.com), Taktfab is the client, so the bay's walls are enforced on Taktfab's side as well as by the agent:

- File reads and writes are served only inside the bay, never in `.git`, and symlinks out are followed and refused.
- Permission requests are granted only for reading and editing inside the bay. Shell commands, network access and anything outside the bay are refused, and each refusal is listed in the run's summary.
- No full-access mode, and none of the MCP servers, plugins, skills or hooks from your own `~/.codex`, `~/.gemini` or `~/.claude` config: a bay agent cannot reach your browser, your DNS or your cloud account through them.
- When an agent reports which model it used, that model and its family go into the ledger.

### Routing: let the ledger choose

Set a role's harness to `ledger` and list candidates, and the router picks one for each task:

```yaml
roles:
  builder:
    harness: ledger
    candidates: [claude-code, claude-code@sonnet, "opencode:ollama/qwen3-coder"]
routing:
  strategy: bandit                                # bandit | best | static
  objective: { quality: 1.0, cost: 0.3, latency: 0.1 }
```

Each task is classified into a bucket (task type / language / size, such as `bugfix/typescript/m`). The router runs Thompson sampling over the candidates' records in that bucket. Sparse buckets borrow from the role's overall record, and a candidate that isn't installed is skipped. Builder and tester must come from different model families: this is a hard rule, not a preference. The choice is saved in the run, so a resumed run keeps its agent.

**Cascade.** When a routed builder's attempt fails, the next attempt goes to the best candidate not yet tried in this run, under the same hard rules (residency, quota, a different family from the tester), with the failure output attached. The ledger records `route.escalated`. `routing.cascade: false` keeps one agent for every attempt.

The record is the **Fitness Ledger**, one row per run, role and agent (an agent the cascade replaced scores 0), built from the event ledger. Runs from before routing count too. The reward is `accepted × (1 − human_edit_ratio) × (1 − reverted_7d)`. `tfab fitness --observe` fills in the last two from git: lines that people changed in the merged files within 7 days, and any `git revert` of the merge.

### Residency: where your code may go

Two kinds of rule decide which agents may see a repository, and the Foreman applies them before anything starts:

- `routing.rules: [{ residency: { repos: ["internal/*"], only: [local] } }]` matches the repository's folder name, its path, or `owner/name` from its `origin`.
- `data.labels` marks paths (`"customers/**": pii`). A run whose scope can see a labelled file is tainted with that label, and `data.policy.<label>.only` (or a `run.read` reaction with `route::local_only`) limits it.

`only` lists what may run: a kind of cost (`local`, `subscription`, `api`), a quota pool (`claude`, `chatgpt`, `gemini`), a model family (`anthropic`, `qwen`, ...) or a harness. Several rules intersect. The router leaves out every candidate a rule forbids. A pinned agent that a rule forbids fails the run at the kit step with PY023, without being started. The ledger records the labels on the run and on every lineage record. Lessons from a tainted run stay in that project's memory.

### Data flow: where your data went

Every agent call writes a lineage record: the destination, bytes out, tokens, data labels and what the prompt was made of (the task, compiled instructions, the repo map, memories). `tfab flow` folds the last 30 days into source → agent → destination links. The cockpit draws them as a Sankey diagram, with any link that carried labelled data (such as `pii`) in the signal colour. The ledger is a hash chain: `tfab ledger --verify` checks it, and `tfab ledger --jsonl` exports it for an auditor.

### Quota: subscription windows

Subscriptions are flat-rate with rolling windows, and the vendors don't say how much is left, so Taktfab estimates it. Every agent run counts towards its pool: `claude` (Claude Code), `chatgpt` (Codex, either harness), `gemini`, `local` and `api`. A window opens at the first run after the last one closed (5 hours for Claude and ChatGPT, 24 for Gemini; set `quotas.<pool>.window`).

When an agent fails with a usage-limit message, Taktfab:

- records `quota.limited`, with the reset time when the message gives one (`…limit reached|<time>`, "try again in 2h 10m", "resets at 3pm");
- stops the run at once instead of spending retries, and does not count it against the agent in the Fitness Ledger;
- learns the pool's limit: the tokens used in that window up to the limit. `quotas.<pool>.tokens` or `.runs` set it yourself;
- keeps that pool out of routing until the window resets (PY022), and refuses to start a pinned agent from it.

The router drains subscription windows first, then local models, then paid API, and steers away from a window as its last quarter runs out. `tfab quota` shows each pool, and the cockpit has a bar for each subscription.

### Security reviewer

After the build passes, the `scan` step looks only at what the change adds:

| Scanner | Checks | Scope |
|---|---|---|
| `gitleaks` | Secrets | The run's own commits; secrets are redacted and never reach the ledger |
| `semgrep` | Code (SAST), rules from `security.semgrep_config` (default `p/default`) | Changed files |
| `osv-scanner` | Known vulnerabilities | Changed lockfiles, minus vulnerabilities the base already had |
| `trivy` | Infrastructure misconfiguration | Changed Dockerfiles, Terraform, YAML |

A finding at or above `security.block_at` (default `high`, or the threshold in `gates.G_sec.when`) stops the line at the **G-sec** gate. Rejecting it fails the run and counts against the builder in the Fitness Ledger. Smaller findings raise the merge risk score. A scanner that isn't installed is skipped; `tfab doctor` lists them. A scanner that crashes raises PY020 rather than passing silently. By default, the scanners are the ones listed in `roles.security.tools`.

Before the gate, findings are triaged. Reports of the same thing from several scanners (one CVE from both osv-scanner and trivy) merge into one. Then, if a local model answers (the Commentator's), it reads each finding with the code around it and says whether it is real, how exploitable it is, and why. That advice shows on the G-sec gate. A medium finding it rates real and highly exploitable is raised to high. Its advice never unblocks anything by default: code can carry text aimed at the model, so a "likely false positive" still waits for you. `security.triage: filter` lets it drop likely false positives, never a secret or a critical finding. `security.triage: off` skips the model.

### Kitting: the repo map

At the kit step, every tracked file in the task's scope is scored. The score multiplies relevance (BM25 of the goal against the path, the exported names and the first comment), proximity (inside `--scope` or not) and usefulness: how often runs in this project actually used the file. The best files go into both agents' prompts with their exported names, up to `kitting.map_tokens` (default 1500). The rest are listed by path, up to `kitting.index_tokens` (default 400), so the agent knows they exist.

After the build, `kit.usage` records what the agents used: the files the change touched, plus the files an ACP agent read or wrote. Files used but not kitted, and files kitted but never used, adjust the next run's scores. Kit precision and recall are in each `kit.usage` event. `kitting.map_tokens: 0` turns the map off. Every agent also gets one MCP tool, `request_context(what, why)`, served from the bay by `src/mcp-context.ts`. It returns the best-matching files, and each request is logged as `kit.requested` and counts as a file the kit missed. `kitting.request_context: false` turns it off. Claude Code now runs with `--strict-mcp-config`, so your own MCP servers stay out of the bay.

### Memory (Cortex)

The factory remembers in its own git repo (`memory.source_of_truth`, default `.taktfab/memory`). Each memory is one Markdown file with YAML front matter: scope, trust and provenance (the run, who wrote it, the ledger events behind it). You can read, edit, delete or revert memories like any other file. Taktfab rebuilds its index from the files every time, so a hand edit counts at once.

| Scope | File | Reaches |
|---|---|---|
| `agent` | `agent/<role>/<id>.md` | That role, in every project |
| `project` | `project/<name>-<first commit>/<id>.md` | Every role, in that repository and its clones |
| `org` | `org/<id>.md` | Every role, everywhere |

At the kit step, each role gets the memories that fit its budget (`memory.budget_tokens`, default 1200), ranked by relevance (BM25 on the goal), recency and trust. The prompt marks each memory's id, scope and trust. After a run, Taktfab writes:

- A person's reason for rejecting a gate, as a project memory with trust `human`. The next run on that repository sees it.
- Evidence it collected itself, such as a tester that wrote outside the test folder, with trust `evidence`.
- The Commentator's lessons, after a run with friction (a retry, a failure, a rejection), with trust `model`.

Memories that could poison later prompts become **memory PRs**: a `review/<id>` branch in the memory repo, not part of anything an agent sees. That covers anything written by a model (unless `memory.untrusted_writes: allow`), anything that looks like a prompt injection, and anything bound for org scope that a person did not write. Accept one with `tfab memory accept <id>` (its trust becomes `human`), or **Keep** and **Discard** in the cockpit. A memory that looks like it contains a secret is refused, and a near-duplicate is not written twice.

```bash
tfab memory add "Money is stored in integer cents." --repo .
tfab memory add "Run bun test before you finish." --scope agent --role builder
tfab memory pending
tfab memory search rounding --repo .
```

#### The index: Cognee, or Mem0

Git stays the source of truth. An index searches the memories by meaning instead of keywords. The example config picks **Cognee**:

```yaml
memory:
  index: { kind: cognee, url: http://127.0.0.1:8000 }   # or kind: mem0, url: http://127.0.0.1:8888
```

- Each scope is its own dataset (Cognee) or namespace (Mem0): `taktfab-agent-<role>`, `taktfab-project-<key>`, `taktfab-org`. A role's memories never come back for another role.
- Cognee gets each memory as a file named `<id>.md`, then chunks, embeds and builds its graph (`cognify`) in the background, so a write never waits on it. Recall uses Cognee's `CHUNKS` search (1 − distance is the relevance), then recency, trust and the budget as before.
- Without access control, Cognee keeps one store and its search ignores which datasets were asked for. Taktfab keeps only results from items in the datasets the role may see. Mem0 stores memories as written (`infer: false`).
- Authentication: `api_key`, or `user` and `password`. Either can be `env:NAME`. A single-user local Cognee server (`ENABLE_BACKEND_ACCESS_CONTROL=false`) needs neither.
- If the index is down, the memory is still saved in git and recall falls back to keywords, with a PY021 warning. `tfab memory reindex` rebuilds the index from the git repo.

To run Cognee locally on Ollama: `pip install "cognee[ollama]"`, set `LLM_PROVIDER=ollama`, `LLM_MODEL`, `LLM_ENDPOINT=http://localhost:11434`, `EMBEDDING_PROVIDER=ollama`, `EMBEDDING_MODEL=nomic-embed-text`, `EMBEDDING_ENDPOINT=http://localhost:11434/api/embed`, `EMBEDDING_DIMENSIONS=768`, `ENABLE_BACKEND_ACCESS_CONTROL=false`, `REQUIRE_AUTHENTICATION=false`, and for a thinking model such as gemma4 `LLM_ARGS='{"reasoning_effort":"none"}'` (with thinking on, each graph build takes minutes and the server stops answering meanwhile), then `uvicorn cognee.api.client:app --port 8000`. `LLM_ENDPOINT` has no `/v1`: Cognee calls Ollama through litellm, which adds the path itself. If something else already uses port 8000, pick another port and change `url` to match.

### Commentator

The Commentator runs on a local model only: the first model in the `providers.local` entry that `roles.commentator.models.prefer` names and the server has, or `commentator.model`. It reads the ledger, never the code. It writes the status line for each active run in the cockpit and `tfab status`, and the lessons above. It never makes the line wait: until its line is ready, and whenever no local model answers, a plain template stands in. `tfab doctor` shows which model it found.

### MCP gateway

Agents in a bay never see your own MCP servers. Each gets exactly one, `taktfab`: the gateway (`src/mcp-gateway.ts`), started for the length of the run. It serves `request_context`, and the servers in `mcp.servers` that list the agent's role, after an admission scan:

- Every tool's name, description and schema is checked for poisoning: hidden Unicode, "ignore previous instructions", hidden directives, exfiltration wording, paths to secrets. A server with any such tool is left out (PY007).
- The tool list is hashed. A server with a `pin` that no longer matches is left out (PY009), so a server cannot change its tools quietly. An unpinned server is admitted with a warning that gives the pin to set.
- `tools:` limits a server to the tools you name.

Upstream tools appear as `<server>__<tool>`. Each call is recorded as `mcp.call` with a lineage record, so it shows in `tfab flow`. `tfab mcp scan` runs the admission scan without a run and prints each pin. Lint flags unpinned servers (PY009), servers no role gets (PY001), and a web-like server for a role that writes code (PY006).

### Runtime guards

- **Tool policy.** `guards.tools` rules are checked on every permission request an ACP agent makes, before the built-in default (reads and edits inside the bay; nothing else). A rule matches on `role`, `kind` (read, edit, execute, …), `path` (a glob over the files) and `command` (a glob over the request's title). The first match decides `allow` or `deny`. A rule can allow a command, such as `bun test*` for the builder, but nothing outside the bay. Five or more refusals in one attempt raise PY025.
- **Output filter.** Anything that looks like a secret (cloud keys, tokens, private keys, bearer headers) is redacted in what the ledger keeps from agents and tests: summaries, test output, the failure notes passed to the next attempt, and `request_context` queries.
- **Scope.** With `--scope`, files an agent changed outside it raise PY024 and add 10 to the merge risk. A scoped bay is a sparse checkout, so those files are not merged; the warning says so instead of dropping them silently.

### Safety rules (Poka-yoke)

| Rule | Catches |
|---|---|
| PY004 | Missing budgets |
| PY006 | An agent that can read the web *and* write code |
| PY010 | Tester and builder from the same model family |
| PY012 | Anything that sends email or publishes without a human gate |
| PY014 | Auto-merge thresholds high enough to include production changes |
| PY015 | Consumer subscriptions used in commercial mode |
| PY016 | The unsandboxed `local` driver |
| PY017 | A tester that writes outside the test folder (reverted) |
| PY018 | Any agent that writes outside its bay (run fails) |
| PY019 | A role routed by the ledger with no candidates |
| PY020 | Security scanning switched off, or a scanner that failed or is missing |
| PY021 | Model-written memories allowed in without review, or a Commentator that failed |
| PY022 | Router candidates left out because their subscription is out of quota |
| PY007 | An MCP server whose tool descriptions look poisoned (left out) |
| PY009 | An MCP server without a pin, or whose tools changed since it was pinned (left out) |
| PY024 | Files changed outside the task's `--scope` |
| PY025 | An agent refused five or more permission requests in one attempt |
| PY023 | An agent a residency rule or data label forbids for this repository (run fails before it starts) |
| PY026 | Air-gapped mode (`factory.airgapped`) with a public host configured (error); bays are forced to `network: none` and routing is local-only |
| PY027 | G3 auto-deploys to prod above risk 50 — keep prod behind a human gate |
| PY003 | A memory that looks like it contains a secret (not saved) |

## Status and roadmap

**M0** runs one task end to end: kit, bay, seal, build, gate and merge, with the ledger, Andon, the CLI and a local cockpit, and has run with real agents.

**M1** adds learning. Done:

- The Fitness Ledger, the task classifier and late-outcome observation.
- The Thompson-sampling router, with the diversity rule.
- The daily budget: a G-day gate, or `budgets.on_exceed: stop`.
- The security reviewer, with the G-sec gate.
- Codex and Gemini CLI over ACP.
- Cortex memory in a git repo, with memory PRs, and the Commentator on a local model.
- The quota tracker: subscription windows, learned limits and the spend order.
- Residency rules and data labels as hard routing constraints.
- Triage of security findings: dedupe, and a local model's advice on the gate.
- Kitting: a scored repo map under a token budget that learns from what agents used, and `request_context`.
- The cascade: a failed attempt goes to the next routed candidate.
- The data-flow view: `tfab flow` and a Sankey in the cockpit, plus JSONL export of the ledger.
- Runtime guards: a tool policy, secret redaction in the ledger, and scope checks.
- The MCP gateway: admission scan, pins, per-role servers, and every call in the ledger.

All of M1 is built. **The memory index** ran against a real Cognee 1.6.11 server on Ollama (gemma4:26b, nomic-embed-text): write, recall by meaning, forget and reindex, with each role kept to its own datasets (`TF_COGNEE_URL=<url> bun test test/cognee.test.ts`). Mem0 is tested only against a fake server. **Claude Code over ACP** (`claude-acp`, bridge 0.113) fixed `add()` in a real bay with your own settings, plugins and skills kept out, and the ledger recorded the model that answered (`TF_REAL_AGENTS=1 bun test test/acp.test.ts`).

**Agents in containers**: `taktfab/agents:local` builds (Node 22; Claude Code and its ACP bridge need it), and a timed-out agent's container now stops with it. A real vendor agent has not yet run in one, because each needs a sign-in it can use inside a container: Claude Code keeps its macOS login in the Keychain (use `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, listed in `runtime.agents.env`), and OpenCode's free models now refuse anonymous use.

Codex and Gemini over ACP need `codex login` and a first `gemini` sign-in before they can do real work.

**M2** adds shipping and operating. Done:

- **Replay Bench** (`tfab bench`): every merged run becomes an eval case — goal, pre-merge commit, sealed tests, accepted diff. `tfab bench --against <arm>` replays the last N cases with a challenger in a throwaway bay and promotes it (`bench.promoted`) only if it beats the champion on the same cases.
- **Flight Recorder**: `tfab replay <run>` re-runs a task fresh; `tfab fork <run> [--from step]` continues a run from a step (same bay when it is still on disk) with another agent; `tfab takeover <run>` stops the line and keeps the bay for you.
- **Kaizen night shift** (`tfab kaizen [--apply]`): dedupes memories, decays never-recalled model memories, resolves contradictions (better evidence wins), and distils recurring patterns into skill PRs that wait for a person.
- **Patch Pilot** (`tfab patch`): critical CVEs (with a package, at or above `patch_pilot.min_severity`) from the latest scans become runs that act at G2 and notify immediately (`patchpilot.acted`, undo with one `git revert`).
- **Native harness** (`native:<model>`): Taktfab itself over an OpenAI-compatible local API — no CLI, works in an agent image; it applies the model's `​```file` blocks inside the bay only.
- **Token router** (`tfab router serve`): one loopback OpenAI-compatible proxy that routes each model to the upstream that serves it (`providers:` in factory.yaml), falls back on failure, and records every call in the ledger.
- **Cognee project graph** (`tfab graph`): repo markdown (docs, ADRs, AGENTS.md) plus ledger run traces, cognified into one `taktfab-project-graph-<project>` dataset.
- **Gemba floor**: the cockpit's top section (`/api/floor`) — every run at its step, open gates, Andon, today's budget, fitness, bench champion, last Kaizen, Patch Pilot actions.

**M4** adds operating and enterprise hardening. Done:

- **Ops / deploy loop**: `ops.targets` with adapters (kamal, fly, railway, coolify over HTTP, webhook). A run with `--env staging|prod` gets a `deploy` step after merge — staging deploys automatically (L3), prod stops at the **G3** gate (`gates.G3_prod`, auto only below `auto_below_risk`). Canary stages (`ops.canary.stages: [5, 25, 100]`) with an SLO watch (health URL + error-rate URL) between stages; a burn rolls back automatically (`ops.rollback`) and fails the run.
- **Runbooks**: `ops.runbooks` are the only actions that write to prod (W8 8.3). `tfab ops run <name>` — G3-gated on prod, immediate on staging. `tfab incident` triages the ledger read-only and proposes the matching runbook behind a G3 gate. `tfab ops deploy <env> [--revision sha]` deploys by hand through the same canary.
- **DORA metrics** from the ledger (`tfab ops metrics`, and the Ops section of the Gemba floor): deploys/week, lead time p50, change-failure rate, MTTR p50.
- **Audit export**: `tfab audit export` writes a hash-chained `events-*.jsonl` plus a `manifest-*.json` (HMAC-signed when `audit.signing_key` is set); exports chain via `prev_head`, so a missing or edited export is detectable. `tfab audit verify <dir>` re-checks chain + signature. Cockpit: `/api/audit/export` (admin), `/api/audit/verify`.
- **SCIM 2.0** (`auth.scim`): `/scim/v2` Users + Groups on the cockpit behind one bearer token, mapped to RBAC roles by group; `issue_tokens: true` returns a personal cockpit bearer token once, on create.
- **SAML 2.0 SP** (`auth.saml`): `/saml/metadata`, `/saml/login`, `/saml/acs` — responses verified against the IdP certificate (RS256 + SHA-256 digest, enveloped-signature profile), conditions and audience checked, session cookie set with the mapped role.
- **Policy packs** (`policy_packs: [soc2, iso27001, hipaa]`, or `tfab lint --pack soc2`): compliance requirements as lint findings — cockpit auth, signed audit exports, scanner coverage, auto-merge thresholds, pinned MCP servers, PHI labels local-only.
- **Air-gapped mode** (`factory.airgapped: true`): PY026 errors on any public host in the config, bays forced to `network: none`, routing implicitly local-only.

There are 303 tests. The smolvm ones run where smolvm is installed and `oven/bun:1` is in its image cache. The ones that use real gitleaks and osv-scanner run only where those are installed. The ones that use real ACP agents run only with `TF_REAL_AGENTS=1`, because they spend your subscription. The ones that use a real local model run only with `TF_LOCAL_MODEL=<model>`, and the real Cognee one only with `TF_COGNEE_URL=<url>`.

Known limits:

- By default, agent CLIs run on the host inside the bay clone and rely on their own sandbox modes. With `runtime.agents.in_bay: true` and the smolvm, docker or apple-container driver, each agent runs in its own container instead (see below); that needs the agent image built and each CLI signed in.
- The smolvm driver is tested on real microVMs: a bay, an ACP agent in its own machine, and the whole Foreman loop. The Docker driver runs agents in a real container in the tests; full Docker and Apple `container` runs are not yet tested.
- OpenCode 1.x (the version on npm, so the one in the agent image) keeps waiting after a provider error, such as a usage limit, instead of exiting; the run's timeout ends it.
- "Merge" is a local `git merge`; there are no hosted pull requests yet.
- Failed runs keep their bay in `.taktfab/bays/` for inspection; there is no cleanup command yet.

**Next (M5):** the remaining W5/W6 proof and moat items — public benchmark adapter (SWE-bench/Terminal-Bench), the bare-vs-factory experiment, the red-team suite, factory-config CI, and the Community Fitness Index client (opt-in, k-anonymous). See [BLUEPRINT.md](BLUEPRINT.md) and [docs/workstreams.md](docs/workstreams.md).

## The vocabulary

Taktfab names its parts after the lean manufacturing ideas they come from.

| Term | Meaning in Taktfab |
|---|---|
| **Takt** | The steady pace of the line |
| **Jidoka** | Gates that stop the line when quality is at risk |
| **Andon** | The stop button, for one run or all of them |
| **Kitting** | Preparing exactly the context a task needs, and nothing else |
| **Poka-yoke** | Rules that make mistakes hard to make |
| **Gemba** | The live view of the floor |
| **Kaizen** | Continuous improvement, run as a night shift |

## Documentation

- [BLUEPRINT.md](BLUEPRINT.md): architecture, team roles, sandboxes, memory, observability and the business model
- [docs/decisions.md](docs/decisions.md): the decision log
- [docs/business.md](docs/business.md): monetization, open-core boundary and go-to-market
- [docs/team-oneclick-backlog.md](docs/team-oneclick-backlog.md): One-Click Team Factory + OSS Langfuse verification log and sprint backlog
- [docs/autonomy-loop.md](docs/autonomy-loop.md): autonomous planning/build/verify/ongoing loop architecture and inspirations
- [docs/harnesses.md](docs/harnesses.md): pluggable agent harnesses
- [docs/brain.md](docs/brain.md): planning, task splitting and budgeting
- [docs/governance.md](docs/governance.md): gates, linting, sanitizing and reactions
- [docs/workitems.md](docs/workitems.md): epics, requirements and ADRs
- [factory.example.yaml](factory.example.yaml): the full factory-as-code configuration

## Contributing

Issues and pull requests are welcome. Run `bun test` before opening a pull request; the suite runs in a few seconds and needs no network or agent logins.

## License

Code: [Apache-2.0](LICENSE). The license covers the code, not the Taktfab name or logo.

## Star history

<a href="https://star-history.com/#eNipu/taktfab&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=eNipu/taktfab&type=Date&theme=dark">
    <img alt="Star history chart" src="https://api.star-history.com/svg?repos=eNipu/taktfab&type=Date" width="600">
  </picture>
</a>
