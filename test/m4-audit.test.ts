import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildAuditBundle, exportAudit, prevExportHead, signManifest, verifyAudit } from "../src/audit";
import { Ledger } from "../src/ledger";
import { testConfig, tmp } from "./helpers";

function ledgerWithEvents() {
  const ledger = new Ledger(":memory:");
  ledger.append("r1", "task.created", { spec: { goal: "g" }, base: "main", budgetUsd: 3 });
  ledger.append("r1", "step.done", { step: "kit" });
  ledger.append("*", "andon.pulled", { by: "human" });
  ledger.append("r1", "ops.deployed", { env: "prod", revision: "abc", stages: [5, 100] });
  return ledger;
}

describe("M4 audit export", () => {
  test("export writes a hash-chained bundle + manifest; verify passes; tampering breaks it", () => {
    const ledger = ledgerWithEvents();
    const cfg = testConfig();
    const dir = join(tmp("audit-"), "audit");
    const r = exportAudit(ledger, cfg, dir);
    expect(existsSync(r.eventsPath)).toBe(true);
    expect(existsSync(r.manifestPath)).toBe(true);
    expect(r.manifest.events).toBe(4);
    expect(r.manifest.algo).toBe("sha256");
    expect(r.manifest.prev_head).toBe("genesis");
    expect(r.manifest.sig).toBeUndefined(); // no signing key configured

    const v = verifyAudit(dir);
    expect(v.ok).toBe(true);
    expect(v.count).toBe(4);
    expect(v.headOk).toBe(true);
    expect(v.prevHeadOk).toBe(true);

    // tamper with one event in the exported file
    const lines = readFileSync(r.eventsPath, "utf8").trim().split("\n");
    const row = JSON.parse(lines[1]);
    row.data.step = "merge";
    lines[1] = JSON.stringify(row);
    writeFileSync(r.eventsPath, lines.join("\n") + "\n");
    const v2 = verifyAudit(dir);
    expect(v2.ok).toBe(false);
    expect(v2.brokenAt).toBe(row.seq);
  });

  test("signed manifests: verify checks the HMAC, wrong key fails", () => {
    const ledger = ledgerWithEvents();
    process.env.TFAB_TEST_AUDIT_KEY = "audit-secret";
    const cfg = testConfig({ audit: { out: "audit", signing_key: "env:TFAB_TEST_AUDIT_KEY" } });
    try {
      const dir = join(tmp("audit-"), "a");
      const r = exportAudit(ledger, cfg, dir);
      expect(r.manifest.sig).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
      expect(verifyAudit(dir, "audit-secret").ok).toBe(true);
      expect(verifyAudit(dir, "audit-secret").sigOk).toBe(true);
      const bad = verifyAudit(dir, "wrong-key");
      expect(bad.ok).toBe(false);
      expect(bad.sigOk).toBe(false);
      // no key given for a signed manifest
      expect(verifyAudit(dir).ok).toBe(false);
    } finally { delete process.env.TFAB_TEST_AUDIT_KEY; }
  });

  test("exports chain: the second export's prev_head is the first's head; removing one breaks verify", () => {
    const ledger = ledgerWithEvents();
    const cfg = testConfig();
    const dir = join(tmp("audit-"), "a");
    const r1 = exportAudit(ledger, cfg, dir);
    expect(prevExportHead(dir)).toBe(r1.manifest.head);
    ledger.append("r1", "run.done", {});
    const r2 = exportAudit(ledger, cfg, dir);
    expect(r2.manifest.prev_head).toBe(r1.manifest.head);
    expect(verifyAudit(dir).ok).toBe(true);
    expect(verifyAudit(dir).prevHeadOk).toBe(true);
    // the first export's manifest disappears → chain broken
    const { readdirSync, rmSync } = require("node:fs");
    const r2name = r2.manifestPath.split("/").pop()!;
    const m1 = readdirSync(dir).find((f: string) => /^manifest/.test(f) && f !== r2name)!;
    rmSync(join(dir, m1));
    const v = verifyAudit(dir);
    expect(v.ok).toBe(false);
    expect(v.error).toContain("prev_head");
  });

  test("buildAuditBundle + signManifest are deterministic over the same ledger", () => {
    const ledger = ledgerWithEvents();
    const a = buildAuditBundle(ledger, { signingKey: "k" });
    const b = buildAuditBundle(ledger, { signingKey: "k" });
    expect(a.manifest.head).toBe(b.manifest.head);
    expect(a.manifest.sig).toBe(b.manifest.sig);
    expect(signManifest(a.manifest, "k")).toBe(a.manifest.sig);
    expect(a.lines.length).toBe(4);
  });

  test("verify of an empty/missing dir reports an error, not a crash", () => {
    const v = verifyAudit(join(tmp("audit-"), "nope"));
    expect(v.ok).toBe(false);
    expect(v.error).toBeTruthy();
  });
});
