// W9 9.3: the landing page is generated from product docs and shipped features —
// README/docs for the copy, the Growth Line's launch-kit drafts for the hero —
// with SEO meta, OpenGraph, JSON-LD and a sitemap. The headline A/B variant comes
// from PostHog (feature flag) when configured, else a deterministic hash.
// Rendered to a static dir; deploying it is the Ops role's job (M2).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Config } from "./config";
import type { Ledger } from "./ledger";
import type { LaunchKit } from "./growth";

export interface LandingInput {
  name: string;
  repo: string;
  /** Latest launch-kit drafts (feature.shipped), newest first. */
  kits: Array<{ run: string; kit: LaunchKit; at: string }>;
  baseUrl?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

function readIf(path: string): string {
  try { return existsSync(path) ? readFileSync(path, "utf8") : ""; } catch { return ""; }
}

/** First markdown paragraph of a doc, for meta descriptions. */
export function firstParagraph(md: string, max = 160): string {
  const p = md.split(/\n\s*\n/).map((x) => x.trim()).find((x) => x && !x.startsWith("#") && !x.startsWith("<") && !x.startsWith("```"));
  return (p ?? "").replace(/[#*`[\]]/g, "").replace(/\s+/g, " ").slice(0, max);
}

/** FNV-1a hash → [0,1): stable bucketing when PostHog is not configured. */
export function hashBucket(key: string, distinctId: string): number {
  const s = `${key}:${distinctId}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h / 0xffffffff;
}

/**
 * Pick the A/B variant of a flag: PostHog /decide/v3/ when growth.posthog is
 * configured, else a deterministic hash of (flag, distinctId) so every visitor
 * sees the same variant and tests are stable. Returns the variant key.
 */
export async function pickVariant(cfg: Config, flag: string, distinctId = "anonymous", posthogFetch: typeof fetch = fetch): Promise<string> {
  const ph = cfg.growth.posthog;
  if (!ph) return hashBucket(flag, distinctId) < 0.5 ? "control" : "treatment";
  try {
    const r = await posthogFetch(`${ph.host.replace(/\/$/, "")}/decide/v3/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: ph.key, distinct_id: distinctId }),
    });
    if (!r.ok) throw new Error(`posthog ${r.status}`);
    const flags = ((await r.json()) as any).featureFlags ?? {};
    const v = flags[flag];
    return typeof v === "string" ? v : v === true ? "treatment" : "control";
  } catch {
    return hashBucket(flag, distinctId) < 0.5 ? "control" : "treatment"; // fail to the local bucket
  }
}

export interface LandingFiles { "index.html": string; "sitemap.xml": string; "robots.txt": string; "site.webmanifest": string }

export function renderLanding(inp: LandingInput, variant: string, baseUrl = "https://example.com"): LandingFiles {
  const readme = readIf(join(inp.repo, "README.md"));
  const changelog = readIf(join(inp.repo, "CHANGELOG.md"));
  const description = firstParagraph(readme) || `${inp.name} — your AI team, on takt.`;
  const hero = inp.kits[0];
  const headline = variant === "treatment" && hero
    ? `Now shipping: ${hero.kit.changelog.replace(/^- /, "").split("(")[0]!.trim()}`
    : `${inp.name} — ship with your AI team`;
  const features = inp.kits.slice(0, 5).map((k) => k.kit.changelog.replace(/^- /, ""));
  const entries = changelog.split(/\n/).filter((l) => /^\s*[-*] /.test(l)).slice(0, 10);
  const ld = { "@context": "https://schema.org", "@type": "SoftwareApplication", name: inp.name, description, applicationCategory: "DeveloperApplication" };
  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(headline)}</title>
<meta name="description" content="${esc(description)}">
<meta property="og:title" content="${esc(headline)}"><meta property="og:description" content="${esc(description)}"><meta property="og:type" content="website"><meta property="og:url" content="${esc(baseUrl)}/">
<meta name="twitter:card" content="summary_large_image">
<link rel="canonical" href="${esc(baseUrl)}/">
<script type="application/ld+json">${JSON.stringify(ld)}</script>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:44rem;margin:3rem auto;padding:0 1rem;color:#141414}h1{font-size:2rem}li{margin:.3rem 0}.muted{color:#666}</style>
</head><body>
<h1>${esc(headline)}</h1>
<p>${esc(description)}</p>
${hero ? `<p class="muted">Latest: ${esc(hero.kit.changelog)} · <a href="#changelog">changelog</a></p>` : ""}
${features.length ? `<h2>Recently shipped</h2><ul>${features.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}
${entries.length ? `<h2 id="changelog">Changelog</h2><ul>${entries.map((e) => `<li>${esc(e.replace(/^\s*[-*] /, ""))}</li>`).join("")}</ul>` : ""}
<p class="muted">variant: ${esc(variant)}</p>
</body></html>`;
  return {
    "index.html": html,
    "sitemap.xml": `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${esc(baseUrl)}/</loc></url></urlset>\n`,
    "robots.txt": `User-agent: *\nAllow: /\nSitemap: ${esc(baseUrl)}/sitemap.xml\n`,
    "site.webmanifest": JSON.stringify({ name: inp.name, short_name: inp.name, start_url: "/", display: "standalone" }, null, 2),
  };
}

/** Generate the static site into growth.landing.outDir (default <stateDir>/site). Returns the files. */
export async function generateLanding(cfg: Config, ledger: Ledger, opts: { repo?: string; baseUrl?: string; distinctId?: string } = {}): Promise<{ dir: string; files: LandingFiles; variant: string }> {
  const repo = resolve(opts.repo ?? cfg.baseDir);
  const drafts = ledger.eventsOfType(["growth.drafted"]).map((e) => ({ run: e.data.run ?? e.run, kit: e.data.kit as LaunchKit, at: e.ts })).reverse();
  const variant = await pickVariant(cfg, "landing-headline", opts.distinctId ?? "deploy");
  const baseUrl = opts.baseUrl ?? cfg.growth.landing.baseUrl ?? "https://example.com";
  const files = renderLanding({ name: cfg.name, repo, kits: drafts, baseUrl }, variant, baseUrl);
  const dir = resolve(cfg.baseDir, cfg.growth.landing.outDir);
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return { dir, files, variant };
}
