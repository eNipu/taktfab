// SAML 2.0 service provider (M4 "Harden", W10): auth.saml puts /saml/metadata,
// /saml/login and /saml/acs on the cockpit. Zero-dependency: XML is handled with
// a small balanced-tag scanner, signatures verified with WebCrypto
// (RSASSA-PKCS1-v1_5 + SHA-256) against the configured IdP certificate.
//
// Supported profile (the common one): a Response- or Assertion-level signature
// with only the enveloped-signature transform — the signed bytes are the
// element exactly as it appears in the document, and the reference digest is
// SHA-256 of that element. No exc-c14n / XPath transforms.
import type { SamlConfig } from "./config";

export type Role = "viewer" | "approver" | "admin";

/** SAML 2.0 SP is experimental and disabled by default (no exc-c14n / XPath / XSW defenses). */
export function samlEnabled(): boolean {
  return process.env.TFAB_ALLOW_EXPERIMENTAL_SAML === "1";
}

/** Fail closed if auth.saml is enabled without explicit opt-in via TFAB_ALLOW_EXPERIMENTAL_SAML=1. */
export function assertSamlAllowed(): void {
  if (!samlEnabled()) {
    throw new Error(
      "auth.saml is experimental and disabled by default (use auth.oidc for SSO, or set TFAB_ALLOW_EXPERIMENTAL_SAML=1 to opt in)",
    );
  }
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------- tiny XML scanner ----------

/** Start tags of a (possibly namespace-prefixed) element: `<samlp:Response …>`. */
export function findElements(xml: string, localName: string): Array<{ attrs: Record<string, string>; start: number; openEnd: number }> {
  const out: Array<{ attrs: Record<string, string>; start: number; openEnd: number }> = [];
  const re = new RegExp(`<([\\w.-]+:)?${localName}(\\s[^>]*?)?(/?)>`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const attrs: Record<string, string> = {};
    const attrRe = /([\w.-]+:)?([\w.-]+)="([^"]*)"/g;
    let a: RegExpExecArray | null;
    while ((a = attrRe.exec(m[2] ?? ""))) attrs[a[2]!] = a[3]!;
    out.push({ attrs, start: m.index, openEnd: m.index + m[0].length });
  }
  return out;
}

/** Raw bytes of the element starting at `start` (a start tag of localName), tags balanced. */
export function extractElement(xml: string, start: number, localName: string): string | null {
  const openRe = new RegExp(`<([\\w.-]+:)?${localName}(\\s[^>]*?)?(/?)>`, "g");
  const closeRe = new RegExp(`</([\\w.-]+:)?${localName}>`, "g");
  let depth = 0;
  let pos = start;
  while (pos < xml.length) {
    openRe.lastIndex = pos;
    closeRe.lastIndex = pos;
    const o = openRe.exec(xml);
    const c = closeRe.exec(xml);
    if (!c) return null;
    if (o && o.index <= c.index) {
      if (o[3] !== "/") depth++;
      pos = o.index + o[0].length;
    } else {
      depth--;
      pos = c.index + c[0].length;
      if (depth === 0) return xml.slice(start, pos);
    }
  }
  return null;
}

/** Raw bytes of the element (localName, any prefix) whose Id/ID attribute is `id`; falls back to the first element. */
export function extractElementById(xml: string, localName: string, id: string): string | null {
  const els = findElements(xml, localName);
  const el = els.find((e) => e.attrs.Id === id || e.attrs.ID === id) ?? els[0];
  return el ? extractElement(xml, el.start, localName) : null;
}

/** The text content of the first element with localName after `from`. */
export function textOf(xml: string, localName: string, from = 0): string | undefined {
  const m = new RegExp(`<([\\w.-]+:)?${localName}[^>]*>([^<]*)</([\\w.-]+:)?${localName}>`).exec(xml.slice(from));
  return m?.[2];
}

// ---------- SP side ----------

export function spMetadata(s: SamlConfig): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${escAttr(s.entityId)}">
  <SPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol" AuthnRequestsSigned="false" WantAssertionsSigned="true">
    <NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified</NameIDFormat>
    <AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${escAttr(s.acsUrl)}" index="0" isDefault="true"/>
  </SPSSODescriptor>
