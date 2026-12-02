import { describe, expect, test } from "bun:test";
import { Commentator } from "../src/commentator";
import { Foreman } from "../src/foreman";
import { Ledger } from "../src/ledger";
import { inflate, loginRedirect, spMetadata, verifySamlResponse } from "../src/saml";
import { serve } from "../src/server";
import { testConfig } from "./helpers";

const enc = new TextEncoder();
const b64 = (u: Uint8Array | string) => btoa(String.fromCharCode(...(typeof u === "string" ? enc.encode(u) : u)));

/** A fake SAML IdP: an RSA keypair, a PEM certificate, and a Response builder that
 *  signs exactly the way the SP verifies (enveloped-signature: digest over the
 *  Response without the Signature element, RSA-SHA256 over the SignedInfo). */
async function fakeIdP() {
  const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", kp.publicKey));
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64(spki).match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----`;

  async function signResponse(o: { id: string; dest: string; audience: string; nameId: string; groups: string[]; notBefore?: string; notOnOrAfter?: string; omitSignature?: boolean; tamperDigest?: boolean }): Promise<string> {
    const now = new Date();
    const iso = (d: Date) => d.toISOString();
    const nb = o.notBefore ?? iso(new Date(now.getTime() - 60_000));
    const noa = o.notOnOrAfter ?? iso(new Date(now.getTime() + 3600_000));
    // the Response WITHOUT the Signature element — this is what the enveloped transform digests
    const core = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${o.id}" Version="2.0" IssueInstant="${iso(now)}" Destination="${o.dest}">`
      + `<saml:Issuer>https://idp.example.com</saml:Issuer>`
      + `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`
      + `<saml:Assertion ID="_a1" Version="2.0" IssueInstant="${iso(now)}">`
      + `<saml:Issuer>https://idp.example.com</saml:Issuer>`
      + `<saml:Subject><saml:NameID>${o.nameId}</saml:NameID></saml:Subject>`
      + `<saml:Conditions NotBefore="${nb}" NotOnOrAfter="${noa}"><saml:AudienceRestriction><saml:Audience>${o.audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
      + `<saml:AttributeStatement>${o.groups.map((g) => `<saml:Attribute Name="groups"><saml:AttributeValue>${g}</saml:AttributeValue></saml:Attribute>`).join("")}</saml:AttributeStatement>`
      + `</saml:Assertion>`
      + `</samlp:Response>`;
    if (o.omitSignature) return b64(core);
    const digest = new Bun.CryptoHasher("sha256").update(core).digest("hex");
    const signedInfo = `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/><ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/><ds:Reference URI="#${o.id}"><ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/></ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/><ds:DigestValue>${o.tamperDigest ? "00" + digest.slice(2) : digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, enc.encode(signedInfo));
    const signature = `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${signedInfo}<ds:SignatureValue>${b64(new Uint8Array(sig))}</ds:SignatureValue><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${b64(spki)}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></ds:Signature>`;
    return b64(core.replace("</samlp:Response>", `${signature}</samlp:Response>`));
  }
  return { certPem, signResponse, privateKey: kp.privateKey };
}

/** Normalized SamlConfig (what verifySamlResponse/spMetadata take). */
const SAML = (certPem: string, acsUrl = "http://127.0.0.1:7070/saml/acs") => ({
  entityId: "https://cockpit.example.com",
  acsUrl,
  idpSsoUrl: "https://idp.example.com/sso",
  idpEntityId: "https://idp.example.com",
  certificate: certPem,
  roleAttribute: "groups",
  roleMap: { "taktfab-admin": "admin", "taktfab-approver": "approver" } as Record<string, "viewer" | "approver" | "admin">,
});

/** Raw factory.yaml auth.saml shape (what normalize() turns into the above). */
const SAML_RAW = (certPem: string, acsUrl: string) => ({
  entity_id: "https://cockpit.example.com",
  acs_url: acsUrl,
  idp: { sso_url: "https://idp.example.com/sso", entity_id: "https://idp.example.com", certificate: certPem },
  role_attribute: "groups",
  role_map: { "taktfab-admin": "admin", "taktfab-approver": "approver" },
});

