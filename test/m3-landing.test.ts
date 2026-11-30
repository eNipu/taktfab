import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { generateLanding, hashBucket, pickVariant, renderLanding, firstParagraph } from "../src/landing";
import { Ledger } from "../src/ledger";
import { testConfig, tmp, write, demoRepo } from "./helpers";

function setup(overrides: any = {}) {
  const cfg = testConfig({
    factory: { name: "my-startup" },
    gates: { G4_external: { approve: "human", always: true } },
    growth: { enabled: true, landing: { out: "site", base_url: "https://my-startup.example" } },
    ...overrides,
  });
  return { cfg, ledger: new Ledger(":memory:") };
}

const KIT = { changelog: "- Dark mode in settings (abc123 · run r1)", docsNote: "d", launchPost: "Dark mode is here!", followUps: [] };

describe("9.3: landing page from docs + launch kits", () => {
  test("firstParagraph picks the first real paragraph for the meta description", () => {
    expect(firstParagraph("# Title\n\nShip software with your AI team.\n\nMore.")).toBe("Ship software with your AI team.");
    expect(firstParagraph("# Only a title")).toBe("");
  });

  test("hashBucket is deterministic and in [0,1)", () => {
    expect(hashBucket("landing-headline", "deploy")).toBe(hashBucket("landing-headline", "deploy"));
    expect(hashBucket("landing-headline", "deploy")).toBeGreaterThanOrEqual(0);
    expect(hashBucket("landing-headline", "deploy")).toBeLessThan(1);
  });

  test("renderLanding: SEO meta, OpenGraph, JSON-LD, sitemap, robots, variant headline", () => {
    const files = renderLanding({
      name: "my-startup", repo: "/nonexistent", baseUrl: "https://x.example",
      kits: [{ run: "r1", kit: KIT, at: "2026-01-01" }],
    }, "treatment", "https://x.example");
    const html = files["index.html"];
    expect(html).toContain('<meta name="description"');
    expect(html).toContain('property="og:title"');
    expect(html).toContain('rel="canonical"');
    expect(html).toContain("application/ld+json");
    expect(html).toContain("SoftwareApplication");
    expect(html).toContain("Now shipping: Dark mode in settings"); // treatment + hero
    expect(html).toContain("Dark mode in settings (abc123 · run r1)"); // feature list
    expect(html).toContain("variant: treatment");
    expect(files["sitemap.xml"]).toContain("https://x.example/");
    expect(files["robots.txt"]).toContain("Sitemap: https://x.example/sitemap.xml");
    const control = renderLanding({ name: "my-startup", repo: "/nonexistent", kits: [] }, "control");
    expect(control["index.html"]).toContain("my-startup — ship with your AI team");
  });

  test("generateLanding writes the static site into the configured dir, from README + growth.drafted", async () => {
    const repo = await demoRepo();
    write(repo, { "README.md": "# demo\n\nThe demo product does demos.\n", "CHANGELOG.md": "# Changelog\n\n- Added dark mode\n- Fixed login\n" });
    const { cfg, ledger } = setup();
    ledger.append("r1", "growth.drafted", { run: "r1", kit: KIT, status: "draft" });
    const r = await generateLanding(cfg, ledger, { repo });
    expect(r.dir.endsWith("site")).toBe(true);
    for (const f of ["index.html", "sitemap.xml", "robots.txt", "site.webmanifest"]) expect(existsSync(join(r.dir, f))).toBe(true);
    const html = readFileSync(join(r.dir, "index.html"), "utf8");
    expect(html).toContain("The demo product does demos."); // meta description from README
    expect(html).toContain("Added dark mode"); // changelog entries
    expect(html).toContain("Dark mode in settings"); // launch-kit hero
    expect(r.variant).toMatch(/^(control|treatment)$/);
  });

  test("pickVariant uses PostHog decide/v3 when configured, local hash otherwise (and on outage)", async () => {
    const { cfg } = setup();
    // no posthog → deterministic local bucket
    const v1 = await pickVariant(cfg, "landing-headline", "deploy");
    expect(v1).toBe(hashBucket("landing-headline", "deploy") < 0.5 ? "control" : "treatment");
    // fake PostHog decide
    const srv = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: async (req) => {
        expect(new URL(req.url).pathname).toBe("/decide/v3/");
        const body = await req.json() as any;
        expect(body.api_key).toBe("phc_test");
        return Response.json({ featureFlags: { "landing-headline": "treatment" } });
      },
    });
    try {
      const cfgPh = testConfig({ growth: { enabled: true, posthog: { host: `http://127.0.0.1:${srv.port}`, key: "phc_test" } } });
      expect(await pickVariant(cfgPh, "landing-headline", "u1")).toBe("treatment");
      // outage → falls back to the stable hash, never throws
      srv.stop(true);
      const v = await pickVariant(cfgPh, "landing-headline", "u1");
      expect(v).toMatch(/^(control|treatment)$/);
    } finally { srv.stop(true); }
  });
});
