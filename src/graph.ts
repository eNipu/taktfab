// The Cognee project graph (M2): the repository's own knowledge — markdown docs,
// ADRs, AGENTS.md files, and the ledger's run traces — cognified into one dataset
// per project (`taktfab-project-graph-<key>`), so questions can be asked of the
// graph ("where do we handle refunds?", "which runs touched auth?") instead of only
// of memory chunks. The memory git repo stays the source of truth for memories;
// the project graph is a rebuildable index over the repo and the ledger.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { CogneeIndex } from "./cognee";
import type { Ledger } from "./ledger";
import { projectKey } from "./memory";

export const PROJECT_GRAPH_DATASET = "taktfab-project-graph";

export const graphDataset = (project: string) => `${PROJECT_GRAPH_DATASET}-${project}`.replace(/[^A-Za-z0-9_-]+/g, "-");

const SKIP_DIRS = new Set([".git", "node_modules", ".taktfab", "bays", "dist", "build", ".next", "coverage"]);

/** Every markdown file in the repo (docs, ADRs, AGENTS.md, README), excluding junk dirs. */
export function repoDocs(repo: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  const walk = (dir: string) => {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const f of entries) {
      if (SKIP_DIRS.has(f)) continue;
      const p = join(dir, f);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if (f.endsWith(".md") && st.size < 200_000) {
        try { out.push({ path: relative(repo, p), text: readFileSync(p, "utf8") }); } catch { /* unreadable file: skipped */ }
      }
    }
  };
  walk(repo);
  return out;
}

/** One synthetic document per finished run: goal, outcome, cost, what changed. */
export function runTraces(ledger: Ledger, limit = 500): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  for (const run of ledger.runs().slice(-limit)) {
    const evs = ledger.events(run);
    const created = evs.find((e) => e.type === "task.created");
    const done = evs.find((e) => e.type === "run.done");
    const failed = evs.find((e) => e.type === "run.failed");
    if (!created) continue;
    const spec = created.data.spec;
    const harnesses = [...new Set(evs.filter((e) => e.type === "harness.result").map((e) => `${e.data.role}:${e.data.harness}`))];
    const verifies = evs.filter((e) => e.type === "verify.result").map((e) => e.data.passed);
    const cost = evs.filter((e) => e.type === "harness.result").reduce((a, e) => a + Number(e.data.costUsd ?? 0), 0);
    out.push({
      path: `traces/${run}.md`,
      text: `# Run ${run}: ${spec.goal}\n\n- repo: ${spec.repo}\n- status: ${done ? "done" : failed ? `failed (${failed.data.error})` : "unfinished"}\n`
        + `- agents: ${harnesses.join(", ") || "none"}\n- verify attempts: ${verifies.map((p) => (p ? "pass" : "fail")).join(", ") || "none"}\n- cost: $${cost.toFixed(2)}\n`
        + `- tests: ${spec.testCmd} in ${spec.testDir}\n`,
    });
  }
  return out;
}

export interface GraphBuild { dataset: string; project: string; files: number; traces: number }

/** Build (or rebuild) the project graph for a repo in Cognee. */
export async function buildProjectGraph(cognee: CogneeIndex, ledger: Ledger, repo: string, opts: { withTraces?: boolean } = {}): Promise<GraphBuild> {
  const project = await projectKey(repo);
  const dataset = graphDataset(project);
  await cognee.deleteDataset(dataset); // rebuild from scratch
  const docs = repoDocs(repo);
  for (const d of docs) await cognee.addDocument(dataset, `repo/${d.path}`, `# ${d.path}\n\n${d.text}`);
  let traces = 0;
  if (opts.withTraces !== false) {
    const ts = runTraces(ledger);
    for (const t of ts) await cognee.addDocument(dataset, t.path, t.text);
    traces = ts.length;
  }
  await cognee.cognifyDataset(dataset);
  return { dataset, project, files: docs.length, traces };
}
