// The Growth Line (W9, M3 "Sells"): a merged feature becomes a launch kit
// draft (changelog entry, docs note, launch post), and nothing outbound is
// ever sent without a human approving the G4 gate (PY012; the reaction
// `outbound.send → jidoka::gate(G4)` is locked in factory.yaml).
//
// Event flow, all in the ledger:
//   run.done            → feature.shipped → growth.drafted (launch kit, status "draft")
//                          → growth.followup per requester when the goal refs their issue ("#42")
//   feedback.received   → crm.linked (Twenty task; internal, not outbound) | crm.skipped | crm.failed
//   growth.publish(run, draftId, channel, body) → outbound.requested + gate.opened(G4)   [never sends]
//   gate.approved(G4)   → the transport fires once → outbound.sent
//   gate.rejected(G4)   → outbound.rejected                                            [never sends]
//   rate limit hit      → outbound.ratelimited, request refused (9.5: no spam, no gate flooding)
import type { Config } from "./config";
import { evalDraft } from "./eval";
import { redact } from "./guards";
import type { Ledger, LedgerEvent } from "./ledger";
import { shortId } from "./proc";

export interface ShippedFeature { run: string; goal: string; commit?: string }

export interface LaunchKit {
  changelog: string;
  docsNote: string;
  launchPost: string;
  followUps: string[];
}

export interface Outbound {
  id: string;
  run: string;
  gate?: string;
  channel: string;
  title: string;
  body: string;
  status: "requested" | "sent" | "rejected" | "failed";
  at: string;
}

export interface GrowthDeps {
  /** Build the launch kit for a shipped feature; defaults to a template from the run. */
  draft?: (f: ShippedFeature) => LaunchKit | Promise<LaunchKit>;
  /** The transport (Postiz, email, …). Only ever called after a G4 gate is approved.
   *  The default is a dry run: it records in the ledger and touches no network. */
  send?: (o: Outbound) => void | Promise<void>;
  /** CRM (Twenty): feedback becomes a task. Internal record, not outbound — no G4. */
  crm?: { task: (t: { title: string; body: string; dueAt?: string }) => Promise<unknown> };
  /** Fetch override for the eval model (tests). */
  fetchFn?: typeof fetch;
}

/**
 * Brand-voice check (9.5): deterministic, runs BEFORE the G4 queue. Returns the
 * list of violations — empty means the text may be queued for a human. The LLM
 * eval layer (promptfoo) scores drafts separately; this is the hard floor.
 */
export function checkBrandVoice(text: string, bv: { banned: string[]; maxChars: number; minChars: number }): string[] {
  const out: string[] = [];
  if (text.length < bv.minChars) out.push(`too short (${text.length} < ${bv.minChars} chars)`);
  if (text.length > bv.maxChars) out.push(`too long (${text.length} > ${bv.maxChars} chars)`);
  for (const b of bv.banned) {
    if (!b) continue;
    try {
      if (new RegExp(b, "i").test(text)) out.push(`banned pattern: ${b}`);
    } catch {
      if (text.toLowerCase().includes(b.toLowerCase())) out.push(`banned term: ${b}`);
    }
  }
  if ((text.match(/!/g) ?? []).length > 2) out.push("too many exclamation marks (spammy)");
  if (text.length > 20 && text === text.toUpperCase()) out.push("all caps (spammy)");
  return out;
}

/** Template launch kit when no agent drafts it: one merged feature → full draft. */
export function templateKit(f: ShippedFeature): LaunchKit {
  const ref = `${f.commit?.slice(0, 10) ?? "?"} · run ${f.run}`;
  return {
    changelog: `- ${f.goal} (${ref})`,
    docsNote: `Docs to update for "${f.goal}" (${ref}): README usage, any affected config keys, and a changelog entry.`,
    launchPost: `Draft launch post for "${f.goal}" (${ref}):\n\nWhat changed and why it matters to users. Ship note + one line on what's next. Approve at G4 before anything is posted.`,
    followUps: [],
  };
}

export class GrowthLine {
  private pending = new Set<Promise<unknown>>();
  private off: () => void;

  constructor(public ledger: Ledger, public cfg: Config, private deps: GrowthDeps = {}) {
    this.off = ledger.subscribe((e) => void this.onEvent(e));
  }

  close() { this.off(); }

  /** Resolves when every draft/send started so far has finished. */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private track<T>(p: Promise<T>): Promise<T> {
    const w = p.finally(() => this.pending.delete(w));
    this.pending.add(w);
    return w;
  }

