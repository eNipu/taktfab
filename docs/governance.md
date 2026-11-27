# Governance: Toolcrib, Poka-yoke, Trace, and Lines

How Taktfab controls **what agents can use** (Toolcrib), **what they're allowed to do** (Poka-yoke), **what they actually did and where data went** (Trace), and **how the suite extends beyond code** (Lines).

---

## 1. Toolcrib: one catalogue for every capability

In a factory, the *tool crib* is the controlled room where workers check out tools. Taktfab's Toolcrib is the single registry for:

| Kind | Format we use or accept | Imported from |
|---|---|---|
| **Agents / roles** | Taktfab role spec (YAML + Markdown persona), compiled per harness | Claude Code subagents, OpenCode agents |
| **Skills** | `SKILL.md` (Agent Skills standard) | agentskills hubs, Claude Code / Hermes / Pi skill folders |
| **MCP servers** | MCP manifest + pinned image or package | MCP registry, Docker MCP catalog |
| **Plugins** | `taktfab-plugin.yaml` bundle (roles + skills + MCP + steps + UI panels + policies) | Claude Code plugins (commands, agents, skills, hooks, MCP) |
| **Tools** | CLI or container tools with declared I/O | Any OCI image |
| **Harnesses** | Harness manifest ([harnesses.md](harnesses.md)) | ACP registry |
| **Models** | Model profile (effective window, cost, strengths) | Token router + Replay Bench |
| **Policies** | Policy packs (OPA/Cedar + Jidoka rules) | Taktfab policy packs |

**Every entry carries:**
- **Identity:** name, version, owner, source, content hash, signature
- **Permissions it needs:** network hosts, filesystem paths, secrets, max cost
- **Scope:** which roles, paths, languages, intents it applies to (drives Kitting)
- **Trust level:** `core` · `verified` · `community` · `local` · `quarantined`
- **Evidence:** Poka-yoke scan results, conformance and eval scores, ledger usage stats
- **Token weight:** how much context it costs when loaded

**Lifecycle:** `propose → lint → scan → sandbox test → approve (gate) → publish → monitor → deprecate`.

**Pinning stops "rug pulls."** Approved MCP tool descriptions and skill contents are hash-pinned. If a server changes its tool descriptions after approval, the change is blocked until it is re-reviewed. This is a known attack: a tool behaves well until it is approved, then changes.

**AIBOM.** Each run records the exact versions and hashes of every agent, skill, MCP server, plugin, harness, and model it used: an *agent bill of materials*, next to the code SBOM. If a skill turns out to be malicious, one query lists every run, and every PR, it touched.

---

## 2. Poka-yoke: linting, sanitizing, and security checks

*Poka-yoke* means mistake-proofing: designing the line so errors can't happen, or get caught on the spot. There are four layers.

### Layer 1: Lint the factory itself (static, in CI and on save)
Agents, prompts, skills, plugins, and `factory.yaml` are code, so we lint them like code:

| Rule | Catches |
|---|---|
| `PY001` excessive-permission | A role or skill asks for more tools, hosts, or secrets than its steps use |
| `PY002` conflicting-instructions | Contradictory rules across the `AGENTS.md` spine or between role and skill |
| `PY003` secret-in-prompt | Keys or tokens in prompts, skills, or memory files |
| `PY004` missing-stop-condition | Loops without exit criteria, steps without budget caps |
| `PY005` unsealed-verification | A pipeline with a build step but no sealed-test step |
| `PY006` trifecta-exposure | One role holds **private data + untrusted input + an external channel** at once |
| `PY007` tool-description-smell | Hidden instructions, invisible Unicode, or "ignore previous" patterns in tool descriptions |
| `PY008` context-bloat | A skill or MCP server whose token weight exceeds its scope's budget |
| `PY009` unpinned-capability | MCP server, skill, or plugin without a version and hash pin |
| `PY010` same-family-review | Builder and reviewer routed to the same model family |

### Layer 2: Admission scan (before anything enters the Toolcrib)
- **Skills:** their scripts are code, so they get Semgrep, ShellCheck, Gitleaks, and dependency scans.
- **MCP servers:** run in a sandbox, enumerate tools, scan descriptions for poisoning, pin hashes, and declare egress.
- **Plugins and harness images:** Trivy/Grype for image CVEs, signature verification (cosign), and SBOMs.

