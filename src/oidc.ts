// OIDC client for cockpit SSO (M3 "Scales": OIDC/SSO on top of the RBAC roles;
// bearer tokens from auth.tokens keep working alongside). Authorization Code
// flow with PKCE; ID tokens are verified against the issuer's JWKS (RS256).
import type { Config } from "./config";

export interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  [k: string]: unknown;
}

const b64url = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlJson = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));

export async function discover(issuer: string): Promise<OidcDiscovery> {
  const r = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
  if (!r.ok) throw new Error(`oidc discovery failed: ${r.status}`);
  return (await r.json()) as OidcDiscovery;
}

/** PKCE pair: verifier stays on the client, only the S256 challenge goes to the IdP. */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  return { verifier, challenge: pkceChallenge(verifier) };
}

export function authorizeUrl(disc: OidcDiscovery, o: { clientId: string; redirectUri: string; state: string; challenge: string; scope?: string }): string {
  const u = new URL(disc.authorization_endpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", o.clientId);
  u.searchParams.set("redirect_uri", o.redirectUri);
  u.searchParams.set("scope", o.scope ?? "openid profile email");
  u.searchParams.set("state", o.state);
  u.searchParams.set("code_challenge", o.challenge);
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

export async function exchangeCode(disc: OidcDiscovery, o: { code: string; redirectUri: string; clientId: string; clientSecret?: string; verifier: string }): Promise<{ access_token: string; id_token: string }> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: o.code,
    redirect_uri: o.redirectUri,
    client_id: o.clientId,
    code_verifier: o.verifier,
  });
  if (o.clientSecret) body.set("client_secret", o.clientSecret);
  const r = await fetch(disc.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
  if (!r.ok) throw new Error(`oidc token exchange failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()) as any;
}

const jwkCache = new Map<string, { keys: any[]; at: number }>();

/** Verify an RS256 ID token: JWKS signature + iss/aud/exp. Returns the claims. */
export async function verifyIdToken(disc: OidcDiscovery, idToken: string, o: { clientId: string; issuer?: string; now?: number }): Promise<Record<string, any>> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("oidc: malformed id_token");
  const header = JSON.parse(atob(parts[0]!.replace(/-/g, "+").replace(/_/g, "/")));
  if (header.alg !== "RS256") throw new Error(`oidc: unsupported alg ${header.alg}`);
  let jwks = jwkCache.get(disc.jwks_uri);
  if (!jwks || Date.now() - jwks.at > 3_600_000) {
    const r = await fetch(disc.jwks_uri);
    if (!r.ok) throw new Error(`oidc: jwks fetch failed: ${r.status}`);
    jwks = { keys: (await r.json() as any).keys, at: Date.now() };
    jwkCache.set(disc.jwks_uri, jwks);
  }
  const jwk = jwks.keys.find((k: any) => k.kid === header.kid && k.kty === "RSA");
  if (!jwk) throw new Error(`oidc: no JWKS key for kid ${header.kid}`);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const sig = Uint8Array.from(atob(parts[2]!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new Error("oidc: id_token signature invalid");
  const claims = JSON.parse(atob(parts[1]!.replace(/-/g, "+").replace(/_/g, "/")));
  const now = (o.now ?? Date.now()) / 1000;
  const iss = o.issuer ?? disc.issuer;
  if (claims.iss !== iss) throw new Error(`oidc: iss ${claims.iss} != ${iss}`);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(o.clientId)) throw new Error(`oidc: aud ${claims.aud} does not include ${o.clientId}`);
  if (Number(claims.exp) < now) throw new Error("oidc: id_token expired");
  return claims;
}

const ROLE_RANK: Record<"viewer" | "approver" | "admin", number> = { viewer: 1, approver: 2, admin: 3 };

/** Map OIDC claims to a Taktfab role: auth.oidc.role_map over the role claim, highest privilege wins, default viewer. */
export function roleFromClaims(claims: Record<string, any>, oidcCfg: NonNullable<Config["auth"]["oidc"]>): "viewer" | "approver" | "admin" {
  const claim = claims[oidcCfg.roleClaim ?? "groups"];
  const values = Array.isArray(claim) ? claim.map(String) : claim !== undefined ? [String(claim)] : [];
  let best: "viewer" | "approver" | "admin" = "viewer";
  for (const [k, role] of Object.entries(oidcCfg.roleMap ?? {})) {
    if (values.includes(k) && (role === "viewer" || role === "approver" || role === "admin")) {
      if (ROLE_RANK[role] > ROLE_RANK[best]) best = role;
    }
  }
  return best;
}

/** HMAC-SHA-256 signed session cookie payload (tfab_session). */
export function signSession(payload: object, secret: string): string {
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = b64url(new Uint8Array(new Bun.CryptoHasher("sha256", secret).update(body).digest()));
  return `${body}.${sig}`;
}

export function verifySession(cookie: string, secret: string, now = Date.now()): Record<string, any> | null {
  const [body, sig] = cookie.split(".");
  if (!body || !sig) return null;
  const expect = b64url(new Uint8Array(new Bun.CryptoHasher("sha256", secret).update(body).digest()));
  if (expect !== sig) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))));
    if (Number(payload.exp ?? 0) * 1000 < now) return null;
    return payload;
  } catch { return null; }
}

/** S256 code challenge (Bun's hasher is synchronous). */
export function pkceChallenge(verifier: string): string {
  return b64url(new Uint8Array(new Bun.CryptoHasher("sha256").update(verifier).digest()));
}
