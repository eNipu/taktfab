import { describe, expect, test } from "bun:test";
import { Commentator } from "../src/commentator";
import { normalize } from "../src/config";
import { Foreman } from "../src/foreman";
import { Ledger } from "../src/ledger";
import { roleFromClaims, signSession } from "../src/oidc";
import { assertSamlAllowed, samlEnabled } from "../src/saml";
import { createRoutes, isLoopbackHost, serve, sessionCookie } from "../src/server";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";
import { Scripted } from "../src/harness";

const AUTH = {
  tokens: {
    alice: { token: "tok-alice", role: "approver" },
    ci: { token: "tok-viewer", role: "viewer" },
    root: { token: "tok-admin", role: "admin" },
  },
  session_secret: "test-session-secret",
};

const req = (path: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown; params?: Record<string, string> } = {}) => {
  const r: any = new Request(path.startsWith("http") ? path : `http://127.0.0.1:7070${path}`, {
    method: opts.method ?? "GET",
    headers: { ...(opts.body !== undefined ? { "content-type": "application/json" } : {}), ...(opts.headers ?? {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (opts.params) r.params = opts.params;
  return r;
};

describe("T0.2: Cockpit actor attribution (a.by)", () => {
  test("gate approve/reject and andon/release record authenticated actor instead of hardcoded 'cockpit'", async () => {
    const cfg = testConfig({ auth: AUTH });
    const ledger = new Ledger(":memory:");
    ledger.append("r_actor", "task.created", { spec: { goal: "g", repo: ".", testCmd: "true", testDir: "tests" }, base: "main", budgetUsd: 3 });
    ledger.append("r_actor", "gate.opened", { gate: "g2-1", kind: "G2", title: "Merge 1", risk: 40 });
    ledger.append("r_actor", "gate.opened", { gate: "g2-2", kind: "G2", title: "Merge 2", risk: 40 });
    const foreman = new Foreman(ledger, cfg);
    const routes: any = createRoutes(foreman, cfg, new Commentator(), null);

    // Reject with named bearer token "alice"
    const rej = await routes["/api/gates/:id/:action"].POST(req("/api/gates/g2-1/reject", {
      method: "POST",
      headers: { authorization: "Bearer tok-alice", "x-taktfab": "1" },
      body: { reason: "needs error handling" },
      params: { id: "g2-1", action: "reject" },
    }));
    expect(rej.status).toBe(200);
    const rejEv = ledger.eventsOfType(["gate.rejected"]).at(-1)!;
    expect(rejEv.data.by).toBe("alice");
    expect(rejEv.data.reason).toBe("needs error handling");

    // Approve with SSO session cookie "sub: ada@example.com"
    const sess = signSession({ sub: "ada@example.com", role: "approver", exp: Math.floor(Date.now() / 1000) + 3600 }, cfg.auth.sessionSecret);
    const app = await routes["/api/gates/:id/:action"].POST(req("/api/gates/g2-2/approve", {
      method: "POST",
      headers: { cookie: `tfab_session=${sess}`, "x-taktfab": "1" },
      params: { id: "g2-2", action: "approve" },
    }));
    expect(app.status).toBe(202);
    const appEv = ledger.eventsOfType(["gate.approved"]).at(-1)!;
    expect(appEv.data.by).toBe("ada@example.com");

    // Andon + release with admin token "root"
    const stopRes = await routes["/api/andon"].POST(req("/api/andon", {
      method: "POST",
      headers: { authorization: "Bearer tok-admin", "x-taktfab": "1" },
      body: { run: "r_actor" },
    }));
    expect(stopRes.status).toBe(200);
    expect(ledger.eventsOfType(["andon.pulled"]).at(-1)!.data.by).toBe("root");

    const relRes = await routes["/api/andon"].POST(req("/api/andon", {
      method: "POST",
      headers: { authorization: "Bearer tok-admin", "x-taktfab": "1" },
      body: { run: "r_actor", release: true },
    }));
    expect(relRes.status).toBe(200);
    expect(ledger.eventsOfType(["andon.released"]).at(-1)!.data.by).toBe("root");
  });

  test("open loopback mode (no auth configured) still falls back cleanly to 'cockpit'", async () => {
    const cfg = testConfig();
    const ledger = new Ledger(":memory:");
    const foreman = new Foreman(ledger, cfg);
    const routes: any = createRoutes(foreman, cfg, new Commentator(), null);
    const r = await routes["/api/andon"].POST(req("/api/andon", { method: "POST", headers: { "x-taktfab": "1" }, body: {} }));
    expect(r.status).toBe(200);
    expect(ledger.eventsOfType(["andon.pulled"]).at(-1)!.data.by).toBe("cockpit");
  });
});

describe("T0.3: Cockpit POST /api/tasks, Secure cookie, and OIDC highest-role precedence", () => {
  test("roleFromClaims picks highest-privilege role regardless of roleMap key order", () => {
    const oidcCfg: any = {
      issuer: "https://idp.example.com",
      clientId: "tfab",
      redirectUri: "http://127.0.0.1:7070/callback",
      roleClaim: "groups",
      // viewer appears BEFORE approver and admin in key order
      roleMap: { "eng-all": "viewer", "eng-leads": "approver", "eng-admins": "admin" },
    };
    expect(roleFromClaims({ groups: ["eng-all", "eng-admins"] }, oidcCfg)).toBe("admin");
    expect(roleFromClaims({ groups: ["eng-all", "eng-leads"] }, oidcCfg)).toBe("approver");
    expect(roleFromClaims({ groups: ["unrelated"] }, oidcCfg)).toBe("viewer");
  });

  test("sessionCookie sets Secure on https URL or X-Forwarded-Proto: https, omits on plain http", () => {
    expect(sessionCookie("abc.def", new Request("http://127.0.0.1:7070/callback"))).toBe("tfab_session=abc.def; Path=/; HttpOnly; SameSite=Lax");
    expect(sessionCookie("abc.def", new Request("https://cockpit.example.com/callback"))).toBe("tfab_session=abc.def; Path=/; HttpOnly; SameSite=Lax; Secure");
    expect(sessionCookie("abc.def", new Request("http://127.0.0.1:7070/callback", { headers: { "x-forwarded-proto": "https, http" } }))).toBe("tfab_session=abc.def; Path=/; HttpOnly; SameSite=Lax; Secure");
  });

  test("POST /api/tasks enforces CSRF, approver role, lint errors, strict validation, repo containment, and ledger actor", async () => {
    const repo = await demoRepo();
    const cfg = normalize({
      factory: { name: "test" },
      state: { store: `sqlite://${repo}/.taktfab/ledger.db` },
      runtime: { driver: "local" },
      roles: { builder: { harness: "claude-code", tools: ["bay.full"] }, tester: { harness: "codex", tools: ["bay.full"] } },
      auth: AUTH,
    }, repo);
    const ledger = new Ledger(":memory:");
    const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
    const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }));
    const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester : builder) });
    const routes: any = createRoutes(foreman, cfg, new Commentator(), null);

    // missing CSRF header -> 403
    expect((await routes["/api/tasks"].POST(req("/api/tasks", { method: "POST", headers: { authorization: "Bearer tok-alice" }, body: {} }))).status).toBe(403);
    // viewer role -> 401
    expect((await routes["/api/tasks"].POST(req("/api/tasks", { method: "POST", headers: { authorization: "Bearer tok-viewer", "x-taktfab": "1" }, body: {} }))).status).toBe(401);
    // missing required fields -> 400
    expect((await routes["/api/tasks"].POST(req("/api/tasks", { method: "POST", headers: { authorization: "Bearer tok-alice", "x-taktfab": "1" }, body: { goal: "only goal" } }))).status).toBe(400);
    // invalid env -> 400 (no silent coercion)
    expect((await routes["/api/tasks"].POST(req("/api/tasks", { method: "POST", headers: { authorization: "Bearer tok-alice", "x-taktfab": "1" }, body: { goal: "g", repo: ".", testCmd: "bun test", testDir: "tests", env: "production" } }))).status).toBe(400);
    // invalid testDir (path traversal / dot) -> 400
    expect((await routes["/api/tasks"].POST(req("/api/tasks", { method: "POST", headers: { authorization: "Bearer tok-alice", "x-taktfab": "1" }, body: { goal: "g", repo: ".", testCmd: "bun test", testDir: "../outside" } }))).status).toBe(400);
    // repo outside baseDir -> 403
    expect((await routes["/api/tasks"].POST(req("/api/tasks", { method: "POST", headers: { authorization: "Bearer tok-alice", "x-taktfab": "1" }, body: { goal: "g", repo: "/etc", testCmd: "bun test", testDir: "tests" } }))).status).toBe(403);

    // valid request -> 202 + task.created carries structured `by: "alice"` in ledger
    const ok = await routes["/api/tasks"].POST(req("/api/tasks", {
      method: "POST",
      headers: { authorization: "Bearer tok-alice", "x-taktfab": "1" },
      body: { goal: "Add numbers", repo: ".", testCmd: "bun test tests", testDir: "tests", scope: ["src"] },
    }));
    expect(ok.status).toBe(202);
    const body = await ok.json();
    expect(body.id).toMatch(/^r-/);
    expect(body.status).toBe("running");
    expect(body.by).toBe("alice");
    const created = ledger.eventsOfType(["task.created"]).find((e) => e.run === body.id)!;
    expect(created.data.by).toBe("alice");

    // lint errors block POST /api/tasks (e.g. PY015 commercial subscription violation)
    const badCfg = normalize({ factory: { name: "bad", commercial: true }, roles: { builder: { harness: "claude-code", tools: ["bay.full"] }, tester: { harness: "codex", tools: ["bay.full"] } }, auth: AUTH }, repo);
    const badRoutes: any = createRoutes(new Foreman(new Ledger(":memory:"), badCfg), badCfg, new Commentator(), null);
    const blocked = await badRoutes["/api/tasks"].POST(req("/api/tasks", {
      method: "POST",
      headers: { authorization: "Bearer tok-alice", "x-taktfab": "1" },
      body: { goal: "g", repo: ".", testCmd: "bun test", testDir: "tests" },
    }));
    expect(blocked.status).toBe(400);
  });

  test("serve refuses to bind non-loopback host (0.0.0.0) when no Cockpit auth is configured", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    const cfg = testConfig(); // no auth configured
    const foreman = new Foreman(new Ledger(":memory:"), cfg);
    expect(() => serve(foreman, cfg, 0, new Commentator(), null, "0.0.0.0")).toThrow(/without authentication/);
  });
});

