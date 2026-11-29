import { describe, expect, test } from "bun:test";
import { Commentator } from "../src/commentator";
import { Foreman } from "../src/foreman";
import { Ledger } from "../src/ledger";
import { authorizeUrl, discover, exchangeCode, pkce, pkceChallenge, roleFromClaims, signSession, verifyIdToken, verifySession } from "../src/oidc";
import { serve } from "../src/server";
import { testConfig } from "./helpers";

const enc = new TextEncoder();
const b64u = (u: Uint8Array | string) => btoa(String.fromCharCode(...(typeof u === "string" ? enc.encode(u) : u))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A fake OIDC provider: discovery, JWKS, authorize, token (real RS256-signed ID tokens). */
async function fakeIdP() {
  const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk: any = await crypto.subtle.exportKey("jwk", kp.publicKey);
  jwk.kid = "k1"; jwk.alg = "RS256"; jwk.use = "sig";
  const challenges = new Map<string, string>(); // state → challenge
  let base = "";
  const sign = async (payload: any) => {
    const data = `${b64u(JSON.stringify({ alg: "RS256", kid: "k1" }))}.${b64u(JSON.stringify(payload))}`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, enc.encode(data));
    return `${data}.${b64u(new Uint8Array(sig))}`;
  };
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url);
      base = `http://127.0.0.1:${srv.port}`;
      if (u.pathname === "/.well-known/openid-configuration") {
        return Response.json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks` });
      }
      if (u.pathname === "/jwks") return Response.json({ keys: [jwk] });
      if (u.pathname === "/authorize") {
        const state = u.searchParams.get("state")!;
        challenges.set(state, u.searchParams.get("code_challenge")!);
        const redirect = new URL(u.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "code1");
        redirect.searchParams.set("state", state);
        return new Response(null, { status: 302, headers: { location: redirect.toString() } });
      }
      if (u.pathname === "/token") {
        const form = await req.text();
        const p = new URLSearchParams(form);
        const verifier = p.get("code_verifier")!;
        // find which state this verifier belongs to (the client sent one authorize)
        const entry = [...challenges.entries()].find(([, ch]) => ch === b64u(new Uint8Array(new Bun.CryptoHasher("sha256").update(verifier).digest())));
        if (!entry) return new Response("bad verifier", { status: 400 });
        const now = Math.floor(Date.now() / 1000);
        const idToken = await sign({ iss: base, aud: "taktfab", sub: "ada", name: "Ada Lovelace", groups: ["taktfab-approver"], iat: now, exp: now + 3600 });
        return Response.json({ access_token: "at", token_type: "Bearer", id_token: idToken });
      }
      return new Response("not found", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${srv.port}`;
  return { base, sign, stop: () => srv.stop(true) };
}

describe("OIDC client (M3 SSO)", () => {
  test("discovery, PKCE challenge, authorize URL, code exchange, ID-token verification", async () => {
    const idp = await fakeIdP();
    try {
      const disc = await discover(idp.base);
      expect(disc.issuer).toBe(idp.base);
      const { verifier, challenge } = pkce();
      expect(challenge).toBe(pkceChallenge(verifier));
      expect(challenge).not.toBe(verifier);
      const url = new URL(authorizeUrl(disc, { clientId: "taktfab", redirectUri: "http://127.0.0.1:7070/callback", state: "s1", challenge }));
      expect(url.searchParams.get("code_challenge")).toBe(challenge);
      expect(url.searchParams.get("state")).toBe("s1");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");

      // full code flow against the fake IdP
      const authRes = await fetch(url.toString().replace(disc.authorization_endpoint, `${idp.base}/authorize`), { redirect: "manual" });
      const loc = new URL(authRes.headers.get("location")!);
      const code = loc.searchParams.get("code")!;
      const tok = await exchangeCode(disc, { code, redirectUri: "http://127.0.0.1:7070/callback", clientId: "taktfab", verifier });
      expect(tok.id_token).toBeTruthy();
      const claims = await verifyIdToken(disc, tok.id_token, { clientId: "taktfab" });
      expect(claims.sub).toBe("ada");
      expect(claims.groups).toEqual(["taktfab-approver"]);
      expect(roleFromClaims(claims, { issuer: idp.base, clientId: "taktfab", redirectUri: "", roleClaim: "groups", roleMap: { "taktfab-approver": "approver" } })).toBe("approver");
      expect(roleFromClaims({ sub: "x" }, { issuer: idp.base, clientId: "taktfab", redirectUri: "", roleClaim: "groups", roleMap: {} })).toBe("viewer");

      // tampered signature, wrong issuer, expired token all fail
      const [h, p] = tok.id_token.split(".");
      await expect(verifyIdToken(disc, `${h}.${p}.AAAA`, { clientId: "taktfab" })).rejects.toThrow(/signature/);
      const forged = await idp.sign({ iss: "https://evil.example", aud: "taktfab", sub: "mallory", exp: Math.floor(Date.now() / 1000) + 3600 });
      await expect(verifyIdToken(disc, forged, { clientId: "taktfab" })).rejects.toThrow(/iss/);
      const expired = await idp.sign({ iss: idp.base, aud: "taktfab", sub: "ada", exp: Math.floor(Date.now() / 1000) - 10 });
      await expect(verifyIdToken(disc, expired, { clientId: "taktfab" })).rejects.toThrow(/expired/);
      const wrongAud = await idp.sign({ iss: idp.base, aud: "other-app", sub: "ada", exp: Math.floor(Date.now() / 1000) + 3600 });
      await expect(verifyIdToken(disc, wrongAud, { clientId: "taktfab" })).rejects.toThrow(/aud/);
    } finally { idp.stop(); }
  });

  test("session cookie: sign/verify, tamper and expiry rejected", () => {
    const s = signSession({ sub: "ada", role: "approver", exp: Math.floor(Date.now() / 1000) + 3600 }, "sekret");
    expect(verifySession(s, "sekret")?.role).toBe("approver");
    expect(verifySession(s, "wrong")).toBeNull();
    expect(verifySession(s.slice(0, -2) + "xx", "sekret")).toBeNull();
    const old = signSession({ sub: "ada", role: "admin", exp: Math.floor(Date.now() / 1000) - 5 }, "sekret");
    expect(verifySession(old, "sekret")).toBeNull();
  });
});

