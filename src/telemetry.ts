import type { LedgerEvent } from "./ledger";
import { sha256 } from "./proc";

export function harnessSpans(events: LedgerEvent[]) {
  return events.filter(e => e.type === "harness.result").map(e => {
    const d = e.data;
    const end = Date.parse(e.ts);
    const duration = Number.isFinite(d.ms) ? Math.max(0, Math.round(d.ms)) : 0;
    return {
      traceId: sha256(e.run).slice(0, 32),
      spanId: e.hash.slice(0, 16),
      name: String(d.role || "harness"),
      startTimeUnixNano: String(BigInt(end - duration) * 1000000n),
      endTimeUnixNano: String(BigInt(end) * 1000000n),
      status: { code: d.ok ? 1 : 2 },
      attributes: [
        { key: "gen_ai.response.model", value: { stringValue: String(d.model || d.harness || "unknown") } },
        { key: "gen_ai.usage.input_tokens", value: { intValue: String(d.tokensIn ?? 0) } },
        { key: "gen_ai.usage.output_tokens", value: { intValue: String(d.tokensOut ?? 0) } },
      ],
    };
  });
}

export async function exportLangfuse(events: LedgerEvent[], airgapped: boolean) {
  if (airgapped) throw new Error("Langfuse export is disabled for air-gapped factories");
  const { LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY } = process.env;
  if (!LANGFUSE_BASE_URL || !LANGFUSE_PUBLIC_KEY || !LANGFUSE_SECRET_KEY)
    throw new Error("Set LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY");
  const endpoint = new URL(LANGFUSE_BASE_URL.replace(/\/+$/, "") + "/api/public/otel/v1/traces");
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)))
    throw new Error("Langfuse requires HTTPS or loopback HTTP");
  const spans = harnessSpans(events);
  for (let i = 0; i < spans.length; i += 100) {
    const response = await fetch(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { "content-type": "application/json", authorization: "Basic " + Buffer.from(LANGFUSE_PUBLIC_KEY + ":" + LANGFUSE_SECRET_KEY).toString("base64") },
      body: JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "taktfab" } }] }, scopeSpans: [{ scope: { name: "taktfab.harness" }, spans: spans.slice(i, i + 100) }] }] }),
    });
    if (!response.ok) throw new Error("Langfuse returned HTTP " + response.status);
    const body = await response.text();
    if (body && Number(JSON.parse(body).partialSuccess?.rejectedSpans) > 0) throw new Error("Langfuse rejected spans");
  }
  return spans.length;
}