describe("M4 SAML SP", () => {
  test("metadata XML carries entityID + ACS; AuthnRequest redirect inflates to the issuer", async () => {
    const idp = await fakeIdP();
    const s = SAML(idp.certPem) as any;
    const md = spMetadata(s);
    expect(md).toContain('entityID="https://cockpit.example.com"');
    expect(md).toContain('Location="http://127.0.0.1:7070/saml/acs"');
    const url = await loginRedirect(s, "/");
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://idp.example.com/sso");
    const req = u.searchParams.get("SAMLRequest")!;
    const xml = await inflate(Uint8Array.from(atob(req), (c) => c.charCodeAt(0)));
    expect(xml).toContain("AuthnRequest");
    expect(xml).toContain("https://cockpit.example.com");
    expect(xml).toContain('AssertionConsumerServiceURL="http://127.0.0.1:7070/saml/acs"');
  });

  test("verifySamlResponse: valid signed response → claims + role; tamper/unsigned/expired/wrong-audience all rejected", async () => {
    const idp = await fakeIdP();
    const s = SAML(idp.certPem) as any;
    const good = await idp.signResponse({ id: "_r1", dest: s.acsUrl, audience: s.entityId, nameId: "ada@x.com", groups: ["taktfab-admin"] });
    const claims = await verifySamlResponse(good, s);
    expect(claims.nameId).toBe("ada@x.com");
    expect(claims.attributes.groups).toEqual(["taktfab-admin"]);
    expect(claims.role).toBe("admin");

    const viewer = await idp.signResponse({ id: "_r2", dest: s.acsUrl, audience: s.entityId, nameId: "bob@x.com", groups: ["other"] });
    expect((await verifySamlResponse(viewer, s)).role).toBe("viewer");

    // tampered digest (content changed after signing)
    const tampered = await idp.signResponse({ id: "_r3", dest: s.acsUrl, audience: s.entityId, nameId: "mallory@x.com", groups: ["taktfab-admin"], tamperDigest: true });
    await expect(verifySamlResponse(tampered, s)).rejects.toThrow(/digest mismatch/);
    // unsigned
    const unsigned = await idp.signResponse({ id: "_r4", dest: s.acsUrl, audience: s.entityId, nameId: "x", groups: [], omitSignature: true });
    await expect(verifySamlResponse(unsigned, s)).rejects.toThrow(/no Signature/);
    // expired
    const expired = await idp.signResponse({ id: "_r5", dest: s.acsUrl, audience: s.entityId, nameId: "x", groups: [], notOnOrAfter: new Date(Date.now() - 3600_000).toISOString() });
    await expect(verifySamlResponse(expired, s)).rejects.toThrow(/expired/);
    // wrong audience
    const wrongAud = await idp.signResponse({ id: "_r6", dest: s.acsUrl, audience: "https://other-sp.example.com", nameId: "x", groups: [] });
    await expect(verifySamlResponse(wrongAud, s)).rejects.toThrow(/Audience/);
    // wrong destination
    const wrongDest = await idp.signResponse({ id: "_r7", dest: "http://127.0.0.1:9999/saml/acs", audience: s.entityId, nameId: "x", groups: [] });
    await expect(verifySamlResponse(wrongDest, s)).rejects.toThrow(/Destination/);
    // signed by a different key than the configured certificate
    const other = await fakeIdP();
    const forged = await other.signResponse({ id: "_r8", dest: s.acsUrl, audience: s.entityId, nameId: "evil", groups: ["taktfab-admin"] });
    await expect(verifySamlResponse(forged, s)).rejects.toThrow(/signature invalid/);
  });

  test("cockpit /saml/metadata, /saml/login redirect, /saml/acs sets a session cookie that authorizes by role", async () => {
    const prev = process.env.TFAB_ALLOW_EXPERIMENTAL_SAML;
    process.env.TFAB_ALLOW_EXPERIMENTAL_SAML = "1";
    const idp = await fakeIdP();
    const cfg = testConfig({
      auth: { saml: SAML_RAW(idp.certPem, "http://127.0.0.1:7070/saml/acs"), session_secret: "sess-secret" },
    });
    const ledger = new Ledger(":memory:");
    ledger.append("r1", "task.created", { spec: { goal: "g", repo: ".", testCmd: "t", testDir: "t" }, base: "main", budgetUsd: 3 });
    ledger.append("r1", "gate.opened", { gate: "g2-x", kind: "G2", title: "Merge", risk: 5 });
    const foreman = new Foreman(ledger, cfg);
    let srv: ReturnType<typeof serve> | undefined;
    try {
      srv = serve(foreman, cfg, 0, new Commentator(), null);
      const base = `http://127.0.0.1:${srv.port}`;
      cfg.auth.saml!.acsUrl = `${base}/saml/acs`; // the server got a random port
      // fail-closed with saml configured
      expect((await fetch(`${base}/api/state`)).status).toBe(401);
      // metadata
      const md = await (await fetch(`${base}/saml/metadata`)).text();
      expect(md).toContain("SPSSODescriptor");
      // login → 302 to the IdP with a SAMLRequest
      const login = await fetch(`${base}/saml/login`, { redirect: "manual" });
      expect(login.status).toBe(302);
      const loc = new URL(login.headers.get("location")!);
      expect(loc.origin + loc.pathname).toBe("https://idp.example.com/sso");
      expect(loc.searchParams.get("SAMLRequest")).toBeTruthy();
      // ACS with a valid signed response → session cookie
      const saml = SAML(idp.certPem, `${base}/saml/acs`);
      const resp = await idp.signResponse({ id: "_acs1", dest: saml.acsUrl, audience: saml.entityId, nameId: "ada@x.com", groups: ["taktfab-approver"] });
      const form = new URLSearchParams({ SAMLResponse: resp, RelayState: "/" });
      const acs = await fetch(`${base}/saml/acs`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form, redirect: "manual" });
      expect(acs.status).toBe(302);
      const cookie = (acs.headers.get("set-cookie") ?? "").split(";")[0]!;
      expect(cookie.startsWith("tfab_session=")).toBe(true);
      // approver session can read and approve, but not export audit (admin)
      expect((await fetch(`${base}/api/state`, { headers: { cookie } })).status).toBe(200);
      expect((await fetch(`${base}/api/gates/g2-x/approve`, { method: "POST", headers: { cookie, "x-taktfab": "1" } })).status).toBe(202);
      expect((await fetch(`${base}/api/audit/export`, { headers: { cookie } })).status).toBe(401);
      // a forged response is rejected at the ACS
      const other = await fakeIdP();
      const forged = await other.signResponse({ id: "_acs2", dest: saml.acsUrl, audience: saml.entityId, nameId: "evil", groups: ["taktfab-admin"] });
      const bad = await fetch(`${base}/saml/acs`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ SAMLResponse: forged }) });
      expect(bad.status).toBe(401);
    } finally {
      srv?.stop(true);
      if (prev === undefined) delete process.env.TFAB_ALLOW_EXPERIMENTAL_SAML;
      else process.env.TFAB_ALLOW_EXPERIMENTAL_SAML = prev;
    }
  });
});