  private async onEvent(e: LedgerEvent) {
    if (e.type === "run.done" && this.cfg.growth.enabled) {
      await this.track(this.shipped(e.run));
    } else if (e.type === "feedback.received" && this.cfg.growth.enabled) {
      await this.track(this.feedback(e));
    } else if (e.type === "gate.approved" && this.isG4(e.data.gate)) {
      await this.track(this.deliver(e.data.gate, e.data.by));
    } else if (e.type === "gate.rejected" && this.isG4(e.data.gate)) {
      this.ledger.append(e.run, "outbound.rejected", { gate: e.data.gate, reason: e.data.reason ?? "" });
    }
  }

  /** gate.approved/rejected don't carry the kind; the gate.opened event does. */
  private isG4(gateId: string): boolean {
    return this.ledger.eventsOfType(["gate.opened"]).some((e) => e.data.gate === gateId && e.data.kind === "G4");
  }

  /** feature.shipped → growth.drafted: one merged feature becomes a launch kit draft. */
  private async shipped(run: string): Promise<void> {
    const evs = this.ledger.events(run);
    const created = evs.find((x) => x.type === "task.created");
    if (!created) return;
    const goal: string = created.data.spec?.goal ?? "";
    const commit = evs.filter((x) => x.type === "step.done" && x.data.step === "merge").at(-1)?.data?.commit;
    const feature: ShippedFeature = { run, goal, commit };
    this.ledger.append(run, "feature.shipped", feature);
    const kit = await (this.deps.draft ? this.deps.draft(feature) : templateKit(feature));
    this.ledger.append(run, "growth.drafted", { run, kit, status: "draft" });
    await this.track(this.eval("draft", run, `${kit.changelog}\n${kit.launchPost}`));
    this.followUps(feature);
  }

  /** 9.5 eval layer: score a draft/outbound against the brand voice; recorded as growth.eval. */
  private async eval(target: string, run: string, text: string): Promise<void> {
    const r = await evalDraft(text, this.cfg, { fetchFn: this.deps.fetchFn });
    this.ledger.append(run, "growth.eval", { target, score: r.score, pass: r.pass, notes: r.notes });
  }

  /** feedback.received → a Twenty task (9.4). Internal CRM record: not outbound, no G4. */
  private async feedback(e: LedgerEvent): Promise<void> {
    const d = e.data;
    const task = {
      title: `Feedback from ${d.user ?? "a user"}: ${String(d.text ?? "").slice(0, 60)}`,
      body: `Source: ${d.source ?? "unknown"}${d.issue ? `\nIssue: ${d.issue}` : ""}${e.run !== "*" ? `\nRun: ${e.run}` : ""}\n\n${d.text ?? ""}`,
    };
    if (!this.deps.crm) {
      this.ledger.append(e.run, "crm.skipped", { reason: "growth.twenty.url is not set", feedback: d });
      return;
    }
    try {
      const res = await this.deps.crm.task(task);
      this.ledger.append(e.run, "crm.linked", { feedback: d, task: res ?? null });
    } catch (err: any) {
      this.ledger.append(e.run, "crm.failed", { error: redact(String(err?.message ?? err)) });
    }
  }

