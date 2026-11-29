import { describe, expect, test } from "bun:test";
import { Commentator } from "../src/commentator";
import { Foreman } from "../src/foreman";
import { Ledger } from "../src/ledger";
import { serve } from "../src/server";
import { testConfig } from "./helpers";

function setup(auth?: any) {
  const cfg = testConfig(auth ? { auth } : {});
  const ledger = new Ledger(":memory:");
  ledger.append("r_auth1", "task.created", { spec: { goal: "g", repo: ".", testCmd: "t", testDir: "test" }, base: "main", budgetUsd: 3 });
  ledger.append("r_auth1", "gate.opened", { gate: "g2-test1", kind: "G2", title: "Merge g", risk: 10 });
  const foreman = new Foreman(ledger, cfg);
  const srv = serve(foreman, cfg, 0, new Commentator(), null);
  return { cfg, ledger, foreman, base: `http://127.0.0.1:${srv.port}`, stop: () => srv.stop(true) };
}

const AUTH = { tokens: {
  phone: { token: "sekret-approver", role: "approver" },
  ci: { token: "sekret-viewer", role: "viewer" },
  root: { token: "sekret-admin", role: "admin" },
} };
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

describe("cockpit RBAC (M3 Scales): token auth", () => {
  test("no auth.tokens → open on loopback, exactly as M0", async () => {
    const { base, stop } = setup();
    try {
      const r = await fetch(`${base}/api/state`);
      expect(r.status).toBe(200);
      const p = await fetch(`${base}/api/gates/g2-test1/approve`, { method: "POST", headers: { "x-taktfab": "1" } });
      expect(p.status).toBe(202);
    } finally { stop(); }
  });

  test("tokens configured → fail-closed: no token is 401 everywhere", async () => {
    const { base, stop } = setup(AUTH);
    try {
      expect((await fetch(`${base}/api/state`)).status).toBe(401);
      expect((await fetch(`${base}/api/floor`)).status).toBe(401);
      expect((await fetch(`${base}/api/events`)).status).toBe(401);
      expect((await fetch(`${base}/api/gates/g2-test1/approve`, { method: "POST", headers: { "x-taktfab": "1" } })).status).toBe(401);
      expect((await fetch(`${base}/api/gates/g2-test1/approve`, { method: "POST", headers: { ...bearer("wrong"), "x-taktfab": "1" } })).status).toBe(401);
    } finally { stop(); }
  });

  test("viewer can read, cannot approve; approver can approve; admin ranks above approver", async () => {
    const { base, ledger, stop } = setup(AUTH);
    try {
      expect((await fetch(`${base}/api/state`, { headers: bearer("sekret-viewer") })).status).toBe(200);
      expect((await fetch(`${base}/api/floor`, { headers: bearer("sekret-viewer") })).status).toBe(200);
      // viewer token on a write route → denied
      expect((await fetch(`${base}/api/gates/g2-test1/approve`, { method: "POST", headers: { ...bearer("sekret-viewer"), "x-taktfab": "1" } })).status).toBe(401);
      // approver token without the CSRF header → still 403
      expect((await fetch(`${base}/api/gates/g2-test1/approve`, { method: "POST", headers: bearer("sekret-approver") })).status).toBe(403);
      // approver with both → approved
      const ok = await fetch(`${base}/api/gates/g2-test1/approve`, { method: "POST", headers: { ...bearer("sekret-approver"), "x-taktfab": "1" } });
      expect(ok.status).toBe(202);
      await new Promise((r) => setTimeout(r, 50));
      expect(ledger.eventsOfType(["gate.approved"]).length).toBe(1);
      // SSE accepts ?token= (EventSource cannot set headers)
      expect((await fetch(`${base}/api/events?token=sekret-viewer`)).status).toBe(200);
      // admin can approve too
      ledger.append("r_auth1", "gate.opened", { gate: "g2-test2", kind: "G2", title: "Merge g2", risk: 10 });
      expect((await fetch(`${base}/api/gates/g2-test2/approve`, { method: "POST", headers: { ...bearer("sekret-admin"), "x-taktfab": "1" } })).status).toBe(202);
    } finally { stop(); }
  });

  test("config: env: tokens are resolved, unknown roles fall back to viewer, empty tokens dropped", () => {
    process.env.TFAB_TEST_TOK = "from-env";
    const cfg = testConfig({ auth: { tokens: {
      a: { token: "env:TFAB_TEST_TOK", role: "approver" },
      b: { token: "plain", role: "superuser" },
      c: { token: "env:MISSING_VAR_XYZ", role: "admin" },
    } } });
    expect(cfg.auth.tokens).toEqual([
      { name: "a", token: "from-env", role: "approver" },
      { name: "b", token: "plain", role: "viewer" },
    ]);
  });
});
