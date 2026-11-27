# Work items, requirements, ADRs, and the board

**Are these important?** Yes, though for a different reason than in a human team. In Taktfab, requirements and ADRs are not paperwork. They are **structured context for agents**, and **the backbone of traceability**.

1. **Context.** The Kitting engine pulls the requirement, its acceptance criteria, and the relevant ADRs into every kit. That replaces long chat histories with short, authoritative, versioned text.
2. **Sealed tests come from acceptance criteria.** Each criterion becomes one or more sealed tests, so "done" is defined before the build starts.
3. **Traceability.** Every line of code can be traced back: deploy → PR → run → sealed test → acceptance criterion → requirement → epic → goal. Solo builders get confidence from this; enterprises need it for compliance (it is a traceability matrix).
4. **Visibility.** The board answers "what is the factory working on, and why?" at a glance.

**What we don't build: another Jira.** The board is a *view* over the event ledger. Two-way sync adapters (GitHub Issues, Linear, Jira) keep teams in the tools they already use.

---

## 1. Hierarchy

```
Goal            "Get paid faster"                          owned by: human
 └─ Epic        "Billing v2"                               owned by: human (architect may propose)
     └─ Story   BIL-142 "Invoice PDF export"               drafted by: architect · approved at G1
         ├─ HLR  high-level requirement (the user-visible promise)
         ├─ REQ  derived requirements, each with acceptance criteria → sealed tests
         ├─ ADR  decisions it depends on or creates
         └─ Task one per DAG node from Heijunka (renderer, endpoint, tests, docs)
             └─ Run  one or more attempts (harness + model + bay + trace)
```

- **Humans own goals and epics.** Agents never invent goals.
- **The architect drafts stories, requirements, and ADRs.** You approve them at G1.
- **Tasks are created by Heijunka** when it splits a story into a DAG. Runs are created by the Foreman.
- **Bugs and CVEs** are stories that come in from Patch Pilot, Ops incidents, or customer feedback (Growth/Support Lines), with their evidence attached.

## 2. Formats (files in git, like memory)

- `work/requirements/BIL-142.md`: front-matter (`id`, `epic`, `hlr`, `status`, `owner`) + criteria as a checklist with stable IDs (`REQ-142.3`).
- `docs/adr/ADR-018-render-pdfs-server-side.md`: the standard ADR shape (context, decision, consequences, status), with `supersedes` / `superseded_by` links.
- IDs are stable, so sealed tests reference them (`// covers: REQ-142.3`). Poka-yoke rule `PY011` flags an acceptance criterion with no covering sealed test.

## 3. The board

- **Columns = pipeline stages**: Backlog · Design · Ready (tests sealed) · Build · Verify · Gate · Shipped.
- **Cards move themselves** as stages complete. Humans drag cards only to reprioritise or to block.
- **Card:** type (Epic/Story/Task/Bug/CVE), ID, title, epic, assigned agent + harness, live status, cost so far, and the gate it waits on.
- **Filters:** epic, Line, agent, risk, "waiting on me".

## 4. Item view

One page per story or epic:
- a breadcrumb up the hierarchy
- the HLR, requirements, and criteria, each with its sealed-test status
- the ADRs it relies on
- tasks with live runs
- a **thread** from requirement to production showing exactly where the work is now

## 5. Metrics

| Metric | Target |
|---|---|
| Acceptance criteria covered by sealed tests | 100% |
| Merged code traceable to a requirement | ≥ 95% |
| Stories reopened after ship (requirement was wrong or incomplete) | ↓ over time |
| ADRs superseded within 30 days (decision churn) | low, and visible |
