import { describe, expect, test } from "bun:test";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { lintConfig } from "../src/lint";
import { normalize } from "../src/config";
import { PACKS, lintPack, lintWithPacks } from "../src/policypack";
import { airgapViolations, isPublicHost } from "../src/airgap";
import { ADD_TEST, demoRepo, testConfig, tmp, write } from "./helpers";

describe("M4 policy packs", () => {
  test("all packs exist and lint a bare config into errors", () => {
    expect(Object.keys(PACKS).sort()).toEqual(["hipaa", "iso27001", "soc2"]);
    const cfg = testConfig(); // no auth, no audit key, no scanners
    const f = lintWithPacks(cfg, ["soc2"]);
    const ids = f.map((x) => x.id);
    expect(ids).toContain("SOC2-CC6.1"); // no cockpit auth
    expect(ids).toContain("SOC2-CC6.6"); // unsigned audit exports
    expect(ids).toContain("SOC2-CC7.2"); // no scanners
    expect(f.every((x) => x.level === "error")).toBe(true);
  });

  test("a compliant config passes soc2; policy_packs in the config are linted by lintConfig", () => {
    process.env.TFAB_TEST_AUDIT = "k";
    const cfg = testConfig({
      auth: { tokens: { ci: { token: "t", role: "viewer" } }, session_secret: "s" },
      audit: { signing_key: "env:TFAB_TEST_AUDIT" },
      security: { scanners: ["gitleaks"] },
      policy_packs: ["soc2"],
    });
    const f = lintConfig(cfg);
    expect(f.filter((x) => x.id.startsWith("SOC2-"))).toEqual([]);
    delete process.env.TFAB_TEST_AUDIT;
  });

  test("hipaa: labelled (PHI) paths need a local-only policy", () => {
    const bad = testConfig({ data: { labels: { "customers/**": "pii" } } });
    const f = lintPack(bad, "hipaa").map((x) => x.id);
    expect(f).toContain("HIPAA-164.308a4");
    const good = testConfig({ data: { labels: { "customers/**": "pii" }, policy: { pii: { only: ["local"] } } } });
    expect(lintPack(good, "hipaa").filter((x) => x.id === "HIPAA-164.308a4")).toEqual([]);
  });

  test("iso27001: unpinned MCP servers are errors; missing ntfy is a warn", () => {
    const cfg = testConfig({ mcp: { servers: { web: { command: "npx", args: ["x"], roles: ["builder"] } } } });
    const f = lintPack(cfg, "iso27001");
    expect(f.some((x) => x.id === "ISO-A.8.2" && x.level === "error")).toBe(true);
    expect(f.some((x) => x.id === "ISO-A.8.15" && x.level === "warn")).toBe(true);
    const pinned = testConfig({ mcp: { servers: { web: { command: "npx", args: ["x"], roles: ["builder"], pin: "sha256:abc" } } }, notify: { ntfy: { topic: "t" } } });
    const f2 = lintPack(pinned, "iso27001").filter((x) => x.id.startsWith("ISO-A.8.2") || x.id === "ISO-A.8.15");
    expect(f2).toEqual([]);
  });

  test("unknown pack throws", () => {
    expect(() => lintPack(testConfig(), "pci")).toThrow(/unknown policy pack/);
  });
});

