import { describe, expect, test } from "bun:test";
import { airgapViolations, isPublicHost } from "../src/airgap";
import { isLocalEndpoint } from "../src/commentator";
import { normalize } from "../src/config";
import { armKey, costSource } from "../src/fitness";
import { makeHarness } from "../src/harness";
import { poolOf } from "../src/quota";
import { allows } from "../src/residency";
import { tmp } from "./helpers";

describe("Sprint 0 adversarial-verifier regression fixes", () => {
  test("T0.4: api: prefix and auth_mode preserve api pool, costSource, residency, and armKey", () => {
    const hApi = makeHarness("claude-code@api:claude-sonnet-4-5");
    expect(hApi.model).toBe("claude-sonnet-4-5");
    expect(hApi.apiKeyMode).toBe(true);
    expect(hApi.rawModel).toBe("api:claude-sonnet-4-5");
    expect(costSource(hApi.id, hApi.model, !!hApi.apiKeyMode)).toBe("api");
    expect(poolOf(hApi.id, hApi.model, !!hApi.apiKeyMode)).toEqual({ pool: "api", source: "api" });
    expect(armKey(hApi.id, hApi.rawModel ?? hApi.model)).toBe("claude-code@api:claude-sonnet-4-5");
    expect(allows({ labels: [], only: ["api"], rules: [] }, hApi.id, hApi.model, !!hApi.apiKeyMode)).toBe(true);
    expect(allows({ labels: [], only: ["subscription"], rules: [] }, hApi.id, hApi.model, !!hApi.apiKeyMode)).toBe(false);

    // auth_mode: api_key without api: prefix in model
    const hAuth = makeHarness("codex", "gpt-5.4", "api_key");
    expect(hAuth.model).toBe("gpt-5.4");
    expect(hAuth.apiKeyMode).toBe(true);
    expect(poolOf(hAuth.id, hAuth.model, !!hAuth.apiKeyMode)).toEqual({ pool: "api", source: "api" });

    // arm + explicit model override does not throw unknown harness
    const hBoth = makeHarness("claude-code@foo", "api:sonnet");
    expect(hBoth.id).toBe("claude-code");
    expect(hBoth.model).toBe("sonnet");
    expect(hBoth.apiKeyMode).toBe(true);
  });

  test("T0.6: fc*/fd* public domains and decimal IP literals are flagged public; IPv6 ULA remains private", () => {
    for (const pub of ["fda.gov", "fdic.gov", "fc.example.com", "134744072"]) {
      expect(isPublicHost(pub)).toBe(true);
    }
    expect(isLocalEndpoint("https://fda.gov/v1")).toBe(false);
    expect(isPublicHost("fc00::1")).toBe(false);
    expect(isPublicHost("fd12:3456::1")).toBe(false);
  });

  test("T0.6: airgapViolations redacts database credentials from PY026 output", () => {
    const cfg = normalize({
      factory: { airgapped: true },
      state: { store: "postgres://admin:super-secret-pw@db.example.com:5432/taktfab" },
    }, tmp());
    const v = airgapViolations(cfg);
    expect(v.some((x) => x.includes("db.example.com"))).toBe(true);
    expect(v.some((x) => x.includes("super-secret-pw"))).toBe(false);
  });
});
