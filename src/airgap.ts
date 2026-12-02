// Air-gapped mode (factory.airgapped: true, M4 "Harden"). No connection to a
// public host anywhere in the config: providers, memory index, growth backends,
// push notifications, SSO issuer, queue, deploy targets, egress allowlist.
// Enforced three ways: lint PY026 on the config, network: "none" forced on every
// bay (config.ts), and routing implicitly local-only (foreman kit step).
import type { Config } from "./config";

/** Loopback, link-local, RFC-1918, ULA, .local/.internal/.lan, and single-label internal service names are not public. */
export function isPublicHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h === "::1" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")) return false;
  if (h.includes(":") && (h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd"))) return false; // IPv6 link-local / ULA only
  if (!h.includes(".") && !h.includes(":") && !/^\d+$/.test(h) && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(h)) return false; // single-label RFC-1123 Compose/internal hostname (reject decimal IPs)
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 169 && b === 254) return false; // link-local
    return true;
  }
  return true; // any other hostname resolves via DNS = potentially public
}

export function urlHost(u?: string): string | undefined {
  if (!u) return undefined;
  try {
    return new URL(u).hostname;
  } catch {
    return undefined;
  }
}

export function isPublicUrl(u?: string): boolean {
  const h = urlHost(u);
  return h !== undefined && isPublicHost(h);
}

/** Strip credentials from a URL before including it in PY026 lint/error output. */
function redactUrl(u: string): string {
  try {
    const p = new URL(u);
    if (p.username || p.password) { p.username = ""; p.password = ""; }
    return p.toString();
  } catch {
    return u.replace(/\/\/[^/@]+@/, "//<redacted>@");
  }
}

/** Every configured endpoint that points at a public host while air-gapped. */
export function airgapViolations(cfg: Config): string[] {
  const out: string[] = [];
  const check = (what: string, u?: string) => {
    if (u && isPublicUrl(u)) out.push(`${what}: ${redactUrl(u)} — public host while factory.airgapped is true (loopback/LAN only)`);
  };
  const raw = cfg.raw ?? {};
  for (const [name, p] of Object.entries<any>(raw.providers ?? {})) {
    if (name === "token_router" || name === "harnesses") continue; // keys and harness specs, not endpoints
    for (const e of Array.isArray(p) ? p : [p]) check(`providers.${name}.endpoint`, e?.endpoint);
  }
  check("memory.index.url", cfg.memory.index?.url);
  check("growth.postiz.url", cfg.growth.postizUrl);
  check("growth.twenty.url", cfg.growth.twentyUrl);
  check("growth.posthog.host", cfg.growth.posthog?.host);
  check("growth.eval.endpoint", cfg.growth.eval.endpoint);
  check("notify.ntfy.url", cfg.notify.ntfy?.url);
  check("auth.oidc.issuer", cfg.auth.oidc?.issuer);
  check("auth.saml.idp.sso_url", cfg.auth.saml?.idpSsoUrl ?? raw.auth?.saml?.idp?.sso_url);
  if (/^postgres(ql)?:\/\//i.test(cfg.storeUrl)) check("state.store", cfg.storeUrl);
  if (cfg.queue.driver === "nats") check("queue.url", cfg.queue.url);
  for (const [name, t] of Object.entries(cfg.ops.targets)) {
    check(`ops.targets.${name}.url`, t.url);
    check(`ops.targets.${name}.health_url`, t.healthUrl);
    check(`ops.targets.${name}.error_rate_url`, t.errorRateUrl);
  }
  for (const h of cfg.egressAllow) if (isPublicHost(h)) out.push(`runtime.defaults.egress_allow: "${h}" is a public host while air-gapped`);
  return out;
}
