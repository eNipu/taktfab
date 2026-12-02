// Minimal live cockpit for M0: runs, Jidoka gates, Andon, live ledger events.
// Binds to 127.0.0.1 by default (configurable via --host or server.host).
// POSTs require an `X-Taktfab: 1` header, which a cross-site form cannot send,
// so other websites cannot approve gates.
// M4 "Harden": SCIM 2.0 provisioning, a SAML 2.0 SP, and audit export on top.
import { isAbsolute, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { Commentator } from "./commentator";
import type { Config } from "./config";
import { statusLine } from "./commentator";
import type { GrowthLine } from "./growth";
import { lintConfig } from "./lint";
import { authorizeUrl, discover, exchangeCode, pkce, roleFromClaims, signSession, verifyIdToken, verifySession } from "./oidc";
import { buildAuditBundle, exportAudit, verifyAudit } from "./audit";
import { benchTable } from "./bench";
import { fitnessRows, summarize } from "./fitness";
import { dataFlow } from "./flow";
import { STEPS, type Foreman } from "./foreman";
import { doraMetrics } from "./ops";
import { quotaStatus } from "./quota";
import { groupToScim, listResponse, ScimProvisioner, userToScim } from "./scim";
import { assertSamlAllowed, loginRedirect, spMetadata, verifySamlResponse } from "./saml";

/** The Gemba floor: the whole line at a glance — every run at its step, what is
 *  waiting, what the line spent today, which agent is winning, the bench, Kaizen. */
export function floorData(foreman: Foreman, cfg: Config, growth: GrowthLine | null = null) {
  const runs = foreman.runs();
  const byStatus: Record<string, number> = {};
  for (const r of runs) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  // deploy/ops columns appear only when the factory is configured to operate
  const opsOn = Object.keys(cfg.ops.targets).length > 0 || Object.keys(cfg.ops.runbooks).length > 0;
  const steps = [...STEPS, ...(opsOn ? (["deploy", "ops"] as const) : [])].map((step) => ({
    step, runs: runs.filter((r) => r.current === step && (r.status === "running" || r.status === "waiting")).map((r) => ({ id: r.id, goal: r.spec.goal, status: r.status })),
  }));
  return {
    steps,
    byStatus,
    gates: foreman.openGates(),
    andon: runs.some((r) => r.status === "stopped"),
    daily: foreman.daily(),
    quota: quotaStatus(foreman.ledger, cfg.quotas).filter((q) => q.source === "subscription"),
    fitness: summarize(fitnessRows(foreman.ledger)),
    bench: benchTable(foreman.ledger),
    kaizen: foreman.ledger.eventsOfType(["kaizen.applied"]).at(-1)?.data ?? null,
    patchpilot: foreman.ledger.eventsOfType(["patchpilot.acted"]).slice(-5).map((e) => ({ run: e.run, ...e.data })),
    growth: growth ? { drafts: growth.drafts(), outbound: growth.outbound() } : null,
    ops: {
      dora: doraMetrics(foreman.ledger, 30),
      targets: Object.values(cfg.ops.targets).map((t) => ({ name: t.name, adapter: t.adapter })),
      runbooks: Object.values(cfg.ops.runbooks).map((r) => ({ name: r.name, target: r.target ?? null, description: r.description ?? null, on: r.on })),
      lastDeploys: foreman.ledger.eventsOfType(["ops.deployed"]).slice(-5).map((e) => ({ run: e.run, ...e.data })),
      lastRollbacks: foreman.ledger.eventsOfType(["ops.rollback"]).slice(-5).map((e) => ({ run: e.run, ...e.data })),
    },
  };
}

type Role = "viewer" | "approver" | "admin";
const ROLE_RANK: Record<Role, number> = { viewer: 1, approver: 2, admin: 3 };

/** Bearer-token auth with roles (M3 "Scales"). With no auth.tokens configured the
 *  cockpit stays open on loopback (the M0 default); once tokens exist, everything
 *  is fail-closed. The SSE stream takes the token as ?token= (EventSource cannot
 *  set headers). The X-Taktfab header stays as the CSRF layer for browser POSTs. */
function authz(cfg: Config, req: Request, min: Role, scim?: ScimProvisioner | null): { ok: boolean; by?: string } {
  const tokens = cfg.auth.tokens;
  const oidc = cfg.auth.oidc;
  if (!tokens.length && !oidc && !cfg.auth.scim && !cfg.auth.saml) return { ok: true }; // M0 default: open on loopback
  const h = req.headers.get("authorization") ?? "";
  const tok = h.startsWith("Bearer ") ? h.slice(7).trim() : new URL(req.url).searchParams.get("token") ?? "";
  const t = tokens.find((x) => x.token === tok);
  if (t && ROLE_RANK[t.role] >= ROLE_RANK[min]) return { ok: true, by: t.name };
  // SCIM-issued personal tokens (M4)
  if (scim && tok) {
    const u = scim.tokenLookup(tok);
    if (u && ROLE_RANK[u.role] >= ROLE_RANK[min]) return { ok: true, by: u.name };
  }
  // SSO session cookie (set by /callback after OIDC login, or /saml/acs after SAML)
  const m = /tfab_session=([^;]+)/.exec(req.headers.get("cookie") ?? "");
  if (m) {
    const p = verifySession(m[1]!, cfg.auth.sessionSecret);
    if (p && ROLE_RANK[p.role as Role] >= ROLE_RANK[min]) return { ok: true, by: String(p.sub ?? "sso") };
  }
  return { ok: false };
}

/** True when a bind host is loopback-only (safe for unauthenticated local dev mode). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h.startsWith("127.");
}

function hasCockpitAuth(cfg: Config): boolean {
  return Boolean(cfg.auth.tokens.length || cfg.auth.oidc || cfg.auth.scim || cfg.auth.saml);
}

/** Build the Set-Cookie header for tfab_session, adding Secure on HTTPS / TLS-terminated proxies. */
export function sessionCookie(session: string, req: Request): string {
  const xfProto = (req.headers.get("x-forwarded-proto") ?? "").split(",")[0]?.trim().toLowerCase();
  const secure = /^https:\/\//i.test(req.url) || xfProto === "https";
  return `tfab_session=${session}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** Build the cockpit route map (exported for pure in-process unit tests without binding a socket). */
export function createRoutes(foreman: Foreman, cfg: Config, commentator = new Commentator(), growth: GrowthLine | null = null) {
  if (cfg.auth.saml) assertSamlAllowed();
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const guarded = (req: Request) => req.headers.get("x-taktfab") === "1";
  const denied = () => json({ error: "unauthorized: Bearer token from auth.tokens, a SCIM-issued token, or sign in via /login (auth.oidc) or /saml/login (auth.saml)" }, 401);
  // OIDC login state: state → PKCE verifier (10 min TTL), single process
  const pending = new Map<string, { verifier: string; at: number }>();
  // M4: SCIM provisioner (auth.scim) — one JSON store in the state dir
  const scim = cfg.auth.scim ? new ScimProvisioner(cfg, join(cfg.stateDir, "scim.json")) : null;
  const scimBearer = (req: Request) => {
    const h = req.headers.get("authorization") ?? "";
    return cfg.auth.scim && h === `Bearer ${cfg.auth.scim.bearer}`;
  };
  const A = (req: Request, min: Role) => authz(cfg, req, min, scim);

  return {
      "/": () => new Response(PAGE.replace("{{NAME}}", escapeHtml(cfg.name)).replace("{{SSO}}", [
        cfg.auth.oidc ? '<a href="/login" style="color:inherit">Sign in with SSO (OIDC)</a>' : "",
        cfg.auth.saml ? '<a href="/saml/login" style="color:inherit">Sign in with SSO (SAML)</a>' : "",
      ].filter(Boolean).join(" · ")), { headers: { "content-type": "text/html; charset=utf-8" } }),
      "/login": async () => {
        const o = cfg.auth.oidc;
        if (!o) return json({ error: "auth.oidc is not configured" }, 400);
        try {
          const disc = await discover(o.issuer);
          const state = crypto.randomUUID();
          const { verifier, challenge } = pkce();
          pending.set(state, { verifier, at: Date.now() });
          return new Response(null, { status: 302, headers: { location: authorizeUrl(disc, { clientId: o.clientId, redirectUri: o.redirectUri, state, challenge }) } });
        } catch (e: any) { return json({ error: String(e?.message ?? e) }, 502); }
      },
      "/callback": async (req) => {
        const o = cfg.auth.oidc;
        if (!o) return json({ error: "auth.oidc is not configured" }, 400);
        const q = new URL(req.url).searchParams;
        const state = q.get("state") ?? "";
        const p = pending.get(state);
        if (!p || Date.now() - p.at > 600_000) return json({ error: "bad or expired state" }, 400);
        pending.delete(state);
        try {
          const disc = await discover(o.issuer);
          const tok = await exchangeCode(disc, { code: q.get("code") ?? "", redirectUri: o.redirectUri, clientId: o.clientId, clientSecret: o.clientSecret, verifier: p.verifier });
          const claims = await verifyIdToken(disc, tok.id_token, { clientId: o.clientId });
          const role = roleFromClaims(claims, o);
          const session = signSession({ sub: claims.sub, name: claims.name ?? claims.preferred_username ?? claims.sub, role, exp: Math.floor(Date.now() / 1000) + 8 * 3600 }, cfg.auth.sessionSecret);
          return new Response(null, { status: 302, headers: { location: "/", "set-cookie": sessionCookie(session, req) } });
        } catch (e: any) { return json({ error: String(e?.message ?? e) }, 401); }
      },
      "/api/state": async (req) => {
        if (!A(req, "viewer").ok) return denied();
        const runs = foreman.runs().reverse().map((r) => ({
          id: r.id, goal: r.spec.goal, status: r.status, step: r.current, costUsd: r.costUsd, budgetUsd: r.budgetUsd,
          attempts: r.done.build?.attempts ?? null, warnings: r.warnings, error: r.error, driver: r.done.bay?.driver ?? cfg.driver,
          line: r.status === "running" || r.status === "waiting" ? commentator.quick(r, foreman.ledger.events(r.id)) : statusLine(r, foreman.ledger.events(r.id)),
        }));
        const memory = foreman.cortex
          ? { count: foreman.cortex.all().length, dir: foreman.cortex.cfg.dir, pending: (await foreman.cortex.pending()).map((p) => ({ id: p.id, scope: p.memory.scope, role: p.memory.role, text: p.memory.text, why: p.why, by: p.memory.provenance.by, run: p.memory.provenance.run })) }
          : null;
        return json({ name: cfg.name, runs, gates: foreman.openGates(), audit: foreman.ledger.verify(), daily: foreman.daily(), quota: quotaStatus(foreman.ledger, cfg.quotas).filter((q) => q.source === "subscription"), flow: dataFlow(foreman.ledger), fitness: summarize(fitnessRows(foreman.ledger)), memory, events: foreman.ledger.events().slice(-40).reverse() });
      },
      "/api/memory/:id/:action": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const a = A(req, "approver");
          if (!a.ok) return denied();
          if (!foreman.cortex) return json({ error: "memory is off" }, 400);
          const { id, action } = req.params;
          const actor = a.by ?? "cockpit";
          try {
            if (action === "accept") return json(await foreman.cortex.accept(id, actor));
            if (action === "reject") { await foreman.cortex.reject(id); return json({ ok: true }); }
            return json({ error: `unknown action ${action}` }, 404);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
        },
      },
      "/api/events": (req) => {
        if (!A(req, "viewer").ok) return denied();
        let last = foreman.ledger.events().at(-1)?.seq ?? 0;
        let timer: ReturnType<typeof setInterval>;
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(`retry: 2000\n\n`);
            timer = setInterval(() => {
              const evs = foreman.ledger.events(undefined, last);
              for (const e of evs) { last = e.seq; ctrl.enqueue(`data: ${JSON.stringify({ seq: e.seq, run: e.run, type: e.type })}\n\n`); }
            }, 1000);
            req.signal.addEventListener("abort", () => { clearInterval(timer); try { ctrl.close(); } catch { /* closed */ } });
          },
          cancel() { clearInterval(timer); },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
      },
      "/api/tasks": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const a = A(req, "approver");
          if (!a.ok) return denied();
          const errs = lintConfig(cfg).filter((f) => f.level === "error");
          if (errs.length) return json({ error: `factory.yaml has ${errs.length} lint error(s)`, findings: errs }, 400);
          const body: any = await req.json().catch(() => null);
          const goal = typeof body?.goal === "string" ? body.goal.trim() : "";
          const repoIn = typeof body?.repo === "string" ? body.repo.trim() : "";
          const testCmd = typeof body?.testCmd === "string" ? body.testCmd.trim() : "";
          const testDir = typeof body?.testDir === "string" ? body.testDir.trim() : "";
          if (!goal || !repoIn || !testCmd || !testDir) {
            return json({ error: "missing required fields: goal, repo, testCmd, testDir" }, 400);
          }
          if (isAbsolute(testDir) || testDir === "." || testDir.split(/[\\/]/).some((seg) => seg === "..")) {
            return json({ error: "testDir must be a relative path inside the repository (no '.', '..', or absolute paths)" }, 400);
          }
          if (body.env !== undefined && body.env !== "dev" && body.env !== "staging" && body.env !== "prod") {
            return json({ error: `invalid env "${String(body.env)}" (expected dev, staging, or prod)` }, 400);
          }
          if (body.scope !== undefined && (!Array.isArray(body.scope) || !body.scope.every((x: unknown) => typeof x === "string"))) {
            return json({ error: "scope must be an array of strings" }, 400);
          }
          const base = resolve(cfg.baseDir);
          const repo = resolve(base, repoIn);
          if (repo !== base && !repo.startsWith(base + "/")) {
            return json({ error: `repo "${repoIn}" escapes factory baseDir` }, 403);
          }
          const env: "dev" | "staging" | "prod" = body.env ?? "dev";
          const scope = body.scope ? (body.scope as string[]).map((s) => s.trim()).filter(Boolean) : undefined;
          const actor = a.by ?? "cockpit";
          try {
            const id = await foreman.start({
              goal, repo, testCmd, testDir, env,
              ...(scope?.length ? { scope } : {}),
              ...(typeof body.tester === "string" && body.tester ? { tester: body.tester } : {}),
              ...(typeof body.builder === "string" && body.builder ? { builder: body.builder } : {}),
            }, actor);
            foreman.run(id).catch((e) => console.error(e));
            return json({ id, status: "running", by: actor }, 202);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
        },
      },
      "/api/gates/:id/:action": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const a = A(req, "approver");
          if (!a.ok) return denied();
          const { id, action } = req.params;
          const actor = a.by ?? "cockpit";
          const body: any = await req.json().catch(() => ({}));
          try {
            if (action === "approve") { foreman.approve(id, actor).catch((e) => console.error(e)); return json({ ok: true, by: actor }, 202); }
            if (action === "reject") { foreman.reject(id, actor, typeof body?.reason === "string" ? body.reason : ""); return json({ ok: true, by: actor }); }
            return json({ error: "unknown action" }, 404);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
        },
      },
      "/api/floor": (req) => (A(req, "viewer").ok ? json(floorData(foreman, cfg, growth)) : denied()),
      "/api/andon": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const a = A(req, "approver");
          if (!a.ok) return denied();
          const actor = a.by ?? "cockpit";
          const body: any = await req.json().catch(() => ({}));
          if (body.release) {
            foreman.release(body.run, actor);
            for (const r of foreman.runs()) if (r.status === "running") foreman.run(r.id).catch((e) => console.error(e));
          } else foreman.andon(body.run, actor);
          return json({ ok: true, by: actor });
        },
      },

      // ---------- M4 Ops: run a runbook / deploy from the cockpit (G3-gated on prod) ----------
      "/api/ops": (req) => A(req, "viewer").ok ? json(floorData(foreman, cfg, growth).ops) : denied(),
      "/api/ops/run/:name": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const a = A(req, "approver");
          if (!a.ok) return denied();
          const actor = a.by ?? "cockpit";
          const name = req.params.name;
          const body: any = await req.json().catch(() => ({}));
          const target = String(body.target ?? "prod");
          if (name !== "__deploy__" && !cfg.ops.runbooks[name]) return json({ error: `unknown runbook "${name}"` }, 400);
          if (name === "__deploy__" && !cfg.ops.targets[target]) return json({ error: `no ops.targets.${target}` }, 400);
          try {
            const id = await foreman.start({
              goal: `${name === "__deploy__" ? "deploy" : `runbook ${name}`} on ${target} (${actor})`,
              repo: body.repo ? String(body.repo) : cfg.baseDir, testCmd: "true", testDir: ".",
              env: target === "prod" ? "prod" : target === "staging" ? "staging" : "dev",
              ops: { action: name, target, revision: body.revision ? String(body.revision) : undefined },
            }, actor);
            foreman.run(id).catch((e) => console.error(e));
            const st = foreman.state(id);
            const gate = st.gates.find((g) => g.status === "open");
            return json({ run: id, gate: gate?.id ?? null, kind: gate?.kind ?? null, title: gate?.title ?? null }, 202);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
        },
      },

      // ---------- M4 audit export (admin) ----------
      "/api/audit/export": {
        GET: (req) => {
          if (!A(req, "admin").ok) return denied();
          const { manifest, lines } = buildAuditBundle(foreman.ledger, { signingKey: cfg.audit.signingKey });
          return json({ manifest, events: lines.map((l) => JSON.parse(l)) });
        },
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          if (!A(req, "admin").ok) return denied();
          const r = exportAudit(foreman.ledger, cfg);
          return json({ ok: true, ...r, verify: verifyAudit(r.dir, cfg.audit.signingKey) }, 201);
        },
      },
      "/api/audit/verify": (req) => {
        if (!A(req, "viewer").ok) return denied();
        const ledger = foreman.ledger.verify();
        const exp = existsSync(cfg.audit.outDir) ? verifyAudit(cfg.audit.outDir, cfg.audit.signingKey) : null;
        return json({ ledger, export: exp });
      },

      // ---------- M4 SAML 2.0 SP (auth.saml) ----------
      "/saml/metadata": () => cfg.auth.saml
        ? new Response(spMetadata(cfg.auth.saml), { headers: { "content-type": "application/samlmetadata+xml" } })
        : json({ error: "auth.saml is not configured" }, 400),
      "/saml/login": async (req) => {
        const s = cfg.auth.saml;
        if (!s) return json({ error: "auth.saml is not configured" }, 400);
        const relay = new URL(req.url).searchParams.get("relayState") ?? "/";
        return new Response(null, { status: 302, headers: { location: await loginRedirect(s, relay) } });
      },
      "/saml/acs": {
        POST: async (req) => {
          const s = cfg.auth.saml;
          if (!s) return json({ error: "auth.saml is not configured" }, 400);
          const form = await req.formData();
          const response = String(form.get("SAMLResponse") ?? "");
          const relay = String(form.get("RelayState") ?? "/");
          if (!response) return json({ error: "no SAMLResponse" }, 400);
          try {
            const claims = await verifySamlResponse(response, s);
            const session = signSession({ sub: claims.nameId, name: claims.nameId, role: claims.role, exp: Math.floor(Date.now() / 1000) + 8 * 3600 }, cfg.auth.sessionSecret);
            return new Response(null, { status: 302, headers: { location: relay.startsWith("/") ? relay : "/", "set-cookie": sessionCookie(session, req) } });
          } catch (e: any) {
            return json({ error: String(e?.message ?? e) }, 401);
          }
        },
      },

      // ---------- M4 SCIM 2.0 (auth.scim): Users + Groups, bearer = auth.scim.bearer_token ----------
      "/scim/v2/Users": {
        GET: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          const f = new URL(req.url).searchParams.get("filter") ?? undefined;
          const { total, items } = scim.listUsers(f);
          return json({ ...listResponse(items.map((u) => userToScim(u))), totalResults: total });
        },
        POST: async (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try {
            const body = await req.json();
            const { user, token } = scim.createUser(body);
            return json(userToScim(user, token), 201);
          } catch (e: any) { return json({ schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: "409", detail: String(e?.message ?? e) }, 409); }
        },
      },
      "/scim/v2/Users/:id": {
        GET: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          const u = scim.getUser(req.params.id);
          return u ? json(userToScim(u)) : json({ error: "not found" }, 404);
        },
        PUT: async (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try { return json(userToScim(scim.updateUser(req.params.id, await req.json(), false))); }
          catch (e: any) { return json({ error: String(e?.message ?? e) }, 404); }
        },
        PATCH: async (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try { return json(userToScim(scim.updateUser(req.params.id, await req.json(), true))); }
          catch (e: any) { return json({ error: String(e?.message ?? e) }, 404); }
        },
        DELETE: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try { scim.deleteUser(req.params.id); return new Response(null, { status: 204 }); }
          catch (e: any) { return json({ error: String(e?.message ?? e) }, 404); }
        },
      },
      "/scim/v2/Groups": {
        GET: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          return json(listResponse(scim.listGroups().map(groupToScim)));
        },
        POST: async (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try {
            const body = await req.json();
            return json(groupToScim(scim.createGroup(String(body?.displayName ?? ""))), 201);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 409); }
        },
      },
      "/scim/v2/Groups/:id": {
        GET: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          const g = scim.getGroup(req.params.id);
          return g ? json(groupToScim(g)) : json({ error: "not found" }, 404);
        },
        PATCH: async (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try { return json(groupToScim(scim.patchGroup(req.params.id, await req.json()))); }
          catch (e: any) { return json({ error: String(e?.message ?? e) }, 404); }
        },
        DELETE: (req) => {
          if (!scim || !scimBearer(req)) return json({ error: "unauthorized" }, 401);
          try { scim.deleteGroup(req.params.id); return new Response(null, { status: 204 }); }
          catch (e: any) { return json({ error: String(e?.message ?? e) }, 404); }
        },
      },
  };
}

export function serve(
  foreman: Foreman,
  cfg: Config,
  port = cfg.server.port,
  commentator = new Commentator(),
  growth: GrowthLine | null = null,
  host = cfg.server.host,
) {
  if (!isLoopbackHost(host) && !hasCockpitAuth(cfg)) {
    throw new Error(`refusing to bind cockpit to non-loopback host "${host}" without authentication configured (set auth.tokens or auth.oidc)`);
  }
  const routes = createRoutes(foreman, cfg, commentator, growth);
  return Bun.serve({
    hostname: host,
    port,
    idleTimeout: 0,
    routes,
    fetch: () => new Response("not found", { status: 404 }),
  });
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Taktfab cockpit</title>
<style>
:root{--paper:#F3F1EC;--panel:#FBFAF7;--ink:#141414;--ink2:#3D3B37;--muted:#66625B;--rule:#D6D1C7;--signal:#C93A10;--on-signal:#fff;color-scheme:light}
@media (prefers-color-scheme: dark){:root{--paper:#151411;--panel:#1D1C18;--ink:#ECE8DF;--ink2:#C9C4B9;--muted:#9E998F;--rule:#35332D;--signal:#FF6A3D;--on-signal:#151411;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif}
main{max-width:1200px;margin:0 auto;padding:16px}
header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;border-bottom:1px solid var(--ink);padding:8px 0 12px}
h1{font-size:18px;margin:0}h2{font:500 11px/1 ui-monospace,monospace;letter-spacing:.08em;text-transform:uppercase;margin:28px 0 8px;border-top:1px solid var(--ink);padding-top:12px}
.mono{font-family:ui-monospace,SFMono-Regular,monospace;font-size:12px}.muted{color:var(--muted)}
.row{display:flex;flex-wrap:wrap;gap:6px 16px;padding:10px 0;border-bottom:1px solid var(--rule);align-items:center}
button{font:inherit;min-height:40px;padding:0 14px;border-radius:4px;border:1px solid var(--ink);background:transparent;color:var(--ink);cursor:pointer}
button.primary{background:var(--ink);color:var(--paper)}button.andon{border-color:var(--signal);color:var(--signal);font-weight:600}
button.andon.on{background:var(--signal);color:var(--on-signal)}button:focus-visible{outline:2px solid var(--signal);outline-offset:2px}
.status{font-family:ui-monospace,monospace;font-size:12px}.s-waiting,.s-failed,.s-stopped{color:var(--signal)}
.grow{flex:1 1 280px;min-width:0}.empty{padding:12px 0;color:var(--muted)}
</style></head><body><main>
<header><div><h1>taktfab · {{NAME}}</h1><div class="mono muted" id="audit">audit chain: …</div></div><div><a href="/api/audit/export" style="color:inherit" class="mono">audit export</a> · {{SSO}}</div>
<button class="andon" id="andon" onclick="andon()">Andon · stop the line</button></header>
<h2>Gemba · the floor</h2><div class="mono muted" id="floorline"></div><div id="floor"></div>
<h2>Jidoka · waiting on you</h2><div id="gates"></div>
<h2>Growth line · launch kits & outbound (G4)</h2><div id="growth"></div>
<h2>Ops · deploys, runbooks & DORA</h2><div class="mono muted" id="opsline"></div><div id="ops"></div>
<h2>Runs</h2><div id="runs"></div>
<h2>Fitness ledger · which agent wins which task</h2><div class="mono muted" id="daily"></div><div id="quota"></div><div id="fitness"></div>
<h2>Memory · what the factory remembers</h2><div class="mono muted" id="memcount"></div><div id="memory"></div>
<h2>Data flow · where your data went (30 days)</h2><div class="mono muted" id="flowsum"></div><div id="flow"></div>
<h2>Live ledger</h2><div id="events"></div>
</main>
<script>
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
let stopped = false;
// auth.tokens (RBAC): the token lives in sessionStorage, taken from the URL hash
// (#token=…) once, or prompted on the first 401. Mobile: open the cockpit with the
// hash on your phone, then approve gates with one tap.
const tok = () => sessionStorage.getItem("tfab_token") || "";
if (location.hash.indexOf("#token=") === 0) { sessionStorage.setItem("tfab_token", decodeURIComponent(location.hash.slice(7))); history.replaceState(null, "", location.pathname); }
const H = () => (tok() ? { "authorization": "Bearer " + tok() } : {});
async function jfetch(url, init) {
  init = init || {};
  const r = await fetch(url, Object.assign({}, init, { headers: Object.assign({}, H(), init.headers || {}) }));
  if (r.status === 401 && !init._retry) { const t = prompt("Cockpit token (auth.tokens in factory.yaml):"); if (t) { sessionStorage.setItem("tfab_token", t); return jfetch(url, Object.assign({}, init, { _retry: true })); } }
  return r;
}
async function load() {
  const s = await (await jfetch("/api/state")).json();
  document.getElementById("audit").textContent = "audit chain: " + (s.audit.ok ? "verified · " + s.audit.count + " events" : "BROKEN at " + s.audit.brokenAt);
  const fl = await (await jfetch("/api/floor")).json();
  document.getElementById("floorline").textContent = "today " + fl.daily.day + ": $" + fl.daily.spentUsd.toFixed(2) + " of $" + fl.daily.limitUsd.toFixed(2)
    + " · " + Object.entries(fl.byStatus).map(([k, v]) => v + " " + k).join(", ") + (fl.andon ? " · ANDON PULLED" : "")
    + (fl.bench.length ? " · bench champion: " + fl.bench[0].arm + " (" + Math.round(fl.bench[0].passRate * 100) + "%)" : "")
    + (fl.kaizen ? " · last kaizen: " + fl.kaizen.forgotten + " forgotten, " + fl.kaizen.skills.length + " skill PR(s)" : "");
  document.getElementById("floor").innerHTML = fl.steps.map(st => '<div class="row"><span class="mono">' + esc(st.step) + ' (' + st.runs.length + ')</span><span class="grow">' + (st.runs.map(r => esc(r.id) + " " + esc(r.goal.slice(0, 60))).join(" · ") || '<span class="muted">idle</span>') + '</span></div>').join("")
    + (fl.patchpilot.length ? '<div class="row"><span class="mono" style="color:var(--signal)">patch pilot acted</span><span class="grow">' + fl.patchpilot.map(p => esc(p.run) + ": " + esc(p.vuln) + " in " + esc(p.package) + " (risk " + p.risk + ")").join(" · ") + '</span></div>' : "");
  stopped = s.runs.some(r => r.status === "stopped");
  const a = document.getElementById("andon"); a.classList.toggle("on", stopped); a.textContent = stopped ? "Resume the line" : "Andon · stop the line";
  document.getElementById("gates").innerHTML = s.gates.length ? s.gates.map(g => '<div class="row"><span class="mono">' + esc(g.kind) + ' · risk ' + esc(g.risk ?? "—") + '</span><span class="grow">' + esc(g.title) + (g.reasons?.length ? '<br><span class="muted">' + esc(g.reasons.join(" · ")) + '</span>' : '') + '</span><button class="primary" onclick="act(\\'' + g.id + '\\',\\'approve\\')">Approve</button><button onclick="act(\\'' + g.id + '\\',\\'reject\\')">Reject</button></div>').join("") : '<div class="empty">Nothing is waiting on you.</div>';
  const gr = fl.growth;
  document.getElementById("growth").innerHTML = gr ? (gr.drafts.map(d => '<div class="row"><span class="mono">kit ' + esc(d.run) + '</span><span class="grow">' + esc(d.kit.changelog) + '<br><span class="muted">' + esc(d.kit.launchPost.split("\\n")[0]) + '</span></span><span class="muted">' + esc(d.status) + '</span></div>').join("")
    + gr.outbound.map(o => '<div class="row"><span class="mono" style="' + (o.status === "sent" ? "" : "color:var(--signal)") + '">' + esc(o.status) + '</span><span class="grow">' + esc(o.channel) + " · " + esc(o.title) + '</span><span class="muted">' + esc(o.gate ?? "") + '</span></div>').join("")
    || '<div class="empty">No drafts yet — one appears per merged run.</div>') : '<div class="empty">Growth Line off (no growth: section / G4_external in factory.yaml).</div>';
  const ops = fl.ops;
  if (ops) {
    const d = ops.dora;
    document.getElementById("opsline").textContent = "last " + d.windowDays + "d: " + d.deploys + " deploys (" + d.deployFrequencyPerWeek + "/wk) · CFR " + (d.changeFailureRate === null ? "—" : Math.round(d.changeFailureRate * 100) + "%") + " · lead p50 " + (d.leadTimeP50Min === null ? "—" : d.leadTimeP50Min + "m") + " · MTTR p50 " + (d.mttrP50Min === null ? "—" : d.mttrP50Min + "m") + (d.rollbacks ? " · " + d.rollbacks + " rollback(s)" : "");
    document.getElementById("ops").innerHTML =
      (ops.targets.map(t => '<div class="row"><span class="mono">target ' + esc(t.name) + '</span><span class="grow muted">' + esc(t.adapter) + '</span><button onclick="opsrun(\\'__deploy__\\',\\'' + esc(t.name) + '\\')">Deploy</button></div>').join("")
      + ops.runbooks.map(r => '<div class="row"><span class="mono">runbook ' + esc(r.name) + '</span><span class="grow">' + esc(r.description ?? "") + '</span><button onclick="opsrun(\\'' + esc(r.name) + '\\',\\'' + esc(r.target ?? "prod") + '\\')">Run</button></div>').join("")
      + ops.lastDeploys.map(x => '<div class="row"><span class="mono" style="color:var(--signal)">deployed</span><span class="grow">' + esc(x.env) + " · " + esc(String(x.revision ?? "").slice(0, 10)) + ' · ' + esc(x.stages?.join("→") ?? "") + '%</span><span class="muted">' + esc(x.run) + '</span></div>').join("")
      + ops.lastRollbacks.map(x => '<div class="row"><span class="mono" style="color:var(--signal)">rollback</span><span class="grow">' + esc(String(x.detail ?? "").slice(0, 90)) + '</span><span class="muted">' + esc(x.run) + '</span></div>').join("")
      || '<div class="empty">No ops.targets / runbooks configured.</div>'));
  }
  document.getElementById("runs").innerHTML = s.runs.length ? s.runs.map(r => '<div class="row"><span class="mono">' + esc(r.id) + '</span><span class="grow">' + esc(r.goal) + (r.error ? '<br><span class="s-failed">' + esc(r.error) + '</span>' : '') + (r.line ? '<br><span class="muted">' + esc(r.line) + '</span>' : '') + (r.warnings.length ? '<br><span class="muted">' + esc(r.warnings.join(" · ")) + '</span>' : '') + '</span><span class="status s-' + r.status + '">' + esc(r.status) + (r.step ? " · " + esc(r.step) : "") + '</span><span class="mono muted">$' + r.costUsd.toFixed(2) + ' / $' + r.budgetUsd.toFixed(2) + (r.attempts ? ' · ' + r.attempts + ' attempt' + (r.attempts > 1 ? 's' : '') : '') + ' · ' + esc(r.driver) + '</span></div>').join("") : '<div class="empty">No runs yet. Start one with: tfab task "goal" --repo . --test "bun test tests" --tests tests</div>';
  document.getElementById("daily").textContent = "today " + s.daily.day + ": $" + s.daily.spentUsd.toFixed(2) + " of $" + s.daily.limitUsd.toFixed(2);
  document.getElementById("quota").innerHTML = s.quota.map(q => '<div class="row mono"><span>' + esc(q.pool) + '</span><span class="grow"><span style="display:inline-block;width:160px;height:8px;border:1px solid currentColor;vertical-align:middle"><span style="display:block;height:100%;background:' + (q.limitedUntil ? 'var(--signal)' : 'currentColor') + ';width:' + (q.limitedUntil ? 100 : q.remaining === undefined ? 0 : Math.round((1 - q.remaining) * 100)) + '%"></span></span> ' + (q.limitedUntil ? 'limited until ' + esc(new Date(q.limitedUntil).toLocaleTimeString()) : q.remaining === undefined ? q.used.runs + ' run(s) this window, limit not learned yet' : Math.round(q.remaining * 100) + '% left') + '</span><span class="muted">' + (q.resetsAt ? 'resets ' + esc(new Date(q.resetsAt).toLocaleTimeString()) : '') + '</span></div>').join("");
  document.getElementById("fitness").innerHTML = s.fitness.length ? s.fitness.map(a => '<div class="row mono"><span>' + esc(a.role) + '</span><span>' + esc(a.bucket) + '</span><span class="grow">' + esc(a.arm) + '</span><span>reward ' + (a.n ? a.meanReward.toFixed(2) : "—") + ' over ' + a.n + (a.pending ? ' (+' + a.pending + ' pending)' : '') + '</span><span class="muted">$' + a.costPerTask.toFixed(2) + '/task</span></div>').join("") : '<div class="empty">No agent runs yet.</div>';
  document.getElementById("memcount").textContent = s.memory ? s.memory.count + " memories in " + s.memory.dir + (s.memory.pending.length ? " · " + s.memory.pending.length + " memory PR(s) waiting" : "") : "memory is off";
  document.getElementById("memory").innerHTML = s.memory && s.memory.pending.length ? s.memory.pending.map(m => '<div class="row"><span class="mono">' + esc(m.scope + (m.role ? ":" + m.role : "")) + '</span><span class="grow">' + esc(m.text) + '<br><span class="muted">' + esc(m.why + " · " + m.by + (m.run ? " · " + m.run : "")) + '</span></span><button class="primary" onclick="mem(\\'' + m.id + '\\',\\'accept\\')">Keep</button><button onclick="mem(\\'' + m.id + '\\',\\'reject\\')">Discard</button></div>').join("") : "";
  document.getElementById("flowsum").textContent = s.flow.calls ? s.flow.calls + " agent calls · " + Math.round(s.flow.totalBytes / 1024) + " KB sent · labelled links in signal colour" : "";
  document.getElementById("flow").innerHTML = sankey(s.flow);
  document.getElementById("events").innerHTML = s.events.map(e => '<div class="row mono"><span class="muted">' + esc(e.ts.slice(11, 19)) + '</span><span>' + esc(e.run) + '</span><span>' + esc(e.type) + '</span><span class="muted grow">' + esc(JSON.stringify(e.data).slice(0, 140)) + '</span></div>').join("");
}
function sankey(fl) {
  if (!fl.calls) return '<div class="empty">No agent calls yet.</div>';
  const W = 760, H = 260, NW = 10, PAD = 8, LABEL = 250; // the right column's labels sit outside it
  const agents = new Set(fl.links.filter(l => ["task","instructions","repo map","memory"].includes(l.from)).map(l => l.to));
  const col = n => ["task","instructions","repo map","memory"].includes(n) ? 0 : agents.has(n) ? 1 : 2;
  const nodes = {}; for (const l of fl.links) for (const n of [l.from, l.to]) nodes[n] = nodes[n] || { n, c: col(n), in: 0, out: 0 };
  for (const l of fl.links) { nodes[l.from].out += l.bytes; nodes[l.to].in += l.bytes; }
  const cols = [0,1,2].map(c => Object.values(nodes).filter(x => x.c === c).sort((a,b) => Math.max(b.in,b.out) - Math.max(a.in,a.out)));
  const scale = Math.min(...cols.filter(c => c.length).map(c => (H - PAD * (c.length - 1)) / c.reduce((a,x) => a + Math.max(x.in, x.out), 0)));
  const X = [0, (W - LABEL - NW) / 2, W - LABEL - NW];
  cols.forEach((c, i) => { let y = 0; for (const x of c) { x.x = X[i]; x.y = y; x.h = Math.max(2, Math.max(x.in, x.out) * scale); x.oy = y; x.iy = y; y += x.h + PAD; } });
  let svg = '<svg viewBox="-4 -4 ' + (W + 8) + ' ' + (H + 8) + '" style="width:100%;max-width:' + W + 'px;height:auto;overflow:visible" role="img" aria-label="data flow">';
  for (const l of fl.links) {
    const a = nodes[l.from], b = nodes[l.to], w = Math.max(1, l.bytes * scale);
    const y0 = a.oy + w / 2, y1 = b.iy + w / 2; a.oy += w; b.iy += w;
    const x0 = a.x + NW, x1 = b.x, mx = (x0 + x1) / 2;
    const hot = l.labels.some(x => x !== "code");
    svg += '<path d="M' + x0 + ',' + y0 + ' C' + mx + ',' + y0 + ' ' + mx + ',' + y1 + ' ' + x1 + ',' + y1 + '" fill="none" stroke="' + (hot ? 'var(--signal)' : 'currentColor') + '" stroke-opacity="' + (hot ? 0.55 : 0.18) + '" stroke-width="' + w + '"><title>' + esc(l.from + ' → ' + l.to + ': ' + l.bytes + ' bytes, ' + l.calls + ' calls' + (hot ? ' · ' + l.labels.join(', ') : '')) + '</title></path>';
  }
  for (const x of Object.values(nodes)) {
    svg += '<rect x="' + x.x + '" y="' + x.y + '" width="' + NW + '" height="' + x.h + '" fill="currentColor"/>';
    svg += '<text x="' + (x.x + NW + 6) + '" y="' + (x.y + x.h / 2 + 4) + '" font-size="11" font-family="ui-monospace,monospace" fill="currentColor" stroke="var(--paper)" stroke-width="3" paint-order="stroke">' + esc(x.n.length > 40 ? x.n.slice(0, 39) + '…' : x.n) + '</text>';
  }
  return svg + '</svg>';
}
async function mem(id, action) { await jfetch("/api/memory/" + id + "/" + action, { method: "POST", headers: { "X-Taktfab": "1" } }); load(); }
async function act(id, action) { await jfetch("/api/gates/" + id + "/" + action, { method: "POST", headers: { "X-Taktfab": "1" } }); setTimeout(load, 300); }
async function andon() { await jfetch("/api/andon", { method: "POST", headers: { "X-Taktfab": "1", "content-type": "application/json" }, body: JSON.stringify({ release: stopped }) }); load(); }
async function opsrun(name, target) { const r = await jfetch("/api/ops/run/" + encodeURIComponent(name), { method: "POST", headers: { "X-Taktfab": "1", "content-type": "application/json" }, body: JSON.stringify({ target }) }); const j = await r.json(); alert(j.gate ? ("waiting at " + j.kind + " gate " + j.gate + " — approve it above") : ("started run " + j.run)); load(); }
new EventSource("/api/events" + (tok() ? "?token=" + encodeURIComponent(tok()) : "")).onmessage = () => load();
load();
</script></body></html>`;
