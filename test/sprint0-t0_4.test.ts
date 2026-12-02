import { describe, expect, test } from "bun:test";
import { normalize } from "../src/config";
import { familyOf, makeHarness, stripApiPrefix } from "../src/harness";
import { lintConfig } from "../src/lint";

describe("T0.4: stripApiPrefix and makeHarness", () => {
  test("stripApiPrefix separates api: prefix from model name", () => {
    expect(stripApiPrefix("api:claude-sonnet-4-5")).toEqual({ model: "claude-sonnet-4-5", apiKeyMode: true });
    expect(stripApiPrefix("api:")).toEqual({ model: undefined, apiKeyMode: true });
    expect(stripApiPrefix("sonnet")).toEqual({ model: "sonnet", apiKeyMode: false });
    expect(stripApiPrefix(undefined)).toEqual({ model: undefined, apiKeyMode: false });
  });

  test("makeHarness strips api: prefix and preserves family across vendor harnesses", () => {
    const cases: Array<[string, string | undefined, string]> = [
      ["claude-code@api:claude-sonnet-4-5", "claude-sonnet-4-5", "anthropic"],
      ["codex@api:gpt-5.4", "gpt-5.4", "openai"],
      ["codex-acp@api:gpt-5.4", "gpt-5.4", "openai"],
      ["claude-acp@api:sonnet", "sonnet", "anthropic"],
      ["gemini-cli@api:gemini-2.5-pro", "gemini-2.5-pro", "google"],
      ["claude-code@api:", undefined, "anthropic"],
    ];
    for (const [spec, expectedModel, expectedFamily] of cases) {
      const h = makeHarness(spec);
      expect(h.model).toBe(expectedModel);
      expect(h.family).toBe(expectedFamily);
    }
  });

  test("familyOf strips leading api: prefix before matching model family", () => {
    expect(familyOf("claude-code", "api:claude-sonnet-4-5")).toBe("anthropic");
    expect(familyOf("codex", "api:gpt-5.4")).toBe("openai");
    expect(familyOf("codex", "api:qwen3-coder")).toBe("qwen");
    expect(familyOf("opencode", "api:qwen3-coder")).toBe("qwen");
    expect(familyOf("opencode", "api:custom-model")).toBe("custom-model");
  });
});

describe("T0.4: config normalization for server and role auth_mode", () => {
  test("normalize defaults server host and port and parses overrides", () => {
    const def = normalize({}, "/tmp/taktfab-test");
    expect(def.server).toEqual({ host: "127.0.0.1", port: 7070 });

    const custom = normalize({ server: { host: "0.0.0.0", port: 8081 } }, "/tmp/taktfab-test");
    expect(custom.server).toEqual({ host: "0.0.0.0", port: 8081 });

    const stringPort = normalize({ server: { host: "localhost", port: "9090" } }, "/tmp/taktfab-test");
    expect(stringPort.server).toEqual({ host: "localhost", port: 9090 });
  });

  test("normalize parses roles.<name>.auth_mode", () => {
    const cfg = normalize({
      roles: {
        builder: { harness: "claude-code", auth_mode: "api_key" },
        tester: { harness: "codex", auth_mode: "enterprise_seat" },
        reviewer: { harness: "gemini-cli", auth_mode: "subscription" },
        plain: { harness: "claude-code" },
      },
    }, "/tmp/taktfab-test");
    expect(cfg.roles.builder!.authMode).toBe("api_key");
    expect(cfg.roles.tester!.authMode).toBe("enterprise_seat");
    expect(cfg.roles.reviewer!.authMode).toBe("subscription");
    expect(cfg.roles.plain!.authMode).toBeUndefined();
  });
});

describe("T0.4: lintConfig PY015 commercial auth_mode and api: prefix", () => {
  test("flags PY015 for claude-code without api: or auth_mode in commercial mode", () => {
    const cfg = normalize({
      factory: { commercial: true },
      roles: {
        builder: { harness: "claude-code" },
        tester: { harness: "native:qwen3-coder" },
      },
    }, "/tmp/taktfab-test");
    const py015 = lintConfig(cfg).filter((f) => f.id === "PY015");
    expect(py015.length).toBe(1);
    expect(py015[0]!.level).toBe("error");
  });

  test("passes PY015 for claude-code@api:claude-sonnet-4-5", () => {
    const direct = normalize({
      factory: { commercial: true },
      roles: {
        builder: { harness: "claude-code@api:claude-sonnet-4-5" },
        tester: { harness: "codex", model: "api:gpt-5.4" },
      },
    }, "/tmp/taktfab-test");
    expect(lintConfig(direct).filter((f) => f.id === "PY015")).toEqual([]);

    const routed = normalize({
      factory: { commercial: true },
      roles: {
        builder: { harness: "ledger", candidates: ["claude-code@api:claude-sonnet-4-5"] },
        tester: { harness: "native:qwen3-coder" },
      },
    }, "/tmp/taktfab-test");
    expect(lintConfig(routed).filter((f) => f.id === "PY015")).toEqual([]);
  });

  test("passes PY015 when role sets auth_mode to api_key or enterprise_seat", () => {
    const cfg = normalize({
      factory: { commercial: true },
      roles: {
        builder: { harness: "claude-code", auth_mode: "api_key" },
        tester: { harness: "codex", auth_mode: "enterprise_seat" },
      },
    }, "/tmp/taktfab-test");
    expect(lintConfig(cfg).filter((f) => f.id === "PY015")).toEqual([]);

    const sub = normalize({
      factory: { commercial: true },
      roles: {
        builder: { harness: "claude-code", auth_mode: "subscription" },
        tester: { harness: "native:qwen3-coder" },
      },
    }, "/tmp/taktfab-test");
    expect(lintConfig(sub).filter((f) => f.id === "PY015").length).toBe(1);
  });
});

describe("T0.4: lintConfig PY016 docker + egress-allowlist", () => {
  test("warns PY016 when docker driver uses egress-allowlist", () => {
    const cfg = normalize({
      runtime: { driver: "docker", defaults: { network: "egress-allowlist", egress_allow: ["registry.npmjs.org"] } },
    }, "/tmp/taktfab-test");
    const py016 = lintConfig(cfg).filter((f) => f.id === "PY016");
    expect(py016.some((f) => f.level === "warn" && /--network none/i.test(f.message))).toBe(true);
  });

  test("does not emit docker egress-allowlist PY016 when network is none", () => {
    const cfg = normalize({
      runtime: { driver: "docker", defaults: { network: "none" } },
    }, "/tmp/taktfab-test");
    const py016 = lintConfig(cfg).filter((f) => f.id === "PY016");
    expect(py016).toEqual([]);
  });
});
