// Policy packs (M4 "Harden", W10): compliance requirements as lint rules.
// `policy_packs: [soc2, iso27001, hipaa]` in factory.yaml makes every `tfab lint`
// (and therefore every `tfab task`, which refuses on lint errors) enforce them;
// `tfab lint --pack soc2` checks one pack ad hoc. A rule returns a message when
// the config violates it, null when it complies.
import { airgapViolations } from "./airgap";
import type { Config } from "./config";

/** Structurally identical to lint.ts's Finding (kept separate to avoid an import cycle). */
export interface PackFinding {
  id: string;
  level: "error" | "warn";
  message: string;
}

export interface PolicyPack {
  id: string;
  title: string;
  description: string;
  rules: Array<{ id: string; level: "error" | "warn"; check: (cfg: Config) => string | null }>;
}

const hasCockpitAuth = (cfg: Config) =>
  cfg.auth.tokens.length > 0 || !!cfg.auth.oidc || !!cfg.auth.scim || !!cfg.auth.saml;

export const PACKS: Record<string, PolicyPack> = {
  soc2: {
    id: "soc2",
    title: "SOC 2 (Trust Services Criteria, subset)",
    description: "Access control, audit trail, monitoring and change management for the cockpit and the line.",
    rules: [
      {
        id: "SOC2-CC6.1", level: "error",
        check: (cfg) => hasCockpitAuth(cfg) ? null : "no cockpit authentication configured: add auth.tokens, auth.oidc, auth.scim or auth.saml (an open cockpit fails CC6.1)",
      },
      {
        id: "SOC2-CC6.6", level: "error",
        check: (cfg) => cfg.audit.signingKey ? null : "audit.signing_key is not set: audit exports (tfab audit export) are unsigned, so their integrity cannot be proven (CC6.6)",
      },
      {
        id: "SOC2-CC7.2", level: "error",
        check: (cfg) => cfg.security.scanners.length ? null : "security.scanners is empty: changes merge without a security scan (CC7.2 monitoring)",
      },
      {
        id: "SOC2-CC8.1", level: "error",
        check: (cfg) => (cfg.g2AutoBelow <= 50 && cfg.g3AutoBelow <= 50) ? null : `auto-approval thresholds too high (G2 ${cfg.g2AutoBelow}, G3 ${cfg.g3AutoBelow}): changes above risk 50 include production and sensitive paths (CC8.1 change management)`,
      },
    ],
  },
  iso27001: {
    id: "iso27001",
    title: "ISO/IEC 27001:2022 (Annex A subset)",
    description: "Inventory of MCP servers pinned, logging and alerting via gates, and air-gap consistency.",
    rules: [
      {
        id: "ISO-A.8.2", level: "error",
        check: (cfg) => cfg.mcpServers.every((u) => u.pin) ? null : `MCP servers without a pin: ${cfg.mcpServers.filter((u) => !u.pin).map((u) => u.name).join(", ") || "none"} — an unpinned server can change its tools silently (A.8.2 privileged utility programs; see PY009)`,
      },
      {
        id: "ISO-A.8.15", level: "warn",
        check: (cfg) => cfg.notify.ntfy ? null : "no notify.ntfy: gates are only visible in the cockpit, nobody is alerted (A.8.15 logging/monitoring; mobile approvals need it)",
      },
      {
        id: "ISO-A.8.16", level: "error",
        check: (cfg) => cfg.audit.signingKey ? null : "audit.signing_key is not set: the audit trail is not integrity-protected (A.8.16)",
      },
      {
        id: "ISO-A.5.33", level: "error",
        check: (cfg) => {
          if (!cfg.airgapped) return null;
          const v = airgapViolations(cfg);
          return v.length ? `air-gapped mode but: ${v.join("; ")}` : null;
        },
      },
      {
        id: "ISO-A.8.29", level: "warn",
        check: (cfg) => cfg.growth.enabled && !cfg.raw?.gates?.G4_external ? "growth is enabled without gates.G4_external declared: outbound must always pass G4 (A.8.29 security testing of changes; see PY012)" : null,
      },
    ],
  },
  hipaa: {
    id: "hipaa",
    title: "HIPAA (Security Rule subset, §164.308–312)",
    description: "Access control, audit controls, integrity, and PHI (labelled data) confined to local processing.",
    rules: [
      {
        id: "HIPAA-164.312a", level: "error",
        check: (cfg) => hasCockpitAuth(cfg) ? null : "no cockpit authentication configured (164.312(a) access control)",
      },
      {
        id: "HIPAA-164.312b", level: "error",
        check: (cfg) => cfg.audit.signingKey ? null : "audit.signing_key is not set: audit exports must be signed and verifiable (164.312(b) audit controls)",
      },
      {
        id: "HIPAA-164.312c", level: "error",
        check: (cfg) => (cfg.security.blockAt === "high" || cfg.security.blockAt === "critical") && cfg.security.scanners.length ? null : "security findings below high are not gated and no scanner runs: integrity of ePHI changes is unprotected (164.312(c))",
      },
      {
        id: "HIPAA-164.308a4", level: "error",
        check: (cfg) => {
          const labels = Object.values<string>(cfg.raw?.data?.labels ?? {}); // label names, not path globs
          const policies = cfg.raw?.data?.policy ?? {};
          const bad = labels.filter((l) => !Array.isArray(policies[l]?.only) || !policies[l].only.includes("local"));
          return bad.length ? `labelled (PHI) paths without a local-only policy: ${bad.join(", ")} — set data.policy.<label>.only: [local] (164.308(a)(4) + 164.312(a) information access management)` : null;
        },
      },
    ],
  },
};

export function lintPack(cfg: Config, packId: string): PackFinding[] {
  const pack = PACKS[packId];
  if (!pack) throw new Error(`unknown policy pack "${packId}" (available: ${Object.keys(PACKS).join(", ")})`);
  const out: PackFinding[] = [];
  for (const r of pack.rules) {
    const message = r.check(cfg);
    if (message) out.push({ id: r.id, level: r.level, message: `[${pack.id}] ${message}` });
  }
  return out;
}

/** lintConfig + every pack in policy_packs (and any extra packs passed on the CLI). */
export function lintWithPacks(cfg: Config, extraPacks: string[] = []): PackFinding[] {
  const ids = [...new Set([...cfg.policyPacks, ...extraPacks])];
  const out: PackFinding[] = [];
  for (const id of ids) out.push(...lintPack(cfg, id));
  return out;
}