### Layer 3: Runtime guards (on every step)
- **Input sanitizer** for untrusted content (issues, web pages, emails, tool outputs):
  - Strip zero-width and bidirectional Unicode, ANSI escapes, and hidden HTML or Markdown comments.
  - Defang Markdown image and link exfiltration patterns.
  - Run a prompt-injection classifier.
  - Tag the content `untrusted`.
- **Tool-call policy check** (pre-tool hook, for every harness): allow, deny, or ask a human, based on role, path, host, data labels, and risk. Policies are written in OPA or Cedar.
- **The lethal trifecta, enforced structurally.** A step whose context holds **private data** and **untrusted content** can't also hold **an outbound channel** (web, email, posting) without a Jidoka gate.
- **Output filter:** redact secrets and PII in logs and messages, block encoded data in outbound URLs, and enforce scope (writes outside the kit's paths are flagged).

### Layer 4: Trace forensics (after each run)
Behaviour lint over the trace:
- loops
- reading secrets the task didn't need
- unusual egress
- sealed-test tampering
- scope creep (touched files outside the kit)
- token blow-ups
- permission-denial storms

Findings lower the harness or model's ledger score and can quarantine a capability.

**Use:** Semgrep/Opengrep · Gitleaks · ShellCheck · Trivy · Grype · cosign · OPA/Cedar · Microsoft Presidio (PII) · LLM Guard / Llama Prompt Guard (injection classifiers) · NeMo Guardrails or Guardrails AI (optional) · Lasso's open-source MCP gateway (tool-poisoning scanning) · garak / promptfoo red-team.

**Inspire:** Simon Willison's "lethal trifecta" framing · MCP tool-poisoning research · Docker MCP Gateway (signature verification, secret blocking) · Claude Code hooks and permission modes.

---

## 3. Trace: every model, every sandbox, every agent, and every byte

### 3.1 Three chokepoints mean complete accounting
All data that leaves a bay goes through one of three Taktfab-controlled points, so **nothing leaves unaccounted for**:

| Chokepoint | What passes | Component |
|---|---|---|
| **Token router** | Every LLM call | LiteLLM / Bifrost with per-run virtual keys |
| **MCP gateway** | Every tool call to external services | agentgateway (Rust, fast) or Docker MCP Gateway / ContextForge |
| **Egress proxy** | Every other network request (packages, git, web) | Smokescreen / Envoy, plus the package mirror |

The **bay recorder** adds what happens *inside*: commands, processes, file reads and writes, and diffs.

### 3.2 The lineage record (one per outbound call)
```ts
{
  ts, run_id, step, agent, role, bay_id, harness,
  direction: "out" | "in",
  destination: { kind: "llm" | "mcp" | "http" | "git" | "pkg", host, provider?, model?, region? },
  bytes_out, bytes_in, tokens_in?, tokens_out?, cost_usd?,
  data_labels: ["code", "secrets_redacted", "pii", "customer", "untrusted"],
  policy: { decision: "allow" | "deny" | "asked", rule_id, approver? },
  prev_hash, hash                     // hash chain → tamper-evident audit log
}
```

### 3.3 Data labels follow the data (taint, simplified)
Paths, memories, and MCP sources carry labels: `customers/** → pii`, `infra/secrets → secret`. When a kit includes labelled content, the **run is tainted** with those labels, and routing policy reacts automatically. A `pii`-tainted run can only call models allowed for PII, such as local models or providers in a chosen region. A `secret`-tainted run gets no web egress. **Data residency is enforced by labels, not by hoping.**

### 3.4 Dashboard views (in the cockpit; see the Gemba mockup)
- **Live floor (Gemba):** every agent, bay, model, and current step, with live cost, tokens, and context-window fill.
- **Trace explorer:** a waterfall of spans per run (OpenTelemetry GenAI conventions), filterable by model, bay, agent, or tool.
- **Data flow map:** a Sankey diagram of *sources* (repo areas, memory, customer data) → *agents* → *destinations* (each provider and region, MCP servers, registries), weighted by bytes or tokens, coloured by data label. Click any edge to see the individual calls.
- **Audit:** the tamper-evident log, searchable and exportable (JSONL / OTel). Each entry links to the gate decision and its approver.

**Privacy of traces:** prompts and outputs are stored locally by default. Cloud sync is opt-in, and `pii`/`secret` content is redacted before storage. Retention is configurable.

---

## 4. Lines: how the suite extends beyond code, including sales and marketing

**The question:** should sales and marketing for the products users build be part of the core suite, a separate product, or plugins?

**Decision: a first-party *plugin Line*** that runs on the same floor. It is neither core nor a separate product.

A **Line** is a production line packaged as a plugin. It bundles roles, skills, MCP servers, pipeline steps, UI panels, policies, and event subscriptions, and it shares the floor's gates, trace, ledger, memory, and budgets.

| Line | Ships | Contents |
|---|---|---|
| **Software Line** | Core | Architect, builder, tester, commentator |
| **Security Line** | Core | Security reviewer, Patch Pilot, Poka-yoke |
| **Ops Line** | First-party, optional | Ops/SRE, deploy adapters, runbooks |
| **Growth Line** | First-party, optional | Marketing + sales roles, CMS/social/CRM/email adapters, brand voice evals, outbound policy pack |
| **Support Line** | Later | Support-inbox triage → issues → fixes → customer replies |
| **Community Lines** | Marketplace | Anyone, through the Toolcrib |

**Why a plugin and not core:**
1. **Not every builder needs it.** The core stays lean and fast to install.
2. **GTM tools vary wildly** (HubSpot, Salesforce, Twenty, Mailchimp, Listmonk…), so adapters belong in a pluggable layer.
3. **It has a different risk and legal profile.** Outbound email and social posts fall under anti-spam and privacy laws (CAN-SPAM, GDPR, platform terms), so the Growth Line ships its own **outbound policy pack**: consent checks, unsubscribe handling, rate limits, and G4 always on.
4. **It's a clean upsell.** The Growth Line can be a paid add-on or part of Pro (see business.md).

**Why not a separate product:** its value comes from *sharing the floor*:
- **One event stream:** `feature.shipped` → launch kit; `incident.resolved` → status-page post; `cve.patched` → customer advisory.
- **Demand signals loop back:** CRM feedback, support tickets, and analytics turn into backlog items with evidence attached, and the architect sees which customers asked.
- **Shared brand memory:** product positioning, tone, and the facts the docs say, so marketing never claims features that don't exist. A Poka-yoke rule checks marketing claims against shipped features.
- **One gate inbox, one trace, one budget.**

**Two different "marketing" jobs:**
- the Growth Line markets **the products users build** with Taktfab
- Taktfab's own marketing (business.md §4) is the **dogfood**: we run the Growth Line on Taktfab itself

---

## 5. Metrics

| Area | Metric | Target |
|---|---|---|
| Toolcrib | % of capabilities pinned and signed | 100% (core/verified) |
| Poka-yoke | Lint violations on factory config merged to main | 0 |
| | Injection red-team block rate | ≥ 95% |
| | Rug-pull (changed-after-approval) detection | 100% |
| Trace | Outbound calls with a lineage record | 100% |
| | Unlabelled outbound bytes | 0 |
| | Audit chain verification | passes daily |
| Growth Line | Marketing claims not backed by shipped features | 0 |
| | Outbound messages without consent record | 0 |

---

## 6. Reactions: one rule shape for the whole factory

Inspired by iii's `observe` with filters (see [inspiration-iii.md](inspiration-iii.md)). Every behaviour that starts because something happened is written the same way:

```yaml
reactions:
  - when: cve.matched
    where: "cvss >= 9 and (kev or public_exploit) and reachable"
    do: patch::emergency
  - when: pr.ready
    where: "risk < 30"
    do: merge::auto else jidoka::gate(G2)
  - when: feature.shipped
    do: growth::launch_kit + growth::follow_ups
  - when: outbound.send
    do: jidoka::gate(G4)
    locked: true          # core safety rule: cannot be switched off
```

- **What it replaces:** Jidoka gates, Patch Pilot lanes, Growth Line triggers, Ops rollbacks and Kaizen schedules. They all become reactions, so there is one thing to learn, lint, trace and audit.
- **Events** come from the event ledger: `pr.ready`, `run.read`, `budget.exceeded`, `cve.matched`, `feature.shipped`, `slo.burn`, `schedule.*` and others. Plugins (Lines) can add event types.
- **Filters** are a small, side-effect-free expression language over the event payload and labels.
- **Steps** are namespaced actions published by core or by a Line (`patch::`, `growth::`, `ops::`, `jidoka::`, `kaizen::`). `a else b` means "do b if a declines". `a + b` runs both.
- **Locked reactions** (G4 for outbound, pii stays local) are core safety rules. A plugin or user can add stricter rules but cannot disable them.
- **Poka-yoke lints reactions.** For example, PY012 flags outbound without G4, and PY014 flags auto-merge above your G2 risk policy.
- **Every firing is a trace span** that links the triggering event to the actions it took.
