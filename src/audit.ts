// Audit export (M4 "Harden", W10): a verifiable bundle of the whole ledger for
// an auditor or a compliance pack. `tfab audit export` writes
//   events.jsonl   one LedgerEvent per line (seq, ts, run, type, data, prev, hash)
//   manifest.json  { generator, version, created, events, firstSeq, lastSeq, head, prev_head, algo, sig? }
// The manifest is optionally HMAC-SHA-256 signed (audit.signing_key: env:NAME).
// Exports chain: each manifest's prev_head is the head of the previous export in
// the same directory, so a missing export is detectable. `tfab audit verify`
// recomputes every event hash and the signature.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config";
import type { Ledger, LedgerEvent } from "./ledger";
import { sha256 } from "./proc";

export interface AuditManifest {
  generator: string;
  version: 1;
  created: string;
  events: number;
  firstSeq: number;
  lastSeq: number;
  /** Hash of the last event — the head of the chain inside this bundle. */
  head: string;
  /** Head of the previous export in this directory ("genesis" for the first). */
  prev_head: string;
  algo: "sha256";
  sig?: string;
}

export function manifestJson(m: AuditManifest): string {
  return JSON.stringify(m, null, 2) + "\n";
}

export function signManifest(m: AuditManifest, key: string): string {
  const { sig, ...rest } = m;
  return `hmac-sha256:${new Bun.CryptoHasher("sha256", key).update(manifestJson(rest as AuditManifest)).digest("hex")}`;
}

/** Manifest files in export order (by the manifest's own `created`, then name — suffixes beat lexical traps). */
function manifestFiles(outDir: string): string[] {
  return readdirSync(outDir)
    .filter((f) => /^manifest.*\.json$/.test(f))
    .map((f) => {
      let created = "";
      try { created = String(JSON.parse(readFileSync(join(outDir, f), "utf8")).created ?? ""); } catch { /* unreadable sorts first */ }
      const suffix = /-(\d+)\.json$/.exec(f)?.[1];
      return { f, created, n: suffix ? Number(suffix) : 0 };
    })
    .sort((a, b) => (a.created !== b.created ? (a.created < b.created ? -1 : 1) : a.n - b.n))
    .map((x) => x.f);
}

/** The previous export's head in this directory, or "genesis" for the first export. */
export function prevExportHead(outDir: string): string {
  if (!existsSync(outDir)) return "genesis";
  for (const f of manifestFiles(outDir).reverse()) {
    try {
      const m = JSON.parse(readFileSync(join(outDir, f), "utf8"));
      if (typeof m.head === "string") return m.head;
    } catch { /* try the next */ }
  }
  return "genesis";
}

export function buildAuditBundle(ledger: Ledger, opts: { signingKey?: string; prevHead?: string } = {}): { manifest: AuditManifest; lines: string[] } {
  const events = ledger.events();
  const last = events.at(-1);
  const manifest: AuditManifest = {
    generator: "taktfab",
    version: 1,
    created: new Date().toISOString(),
    events: events.length,
    firstSeq: events.at(0)?.seq ?? 0,
    lastSeq: last?.seq ?? 0,
    head: last?.hash ?? "genesis",
    prev_head: opts.prevHead ?? "genesis",
    algo: "sha256",
  };
  if (opts.signingKey) manifest.sig = signManifest(manifest, opts.signingKey);
  const lines = events.map((e) => JSON.stringify(e));
  return { manifest, lines };
}

/** Write the bundle into outDir as events-<ts>.jsonl + manifest-<ts>.json. Returns the paths. */
export function exportAudit(ledger: Ledger, cfg: Config, outDir = cfg.audit.outDir): { dir: string; eventsPath: string; manifestPath: string; manifest: AuditManifest } {
  mkdirSync(outDir, { recursive: true });
  const prevHead = prevExportHead(outDir);
  const { manifest, lines } = buildAuditBundle(ledger, { signingKey: cfg.audit.signingKey, prevHead });
  const base = manifest.created.replace(/[:.]/g, "-");
  let stamp = base;
  for (let i = 2; existsSync(join(outDir, `manifest-${stamp}.json`)); i++) stamp = `${base}-${i}`;
  const eventsPath = join(outDir, `events-${stamp}.jsonl`);
  const manifestPath = join(outDir, `manifest-${stamp}.json`);
  writeFileSync(eventsPath, lines.join("\n") + (lines.length ? "\n" : ""));
  writeFileSync(manifestPath, manifestJson(manifest));
  return { dir: outDir, eventsPath, manifestPath, manifest };
}

export interface AuditVerifyResult {
  ok: boolean;
  count: number;
  brokenAt?: number;
  headOk?: boolean;
  sigOk?: boolean;
  prevHeadOk?: boolean;
  error?: string;
}

/** Recompute the hash chain over the bundle's events and check the manifest + signature. */
export function verifyAudit(dir: string, signingKey?: string): AuditVerifyResult {
  try {
    const manifests = manifestFiles(dir);
    if (!manifests.length) return { ok: false, count: 0, error: `no manifest-*.json in ${dir}` };
    const m: AuditManifest = JSON.parse(readFileSync(join(dir, manifests.at(-1)!), "utf8"));
    // the events file that belongs to the last manifest (same stamp), not a lexical sort
    const stamp = manifests.at(-1)!.replace(/^manifest-/, "").replace(/\.json$/, "");
    const eventsFile = readdirSync(dir).find((f) => f === `events-${stamp}.jsonl`) ?? readdirSync(dir).filter((f) => /^events.*\.jsonl$/.test(f)).sort().at(-1);
    if (!eventsFile) return { ok: false, count: 0, error: `no events-*.jsonl in ${dir}` };
    const rows: LedgerEvent[] = readFileSync(join(dir, eventsFile), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    let prev = "genesis";
    for (const r of rows) {
      const expect = sha256(`${prev}|${r.ts}|${r.run}|${r.type}|${JSON.stringify(r.data)}`);
      if (r.prev !== prev || r.hash !== expect) return { ok: false, count: rows.length, brokenAt: r.seq };
      prev = r.hash;
    }
    const out: AuditVerifyResult = { ok: true, count: rows.length, headOk: prev === m.head };
    if (!out.headOk) out.ok = false;
    if (rows.length !== m.events) { out.ok = false; out.error = `manifest says ${m.events} events, file has ${rows.length}`; }
    if (m.sig) {
      if (!signingKey) { out.ok = false; out.sigOk = false; out.error = "manifest is signed but no signing key was given"; }
      else {
        out.sigOk = signManifest(m, signingKey) === m.sig;
        if (!out.sigOk) { out.ok = false; out.error = "manifest signature invalid"; }
      }
    }
    // chain of exports: prev_head must match the previous manifest's head
    if (manifests.length > 1) {
      const prevM = JSON.parse(readFileSync(join(dir, manifests[manifests.length - 2]!), "utf8"));
      out.prevHeadOk = m.prev_head === prevM.head;
      if (!out.prevHeadOk) { out.ok = false; out.error = "prev_head does not match the previous export's head (an export is missing or was edited)"; }
    } else {
      out.prevHeadOk = m.prev_head === "genesis";
      if (!out.prevHeadOk) { out.ok = false; out.error = "prev_head is not genesis but no earlier export exists (an export is missing)"; }
    }
    return out;
  } catch (e: any) {
    return { ok: false, count: 0, error: String(e?.message ?? e) };
  }
}
