import { describe, expect, test } from "bun:test";
import { Foreman } from "../src/foreman";
import { GrowthLine, type Outbound } from "../src/growth";
import { Ledger } from "../src/ledger";
import { testConfig } from "./helpers";

interface Captured { method: string; path: string; headers: Record<string, string>; body: string }

function mockCrm(status = 200, payload: unknown = { data: { createTask: { id: "task-1" } } }) {
  const reqs: Captured[] = [];
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      reqs.push({ method: req.method, path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), body: await req.text() });
      return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
    },
  });
  return { reqs, url: `http://127.0.0.1:${srv.port}/rest`, stop: () => srv.stop(true) };
}

function setup(overrides: any = {}) {
  const cfg = testConfig({
    gates: { G2_merge: { when: "risk < 30" }, G4_external: { approve: "human", always: true } },
    growth: { enabled: true },
    ...overrides,
  });
  const ledger = new Ledger(":memory:");
  return { cfg, ledger, foreman: new Foreman(ledger, cfg) };
}

function shippedRun(ledger: Ledger, run: string, goal: string) {
  ledger.append(run, "task.created", { spec: { goal, repo: ".", testCmd: "bun test", testDir: "test" }, base: "main", budgetUsd: 3 });
  ledger.append(run, "step.done", { step: "merge", commit: "deadbeefcafe1234", branch: `taktfab/${run}` });
  ledger.append(run, "run.done", { costUsd: 0.4 });
}