describe("M4 air-gapped mode", () => {
  test("isPublicHost: loopback/LAN/private are local, the rest is public", () => {
    for (const h of ["localhost", "127.0.0.1", "10.0.0.5", "192.168.1.10", "172.16.0.1", "nas.local", "db.internal", "fe80::1"]) expect(isPublicHost(h)).toBe(false);
    for (const h of ["api.anthropic.com", "ntfy.sh", "8.8.8.8", "example.com"]) expect(isPublicHost(h)).toBe(true);
  });

  test("airgapped forces network none and flags public hosts as PY026 errors", () => {
    const cfg = normalize({
      factory: { airgapped: true },
      runtime: { driver: "local", defaults: { network: "open", egress_allow: ["api.anthropic.com"] } },
      providers: { local: [{ name: "l", endpoint: "http://ollama.internal:11434/v1" }], remote: [{ name: "r", endpoint: "https://api.openai.com/v1" }] },
      notify: { ntfy: { url: "https://ntfy.sh", topic: "t" } },
      memory: { index: { kind: "cognee", url: "http://127.0.0.1:8000" } },
    }, tmp());
    expect(cfg.network).toBe("none");
    const v = airgapViolations(cfg);
    expect(v.some((x) => x.includes("api.openai.com"))).toBe(true);
    expect(v.some((x) => x.includes("ntfy.sh"))).toBe(true);
    expect(v.some((x) => x.includes("api.anthropic.com"))).toBe(true);
    expect(v.some((x) => x.includes("ollama.internal"))).toBe(false); // LAN ok
    expect(v.some((x) => x.includes("127.0.0.1:8000"))).toBe(false); // loopback ok
    const lint = lintConfig(cfg);
    expect(lint.filter((x) => x.id === "PY026").length).toBeGreaterThanOrEqual(3);
    expect(lint.every((x) => x.id !== "PY026" || x.level === "error")).toBe(true);
  });

  test("PY027 warns when G3 auto-deploys prod above risk 50", () => {
    const cfg = testConfig({ gates: { G3_prod: { approve: "auto", auto_below_risk: 80 } } });
    expect(cfg.g3AutoBelow).toBe(80);
    expect(lintConfig(cfg).some((x) => x.id === "PY027")).toBe(true);
    const safe = testConfig({ gates: { G3_prod: { approve: "human" } } });
    expect(safe.g3AutoBelow).toBe(0);
    expect(lintConfig(safe).some((x) => x.id === "PY027")).toBe(false);
  });

  test("air-gapped routing: a pinned subscription agent fails at kit with PY023; local passes", async () => {
    const repo = await demoRepo();
    const cfg = testConfig({
      factory: { airgapped: true },
      roles: { builder: { harness: "claude-code", candidates: [], tools: ["bay.full"] }, tester: { harness: "codex", candidates: [], tools: ["bay.full"] } },
    });
    const ledger = new Ledger(cfg.ledgerPath);
    const foreman = new Foreman(ledger, cfg); // no injected harness: the pinned CLIs are checked by the rule
    const id = await foreman.start({ goal: "Make add() return the sum", repo, testCmd: "bun test tests", testDir: "tests" });
    const s = await foreman.run(id);
    expect(s.status).toBe("failed");
    expect(s.error).toContain("PY023");
    expect(ledger.events(id).some((e) => e.type === "poka.warning" && e.data.id === "PY026")).toBe(true);

    // a local-only agent is allowed under air-gap (opencode:ollama/… is source "local")
    const cfg2 = testConfig({
      factory: { airgapped: true },
      roles: {
        tester: { harness: "opencode:ollama/qwen3-coder", candidates: [], tools: ["bay.full"] },
        builder: { harness: "native:qwen3-coder", candidates: [], tools: ["bay.full"] },
      },
    });
    const ledger2 = new Ledger(cfg2.ledgerPath);
    const t = new Scripted("scripted:tester:qwen", "qwen", (tt) => write(tt.workdir, { "tests/add.test.js": ADD_TEST }));
    const b = new Scripted("scripted:builder:qwen2", "qwen", (tt) => write(tt.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }));
    const foreman2 = new Foreman(ledger2, cfg2, { harness: (role) => (role === "tester" ? t : b) });
    const id2 = await foreman2.start({ goal: "Make add() return the sum", repo, testCmd: "bun test tests", testDir: "tests" });
    const s2 = await foreman2.run(id2);
    expect(s2.status).toBe("done"); // local models are fine air-gapped
  });
});
