/**
 * Optional credentialed integration tests. SKIPPED BY DEFAULT — they consume
 * paid provider credits and only run when the corresponding env keys are set.
 * CI never sets these; run locally at your own cost.
 */

import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { mapSite } from "../src/fetch/map.ts";
import { camoufoxServerFetch, probeCamoufoxServer } from "../src/fetch/rendered.ts";
import { BraveAdapter } from "../src/providers/brave.ts";
import { SerperAdapter } from "../src/providers/serper.ts";

const config = loadConfig();
const opts = { timeoutMs: 15_000 };
const has = (u: NodeJS.ProcessEnv, k: string) => Boolean(u[k]);

describe.skipIf(!has(process.env, "SERPER_API_KEY"))("serper live", () => {
  const adapter = new SerperAdapter(config.serperApiKey);
  it("web search returns normalized results", async () => {
    const out = await adapter.search("web", { query: "pi coding agent", num: 5, page: 0, safesearch: "moderate" }, opts);
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.results[0]).toMatchObject({ provider: "serper" });
  }, 30_000);
});

describe.skipIf(!has(process.env, "BRAVE_API_KEY"))("brave live", () => {
  const adapter = new BraveAdapter(config.braveApiKey);
  it("web search returns normalized results", async () => {
    const out = await adapter.search("web", { query: "pi coding agent", num: 5, page: 0, safesearch: "moderate" }, opts);
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.results[0]).toMatchObject({ provider: "brave" });
  }, 30_000);
});

describe.skipIf(!has(process.env, "FIRE_CRAWL_API_KEY"))("firecrawl live", () => {
  it("maps a public site's URLs via POST /v2/map", async () => {
    const result = await mapSite("https://example.com", {
      allowLocalNetworks: config.allowLocalNetworks,
      allowedHosts: config.allowedHosts,
      firecrawlApiKey: config.firecrawlApiKey,
      firecrawlBaseUrl: config.firecrawlBaseUrl,
      limit: 3,
      rawBodyMaxBytes: config.rawBodyMaxBytes,
      timeoutMs: config.timeoutMs,
    });
    expect(result.provider).toBe("firecrawl");
    expect(Array.isArray(result.links)).toBe(true);
    expect(result.links.length).toBeLessThanOrEqual(3);
    expect(result.links.every((l) => /^https?:/.test(l.url))).toBe(true);
  }, 30_000);
});

describe.skipIf(!has(process.env, "PI_WEB_TOOLS_CAMOUFOX_BASE_URL"))("remote camoufox server live", () => {
  const server = config.camoufoxServer;
  it("renders a benign page and cleans up its own session", async () => {
    expect(await probeCamoufoxServer(server!, { apiKey: config.camoufoxApiKey })).toBe(true);
    const result = await camoufoxServerFetch("https://example.com", {
      renderer: "camoufox",
      camoufoxServer: server,
      camoufoxApiKey: config.camoufoxApiKey,
      allowLocalNetworks: config.allowLocalNetworks,
      allowedHosts: config.allowedHosts,
      python: config.python,
      maxChars: config.fetchMaxChars,
      rawBodyMaxBytes: config.rawBodyMaxBytes,
      timeoutMs: config.timeoutMs,
    });
    expect(result.provider).toBe("camoufox");
    expect(result.tier).toBe("rendered");
    expect(result.markdown.trim().length).toBeGreaterThan(0);
    expect(result.finalUrl).toContain("example.com");
    expect(result.title).toMatch(/example/i);
    expect(result.warning).toMatch(/egress/);
  }, 90_000);
});