describe("T0.5: Fail-closed gate on experimental auth.saml", () => {
  test("auth.saml refuses to boot unless TFAB_ALLOW_EXPERIMENTAL_SAML=1", () => {
    const prev = process.env.TFAB_ALLOW_EXPERIMENTAL_SAML;
    delete process.env.TFAB_ALLOW_EXPERIMENTAL_SAML;
    try {
      expect(samlEnabled()).toBe(false);
      expect(() => assertSamlAllowed()).toThrow(/experimental/i);
      const cfg = testConfig({
        auth: {
          saml: {
            entity_id: "https://cockpit.example.com",
            acs_url: "https://cockpit.example.com/saml/acs",
            idp: { sso_url: "https://idp.example.com/sso", certificate: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----" },
          },
        },
      });
      const foreman = new Foreman(new Ledger(":memory:"), cfg);
      expect(() => createRoutes(foreman, cfg)).toThrow(/TFAB_ALLOW_EXPERIMENTAL_SAML/);
      expect(() => serve(foreman, cfg, 0)).toThrow(/TFAB_ALLOW_EXPERIMENTAL_SAML/);

      process.env.TFAB_ALLOW_EXPERIMENTAL_SAML = "1";
      expect(samlEnabled()).toBe(true);
      expect(() => assertSamlAllowed()).not.toThrow();
      expect(() => createRoutes(foreman, cfg)).not.toThrow();
    } finally {
      if (prev === undefined) delete process.env.TFAB_ALLOW_EXPERIMENTAL_SAML;
      else process.env.TFAB_ALLOW_EXPERIMENTAL_SAML = prev;
    }
  });
});
