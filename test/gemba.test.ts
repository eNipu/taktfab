import { describe, expect, test } from "bun:test";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { floorData, serve } from "../src/server";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

const setup = async () => {
  const repo = await demoRepo();
  const cfg = testConfig();
  const ledger = new Ledger(cfg.ledgerPath);
  const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
  const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }), 0.3);
  const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester : builder) });
  const id = await foreman.start({ goal: "Make add() return the sum", repo, testCmd: "bun test tests", testDir: "tests" });
  await foreman.run(id);
  ledger.append("*", "patchpilot.acted", { vuln: "CVE-2026-1", package: "lodash", severity: "critical", risk: 45, undo: "git revert x" });
  return { cfg, ledger, foreman };
};

describe("gemba floor view", () => {
  test("floorData: runs by step and status, gates, budget, fitness, bench, kaizen, patch pilot", async () => {
    const { cfg, foreman } = await setup();
    const fl = floorData(foreman, cfg);
    expect(fl.byStatus.done).toBe(1);
    expect(fl.steps.map((s) => s.step)).toEqual(["kit", "bay", "seal", "build", "scan", "gate", "merge"]);
    expect(fl.steps.every((s) => s.runs.length === 0)).toBe(true); // nothing in flight
    expect(fl.daily.limitUsd).toBeGreaterThan(0);
    expect(fl.fitness.length).toBeGreaterThan(0);
    expect(fl.bench).toEqual([]);
    expect(fl.patchpilot.length).toBe(1);
    expect(fl.patchpilot[0]!.vuln).toBe("CVE-2026-1");
    expect(fl.andon).toBe(false);
  });

  test("the cockpit serves /api/floor and the page mentions Gemba", async () => {
    const { cfg, foreman } = await setup();
    const srv = serve(foreman, cfg, 0);
    try {
      const base = `http://${srv.hostname}:${srv.port}`;
      const r = await fetch(`${base}/api/floor`);
      expect(r.status).toBe(200);
      const j: any = await r.json();
      expect(j.byStatus.done).toBe(1);
      expect(Array.isArray(j.steps)).toBe(true);
      const page = await (await fetch(`${base}/`)).text();
      expect(page).toContain("Gemba");
      // the state endpoint still works
      const st = await (await fetch(`${base}/api/state`)).json();
      expect(st.runs.length).toBe(1);
    } finally { srv.stop(true); }
  });
});