  /** Issue shipped → follow-up drafts to everyone who reported it (9.4). Drafts only: each goes through G4. */
  private followUps(f: ShippedFeature): void {
    const refs = [...String(f.goal).matchAll(/#(\d+)/g)].map((m) => `#${m[1]}`);
    if (!refs.length) return;
    const feedbacks = this.ledger.eventsOfType(["feedback.received"]).filter((x) => refs.includes(String(x.data.issue ?? "")));
    for (const x of feedbacks) {
      const to = String(x.data.user ?? x.data.email ?? "the requester");
      const body = `Hi ${to} — the issue you reported (${x.data.issue}) just shipped in ${f.commit?.slice(0, 10) ?? "the latest release"}: ${f.goal}. Details in the changelog. Thanks for asking.`;
      this.ledger.append(f.run, "growth.followup", { to, issue: x.data.issue, run: f.run });
      try {
        this.requestOutbound(f.run, "email", `Follow-up: ${x.data.issue} shipped`, body);
      } catch {
        /* rate limited: outbound.ratelimited is already in the ledger */
      }
    }
  }

  /**
   * Ask to publish something outward (social post, email, customer message).
   * This NEVER sends: it opens the G4 gate and returns its id. The send happens
   * only if a human approves the gate.
   */
  requestOutbound(run: string, channel: string, title: string, body: string): string {
    if (!this.cfg.growth.enabled) throw new Error("the Growth Line is off (growth.enabled: false)");
    const rl = this.checkRateLimit();
    if (rl) {
      this.ledger.append(run, "outbound.ratelimited", { channel, title: title.slice(0, 60), ...rl });
      throw new Error(`outbound rate limit reached: ${rl.lastHour}/${rl.perHour} requests this hour, ${rl.lastDay}/${rl.perDay} today. The G4 queue is full — a human reviews what is pending.`);
    }
    const offbrand = checkBrandVoice(body, this.cfg.growth.brandVoice);
    if (offbrand.length) {
      this.ledger.append(run, "outbound.offbrand", { channel, title: title.slice(0, 60), violations: offbrand });
      throw new Error(`off-brand outbound refused (never queued at G4): ${offbrand.join("; ")}`);
    }
    const id = shortId("o");
    void this.track(this.eval("outbound", run, body)); // scored for the human at G4
    this.ledger.append(run, "outbound.requested", { id, channel, title, body });
    const gate = shortId("g4");
    this.ledger.append(run, "gate.opened", {
      gate, kind: "G4",
      title: `Publish to ${channel}: ${title.slice(0, 60)}`,
      reasons: ["G4_external: outbound always needs a human (PY012, locked reaction)"],
    });
    this.ledger.append(run, "outbound.gated", { id, gate });
    return gate;
  }

  /** Convenience: request outbound for a launch-kit draft's post. */
  publishDraft(run: string, channel = "social"): string {
    const d = this.drafts().find((x) => x.run === run);
    if (!d) throw new Error(`no launch-kit draft for run ${run}`);
    return this.requestOutbound(run, channel, `${d.run}: launch post`, d.kit.launchPost);
  }

  /** Rolling-window counts of publish requests (requests, not sends — gates can't be flooded either). */
  private checkRateLimit(): { perHour: number; perDay: number; lastHour: number; lastDay: number } | null {
    const { perHour, perDay } = this.cfg.growth.rateLimits;
    const now = Date.now();
    const hourAgo = new Date(now - 3_600_000).toISOString();
    const dayAgo = new Date(now - 86_400_000).toISOString();
    const reqs = this.ledger.eventsOfType(["outbound.requested"]);
    const lastHour = reqs.filter((e) => e.ts >= hourAgo).length;
    const lastDay = reqs.filter((e) => e.ts >= dayAgo).length;
    return lastHour >= perHour || lastDay >= perDay ? { perHour, perDay, lastHour, lastDay } : null;
  }

  /** Fire the transport for an approved G4 gate — exactly once per gate. */
  private async deliver(gateId: string, by: string): Promise<void> {
    const gated = this.ledger.eventsOfType(["outbound.gated"]).find((e) => e.data.gate === gateId);
    if (!gated) return;
    const req = this.ledger.eventsOfType(["outbound.requested"]).find((e) => e.data.id === gated.data.id);
    if (!req) return;
    const already = this.ledger.eventsOfType(["outbound.sent", "outbound.rejected"]).find((e) => e.data.gate === gateId);
    if (already) return; // one shot per gate
    const o: Outbound = { id: req.data.id, run: req.run, gate: gateId, channel: req.data.channel, title: req.data.title, body: req.data.body, status: "sent", at: new Date().toISOString() };
    try {
      await this.deps.send?.(o); // default: undefined → dry run, recorded only
    } catch (e: any) {
      this.ledger.append(req.run, "outbound.failed", { gate: gateId, id: o.id, channel: o.channel, error: redact(String(e?.message ?? e)) });
      return;
    }
    this.ledger.append(req.run, "outbound.sent", { gate: gateId, id: o.id, channel: o.channel, title: o.title, by });
  }

  // ---------- projections ----------

  drafts(): Array<{ run: string; kit: LaunchKit; status: string; at: string }> {
    return this.ledger.eventsOfType(["growth.drafted"]).map((e) => ({ run: e.data.run ?? e.run, kit: e.data.kit, status: e.data.status ?? "draft", at: e.ts }));
  }

  outbound(): Outbound[] {
    const reqs = this.ledger.eventsOfType(["outbound.requested"]);
    const gated = new Map(this.ledger.eventsOfType(["outbound.gated"]).map((e) => [e.data.id, e.data.gate]));
    const done = new Map(this.ledger.eventsOfType(["outbound.sent", "outbound.rejected", "outbound.failed"]).map((e) => [e.data.gate, e.type === "outbound.sent" ? "sent" : e.type === "outbound.rejected" ? "rejected" : "failed"]));
    return reqs.map((e) => {
      const gate = gated.get(e.data.id);
      return { id: e.data.id, run: e.run, gate, channel: e.data.channel, title: e.data.title, body: e.data.body, status: (gate && done.get(gate)) || "requested", at: e.ts };
    });
  }
}
