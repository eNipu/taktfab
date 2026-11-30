import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { kaizenNight, planKaizen } from "../src/kaizen";
import { Ledger } from "../src/ledger";
import { Cortex, type Memory, memoryPath, renderMemory } from "../src/memory";
import { gitOk } from "../src/proc";
import { tmp } from "./helpers";

const cortex = () => new Cortex({ enabled: true, dir: join(tmp("tf-mem-"), "memory"), budgetTokens: 1200, untrustedWrites: "review" });
const mem = (text: string, over: Partial<Memory> = {}) =>
  ({ id: "m-x", scope: "project" as const, project: "demo-1234", trust: "model" as const, text, tags: [], created: new Date().toISOString(), provenance: { by: "test", evidence: [] }, ...over });

/** Write a memory file straight to the repo (remember() itself dedupes, which would swallow the fixtures). */
async function seed(c: Cortex, m: Memory) {
  await c.init();
  const p = join(c.cfg.dir, memoryPath(m));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, renderMemory(m));
  await gitOk(["add", "--", memoryPath(m)], c.cfg.dir);
  await gitOk(["commit", "-q", "-m", `memory: ${m.id}`], c.cfg.dir);
}

describe("kaizen night shift", () => {
  test("dedupes, decays never-recalled model memories, and contradicts them with better evidence", async () => {
    const c = cortex();
    const ledger = new Ledger(":memory:");
    await seed(c, mem("Always run bun test before pushing a change to main.", { id: "m-a", trust: "model", created: "2026-01-01T00:00:00.000Z" }));
    await seed(c, mem("Always run bun test before pushing any change to main.", { id: "m-b", trust: "human", created: "2026-02-01T00:00:00.000Z" })); // duplicate of m-a
    await seed(c, mem("Never run bun test before pushing to main.", { id: "m-c", trust: "model", created: "2026-01-05T00:00:00.000Z" })); // contradicts the human one
    await seed(c, mem("The deploy token rotates weekly.", { id: "m-old", trust: "model", created: "2026-01-01T00:00:00.000Z" })); // never recalled, old
    await seed(c, mem("Use british spelling in docs.", { id: "m-live", trust: "model", created: new Date().toISOString() }));
    ledger.append("r-1", "memory.recalled", { role: "builder", ids: ["m-live"], tokens: 10 });

    const plan = planKaizen(c, ledger, { unusedDays: 30, now: new Date("2026-03-01T00:00:00.000Z") });
    const byId = new Map(plan.drops.map((d) => [d.id, d]));
    expect(byId.get("m-a")?.kind).toBe("duplicate"); // model loses to the human duplicate
    expect(byId.get("m-a")?.keep).toBe("m-b");
    expect(byId.get("m-c")?.kind).toBe("contradiction");
    expect(byId.get("m-c")?.keep).toBe("m-b");
    expect(byId.get("m-old")?.kind).toBe("decayed");
    expect(byId.has("m-live")).toBe(false); // recalled recently: kept
    expect(byId.has("m-b")).toBe(false); // human trust: kept
  });

  test("three memories sharing a tag become a skill, applied as a memory PR (review)", async () => {
    const c = cortex();
    const ledger = new Ledger(":memory:");
    for (const [id, text] of [["m-1", "Flaky test: payments retry. Quarantine it first."], ["m-2", "Flaky test: webhook handler. Quarantine it first."], ["m-3", "Flaky test: import job. Quarantine it first."]] as const) {
      await seed(c, mem(text, { id, trust: "evidence", tags: ["flaky-tests"] }));
    }
    const plan = planKaizen(c, ledger);
    expect(plan.skills.length).toBe(1);
    expect(plan.skills[0]!.tag).toBe("flaky-tests");
    expect(plan.skills[0]!.from).toEqual(["m-1", "m-2", "m-3"]);

    const { applied } = await kaizenNight(c, ledger, undefined, { apply: true });
    expect(applied!.skills.length).toBe(1);
    expect(applied!.skills[0]!.pending).toBe(true); // model-written org memory needs a person (PY021)
    const pending = await c.pending();
    expect(pending.length).toBe(1);
    expect(pending[0]!.memory.text).toContain("flaky-tests");
    expect(ledger.eventsOfType(["kaizen.applied"]).length).toBe(1);
  });

  test("without --apply nothing changes", async () => {
    const c = cortex();
    const ledger = new Ledger(":memory:");
    await seed(c, mem("Alpha beta gamma delta epsilon.", { id: "m-x", trust: "model", created: "2026-01-01T00:00:00.000Z" }));
    await seed(c, mem("Alpha beta gamma delta epsilon zeta.", { id: "m-y", trust: "model", created: "2026-01-01T00:00:00.000Z" }));
    const before = c.all().length;
    const { plan, applied } = await kaizenNight(c, ledger, undefined, { apply: false, unusedDays: 30 });
    expect(applied).toBe(null);
    expect(plan.drops.length).toBeGreaterThan(0);
    expect(c.all().length).toBe(before);
    expect(ledger.eventsOfType(["kaizen.planned"]).length).toBe(1);
    expect(ledger.eventsOfType(["kaizen.applied"]).length).toBe(0);
  });
});
