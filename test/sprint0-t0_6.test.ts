import { describe, expect, test } from "bun:test";
import { airgapViolations, isPublicHost } from "../src/airgap";
import { dockerNetArgs } from "../src/bay";
import { findLocalModel, isLocalEndpoint } from "../src/commentator";
import { normalize } from "../src/config";

const BASE = "/tmp/tfab-t0_6-unit";

describe("Sprint 0 T0.6 — docker bay network fail-closed", () => {
  test("dockerNetArgs fails closed for none, egress-allowlist, undefined, and unknown values", () => {
    expect(dockerNetArgs("none")).toEqual(["--network", "none"]);
    expect(dockerNetArgs("egress-allowlist")).toEqual(["--network", "none"]);
    expect(dockerNetArgs(undefined)).toEqual(["--network", "none"]);
    expect(dockerNetArgs("bridge")).toEqual(["--network", "none"]);
  });

  test("dockerNetArgs allows default docker networking only for open", () => {
    expect(dockerNetArgs("open")).toEqual([]);
  });
});

describe("Sprint 0 T0.6 — airgap Compose hostnames and extended checks", () => {
  test("isPublicHost treats single-label Compose/internal hostnames as private", () => {
    for (const h of ["ollama", "postgres", "nats", "langfuse-web", "a", "redis1"]) {
      expect(isPublicHost(h)).toBe(false);
    }
    for (const h of ["localhost", "127.0.0.1", "::1", "[::1]", "192.168.1.50", "10.0.0.5", "nas.local", "db.internal"]) {
      expect(isPublicHost(h)).toBe(false);
    }
  });

  test("isPublicHost still flags public FQDNs, public IPs, and invalid single labels", () => {
    for (const h of ["api.anthropic.com", "ntfy.sh", "example.com", "8.8.8.8", "-bad", "bad-", "a".repeat(64)]) {
      expect(isPublicHost(h)).toBe(true);
    }
  });

  test("airgapViolations flags public state.store, auth.saml.idp.sso_url, and growth.eval.endpoint", () => {
    const cfg = normalize({
      factory: { airgapped: true },
      state: { store: "postgres://u:p@db.example.com:5432/tf" },
      auth: {
        saml: {
          entity_id: "https://tf.internal/sp",
          acs_url: "https://tf.internal/saml/acs",
          idp: {
            sso_url: "https://idp.example.com/saml/sso",
            certificate: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
          },
        },
      },
      growth: {
        eval: { endpoint: "https://eval.example.com/v1", model: "judge" },
      },
    }, BASE);

    const violations = airgapViolations(cfg);
    expect(violations.some((v) => v.includes("state.store") && v.includes("db.example.com"))).toBe(true);
    expect(violations.some((v) => v.includes("auth.saml.idp.sso_url") && v.includes("idp.example.com"))).toBe(true);
    expect(violations.some((v) => v.includes("growth.eval.endpoint") && v.includes("eval.example.com"))).toBe(true);
  });

  test("airgapViolations also flags postgresql:// scheme on public host", () => {
    const cfg = normalize({
      factory: { airgapped: true },
      state: { store: "postgresql://u:p@db.example.com:5432/tf" },
    }, BASE);
    const violations = airgapViolations(cfg);
    expect(violations.some((v) => v.includes("state.store") && v.includes("db.example.com"))).toBe(true);
  });

  test("airgapViolations allows private Compose URLs across store, providers, SAML, queue, and eval", () => {
    const cfg = normalize({
      factory: { airgapped: true },
      state: { store: "postgres://u:p@postgres:5432/tf" },
      queue: { driver: "nats://nats:4222" },
      providers: { local: [{ name: "ollama", endpoint: "http://ollama:11434/v1", models: ["qwen3"] }] },
      auth: {
        saml: {
          entity_id: "http://cockpit:7070/sp",
          acs_url: "http://cockpit:7070/saml/acs",
          idp: {
            sso_url: "http://keycloak:8080/realms/tf/protocol/saml",
            certificate: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
          },
        },
      },
      growth: {
        eval: { endpoint: "http://ollama:11434/v1", model: "qwen3" },
      },
    }, BASE);

    expect(airgapViolations(cfg)).toEqual([]);
  });
});

describe("Sprint 0 T0.6 — commentator private/Compose endpoint allowlist", () => {
  test("isLocalEndpoint allows Compose service names, LAN IPs, and loopback over HTTP(S)", () => {
    expect(isLocalEndpoint("http://ollama:11434/v1")).toBe(true);
    expect(isLocalEndpoint("http://192.168.1.50:11434/v1")).toBe(true);
    expect(isLocalEndpoint("http://localhost:11434/v1")).toBe(true);
    expect(isLocalEndpoint("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isLocalEndpoint("http://[::1]:11434/v1")).toBe(true);
    expect(isLocalEndpoint("https://ollama.internal:11434/v1")).toBe(true);
  });

  test("isLocalEndpoint rejects public URLs and non-HTTP(S) or invalid URLs", () => {
    expect(isLocalEndpoint("https://api.openai.com/v1")).toBe(false);
    expect(isLocalEndpoint("https://api.anthropic.com/v1")).toBe(false);
    expect(isLocalEndpoint("http://8.8.8.8:11434/v1")).toBe(false);
    expect(isLocalEndpoint("ftp://ollama:11434/v1")).toBe(false);
    expect(isLocalEndpoint("file:///etc/passwd")).toBe(false);
    expect(isLocalEndpoint("http://")).toBe(false);
    expect(isLocalEndpoint("")).toBe(false);
  });

  test("findLocalModel accepts Compose/LAN endpoints and rejects public endpoints", async () => {
    const pubCfg = normalize({
      providers: { local: [{ name: "remote", endpoint: "https://api.openai.com/v1", models: ["gpt-4o"] }] },
    }, BASE);
    const pubRes = await findLocalModel(pubCfg);
    expect(pubRes.model).toBeUndefined();
    expect(pubRes.why).toContain("is not on this machine");

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: "qwen3:latest" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    try {
      for (const endpoint of ["http://ollama:11434/v1", "http://192.168.1.50:11434/v1", "http://localhost:11434/v1"]) {
        const cfg = normalize({
          providers: { local: [{ name: "local", endpoint, models: ["qwen3"] }] },
        }, BASE);
        const res = await findLocalModel(cfg);
        expect(res.why).not.toContain("is not on this machine");
        expect(res.model?.id).toBe("local:qwen3");
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
