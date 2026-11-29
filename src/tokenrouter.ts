// The token router (BLUEPRINT TOK): one OpenAI-compatible endpoint on this
// machine that routes each model to the upstream that serves it — local servers
// first, then any configured provider — falls back to the next upstream on
// failure, and records every call (model, upstream, tokens, cost) in the ledger.
// Point the native harness (TF_LOCAL_ENDPOINT) or the Commentator at it and all
// model traffic goes through one chokepoint with accounting.
import type { Ledger } from "./ledger";

export interface Upstream {
  name: string;
  /** OpenAI-compatible base, e.g. http://127.0.0.1:11434/v1 */
  endpoint: string;
  /** Models this upstream serves; "*" serves anything (fallback only). */
  models: string[];
  apiKey?: string;
  /** USD per 1k tokens, when the upstream charges (local servers: 0). */
  usdPer1k?: number;
}

export interface RoutedCompletion {
  text: string;
  model: string;
  upstream: string;
  tokensIn?: number;
  tokensOut?: number;
  costUsd: number;
  ms: number;
}

export class TokenRouter {
  constructor(public upstreams: Upstream[], private ledger?: Ledger, private runId = "*") {}

  /** Upstreams that list this model first, then the rest as fallback. */
  order(model: string): Upstream[] {
    const direct = this.upstreams.filter((u) => u.models.includes(model) || u.models.includes("*"));
    return [...direct, ...this.upstreams.filter((u) => !direct.includes(u))];
  }

  async complete(model: string, messages: Array<{ role: string; content: string }>, opts: { temperature?: number; maxTokens?: number; timeoutMs?: number } = {}): Promise<RoutedCompletion> {
    let lastErr = "no upstreams configured";
    for (const u of this.order(model)) {
      const t0 = performance.now();
      try {
        const r = await fetch(`${u.endpoint.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(u.apiKey ? { authorization: `Bearer ${u.apiKey}` } : {}) },
          signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
          body: JSON.stringify({ model, messages, temperature: opts.temperature ?? 0.2, max_tokens: opts.maxTokens ?? 400, stream: false }),
        });
        if (!r.ok) { lastErr = `${u.name}: HTTP ${r.status} ${(await r.text()).slice(0, 120)}`; continue; }
        const j: any = await r.json();
        const text = String(j.choices?.[0]?.message?.content ?? "").trim();
        const tokensIn = Number(j.usage?.prompt_tokens ?? 0) || undefined;
        const tokensOut = Number(j.usage?.completion_tokens ?? 0) || undefined;
        const costUsd = ((tokensIn ?? 0) + (tokensOut ?? 0)) / 1000 * (u.usdPer1k ?? 0);
        this.ledger?.append(this.runId, "tokenrouter.call", { model, upstream: u.name, tokensIn, tokensOut, costUsd });
        return { text, model: String(j.model ?? model), upstream: u.name, tokensIn, tokensOut, costUsd, ms: Math.round(performance.now() - t0) };
      } catch (e: any) {
        lastErr = `${u.name}: ${String(e?.message ?? e).slice(0, 120)}`;
      }
    }
    throw new Error(`no upstream served "${model}": ${lastErr}`);
  }

  /** Serve the router as an OpenAI-compatible proxy on loopback. */
  serve(port = 7171, hostname = "127.0.0.1") {
    const router = this;
    return Bun.serve({
      hostname, port, idleTimeout: 0,
      routes: {
        "/v1/models": () => Response.json({ object: "list", data: [...new Set(router.upstreams.flatMap((u) => u.models.filter((m) => m !== "*")))].map((id) => ({ object: "model", id })) }),
        "/v1/chat/completions": {
          POST: async (req) => {
            const body: any = await req.json();
            try {
              const r = await router.complete(String(body.model ?? ""), body.messages ?? [], { temperature: body.temperature, maxTokens: body.max_tokens, timeoutMs: 300_000 });
              return Response.json({
                object: "chat.completion", model: r.model,
                choices: [{ index: 0, message: { role: "assistant", content: r.text }, finish_reason: "stop" }],
                usage: { prompt_tokens: r.tokensIn ?? 0, completion_tokens: r.tokensOut ?? 0, total_tokens: (r.tokensIn ?? 0) + (r.tokensOut ?? 0) },
              });
            } catch (e: any) {
              return Response.json({ error: { message: String(e?.message ?? e) } }, { status: 502 });
            }
          },
        },
      },
    });
  }
}

/**
 * providers: in factory.yaml. Local servers need only an endpoint; a vendor
 * provider needs its endpoint and api_key (env:VAR resolved). `models` lists
 * what it serves; omit it to serve anything (fallback).
 *   providers:
 *     local: [{ name: ollama, endpoint: http://127.0.0.1:11434/v1, models: [qwen3] }]
 *     openai: { endpoint: https://api.openai.com/v1, api_key: env:OPENAI_API_KEY, models: [gpt-5.5] }
 */
export function upstreamsFromConfig(raw: any): Upstream[] {
  const out: Upstream[] = [];
  const secret = (v: unknown) => (typeof v === "string" && v.startsWith("env:") ? process.env[v.slice(4)] : v === undefined ? undefined : String(v));
  const local: any[] = Array.isArray(raw?.providers?.local) ? raw.providers.local : [];
  for (const l of local) {
    if (!l?.endpoint) continue;
    out.push({ name: String(l.name ?? "local"), endpoint: String(l.endpoint).replace(/\/$/, ""), models: Array.isArray(l.models) ? l.models.map(String) : ["*"] });
  }
  for (const [name, p] of Object.entries<any>(raw?.providers ?? {})) {
    if (name === "local" || Array.isArray(p) || !p?.endpoint) continue;
    out.push({ name, endpoint: String(p.endpoint).replace(/\/$/, ""), models: Array.isArray(p.models) ? p.models.map(String) : ["*"], apiKey: secret(p.api_key), usdPer1k: p.usd_per_1k !== undefined ? Number(p.usd_per_1k) : undefined });
  }
  return out;
}
