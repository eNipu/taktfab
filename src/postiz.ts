// Postiz transport for the Growth Line (W9 9.2): social scheduling via Postiz,
// DRAFTS ONLY. The API is POST {base}/api/public/v1/posts with a top-level
// `type`; we always send "draft" — never "now" or "schedule". Publishing is the
// human's decision: the G4 gate approves the content, and the human promotes
// the draft (or publishes) in the Postiz UI. Nothing here can publish.
import type { Config } from "./config";
import type { Outbound } from "./growth";

export interface PostizPostResult { postId: string; integration: string }

/** Create a draft post in Postiz. Throws on any non-2xx so the Growth Line records outbound.failed. */
export async function postizCreateDraft(cfg: Config, o: { channel: string; title: string; body: string }): Promise<PostizPostResult[]> {
  const base = cfg.growth.postizUrl?.replace(/\/$/, "");
  if (!base) throw new Error("growth.postiz.url is not set");
  const integration = cfg.growth.postizIntegrations[o.channel];
  if (!integration) throw new Error(`growth.postiz.integrations has no integration id for channel "${o.channel}"`);
  const res = await fetch(`${base}/api/public/v1/posts`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: cfg.growth.postizApiKey ?? "" },
    body: JSON.stringify({
      type: "draft", // drafts only; publishing is gated at G4 + done by a human in Postiz
      date: new Date().toISOString(),
      shortLink: false,
      tags: [],
      posts: [{ integration: { id: integration }, value: [{ content: o.body, image: [] }], settings: {} }],
    }),
  });
  if (!res.ok) throw new Error(`postiz responded ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as PostizPostResult[];
}

/** The Growth Line's send transport: stage a Postiz draft. Only ever invoked after a G4 gate is approved. */
export function postizSend(cfg: Config) {
  return async (o: Outbound) => {
    await postizCreateDraft(cfg, o);
  };
}
