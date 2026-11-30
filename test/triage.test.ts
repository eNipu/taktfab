import { describe, expect, test } from "bun:test";
import { Commentator, type LocalModel, OpenAICompat } from "../src/commentator";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import type { Scanner, SecFinding } from "../src/security";
import { apply, dedupe, triage, type Triaged } from "../src/triage";
import { ADD_TEST, demoRepo, testConfig, tmp, write } from "./helpers";

const f = (over: Partial<SecFinding>): SecFinding =>
  ({ scanner: "semgrep", rule: "r", severity: "medium", title: "t", file: "src/math.js", line: 1, key: `k:${Math.random()}`, ...over });

const model = (answer: (user: string) => object): LocalModel & { seen: string[] } => {
  const seen: string[] = [];
  return { id: "local:fake", seen, complete: async (_s, u) => { seen.push(u); return JSON.stringify(answer(u)); } };
};

describe("dedupe", () => {
  test("the same CVE from two scanners is one finding; the most severe report wins", () => {
    const out = dedupe([
      f({ scanner: "osv-scanner", vuln: "CVE-2021-23337", package: "npm/lodash@4.17.15", severity: "high", file: "package-lock.json", line: undefined }),
      f({ scanner: "trivy", vuln: "CVE-2021-23337", package: "lodash@4.17.15", severity: "critical", file: "package-lock.json", line: undefined }),
      f({ scanner: "semgrep", rule: "js.eval", line: 4 }),
      f({ scanner: "semgrep", rule: "js.eval", line: 9 }),
    ]);
    expect(out.length).toBe(3);
    expect(out[0]).toMatchObject({ scanner: "trivy", severity: "critical", alsoFrom: ["osv-scanner"] });
  });
});

describe("triage", () => {
  test("the model sees each finding with its code; secrets are never asked about", async () => {
    const dir = tmp();
    write(dir, { "src/math.js": "const x = 1;\nexport const run = (q) => eval(q);\n" });
    const m = model(() => ({ findings: [{ n: 1, verdict: "real", exploitability: "high", why: "user input reaches eval" }] }));
    const out = await triage(m, [f({ scanner: "gitleaks", severity: "critical", rule: "aws" }), f({ rule: "js.eval", line: 2 })], dir);
    expect(m.seen[0]).not.toContain("### Finding 0");
    expect(m.seen[0]).toContain("   2> export const run = (q) => eval(q);");
    expect(out[0]!.triage).toBeUndefined();
    expect(out[1]!.triage).toEqual({ verdict: "real", exploitability: "high", why: "user input reaches eval", by: "local:fake" });
  });

  test("annotate raises a highly exploitable medium and drops nothing; filter drops likely false positives, never secrets or criticals", () => {
    const t = (verdict: any, exploitability: any = "low") => ({ verdict, exploitability, why: "", by: "m" });
    const fs: Triaged[] = [
      { ...f({ severity: "medium" }), triage: t("real", "high") },
      { ...f({ severity: "high" }), triage: t("likely_false_positive") },
      { ...f({ severity: "critical" }), triage: t("likely_false_positive") },
      { ...f({ scanner: "gitleaks", severity: "critical" }), triage: t("likely_false_positive") },
    ];
    const a = apply(fs, "annotate");
    expect(a.dropped).toEqual([]);
    expect(a.kept[0]).toMatchObject({ severity: "high", raisedFrom: "medium" });
    const b = apply(fs, "filter");
    expect(b.dropped.map((x) => x.severity)).toEqual(["high"]);
    expect(b.kept.length).toBe(3);
  });
});

describe("in the scan step", () => {
  const SPEC = (repo: string) => ({ goal: "Make add() return the sum of two numbers", repo, testCmd: "bun test tests", testDir: "tests" });
  const scanner = (fs: SecFinding[]): Scanner => ({ id: "fake", available: async () => true, scan: async () => ({ findings: fs }) });
  const run = async (fs: SecFinding[], m: LocalModel | undefined, over: any = {}) => {
    const cfg = testConfig(over);
    const ledger = new Ledger(cfg.ledgerPath);
    const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
    const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }));
    const foreman = new Foreman(ledger, cfg, { harness: (r) => (r === "tester" ? tester : builder), scanners: [scanner(fs)], commentator: new Commentator(m) });
    const id = await foreman.start(SPEC(await demoRepo()));
    return { s: await foreman.run(id), ledger, id, foreman };
  };

  test("a medium the model rates real and highly exploitable opens G-sec, with its reasoning on the gate", async () => {
    const m = model(() => ({ findings: [{ n: 0, verdict: "real", exploitability: "high", why: "reachable from the request body" }] }));
    const { s, foreman } = await run([f({ severity: "medium", title: "tainted SQL" })], m);
    expect(s.status).toBe("waiting");
    expect(s.gates[0]!.reasons![0]).toBe("high · semgrep · tainted SQL (src/math.js:1) [raised from medium; model: real, high exploitability: reachable from the request body]");
    const done = await foreman.approve(s.gates[0]!.id, "test");
    expect(done.done.scan).toMatchObject({ blocking: 1, counts: { high: 1 } }); // the approved path keeps the triaged view
  });

  test("filter mode: a likely false positive no longer blocks, and the ledger keeps it", async () => {
    const m = model(() => ({ findings: [{ n: 0, verdict: "likely_false_positive", exploitability: "low", why: "test fixture" }] }));
    const { s, ledger, id } = await run([f({ severity: "high" })], m, { security: { scanners: [], triage: "filter" } });
    expect(s.status).toBe("done");
    expect(ledger.events(id).find((e) => e.type === "scan.triaged")!.data.dropped.length).toBe(1);
  });

  test("annotate (the default): the same false positive still stops the line for a person", async () => {
    const m = model(() => ({ findings: [{ n: 0, verdict: "likely_false_positive", exploitability: "low", why: "test fixture" }] }));
    const { s } = await run([f({ severity: "high" })], m);
    expect(s.status).toBe("waiting");
    expect(s.gates[0]!.reasons![0]).toContain("model: likely false positive, low exploitability: test fixture");
  });

  test("a failing model is a warning; the raw findings still gate", async () => {
    const broken: LocalModel = { id: "local:x", complete: async () => "not json" };
    const { s } = await run([f({ severity: "high" })], broken);
    expect(s.status).toBe("waiting");
    expect(s.warnings.some((w) => w.includes("triage by the local model failed"))).toBe(true);
  });
});

const LOCAL = process.env.TF_LOCAL_MODEL;
test.skipIf(!LOCAL)("real local model: eval of request input is real", async () => {
  const dir = tmp();
  write(dir, { "src/api.js": "import express from 'express';\nconst app = express();\napp.post('/calc', (req, res) => {\n  res.send(String(eval(req.body.expr)));\n});\n" });
  const out = await triage(new OpenAICompat("http://127.0.0.1:11434/v1", LOCAL!), dedupe([f({ rule: "javascript.lang.security.eval", file: "src/api.js", line: 4, title: "eval with user input", severity: "high" })]), dir);
  console.log(out[0]!.triage);
  expect(out[0]!.triage!.verdict).not.toBe("likely_false_positive");
}, 180_000);
