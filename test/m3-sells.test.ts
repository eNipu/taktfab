import { describe, expect, test } from "bun:test";
import { Foreman } from "../src/foreman";
import { GrowthLine } from "../src/growth";
import { Ledger } from "../src/ledger";
import { Notifier } from "../src/notify";
import { postizCreateDraft, postizSend } from "../src/postiz";
import { testConfig } from "./helpers";

interface Captured { method: string; path: string; headers: Record<string, string>; body: string }

function mockServer(status = 200, payload: unknown = [{ postId: "p1", integration: "i1" }]) {
  const reqs: Captured[] = [];
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      reqs.push({ method: req.method, path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), body: await req.text() });
      return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
    },
  });
  return { reqs, url: `http://127.0.0.1:${srv.port}`, stop: () => srv.stop(true) };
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

function fakeShippedRun(ledger: Ledger, run = "r_m3test"): string {
  ledger.append(run, "task.created", { spec: { goal: "add dark mode", repo: ".", testCmd: "bun test", testDir: "test" }, base: "main", budgetUsd: 3 });
  ledger.append(run, "step.done", { step: "merge", commit: "deadbeefcafe1234", branch: `taktfab/${run}` });
  ledger.append(run, "run.done", { costUsd: 0.4 });
  return run;
}

describe("Postiz transport (W9 9.2): drafts only, G4 to publish", () => {
  test("nothing reaches Postiz before G4 approval; after approval exactly one DRAFT post", async () => {
    const postiz = mockServer();
    try {
      const { cfg, ledger, foreman } = setup({
        growth: {
          enabled: true,
          postiz: { url: postiz.url, api_key: "postiz-secret", integrations: { social: "int-42" } },
        },
      });
      expect(cfg.growth.postizUrl).toBe(postiz.url);
      expect(cfg.growth.postizApiKey).toBe("postiz-secret");
      expect(cfg.growth.postizIntegrations).toEqual({ social: "int-42" });

      const growth = new GrowthLine(ledger, cfg, { send: postizSend(cfg) });
      const run = fakeShippedRun(ledger);
      await growth.settled();
      const gate = growth.publishDraft(run, "social");
      await growth.settled();
      expect(postiz.reqs.length).toBe(0); // G4 open: nothing sent, nothing drafted upstream

      await foreman.approve(gate, "cli");
      await growth.settled();
      expect(postiz.reqs.length).toBe(1);
      const r = postiz.reqs[0]!;
      expect(r.method).toBe("POST");
      expect(r.path).toBe("/api/public/v1/posts");
      expect(r.headers["authorization"]).toBe("postiz-secret");
      const body = JSON.parse(r.body);
      expect(body.type).toBe("draft"); // never "now" / "schedule"
      expect(body.posts[0].integration.id).toBe("int-42");
      expect(body.posts[0].value[0].content).toContain("add dark mode");
      expect(ledger.eventsOfType(["outbound.sent"]).length).toBe(1);
      growth.close();
    } finally { postiz.stop(); }
  });

  test("a Postiz error records outbound.failed, not sent", async () => {
    const postiz = mockServer(500, { error: "boom" });
    try {
      const { cfg, ledger, foreman } = setup({ growth: { enabled: true, postiz: { url: postiz.url, integrations: { social: "int-42" } } } });
      const growth = new GrowthLine(ledger, cfg, { send: postizSend(cfg) });
      const run = fakeShippedRun(ledger);
      await growth.settled();
      const gate = growth.publishDraft(run, "social");
      await foreman.approve(gate, "cli");
      await growth.settled();
      expect(ledger.eventsOfType(["outbound.sent"]).length).toBe(0);
      const failed = ledger.eventsOfType(["outbound.failed"]);
      expect(failed.length).toBe(1);
      expect(failed[0]!.data.error).toContain("500");
      expect(growth.outbound().find((o) => o.gate === gate)?.status).toBe("failed");
      growth.close();
    } finally { postiz.stop(); }
  });

  test("a channel without a mapped integration fails closed, never publishes", async () => {
    const postiz = mockServer();
    try {
      const { cfg, ledger } = setup({ growth: { enabled: true, postiz: { url: postiz.url, integrations: { social: "int-42" } } } });
      await expect(postizCreateDraft(cfg, { channel: "email", title: "t", body: "b" })).rejects.toThrow(/no integration id/);
      expect(postiz.reqs.length).toBe(0);
    } finally { postiz.stop(); }
  });
});

describe("mobile approvals: ntfy push on every gate", () => {
  test("gate.opened pushes to the ntfy topic with a Click URL; other events do not", async () => {
    const ntfy = mockServer(200, { id: "n1" });
    try {
      const { cfg, ledger } = setup({
        notify: { ntfy: { url: ntfy.url, topic: "taktfab-test", token: "tk_secret", click: "http://127.0.0.1:7070" } },
      });
      expect(cfg.notify.ntfy).toEqual({ url: ntfy.url, topic: "taktfab-test", token: "tk_secret", click: "http://127.0.0.1:7070" });

      const notify = new Notifier(ledger, cfg);
      ledger.append("r_n1", "run.failed", { step: "build", error: "x" }); // not a gate
      ledger.append("r_n1", "gate.opened", { gate: "g2-abc", kind: "G2", title: 'Merge "add dark mode" (2 files, risk 12)', risk: 12, reasons: ["risk < 30"] });
      await notify.settled();
      expect(ntfy.reqs.length).toBe(1);
      const r = ntfy.reqs[0]!;
      expect(r.path).toBe("/taktfab-test");
      expect(r.headers["title"]).toContain("G2");
      expect(r.headers["authorization"]).toBe("Bearer tk_secret");
      expect(r.headers["click"]).toBe("http://127.0.0.1:7070");
      expect(r.body).toContain("g2-abc");
      expect(r.body).toContain("tfab approve g2-abc");
      expect(ledger.eventsOfType(["notify.sent"]).length).toBe(1);
      notify.close();
    } finally { ntfy.stop(); }
  });

  test("a G4 gate also pushes (mobile approval for outbound)", async () => {
    const ntfy = mockServer(200, { id: "n2" });
    try {
      const { cfg, ledger } = setup({ notify: { ntfy: { url: ntfy.url, topic: "taktfab-g4" } } });
      const notify = new Notifier(ledger, cfg);
      ledger.append("r_n2", "gate.opened", { gate: "g4-xyz", kind: "G4", title: "Publish to social: launch post", reasons: ["G4_external: always a human"] });
      await notify.settled();
      expect(ntfy.reqs.length).toBe(1);
      expect(ntfy.reqs[0]!.headers["title"]).toContain("G4");
      expect(ntfy.reqs[0]!.headers["authorization"]).toBeUndefined(); // no token configured
      notify.close();
    } finally { ntfy.stop(); }
  });

  test("an unreachable ntfy server records notify.failed and never throws into the ledger", async () => {
    const { cfg, ledger } = setup({ notify: { ntfy: { url: "http://127.0.0.1:1", topic: "x" } } });
    const notify = new Notifier(ledger, cfg);
    ledger.append("r_n3", "gate.opened", { gate: "gs-1", kind: "G-sec", title: "high finding" });
    await notify.settled();
    const failed = ledger.eventsOfType(["notify.failed"]);
    expect(failed.length).toBe(1);
    expect(ledger.verify().ok).toBe(true); // the chain survives a broken listener
    notify.close();
  });

  test("no ntfy configured → no notifications, no config", () => {
    const { cfg } = setup();
    expect(cfg.notify.ntfy).toBeUndefined();
  });
});
