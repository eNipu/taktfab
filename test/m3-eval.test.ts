import { describe, expect, test } from "bun:test";
import { evalDraft, heuristicEval, modelEval } from "../src/eval";
import { Foreman } from "../src/foreman";
import { GrowthLine } from "../src/growth";
import { Ledger } from "../src/ledger";
import { testConfig } from "./helpers";

function setup(overrides: any = {}) {
  const cfg = testConfig({
    gates: { G2_merge: { when: "risk < 30" }, G4_external: { approve: "human", always: true } },
    growth: { enabled: true, brand_voice: { banned: ["guaranteed"], min_chars: 10, max_chars: 500 }, eval: { min_score: 0.7 } },
    ...overrides,
  });
  const ledger = new Ledger(":memory:");
  return { cfg, ledger, foreman: new Foreman(ledger, cfg) };
}

describe("9.5 eval layer: heuristic + model rubric", () => {
  test("heuristicEval scores structure and length", () => {
    expect(heuristicEval("Ship it now. Short and punchy.", 10, 500).pass).toBe(true);
    const long = "word ".repeat(60) + "."; // one huge sentence
    const r = heuristicEval(long, 10, 5000);
    expect(r.score).toBeLessThan(1);
    expect(r.notes.length).toBeGreaterThan(0);
    expect(heuristicEval("tiny", 10, 500).pass).toBe(false); // too short
  });

  test("modelEval calls the OpenAI-compatible endpoint and parses the rubric JSON", async () => {
    const srv = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: async (req) => {
        expect(new URL(req.url).pathname).toBe("/v1/chat/completions");
        const body = await req.json() as any;
        expect(body.messages[0].content).toContain("brand-voice eval");
        expect(body.messages[0].content).toContain("Some copy.");
        return Response.json({ choices: [{ message: { content: '```json\n{"score": 0.9, "notes": ["warm tone"]}\n```' } }] });
      },
    });
    try {
      const r = await modelEval("Some copy.", "voice guide", { endpoint: `http://127.0.0.1:${srv.port}`, model: "m" });
      expect(r).toEqual({ score: 0.9, pass: true, notes: ["warm tone"] });
      // unreachable endpoint → caller falls back (evalDraft handles it)
      await expect(modelEval("x", "v", { endpoint: "http://127.0.0.1:1", model: "m" })).rejects.toThrow();
    } finally { srv.stop(true); }
  });

  test("evalDraft: hard brand-voice violations force score 0; min_score gates pass; model fallback on outage", async () => {
    const { cfg } = setup();
    const bad = await evalDraft("We guaranteed results, guaranteed.", cfg);
    expect(bad.score).toBe(0);
    expect(bad.pass).toBe(false);
    expect(bad.notes.join(" ")).toContain("guaranteed");
    const good = await evalDraft("Dark mode is now in settings. Try it today.", cfg);
    expect(good.pass).toBe(true);
    // model endpoint configured but down → heuristic fallback, still scored
    const cfgDown = setup({ growth: { enabled: true, eval: { min_score: 0.7, endpoint: "http://127.0.0.1:1", model: "m" } } }).cfg;
    const fb = await evalDraft("Dark mode is now in settings. Try it today.", cfgDown);
    expect(fb.score).toBeGreaterThan(0);
    expect(fb.notes.join(" ")).toContain("heuristic");
    // min_score above the heuristic score → pass=false even without violations
    const cfgStrict = setup({ growth: { enabled: true, eval: { min_score: 1.0 } } }).cfg;
    expect((await evalDraft("Dark mode is now in settings and you can try it today", cfgStrict)).pass).toBe(false); // no closing punctuation → 0.9 < 1.0
  });
});

describe("growth line records growth.eval for drafts and outbound", () => {
  test("a shipped run's launch kit is eval-scored; an outbound request is eval-scored for the G4 human", async () => {
    const { cfg, ledger } = setup();
    const growth = new GrowthLine(ledger, cfg, { send: () => {} });
    ledger.append("r_e", "task.created", { spec: { goal: "Add dark mode", repo: ".", testCmd: "t", testDir: "test" }, base: "main", budgetUsd: 3 });
    ledger.append("r_e", "step.done", { step: "merge", commit: "abc123", branch: "b" });
    ledger.append("r_e", "run.done", {});
    await growth.settled();
    let evals = ledger.eventsOfType(["growth.eval"]);
    expect(evals.length).toBe(1);
    expect(evals[0]!.data.target).toBe("draft");
    expect(evals[0]!.data.score).toBeGreaterThan(0);

    growth.requestOutbound("r_e", "social", "launch post", "Dark mode is now in settings. Try it today.");
    await growth.settled();
    evals = ledger.eventsOfType(["growth.eval"]);
    expect(evals.length).toBe(2);
    expect(evals[1]!.data.target).toBe("outbound");
    expect(evals[1]!.data.pass).toBe(true);
    growth.close();
  });

  test("a model-backed eval (mock endpoint) lands in the ledger with its notes", async () => {
    const srv = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: async () => Response.json({ choices: [{ message: { content: '{"score": 0.2, "notes": ["too salesy"]}' } }] }),
    });
    try {
      const { cfg, ledger } = setup({ growth: { enabled: true, eval: { min_score: 0.7, endpoint: `http://127.0.0.1:${srv.port}`, model: "m" } } });
      const growth = new GrowthLine(ledger, cfg, { send: () => {}, fetchFn: fetch });
      ledger.append("r_m", "task.created", { spec: { goal: "g", repo: ".", testCmd: "t", testDir: "test" }, base: "main", budgetUsd: 3 });
      ledger.append("r_m", "step.done", { step: "merge", commit: "x", branch: "b" });
      ledger.append("r_m", "run.done", {});
      await growth.settled();
      const ev = ledger.eventsOfType(["growth.eval"])[0]!;
      expect(ev.data.score).toBe(0.2);
      expect(ev.data.pass).toBe(false);
      expect(ev.data.notes).toEqual(["too salesy"]);
      growth.close();
    } finally { srv.stop(true); }
  });
});