describe("cockpit SSO end-to-end (fake IdP)", () => {
  test("/login → IdP → /callback sets a session cookie that authorizes the API by role", async () => {
    const idp = await fakeIdP();
    let srv: any;
    try {
      const cfg = testConfig({
        auth: {
          oidc: { issuer: idp.base, client_id: "taktfab", redirect_uri: "http://127.0.0.1:7070/callback", role_claim: "groups", role_map: { "taktfab-approver": "approver" } },
          session_secret: "test-session-secret",
        },
      });
      const ledger = new Ledger(":memory:");
      ledger.append("r_sso", "task.created", { spec: { goal: "g", repo: ".", testCmd: "t", testDir: "test" }, base: "main", budgetUsd: 3 });
      ledger.append("r_sso", "gate.opened", { gate: "g2-sso", kind: "G2", title: "Merge", risk: 5 });
      const foreman = new Foreman(ledger, cfg);
      srv = serve(foreman, cfg, 0, new Commentator(), null);
      const base = `http://127.0.0.1:${srv.port}`;

      expect((await fetch(`${base}/api/state`)).status).toBe(401); // fail-closed with oidc on
      const login = await fetch(`${base}/login`, { redirect: "manual" });
      expect(login.status).toBe(302);
      const authUrl = new URL(login.headers.get("location")!);
      expect(authUrl.origin + authUrl.pathname).toBe(`${idp.base}/authorize`);
      const state = authUrl.searchParams.get("state")!;
      // the IdP authorizes (registers the PKCE challenge) and redirects back with a code
      const idpRes = await fetch(authUrl.toString(), { redirect: "manual" });
      const backUrl = new URL(idpRes.headers.get("location")!);
      const code = backUrl.searchParams.get("code")!;
      const back = await fetch(`${base}/callback?code=${code}&state=${state}`, { redirect: "manual" });
      expect(back.status).toBe(302);
      const cookie = (back.headers.get("set-cookie") ?? "").split(";")[0]!;
      expect(cookie.startsWith("tfab_session=")).toBe(true);
      // the session cookie authorizes by role: approver can read and approve
      expect((await fetch(`${base}/api/state`, { headers: { cookie } })).status).toBe(200);
      const ap = await fetch(`${base}/api/gates/g2-sso/approve`, { method: "POST", headers: { cookie, "x-taktfab": "1" } });
      expect(ap.status).toBe(202);
      // tampered cookie is rejected
      expect((await fetch(`${base}/api/state`, { headers: { cookie: cookie.slice(0, -3) + "aaa" } })).status).toBe(401);
      // bad state is rejected
      expect((await fetch(`${base}/callback?code=x&state=bogus`)).status).toBe(400);
    } finally { srv?.stop(true); idp.stop(); }
  });
});
