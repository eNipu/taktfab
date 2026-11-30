import { describe, expect, test } from "bun:test";
import { CogneeIndex } from "../src/cognee";
import { buildProjectGraph, graphDataset, repoDocs, runTraces } from "../src/graph";
import { Ledger } from "../src/ledger";
import { projectKey } from "../src/memory";
import { demoRepo, write } from "./helpers";

/** A fake Cognee 1.6 server: enough of the REST API for the project graph. */
function fakeCognee() {
  const datasets = new Map<string, { id: string; name: string; docs: Array<{ id: string; name: string; text: string }> }>();
  const cognified: string[] = [];
  let n = 0;
  const srv = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    routes: {
      "/api/v1/datasets": () => Response.json([...datasets.values()].map((d) => ({ id: d.id, name: d.name }))),
      "/api/v1/add": {
        POST: async (req) => {
          const form = await req.formData();
          const file = form.get("data") as File;
          const dsName = String(form.get("datasetName"));
          let ds = [...datasets.values()].find((d) => d.name === dsName);
          if (!ds) { ds = { id: `ds-${++n}`, name: dsName, docs: [] }; datasets.set(ds.id, ds); }
          ds.docs.push({ id: `d-${++n}`, name: file.name, text: await file.text() });
          return Response.json({ dataset_id: ds.id });
        },
      },
      "/api/v1/cognify": {
        POST: async (req) => {
          const body: any = await req.json();
          cognified.push(...(body.datasets ?? []));
          return Response.json({});
        },
      },
      "/api/v1/datasets/:id": {
        DELETE: ({ params }) => { datasets.delete(params.id); return Response.json({}); },
      },
    },
  });
  return { srv, datasets, cognified, url: `http://${srv.hostname}:${srv.port}` };
}

describe("cognee project graph", () => {
  test("repoDocs collects markdown, skipping junk dirs", async () => {
    const repo = await demoRepo();
    write(repo, { "docs/adr/001.md": "# ADR 1\n", "node_modules/x/README.md": "junk\n", ".taktfab/junk.md": "junk\n", "src/notes.md": "notes\n" });
    const docs = repoDocs(repo).map((d) => d.path).sort();
    expect(docs).toEqual(["AGENTS.md", "docs/README.md", "docs/adr/001.md", "src/AGENTS.md", "src/notes.md"]);
  });

  test("runTraces summarises finished and failed runs from the ledger", async () => {
    const ledger = new Ledger(":memory:");
    ledger.append("r-1", "task.created", { spec: { goal: "fix add", repo: "/x", testCmd: "bun test tests", testDir: "tests" }, base: "main" });
    ledger.append("r-1", "harness.result", { role: "builder", harness: "claude-code", costUsd: 0.4, ok: true });
    ledger.append("r-1", "verify.result", { attempt: 1, passed: true });
    ledger.append("r-1", "run.done", { costUsd: 0.4 });
    ledger.append("r-2", "task.created", { spec: { goal: "break it", repo: "/x", testCmd: "bun test tests", testDir: "tests" }, base: "main" });
    ledger.append("r-2", "run.failed", { step: "build", error: "sealed tests still failing after 3 attempts" });
    const traces = runTraces(ledger);
    expect(traces.length).toBe(2);
    expect(traces[0]!.path).toBe("traces/r-1.md");
    expect(traces[0]!.text).toContain("status: done");
    expect(traces[0]!.text).toContain("builder:claude-code");
    expect(traces[1]!.text).toContain("failed");
  });

  test("buildProjectGraph uploads repo docs and run traces to one project dataset, then cognifies", async () => {
    const repo = await demoRepo();
    write(repo, { "docs/adr/001.md": "# ADR 1: integer cents\n" });
    const ledger = new Ledger(":memory:");
    ledger.append("r-1", "task.created", { spec: { goal: "fix add", repo, testCmd: "bun test tests", testDir: "tests" }, base: "main" });
    ledger.append("r-1", "run.done", { costUsd: 0 });
    const fake = fakeCognee();
    try {
      const cognee = new CogneeIndex(fake.url);
      const b = await buildProjectGraph(cognee, ledger, repo);
      const project = await projectKey(repo);
      expect(b.dataset).toBe(graphDataset(project));
      expect(b.files).toBe(4); // AGENTS.md, src/AGENTS.md, docs/README.md, docs/adr/001.md
      expect(b.traces).toBe(1);
      const ds = [...fake.datasets.values()].find((d) => d.name === b.dataset)!;
      const names = ds.docs.map((d) => d.name).sort();
      expect(names).toContain("repo/docs/adr/001.md");
      expect(names).toContain("repo/AGENTS.md");
      expect(names).toContain("traces/r-1.md");
      expect(ds.docs.find((d) => d.name === "repo/docs/adr/001.md")!.text).toContain("integer cents");
      expect(fake.cognified).toEqual([b.dataset]);
      // rebuilding replaces the dataset rather than appending
      await buildProjectGraph(cognee, ledger, repo);
      const again = [...fake.datasets.values()].filter((d) => d.name === b.dataset);
      expect(again.length).toBe(1);
      expect(again[0]!.docs.length).toBe(5);
    } finally { fake.srv.stop(true); }
  });
});
