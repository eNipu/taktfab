import { describe, expect, test } from "bun:test";
import { Foreman } from "../src/foreman";
import { GrowthLine, templateKit, type Outbound } from "../src/growth";
import { Ledger } from "../src/ledger";
import { testConfig } from "./helpers";

function setup(overrides: any = {}) {
  const cfg = testConfig({ gates: { G2_merge: { when: "risk < 30" }, G4_external: { approve: "human", always: true } }, ...overrides });
  const ledger = new Ledger(":memory:");
  const foreman = new Foreman(ledger, cfg);
  return { cfg, ledger, foreman };
}

/** A run id with a task.created + a merge step.done, as a finished run would leave. */
function fakeShippedRun(ledger: Ledger, run = "r_abc123"): string {
  ledger.append(run, "task.created", { spec: { goal: "add dark mode", repo: ".", testCmd: "bun test", testDir: "test" }, base: "main", budgetUsd: 3 });
  ledger.append(run, "step.done", { step: "merge", commit: "deadbeefcafe1234", branch: `taktfab/${run}` });
  return run;
}

describe("Growth Line (M3): launch kits", () => {
  test("run.done → feature.shipped → growth.drafted with a full launch kit", async () => {
    const { cfg, ledger } = setup();
    const growth = new GrowthLine(ledger, cfg);
    const run = fakeShippedRun(ledger);
    ledger.append(run, "run.done", { costUsd: 0.4 });
    await growth.settled();

    const shipped = ledger.eventsOfType(["feature.shipped"]);
    expect(shipped.length).toBe(1);
    expect(shipped[0]!.data).toMatchObject({ run, goal: "add dark mode", commit: "deadbeefcafe1234" });

    const drafts = growth.drafts();
    expect(drafts.length).toBe(1);
    expect(drafts[0]!.run).toBe(run);
    expect(drafts[0]!.status).toBe("draft");
    expect(drafts[0]!.kit.changelog).toContain("add dark mode");
    expect(drafts[0]!.kit.changelog).toContain("deadbeef");
    expect(drafts[0]!.kit.launchPost.length).toBeGreaterThan(20);
    expect(drafts[0]!.kit.docsNote).toContain("add dark mode");
    growth.close();
  });

  test("an agent can draft the kit instead of the template", async () => {
    const { cfg, ledger } = setup();
    const growth = new GrowthLine(ledger, cfg, { draft: (f) => ({ changelog: `CL ${f.goal}`, docsNote: "d", launchPost: `POST ${f.commit}`, followUps: ["u1"] }) });
    const run = fakeShippedRun(ledger, "r_llm1");
    ledger.append(run, "run.done", {});
    await growth.settled();
    expect(growth.drafts()[0]!.kit).toEqual({ changelog: "CL add dark mode", docsNote: "d", launchPost: "POST deadbeefcafe1234", followUps: ["u1"] });
    growth.close();
  });

  test("nothing is drafted while the Growth Line is off", async () => {
    const cfg = testConfig(); // no growth section, no G4_external
    const ledger = new Ledger(":memory:");
    const growth = new GrowthLine(ledger, cfg);
    const run = fakeShippedRun(ledger, "r_off1");
    ledger.append(run, "run.done", {});
    await growth.settled();
    expect(ledger.eventsOfType(["feature.shipped", "growth.drafted"]).length).toBe(0);
    growth.close();
  });

  test("templateKit covers changelog, docs and post from goal + commit", () => {
    const kit = templateKit({ run: "r_x", goal: "g", commit: "0123456789abcdef" });
    expect(kit.changelog).toContain("g");
    expect(kit.docsNote).toContain("g");
    expect(kit.launchPost).toContain("0123456789");
    expect(Array.isArray(kit.followUps)).toBe(true);
  });
});

describe("G4: nothing publishes without a human", () => {
  test("requestOutbound opens a G4 gate and sends nothing", async () => {
    const { cfg, ledger, foreman } = setup();
    const sent: Outbound[] = [];
    const growth = new GrowthLine(ledger, cfg, { send: (o) => { sent.push(o); } });
    const run = fakeShippedRun(ledger);
    ledger.append(run, "run.done", {});
    await growth.settled();

    const gate = growth.publishDraft(run, "social");
    await growth.settled();
    const g = foreman.openGates().find((x) => x.id === gate)!;
    expect(g.kind).toBe("G4");
    expect(g.status).toBe("open");
    expect(sent.length).toBe(0); // nothing sent
    expect(ledger.eventsOfType(["outbound.sent"]).length).toBe(0);
    expect(growth.outbound().find((o) => o.gate === gate)?.status).toBe("requested");
    growth.close();
  });

  test("approving G4 sends exactly once; the run stays done", async () => {
    const { cfg, ledger, foreman } = setup();
    const sent: Outbound[] = [];
    const growth = new GrowthLine(ledger, cfg, { send: (o) => { sent.push(o); } });
    const run = fakeShippedRun(ledger);
    ledger.append(run, "run.done", {});
    await growth.settled();
    const gate = growth.publishDraft(run, "social");

    const s = await foreman.approve(gate, "cli");
    await growth.settled();
    expect(s.status).toBe("done"); // G4 approval does not fail or re-run the run
    expect(sent.length).toBe(1);
    expect(sent[0]!.channel).toBe("social");
    expect(sent[0]!.body).toContain("add dark mode");
    expect(ledger.eventsOfType(["outbound.sent"]).length).toBe(1);
    expect(ledger.eventsOfType(["outbound.sent"])[0]!.data.by).toBe("cli");
    expect(growth.outbound().find((o) => o.gate === gate)?.status).toBe("sent");
    growth.close();
  });

  test("rejecting G4 never sends and does not fail the run", async () => {
    const { cfg, ledger, foreman } = setup();
    const sent: Outbound[] = [];
    const growth = new GrowthLine(ledger, cfg, { send: (o) => { sent.push(o); } });
    const run = fakeShippedRun(ledger);
    ledger.append(run, "run.done", {});
    await growth.settled();
    const gate = growth.publishDraft(run, "email");

    const s = foreman.reject(gate, "cli", "off-brand");
    await growth.settled();
    expect(sent.length).toBe(0);
    expect(s.status).toBe("done");
    expect(ledger.eventsOfType(["run.failed"]).length).toBe(0);
    expect(ledger.eventsOfType(["outbound.rejected"]).length).toBe(1);
    expect(ledger.eventsOfType(["outbound.rejected"])[0]!.data.reason).toBe("off-brand");
    expect(growth.outbound().find((o) => o.gate === gate)?.status).toBe("rejected");
    growth.close();
  });

  test("a G4 gate cannot be approved twice into two sends", async () => {
    const { cfg, ledger, foreman } = setup();
    const sent: Outbound[] = [];
    const growth = new GrowthLine(ledger, cfg, { send: (o) => { sent.push(o); } });
    const run = fakeShippedRun(ledger);
    ledger.append(run, "run.done", {});
    await growth.settled();
    const gate = growth.publishDraft(run);
    await foreman.approve(gate, "cli");
    await growth.settled();
    await expect(foreman.approve(gate, "cli")).rejects.toThrow(/already approved/);
    await growth.settled();
    expect(sent.length).toBe(1);
    growth.close();
  });

  test("requestOutbound refuses while the Growth Line is off", () => {
    const cfg = testConfig();
    const ledger = new Ledger(":memory:");
    const growth = new GrowthLine(ledger, cfg);
    expect(() => growth.requestOutbound("r_x", "social", "t", "b")).toThrow(/off/);
    growth.close();
  });
});
