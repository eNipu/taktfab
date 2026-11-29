// The Kaizen night shift (BLUEPRINT ⑨): a periodic consolidation of Cortex.
// It dedupes memories, decays ones never recalled, resolves contradictions
// (newer, better-evidenced facts win) and promotes recurring patterns into
// skills. Skills are written by a model, so they arrive as memory PRs for a
// person (PY021), never straight into org scope. With a local model it writes
// the skill text; without one it uses a plain template, so nothing waits on it.
import type { Commentator, LocalModel } from "./commentator";
import type { Ledger } from "./ledger";
import { type Cortex, type Memory, TRUST_WEIGHT, type Written, similar } from "./memory";

export interface KaizenDrop { id: string; keep: string; reason: string; kind: "duplicate" | "contradiction" | "decayed" }
export interface KaizenSkill { tag: string; from: string[]; text: string }

export interface KaizenPlan {
  total: number;
  recalled: number;
  drops: KaizenDrop[];
  skills: KaizenSkill[];
}

const samePlace = (a: Memory, b: Memory) => a.scope === b.scope && a.role === b.role && a.project === b.project;
const better = (a: Memory, b: Memory) => (TRUST_WEIGHT[a.trust] - TRUST_WEIGHT[b.trust]) || (a.created.localeCompare(b.created));

/** Work out what the night shift would do. Pure: it changes nothing. */
export function planKaizen(cortex: Cortex, ledger: Ledger, opts: { unusedDays?: number; now?: Date } = {}): KaizenPlan {
  const now = opts.now ?? new Date();
  const unusedDays = opts.unusedDays ?? 30;
  const all = cortex.all();
  const recalledIds = new Set<string>();
  for (const e of ledger.eventsOfType(["memory.recalled"])) for (const id of e.data.ids ?? []) recalledIds.add(String(id));

  const drops: KaizenDrop[] = [];
  const dropped = new Set<string>();
  // duplicates and contradictions, within the same scope/role/project only
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i]!, b = all[j]!;
      if (!samePlace(a, b) || dropped.has(a.id) || dropped.has(b.id)) continue;
      const sim = similar(a.text, b.text);
      if (sim >= 0.85) {
        const [keep, drop] = better(a, b) > 0 ? [a, b] : [b, a];
        drops.push({ id: drop.id, keep: keep.id, kind: "duplicate", reason: `duplicate of ${keep.id} (similarity ${sim.toFixed(2)})` });
        dropped.add(drop.id);
      } else if (sim >= 0.6 && better(a, b) !== 0) {
        const [keep, drop] = better(a, b) > 0 ? [a, b] : [b, a];
        if (drop.trust === "model") { // a model memory contradicted by better evidence loses
          drops.push({ id: drop.id, keep: keep.id, kind: "contradiction", reason: `contradicted by ${keep.id} (${keep.trust}, similarity ${sim.toFixed(2)})` });
          dropped.add(drop.id);
        }
      }
    }
  }
  // decay: model-written, never recalled, older than the window
  const horizon = new Date(now.getTime() - unusedDays * 86_400_000).toISOString();
  for (const m of all) {
    if (dropped.has(m.id) || m.trust !== "model" || recalledIds.has(m.id) || m.created > horizon) continue;
    drops.push({ id: m.id, keep: "", kind: "decayed", reason: `never recalled in ${unusedDays} days` });
    dropped.add(m.id);
  }
  // recurring patterns: one tag shared by at least three live memories becomes a skill
  const byTag = new Map<string, Memory[]>();
  for (const m of all) {
    if (dropped.has(m.id)) continue;
    for (const t of m.tags) {
      const list = byTag.get(t) ?? [];
      list.push(m);
      byTag.set(t, list);
    }
  }
  const skills: KaizenSkill[] = [];
  for (const [tag, ms] of byTag) {
    if (ms.length < 3 || skills.some((s) => s.tag === tag)) continue;
    skills.push({ tag, from: ms.map((m) => m.id).sort(), text: templateSkill(tag, ms) });
  }
  return { total: all.length, recalled: recalledIds.size, drops, skills };
}

function templateSkill(tag: string, ms: Memory[]): string {
  const lines = ms.map((m) => `- ${m.text.replace(/\s+/g, " ").slice(0, 140)}`).join("\n");
  return `Skill "${tag}" (distilled from ${ms.length} memories: ${ms.map((m) => m.id).join(", ")}):\n${lines}`;
}

/** Let the local model write the skill text; fall back to the template. */
export async function skillText(model: LocalModel | undefined, tag: string, ms: Memory[]): Promise<string> {
  if (!model) return templateSkill(tag, ms);
  try {
    const facts = ms.map((m) => `- [${m.id}] (${m.trust}) ${m.text.replace(/\s+/g, " ").slice(0, 200)}`).join("\n");
    const out = await model.complete(
      "You consolidate a software factory's memory. Write one short skill (a paragraph, imperative voice) that generalises the memories below. Reply with JSON: {\"skill\": \"...\"}.",
      `Tag: ${tag}\n\n${facts}`, { json: true, maxTokens: 300 },
    );
    const j = JSON.parse(out);
    if (typeof j.skill === "string" && j.skill.trim()) return j.skill.trim();
  } catch { /* the template is the fallback */ }
  return templateSkill(tag, ms);
}

export interface KaizenApplied { forgotten: string[]; skills: Written[] }

/** Apply a plan: forget the drops, write the skills as memory PRs. Returns what changed. */
export async function applyKaizen(cortex: Cortex, ledger: Ledger, plan: KaizenPlan, model?: LocalModel): Promise<KaizenApplied> {
  ledger.append("*", "kaizen.started", { drops: plan.drops.length, skills: plan.skills.length, memories: plan.total });
  const forgotten: string[] = [];
  for (const d of plan.drops) {
    await cortex.forget(d.id, `kaizen: ${d.reason}`);
    forgotten.push(d.id);
  }
  const skills: Written[] = [];
  for (const s of plan.skills) {
    const text = await skillText(model, s.tag, cortex.all().filter((m) => s.from.includes(m.id)));
    skills.push(await cortex.remember({
      scope: "org", trust: "model", tags: ["skill", s.tag],
      text: `${text}\n\nDistilled by the Kaizen night shift from: ${s.from.join(", ")}.`,
      provenance: { by: "kaizen", evidence: s.from },
    }));
  }
  ledger.append("*", "kaizen.applied", { forgotten: forgotten.length, skills: skills.map((s) => ({ id: s.id, pending: s.pending })) });
  return { forgotten, skills };
}

/** The whole night shift: plan, then apply. */
export async function kaizenNight(cortex: Cortex, ledger: Ledger, commentator?: Commentator, opts: { apply?: boolean; unusedDays?: number } = {}) {
  const plan = planKaizen(cortex, ledger, opts);
  ledger.append("*", "kaizen.planned", { drops: plan.drops.map((d) => ({ ...d })), skills: plan.skills.map((s) => ({ tag: s.tag, from: s.from })) });
  if (!opts.apply) return { plan, applied: null };
  const applied = await applyKaizen(cortex, ledger, plan, commentator?.model);
  return { plan, applied };
}
