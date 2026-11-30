import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Commentator } from "../src/commentator";
import { Foreman } from "../src/foreman";
import { Ledger } from "../src/ledger";
import { ScimProvisioner } from "../src/scim";
import { serve } from "../src/server";
import { testConfig, tmp } from "./helpers";

const scimCfg = (overrides: any = {}) => testConfig({
  auth: {
    scim: { bearer_token: "scim-secret", issue_tokens: true, role_claim: "groups", role_map: { "taktfab-admin": "admin", "taktfab-approver": "approver" } },
    session_secret: "s3",
    ...overrides,
  },
});

describe("M4 SCIM provisioner", () => {
  test("users CRUD, role mapping by group, token issued once and looked up by hash", () => {
    const cfg = scimCfg();
    const p = new ScimProvisioner(cfg, join(tmp("scim-"), "scim.json"));
    const { user, token } = p.createUser({ userName: "ada", displayName: "Ada", name: { givenName: "Ada", familyName: "L" }, emails: [{ value: "ada@x.com", primary: true }] });
    expect(user.id).toMatch(/^u-/);
    expect(token).toMatch(/^tfab-scim-/);
    expect(user.tokenHash).toBe(new Bun.CryptoHasher("sha256").update(token!).digest("hex"));
    expect(p.roleFor(user)).toBe("viewer"); // no groups yet

    const g = p.createGroup("taktfab-admin");
    p.patchGroup(g.id, { Operations: [{ op: "add", value: [{ value: user.id }] }] });
    expect(p.getUser(user.id)!.groups).toContain(g.id);
    expect(p.roleFor(p.getUser(user.id)!)).toBe("admin");

    // token lookup works only for the exact token
    expect(p.tokenLookup(token!)).toEqual({ name: "ada", role: "admin" });
    expect(p.tokenLookup("tfab-scim-wrong")).toBeUndefined();

    // duplicate userName refused; PATCH active=false disables the token; DELETE removes
    expect(() => p.createUser({ userName: "Ada" })).toThrow(/already exists/);
    p.updateUser(user.id, { Operations: [{ path: "active", value: false }] }, true);
    expect(p.getUser(user.id)!.active).toBe(false);
    expect(p.tokenLookup(token!)).toBeUndefined();
    p.deleteUser(user.id);
    expect(p.getUser(user.id)).toBeUndefined();
    expect(p.getGroup(g.id)!.members).toEqual([]);

    // list filter by userName
    p.createUser({ userName: "bob" });
    expect(p.listUsers('userName eq "ada"').total).toBe(0);
    expect(p.listUsers('userName eq "bob"').total).toBe(1);
  });
});

describe("M4 SCIM over HTTP (cockpit routes)", () => {
  test("bearer-protected /scim/v2: create user → token works on /api/state as admin; wrong bearer 401", async () => {
    const cfg = scimCfg();
    const ledger = new Ledger(":memory:");
    ledger.append("r1", "task.created", { spec: { goal: "g", repo: ".", testCmd: "t", testDir: "t" }, base: "main", budgetUsd: 3 });
    const foreman = new Foreman(ledger, cfg);
    const srv = serve(foreman, cfg, 0, new Commentator(), null);
    const base = `http://127.0.0.1:${srv.port}`;
    const H = { authorization: "Bearer scim-secret", "content-type": "application/json" };
    try {
      // fail-closed: scim configured means no anonymous access
      expect((await fetch(`${base}/api/state`)).status).toBe(401);
      expect((await fetch(`${base}/scim/v2/Users`)).status).toBe(401);
      expect((await fetch(`${base}/scim/v2/Users`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);

      const g = await (await fetch(`${base}/scim/v2/Groups`, { method: "POST", headers: H, body: JSON.stringify({ displayName: "taktfab-admin" }) })).json();
      const cu = await fetch(`${base}/scim/v2/Users`, { method: "POST", headers: H, body: JSON.stringify({ userName: "ada", groups: [{ value: g.id }] }) });
      expect(cu.status).toBe(201);
      const created = await cu.json();
      const token = created["urn:taktfab:params:scim:token"];
      expect(token).toMatch(/^tfab-scim-/);

      // the SCIM-issued token authorizes the cockpit API with the group's role (admin)
      const st = await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${token}` } });
      expect(st.status).toBe(200);
      // admin can hit the admin-only audit export
      const ax = await fetch(`${base}/api/audit/export`, { headers: { authorization: `Bearer ${token}` } });
      expect(ax.status).toBe(200);

      // group membership via PATCH; list; delete
      const bob = await (await fetch(`${base}/scim/v2/Users`, { method: "POST", headers: H, body: JSON.stringify({ userName: "bob" }) })).json();
      await fetch(`${base}/scim/v2/Groups/${g.id}`, { method: "PATCH", headers: H, body: JSON.stringify({ Operations: [{ op: "add", value: [{ value: bob.id }] }] }) });
      const list = await (await fetch(`${base}/scim/v2/Users`, { headers: H })).json();
      expect(list.totalResults).toBe(2);
      // bob is in taktfab-admin → his token is admin too
      const bobTok = bob["urn:taktfab:params:scim:token"];
      expect((await fetch(`${base}/api/audit/export`, { headers: { authorization: `Bearer ${bobTok}` } })).status).toBe(200);
      expect((await fetch(`${base}/scim/v2/Users/${bob.id}`, { method: "DELETE", headers: H })).status).toBe(204);
      expect((await fetch(`${base}/scim/v2/Users/${bob.id}`, { headers: H })).status).toBe(404);
    } finally { srv.stop(true); }
  });
});