</EntityDescriptor>`;
}

export async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  try {
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw" as CompressionFormat));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
}

export async function inflate(data: Uint8Array): Promise<string> {
  for (const fmt of ["deflate-raw", "deflate"] as CompressionFormat[]) {
    try {
      const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream(fmt));
      return dec.decode(await new Response(stream).arrayBuffer());
    } catch { /* try the next format */ }
  }
  return dec.decode(data); // maybe it was not compressed
}

/** The IdP redirect URL carrying the AuthnRequest (HTTP-Redirect binding: deflate + base64). */
export async function loginRedirect(s: SamlConfig, relayState = "/"): Promise<string> {
  const id = `_${crypto.randomUUID().replace(/-/g, "")}`;
  const xml = `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${new Date().toISOString()}" Destination="${escAttr(s.idpSsoUrl)}" AssertionConsumerServiceURL="${escAttr(s.acsUrl)}" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"><saml:Issuer>${escXml(s.entityId)}</saml:Issuer></samlp:AuthnRequest>`;
  const u = new URL(s.idpSsoUrl);
  u.searchParams.set("SAMLRequest", b64(await deflateRaw(enc.encode(xml))));
  u.searchParams.set("RelayState", relayState);
  return u.toString();
}

// ---------- ACS: verify the Response ----------

export interface SamlClaims {
  nameId: string;
  attributes: Record<string, string[]>;
  role: Role;
}

async function pemToKey(certPem: string): Promise<CryptoKey> {
  const b64 = certPem.replace(/-----BEGIN CERTIFICATE-----/, "").replace(/-----END CERTIFICATE-----/, "").replace(/\s+/g, "");
  return crypto.subtle.importKey("spki", unb64(b64), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
}

/**
 * Verify a base64 SAML Response and return its claims. Checks: XML signature
 * over the referenced element (RSA-SHA256 with the IdP certificate), the
 * reference digest (SHA-256), Destination, Status, Conditions
 * (NotBefore/NotOnOrAfter) and AudienceRestriction. Throws on any failure —
 * the ACS never trusts an unverified response.
 */
export async function verifySamlResponse(responseB64: string, s: SamlConfig, now = Date.now()): Promise<SamlClaims> {
  const xml = dec.decode(unb64(responseB64));
  const resp = findElements(xml, "Response")[0];
  if (!resp) throw new Error("saml: no Response element");
  if (resp.attrs.Destination && resp.attrs.Destination !== s.acsUrl) throw new Error(`saml: Destination ${resp.attrs.Destination} != ${s.acsUrl}`);
  const status = findElements(xml, "StatusCode")[0];
  if (status && status.attrs.Value && !status.attrs.Value.endsWith(":Success")) throw new Error(`saml: status ${status.attrs.Value} is not Success`);

  // Signature: Response-level or Assertion-level — whichever the Reference points at
  const sig = findElements(xml, "Signature")[0];
  if (!sig) throw new Error("saml: no Signature on Response or Assertion");
  const sigXml = extractElement(xml, sig.start, "Signature");
  if (!sigXml) throw new Error("saml: could not extract the Signature element");
  const si = findElements(sigXml, "SignedInfo")[0];
  if (!si) throw new Error("saml: no SignedInfo");
  const signedInfo = extractElement(sigXml, si.start, "SignedInfo")!;

  // Reference → digest over the referenced element. With the enveloped-signature
  // transform (the standard profile) the Signature element is removed first.
  const refEl = findElements(signedInfo, "Reference")[0];
  const refUri = (refEl?.attrs.URI ?? "").replace(/^#/, "");
  const digestExpected = textOf(signedInfo, "DigestValue")?.trim();
  if (!refUri || !digestExpected) throw new Error("saml: malformed SignedInfo (no Reference/DigestValue)");
  const referenced = extractElementById(xml, "Response", refUri) ?? extractElementById(xml, "Assertion", refUri);
  if (!referenced) throw new Error(`saml: reference URI #${refUri} not found`);
  const refXml = refEl ? extractElement(signedInfo, refEl.start, "Reference") ?? "" : "";
  const enveloped = refXml.includes("enveloped-signature");
  const digestTarget = enveloped ? referenced.replace(sigXml, "") : referenced;
  if (new Bun.CryptoHasher("sha256").update(digestTarget).digest("hex") !== digestExpected) {
    throw new Error("saml: reference digest mismatch (the signed content was changed)");
  }

  // SignatureValue over the SignedInfo bytes
  const sigValue = textOf(sigXml, "SignatureValue")?.replace(/\s+/g, "");
  if (!sigValue) throw new Error("saml: no SignatureValue");
  const key = await pemToKey(s.certificate);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, unb64(sigValue), enc.encode(signedInfo));
  if (!ok) throw new Error("saml: signature invalid (wrong certificate or tampered response)");

  // Conditions + audience
  const cond = findElements(xml, "Conditions")[0];
  if (cond) {
    if (cond.attrs.NotBefore && now < Date.parse(cond.attrs.NotBefore) - 60_000) throw new Error("saml: assertion not yet valid (NotBefore)");
    if (cond.attrs.NotOnOrAfter && now > Date.parse(cond.attrs.NotOnOrAfter) + 60_000) throw new Error("saml: assertion expired (NotOnOrAfter)");
  }
  const audience = textOf(xml, "Audience");
  if (audience && audience !== s.entityId) throw new Error(`saml: Audience ${audience} != ${s.entityId}`);

  // claims
  const nameId = textOf(xml, "NameID");
  if (!nameId) throw new Error("saml: no NameID");
  const attributes: Record<string, string[]> = {};
  for (const a of findElements(xml, "Attribute")) {
    const el = extractElement(xml, a.start, "Attribute") ?? "";
    const values = [...el.matchAll(/<([\w.-]+:)?AttributeValue[^>]*>([^<]*)<\/([\w.-]+:)?AttributeValue>/g)].map((m) => m[2]!);
    (attributes[a.attrs.Name ?? ""] ??= []).push(...values);
  }
  const claimValues = attributes[s.roleAttribute] ?? [];
  let role: Role = "viewer";
  for (const [k, r] of Object.entries(s.roleMap)) if (claimValues.includes(k)) { role = r; break; }
  return { nameId, attributes, role };
}

const escXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string) => escXml(s).replace(/"/g, "&quot;");