describe("9.4: the customer → code → customer loop (Twenty CRM)", () => {
  test("feedback.received → CRM task with the issue linked; nothing outbound happens", async () => {
    const crm = mockCrm();
    try {
      const { cfg, ledger } = setup({ growth: { enabled: true, twenty: { url: crm.url, api_key: "tw-secret" } } });
      expect(cfg.growth.twentyUrl).toBe(crm.url);
      expect(cfg.growth.twentyApiKey).toBe("tw-secret");
      const sent: Outbound[] = [];
      const growth = new GrowthLine(ledger, cfg, {
        send: (o) => { sent.push(o); },
        crm: { task: async (t) => {
          const res = await fetch(`${crm.url}/tasks`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tw-secret" }, body: JSON.stringify({ title: t.title, body: t.body, status: "TODO" }) });
          return res.json();
        } },
      });
      ledger.append("*", "feedback.received", { source: "chatwoot", user: "ada@example.com", text: "the export button is broken", issue: "#42" });
      await growth.settled();
      expect(crm.reqs.length).toBe(1);
      expect(crm.reqs[0]!.path).toBe("/rest/tasks");
      expect(crm.reqs[0]!.headers["authorization"]).toBe("Bearer tw-secret");
      const body = JSON.parse(crm.reqs[0]!.body);
      expect(body.title).toContain("ada@example.com");
      expect(body.body).toContain("#42");
      expect(body.body).toContain("export button");
      expect(ledger.eventsOfType(["crm.linked"]).length).toBe(1);
      expect(sent.length).toBe(0); // a CRM task is internal, never outbound
      growth.close();
    } finally { crm.stop(); }
  });

  test("issue shipped → follow-up draft to the requester, gated at G4; approved → sent once", async () => {
    const crm = mockCrm();
    try {
      const { cfg, ledger, foreman } = setup({ growth: { enabled: true, twenty: { url: crm.url } } });
      const sent: Outbound[] = [];
      const growth = new GrowthLine(ledger, cfg, { send: (o) => { sent.push(o); } });
      ledger.append("*", "feedback.received", { source: "github", user: "ada@example.com", text: "crash on export", issue: "#42" });
      await growth.settled();
      expect(ledger.eventsOfType(["crm.skipped"]).length).toBe(1); // no crm dep → skipped, not failed

      shippedRun(ledger, "r_fix42", "Fix the export crash #42");
      await growth.settled();
      const fus = ledger.eventsOfType(["growth.followup"]);
      expect(fus.length).toBe(1);
      expect(fus[0]!.data).toMatchObject({ to: "ada@example.com", issue: "#42", run: "r_fix42" });
      const gate = foreman.openGates().find((g) => g.kind === "G4")!;
      expect(gate.title).toContain("#42");
      expect(sent.length).toBe(0); // draft only
      await foreman.approve(gate.id, "cli");
      await growth.settled();
      expect(sent.length).toBe(1);
      expect(sent[0]!.channel).toBe("email");
      expect(sent[0]!.body).toContain("#42");
      expect(sent[0]!.body).toContain("deadbeef");
      growth.close();
    } finally { crm.stop(); }
  });

  test("feedback for an unrelated issue does not trigger a follow-up", async () => {
    const { cfg, ledger } = setup();
    const growth = new GrowthLine(ledger, cfg, { send: () => {} });
    ledger.append("*", "feedback.received", { user: "bob", text: "x", issue: "#99" });
    await growth.settled();
    shippedRun(ledger, "r_other", "Tidy the README");
    await growth.settled();
    expect(ledger.eventsOfType(["growth.followup"]).length).toBe(0);
    growth.close();
  });

  test("a CRM outage records crm.failed and never breaks the ledger chain", async () => {
    const crm = mockCrm(500, { error: "boom" });
    try {
      const { cfg, ledger } = setup();
      const growth = new GrowthLine(ledger, cfg, { send: () => {}, crm: { task: async () => { const r = await fetch(`${crm.url}/tasks`, { method: "POST" }); if (!r.ok) throw new Error(`twenty ${r.status}`); } } });
      ledger.append("*", "feedback.received", { user: "ada", text: "x", issue: "#1" });
      await growth.settled();
      expect(ledger.eventsOfType(["crm.failed"]).length).toBe(1);
      expect(ledger.verify().ok).toBe(true);
      growth.close();
    } finally { crm.stop(); }
  });
});

describe("9.5: outbound rate limits", () => {
  test("over per_hour, requests are refused and recorded; nothing is queued at G4", async () => {
    const { cfg, ledger, foreman } = setup({ growth: { enabled: true, rate_limits: { per_hour: 2, per_day: 100 } } });
    expect(cfg.growth.rateLimits).toEqual({ perHour: 2, perDay: 100 });
    const growth = new GrowthLine(ledger, cfg, { send: () => {} });
    shippedRun(ledger, "r_rl", "Ship it");
    await growth.settled();
    const g1 = growth.requestOutbound("r_rl", "social", "one", "first post body");
    const g2 = growth.requestOutbound("r_rl", "social", "two", "second post body");
    expect(() => growth.requestOutbound("r_rl", "social", "three", "third post body")).toThrow(/rate limit/);
    const rl = ledger.eventsOfType(["outbound.ratelimited"]);
    expect(rl.length).toBe(1);
    expect(rl[0]!.data).toMatchObject({ perHour: 2, lastHour: 2 });
    expect(foreman.openGates().filter((g) => g.kind === "G4").map((g) => g.id).sort()).toEqual([g1, g2].sort());
    growth.close();
  });

  test("the limit counts requests, not sends — unapproved drafts still count", async () => {
    const { cfg, ledger, foreman } = setup({ growth: { enabled: true, rate_limits: { per_hour: 100, per_day: 2 } } });
    const growth = new GrowthLine(ledger, cfg, { send: () => {} });
    shippedRun(ledger, "r_rl2", "Ship it");
    await growth.settled();
    growth.requestOutbound("r_rl2", "email", "a", "email body a");
    growth.requestOutbound("r_rl2", "email", "b", "email body b");
    expect(() => growth.requestOutbound("r_rl2", "email", "c", "email body c")).toThrow(/rate limit/);
    expect(foreman.openGates().filter((g) => g.kind === "G4").length).toBe(2); // none approved, still counts
    growth.close();
  });

  test("follow-ups share the same budget: flooding requesters is capped", async () => {
    const { cfg, ledger } = setup({ growth: { enabled: true, rate_limits: { per_hour: 2, per_day: 100 } } });
    const growth = new GrowthLine(ledger, cfg, { send: () => {} });
    for (const u of ["a@x", "b@x", "c@x"]) ledger.append("*", "feedback.received", { user: u, text: "me too", issue: "#7" });
    await growth.settled();
    shippedRun(ledger, "r_flood", "Fix #7");
    await growth.settled();
    const fus = ledger.eventsOfType(["growth.followup"]);
    expect(fus.length).toBe(3); // all drafted
    expect(ledger.eventsOfType(["outbound.requested"]).length).toBe(2); // but only 2 queued at G4
    expect(ledger.eventsOfType(["outbound.ratelimited"]).length).toBe(1);
    growth.close();
  });
});
