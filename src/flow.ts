// Data flow (W13): where your data went. Every agent call writes a lineage
// record (destination, bytes out, tokens, data labels, policy), and each one
// says what its prompt was made of. This folds them into a three-column flow
//   source (task, instructions, repo map, memory)  →  agent  →  destination
// weighted by bytes, with the data labels that travelled on each link. The
// cockpit draws it as a Sankey; `tfab flow` prints it.
import type { Ledger } from "./ledger";

export interface FlowLink { from: string; to: string; bytes: number; tokens: number; calls: number; labels: string[] }
export interface Flow { links: FlowLink[]; totalBytes: number; calls: number; since: string }

export const SOURCES = ["task", "instructions", "repo map", "memory"] as const;

/** What one prompt was made of, in bytes. Whatever is not a kit part is the task itself. */
export function promptSources(promptChars: number, kit: any, role: string): Record<string, number> {
  const instructions = String(kit?.compiled ?? "").length;
  const map = String(kit?.map?.text ?? "").length;
  const memory = String(kit?.memory?.[role]?.text ?? "").length;
  return { task: Math.max(0, promptChars - instructions - map - memory), instructions, "repo map": map, memory };
}

export function dataFlow(ledger: Ledger, sinceDays = 30, now = new Date()): Flow {
  const since = new Date(now.getTime() - sinceDays * 86_400_000).toISOString();
  const links = new Map<string, FlowLink>();
  const add = (from: string, to: string, bytes: number, tokens: number, labels: string[]) => {
    const k = `${from}\t${to}`;
    const l = links.get(k) ?? { from, to, bytes: 0, tokens: 0, calls: 0, labels: [] };
    l.bytes += bytes; l.tokens += tokens; l.calls++;
    l.labels = [...new Set([...l.labels, ...labels])].sort();
    links.set(k, l);
  };
  let total = 0, calls = 0;
  for (const e of ledger.eventsOfType(["lineage"], since)) {
    const d = e.data;
    const agent = `${d.role} · ${d.harness}`;
    const bytes = Number(d.bytesOut ?? 0);
    const tokens = Number(d.tokensIn ?? 0) + Number(d.tokensOut ?? 0);
    const labels: string[] = d.labels ?? [];
    const parts: Record<string, number> = d.sources ?? { task: bytes };
    for (const [src, b] of Object.entries(parts)) if (b > 0) add(src, agent, b, 0, labels);
    add(agent, String(d.destination ?? "unknown"), bytes, tokens, labels);
    total += bytes; calls++;
  }
  return { links: [...links.values()].sort((a, b) => b.bytes - a.bytes), totalBytes: total, calls, since };
}
