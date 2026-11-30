// Twenty CRM client for the Growth Line (W9 9.4): the customer → code → customer
// loop. Feedback becomes a CRM task (internal record — NOT outbound, so no G4);
// when the issue ships, follow-up drafts to the people who asked go out only
// through G4 (see growth.ts). REST: POST {base}/rest/tasks, Bearer API key.
import type { Config } from "./config";

export interface TwentyTask { title: string; body: string; dueAt?: string }

export async function twentyCreateTask(cfg: Config, t: TwentyTask): Promise<unknown> {
  const base = cfg.growth.twentyUrl?.replace(/\/$/, "");
  if (!base) throw new Error("growth.twenty.url is not set");
  const res = await fetch(`${base}/rest/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.growth.twentyApiKey ?? ""}` },
    body: JSON.stringify({ title: t.title, body: t.body, status: "TODO", ...(t.dueAt ? { dueAt: t.dueAt } : {}) }),
  });
  if (!res.ok) throw new Error(`twenty responded ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/** The Growth Line's CRM dependency when growth.twenty.url is configured. */
export function twentyCrm(cfg: Config) {
  return { task: (t: TwentyTask) => twentyCreateTask(cfg, t) };
}
