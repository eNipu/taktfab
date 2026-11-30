import { describe, expect, test } from "bun:test";
import { Foreman } from "../src/foreman";
import { checkBrandVoice, GrowthLine } from "../src/growth";
import { Ledger } from "../src/ledger";
import { testConfig } from "./helpers";

const BV = { banned: ["guaranteed", "!!!", "crypto"], maxChars: 100, minChars: 10 };

function setup(overrides: any = {}) {
  const cfg = testConfig({
    gates: { G2_merge: { when: "risk < 30" }, G4_external: { approve: "human", always: true } },
    growth: { enabled: true, brand_voice: BV },
    ...overrides,
  });
  const ledger = new Ledger(":memory:");
  return { cfg, ledger, foreman: new Foreman(ledger, cfg) };
}

describe("9.5: brand-voice floor (deterministic, before the G4 queue)", () => {
  test("checkBrandVoice: banned terms/regex, length bounds, spam signals", () => {
    expect(checkBrandVoice("Ship your product with guaranteed results!!!", BV)).toEqual(["banned pattern: guaranteed", "banned pattern: !!!", "too many exclamation marks (spammy)"]);
    expect(checkBrandVoice("Invest in crypto now", BV)).toEqual(["banned pattern: crypto"]);
    expect(checkBrandVoice("short", BV)).toEqual(["too short (5 < 10 chars)"]);
    expect(checkBrandVoice("x".repeat(101), BV)).toEqual(["too long (101 > 100 chars)"]);
    expect(checkBrandVoice("BUY NOW THIS IS AMAZING DEAL", BV)).toEqual(["all caps (spammy)"]);
    expect(checkBrandVoice("Wow!! amazing!! incredible!!", BV)).toEqual(["too many exclamation marks (spammy)"]);
    expect(checkBrandVoice("Dark mode is now available in settings.", BV)).toEqual([]);
    // banned entries are case-insensitive regexes (invalid regex falls back to substring):
    expect(checkBrandVoice("we guarantee uptime", { banned: ["guarantee"], maxChars: 100, minChars: 1 })).toEqual(["banned pattern: guarantee"]);
    expect(checkBrandVoice("we GUARANTEE uptime", { banned: ["guarantee"], maxChars: 100, minChars: 1 })).toEqual(["banned pattern: guarantee"]); // case-insensitive
  });

  test("off-brand outbound is refused and never queued at G4", async () => {
    const { cfg, ledger, foreman } = setup();
    const growth = new GrowthLine(ledger, cfg, { send: () => {} });
    ledger.append("r_b", "task.created", { spec: { goal: "g", repo: ".", testCmd: "t", testDir: "test" }, base: "main", budgetUsd: 3 });
    expect(() => growth.requestOutbound("r_b", "social", "spam", "Buy crypto now with guaranteed gains!!!")).toThrow(/off-brand/);
    const ob = ledger.eventsOfType(["outbound.offbrand"]);
    expect(ob.length).toBe(1);
    expect(ob[0]!.data.violations.length).toBeGreaterThanOrEqual(2);
    expect(ledger.eventsOfType(["outbound.requested"]).length).toBe(0); // nothing queued
    expect(foreman.openGates().length).toBe(0); // no G4 gate opened
    // clean text passes the floor and queues normally
    const gate = growth.requestOutbound("r_b", "social", "launch", "Dark mode shipped — see the changelog for details.");
    expect(foreman.openGates().map((g) => g.id)).toContain(gate);
    growth.close();
  });

  test("follow-ups are checked too: an off-brand auto-draft is refused, recorded, not gated", async () => {
    const { cfg, ledger, foreman } = setup();
    const growth = new GrowthLine(ledger, cfg, { send: () => {} });
    ledger.append("*", "feedback.received", { user: "ada@x", text: "me too", issue: "#5" });
    await growth.settled();
    ledger.append("r_f", "task.created", { spec: { goal: "Fix #5", repo: ".", testCmd: "t", testDir: "test" }, base: "main", budgetUsd: 3 });
    ledger.append("r_f", "step.done", { step: "merge", commit: "abc", branch: "b" });
    ledger.append("r_f", "run.done", {});
    await growth.settled();
    // the follow-up template is clean → queued; now simulate a dirty one directly
    expect(() => growth.requestOutbound("r_f", "email", "Follow-up: #5 shipped", "Guaranteed results!!!")).toThrow(/off-brand/);
    expect(ledger.eventsOfType(["outbound.offbrand"]).length).toBe(1);
    expect(ledger.eventsOfType(["growth.followup"]).length).toBe(1); // the follow-up itself was drafted
    const g4 = foreman.openGates().filter((g) => g.kind === "G4");
    expect(g4.length).toBe(1); // only the clean auto follow-up got a gate
    growth.close();
  });

  test("no brand_voice configured → only the built-in spam signals apply", async () => {
    const { cfg, ledger } = setup({ growth: { enabled: true } });
    expect(cfg.growth.brandVoice).toEqual({ banned: [], maxChars: 4000, minChars: 10 });
    const growth = new GrowthLine(ledger, cfg, { send: () => {} });
    ledger.append("r_b2", "task.created", { spec: { goal: "g", repo: ".", testCmd: "t", testDir: "test" }, base: "main", budgetUsd: 3 });
    expect(() => growth.requestOutbound("r_b2", "email", "x", "GUARANTEED!!!")).toThrow(/off-brand/); // spam signals still fire
    growth.close();
  });
});
