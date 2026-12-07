// Poka-yoke, layer 1: lint the factory itself. M0 covers the rules that
// apply to factory.yaml; skill/MCP/plugin admission scans come in M1.
// M4 adds PY026 (air-gapped violations), PY027 (prod auto-deploy threshold) and
// the compliance policy packs (policy_packs: [soc2, iso27001, hipaa]).
import { existsSync, statSync } from "node:fs";
import { airgapViolations } from "./airgap";
import type { Config } from "./config";
import { familyOf, parseArm } from "./harness";
import { lintWithPacks } from "./policypack";

export interface Finding {
  id: string;
  level: "error" | "warn";
  message: string;
}

const SUBSCRIPTION_HARNESSES = new Set(["claude-code", "claude-acp", "codex", "codex-acp", "gemini-cli", "agy-acp"]);
const WEB_TOOLS = ["web-fetch", "web.search", "web.fetch"];

export function lintConfig(cfg: Config, extraPacks: string[] = []): Finding[] {
  const out: Finding[] = [];
  const b = cfg.roles.builder, t = cfg.roles.tester;

  const pinned = (r: typeof b) => r && r.harness !== "ledger";
  if (pinned(b) && pinned(t) && familyOf(b!.harness, b!.model) === familyOf(t!.harness, t!.model)) {
    out.push({ id: "PY010", level: "warn", message: `builder and tester share the model family "${familyOf(b.harness, b.model)}"; they will share blind spots. Use different families.` });
  }
  if (!(cfg.perRunUsd > 0) || !(cfg.perDayUsd > 0)) {
    out.push({ id: "PY004", level: "error", message: "budgets.per_run_usd and budgets.per_day_usd must be positive; runs without a budget cap can loop forever." });
  }
  for (const [name, r] of Object.entries(cfg.roles)) {
    if (r.harness === "ledger" && !r.candidates.length) {
      out.push({ id: "PY019", level: "error", message: `role "${name}" is routed by the ledger but lists no candidates. Add roles.${name}.candidates.` });
    }
    const web = r.tools.some((x) => WEB_TOOLS.includes(x));
    const writes = r.tools.includes("bay.full") || r.tools.some((x) => x.startsWith("repo.write"));
    if (web && writes && (name === "builder" || name === "tester")) {
      out.push({ id: "PY006", level: "error", message: `role "${name}" can read untrusted web content and write code: lethal trifecta. Remove the web tool or add a gate.` });
    }
    const arms = r.harness === "ledger"
      ? r.candidates.map(parseArm)
      : [(() => { const p = parseArm(r.harness); return { harness: p.harness, model: r.model ?? p.model }; })()];
    for (const a of arms) {
      if (
        cfg.commercial &&
        SUBSCRIPTION_HARNESSES.has(a.harness) &&
        !(a.model?.startsWith("api:") || r.authMode === "api_key" || r.authMode === "enterprise_seat")
      ) {
        out.push({ id: "PY015", level: "error", message: `role "${name}" uses ${a.harness} on a consumer subscription, but factory.commercial is true. Use API keys or an enterprise plan (D5).` });
      }
    }
  }
  const g4 = cfg.raw?.gates?.G4_external;
  if (g4 && (g4.approve !== "human" || g4.always === false)) {
    out.push({ id: "PY012", level: "error", message: "G4 (outbound: emails, posts, customer messages) must always require a human." });
  }
  // Drafting (growth::launch_kit) is fine; actually sending or publishing must pass G4.
  const SENDS = /(::|\.)(send|publish|post)|outbound::/;
  for (const r of cfg.reactions) {
    if (SENDS.test(r.do ?? "") && !/G4/.test(r.do ?? "") && r.when !== "outbound.send") {
      out.push({ id: "PY012", level: "error", message: `reaction "when ${r.when} → ${r.do}" sends outbound without G4.` });
    }
  }
  for (const u of cfg.mcpServers) {
    if (!u.pin) out.push({ id: "PY009", level: "warn", message: `MCP server "${u.name}" has no pin: its tools could change without anyone noticing. Run \`tfab mcp scan\` and set mcp.servers.${u.name}.pin.` });
    if (!u.roles.length) out.push({ id: "PY001", level: "warn", message: `MCP server "${u.name}" lists no roles, so no agent gets it. Add mcp.servers.${u.name}.roles.` });
    const writer = u.roles.some((r) => r === "builder" || r === "tester");
    if (writer && /fetch|browser|web|http|search/i.test(`${u.name} ${u.command} ${(u.args ?? []).join(" ")}`)) {
      out.push({ id: "PY006", level: "error", message: `MCP server "${u.name}" looks like web access for a role that writes code: lethal trifecta. Give it to another role, or gate it.` });
    }
  }
  if (cfg.agents.inBay && cfg.driver === "local") {
    out.push({ id: "PY016", level: "warn", message: "runtime.agents.in_bay needs the smolvm, kata, docker or apple-container driver; with the local driver, agents still run on this machine." });
  }
  if (cfg.driver === "kata" && cfg.network !== "none") {
    out.push({ id: "PY016", level: "warn", message: `runtime.defaults.network is "${cfg.network}" but kata bays run without CNI: egress is fail-closed "none" regardless.` });
  }
  if (cfg.driver === "docker" && cfg.network === "egress-allowlist") {
    out.push({ id: "PY016", level: "warn", message: 'runtime.defaults.network is "egress-allowlist" with the docker driver, which cannot enforce a per-host allowlist: docker bays fail closed to --network none.' });
  }
  if (cfg.agents.inBay && cfg.driver === "smolvm") {
    for (const m of cfg.agents.mounts) {
      const host = m.split(":")[0]!.replace(/^~(?=\/)/, process.env.HOME ?? "~");
      if (existsSync(host) && !statSync(host).isDirectory()) {
        out.push({ id: "PY016", level: "error", message: `runtime.agents.mounts: smolvm mounts folders only, and ${m.split(":")[0]} is a file. Mount the folder that holds it, or pass the value with runtime.agents.env.` });
      }
    }
    if (!cfg.agents.allowHosts.length && cfg.agents.network !== "none") {
      out.push({ id: "PY016", level: "warn", message: "runtime.agents.allow_hosts is empty: agents in smolvm machines can reach any host. List their vendors' API hosts to close the rest." });
    }
  }
  if (cfg.agents.allowHosts.length && cfg.driver === "kata") {
    out.push({ id: "PY016", level: "warn", message: "runtime.agents.allow_hosts is ignored by the kata driver: its microVMs have no network at all (fail-closed)." });
  }
  if (cfg.agents.allowHosts.length && cfg.driver !== "smolvm" && cfg.driver !== "kata") {
    out.push({ id: "PY016", level: "warn", message: `runtime.agents.allow_hosts is enforced by the smolvm driver only; with ${cfg.driver}, agents can reach any host.` });
  }
  if (cfg.memory.enabled && cfg.memory.untrustedWrites === "allow") {
    out.push({ id: "PY021", level: "warn", message: "memory.untrusted_writes is allow: memories written by a model reach agents' prompts without review." });
  }
  if (!cfg.security.scanners.length) {
    out.push({ id: "PY020", level: "warn", message: "security.scanners is empty: changes merge without a security scan." });
  }
  if (cfg.driver === "local") {
    out.push({ id: "PY016", level: "warn", message: 'runtime.driver is "local": agents edit a local clone on this machine with no sandbox. Use smolvm, kata, docker or apple-container for real work.' });
  }
  if (cfg.g2AutoBelow > 50) {
    out.push({ id: "PY014", level: "warn", message: `G2 auto-merges below risk ${cfg.g2AutoBelow}; above 50 includes production and sensitive-path changes.` });
  }
  if (cfg.g3AutoBelow > 50) {
    out.push({ id: "PY027", level: "warn", message: `G3 auto-deploys to prod below risk ${cfg.g3AutoBelow}; above 50 includes sensitive-path changes. Keep prod behind a human gate.` });
  }
  if (cfg.airgapped) {
    for (const v of airgapViolations(cfg)) out.push({ id: "PY026", level: "error", message: v });
    if (cfg.network !== "none") out.push({ id: "PY026", level: "error", message: `factory.airgapped forces runtime.defaults.network to "none" (it is "${cfg.network}")` });
  }
  out.push(...lintWithPacks(cfg, extraPacks));
  return out;
}
