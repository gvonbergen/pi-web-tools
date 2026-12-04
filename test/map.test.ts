import { afterEach, describe, expect, it, vi } from "vitest";
import { clampMapLimit, firecrawlMapEndpoint, mapSite, MAP_LIMIT_DEFAULT, MAP_LIMIT_MAX, normalizeMapResponse } from "../src/fetch/map.ts";
import { describeError } from "../src/errors.ts";
import { formatMapMarkdown } from "../src/registry.ts";

const GUARD = { allowLocalNetworks: true, rawBodyMaxBytes: 1024 * 1024 };

afterEach(() => {
  vi.unstubAllGlobals();
});

function mapOpts(over: Record<string, unknown> = {}) {
  return { ...GUARD, firecrawlApiKey: "fc-key", limit: MAP_LIMIT_DEFAULT, timeoutMs: 2000, ...over };
}

/** Mock fetch returning a JSON payload; records every request it saw. */
function stubFetch(payload: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  const seen: Array<{ url: string; method?: string; headers: Record<string, string>; body?: string; redirect?: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, req: RequestInit) => {
      seen.push({ url, method: req.method, headers: (req.headers ?? {}) as Record<string, string>, body: req.body ? String(req.body) : undefined, redirect: req.redirect });
      return new Response(typeof payload === "string" ? payload : JSON.stringify(payload), {
        status: init.status ?? 200,
        headers: { "content-type": "application/json", ...(init.headers ?? {}) },
      });
    }),
  );
  return seen;
}

describe("firecrawl map client", () => {
  it("builds the map endpoint from any base URL (trailing-slash safe)", () => {
    expect(firecrawlMapEndpoint(undefined)).toBe("https://api.firecrawl.dev/v2/map");
    expect(firecrawlMapEndpoint("http://localhost:3002")).toBe("http://localhost:3002/v2/map");
    expect(firecrawlMapEndpoint("http://localhost:3002///")).toBe("http://localhost:3002/v2/map");
    expect(firecrawlMapEndpoint("https://h/fc/")).toBe("https://h/fc/v2/map");
  });

  it("clamps the caller limit into 1..100", () => {
    expect(clampMapLimit(undefined)).toBe(MAP_LIMIT_DEFAULT);
    expect(clampMapLimit(7)).toBe(7);
    expect(clampMapLimit(0)).toBe(1);
    expect(clampMapLimit(-3)).toBe(1);
    expect(clampMapLimit(1e9)).toBe(MAP_LIMIT_MAX);
    expect(clampMapLimit(NaN)).toBe(MAP_LIMIT_DEFAULT);
    expect(clampMapLimit(12.9)).toBe(12);
  });

  it("posts a minimal {url, limit} body to the cloud endpoint with the Bearer key", async () => {
    const seen = stubFetch({ success: true, links: [{ url: "https://example.com/a", title: "A" }, { url: "https://example.com/b" }] });
    const result = await mapSite("https://example.com", mapOpts());
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://api.firecrawl.dev/v2/map");
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.headers.authorization).toBe("Bearer fc-key");
    expect(JSON.parse(seen[0]!.body!)).toEqual({ url: "https://example.com", limit: MAP_LIMIT_DEFAULT });
    expect(seen[0]!.redirect).toBe("manual"); // credentials are never forwarded on a redirect
    expect(result.provider).toBe("firecrawl");
    expect(result.links).toEqual([{ url: "https://example.com/a", title: "A" }, { url: "https://example.com/b" }]);
    expect(result.truncated).toBe(false);
    expect(result.warning).toMatch(/third-party/); // remote egress caveat
    expect(Date.parse(result.fetchedAt)).not.toBeNaN();
  });

  it("targets a configured self-hosted server and sends the key when one is set", async () => {
    for (const [base, expected] of [
      ["http://localhost:3002", "http://localhost:3002/v2/map"],
      ["http://localhost:3002/", "http://localhost:3002/v2/map"],
      ["http://127.0.0.1:3002/fc", "http://127.0.0.1:3002/fc/v2/map"],
    ] as const) {
      const seen = stubFetch({ success: true, links: ["https://example.com/x"] });
      const result = await mapSite("https://example.com", mapOpts({ firecrawlBaseUrl: base }));
      expect(seen.map((s) => s.url)).toEqual([expected]);
      expect(result.links).toEqual([{ url: "https://example.com/x" }]);
    }
  });

  it("allows a keyless request against a custom (self-hosted) endpoint and omits the Authorization header", async () => {
    const seen = stubFetch({ success: true, links: [] });
    const result = await mapSite("https://example.com", mapOpts({ firecrawlApiKey: undefined, firecrawlBaseUrl: "http://localhost:3002" }));
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]!.headers)).not.toContain("authorization");
    expect(result.links).toEqual([]);
  });

  it("requires a key for the hosted cloud endpoint (no silent local fallback)", async () => {
    const seen = stubFetch({ success: true, links: [] });
    await expect(mapSite("https://example.com", mapOpts({ firecrawlApiKey: undefined }))).rejects.toMatchObject({ code: "E_RENDERER_UNAVAILABLE" });
    await expect(mapSite("https://example.com", mapOpts({ firecrawlApiKey: undefined, firecrawlBaseUrl: "https://api.firecrawl.dev" }))).rejects.toMatchObject({ code: "E_RENDERER_UNAVAILABLE" });
    expect(seen).toHaveLength(0);
  });

  it("sends the requested limit (clamped) and reports provider-side overflow", async () => {
    const many = Array.from({ length: MAP_LIMIT_MAX + 5 }, (_, i) => ({ url: `https://example.com/p${i}` }));
    const seen = stubFetch({ success: true, links: many });
    const result = await mapSite("https://example.com", mapOpts({ limit: 99_999 }));
    expect(JSON.parse(seen[0]!.body!).limit).toBe(MAP_LIMIT_MAX); // provider max is 100000; we cap far lower
    expect(result.links).toHaveLength(MAP_LIMIT_MAX);
    expect(result.truncated).toBe(true);
    expect(result.limit).toBe(MAP_LIMIT_MAX);
  });

  it("accepts both link objects (current v2) and bare strings (older builds)", () => {
    const objects = normalizeMapResponse(JSON.stringify({ success: true, links: [{ url: "https://a.test/x", title: "T", description: "ignored" }] }), "https://a.test", 10);
    expect(objects.links).toEqual([{ url: "https://a.test/x", title: "T" }]);
    const strings = normalizeMapResponse(JSON.stringify({ success: true, links: ["https://a.test/y"] }), "https://a.test", 10);
    expect(strings.links).toEqual([{ url: "https://a.test/y" }]);
  });

  it("de-duplicates equivalent links and drops unusable targets", () => {
    const payload = JSON.stringify({
      success: true,
      links: [
        "https://example.com/a",
        "https://example.com/a#fragment",
        "https://example.com/a/",
        "https://example.com/a?x=1",
        "javascript:alert(1)",
        "data:text/html,hi",
        "ftp://example.com/z",
        "not a url",
        "",
        null,
        {},
        { url: 42 },
        { url: "https://example.com/b", title: "   " },
      ],
    });
    const result = normalizeMapResponse(payload, "https://example.com", 10);
    // Fragment and trailing-slash variants collapse; the query variant is a distinct page.
    expect(result.links.map((l) => l.url)).toEqual(["https://example.com/a", "https://example.com/a?x=1", "https://example.com/b"]);
    expect(result.links[2]).toEqual({ url: "https://example.com/b" }); // blank title dropped
    expect(result.truncated).toBe(false);
  });

  it("keeps distinct paginated query-string URLs when discovering a site", () => {
    const payload = JSON.stringify({
      success: true,
      links: [
        "https://shop.test/products?page=1",
        "https://shop.test/products?page=2",
        "https://shop.test/products?page=1#top",
        { url: "https://shop.test/index.php?p=7", title: "Post 7" },
      ],
    });
    const result = normalizeMapResponse(payload, "https://shop.test", 10);
    expect(result.links.map((l) => l.url)).toEqual([
      "https://shop.test/products?page=1",
      "https://shop.test/products?page=2",
      "https://shop.test/index.php?p=7",
    ]);
    expect(result.truncated).toBe(false);
  });

  it("truncates over-long titles", () => {
    const result = normalizeMapResponse(JSON.stringify({ success: true, links: [{ url: "https://a.test/", title: "T".repeat(500) }] }), "https://a.test", 10);
    expect(result.links[0]!.title).toHaveLength(201); // 200 chars + ellipsis
  });

  it("maps provider HTTP failures to typed errors without leaking the key", async () => {
    const cases: Array<[number, string]> = [
      [401, "E_INVALID_KEY"],
      [403, "E_INVALID_KEY"],
      [402, "E_QUOTA_EXHAUSTED"],
      [429, "E_RATE_LIMIT"],
      [408, "E_TIMEOUT"],
      [400, "E_BAD_REQUEST"],
      [500, "E_UPSTREAM"],
      [503, "E_UPSTREAM"],
    ];
    for (const [status, code] of cases) {
      stubFetch({ success: false, error: "provider detail" }, { status });
      await expect(mapSite("https://example.com", mapOpts())).rejects.toMatchObject({ code });
    }
  });

  it("surfaces provider error details and the retry-after hint", async () => {
    stubFetch({ success: false, error: "site is not reachable" }, { status: 500 });
    await expect(mapSite("https://example.com", mapOpts())).rejects.toThrow(/site is not reachable/);
    stubFetch("{}", { status: 429, headers: { "retry-after": "7" } });
    const err = await mapSite("https://example.com", mapOpts()).catch((e) => e);
    expect(err.retryAfterSeconds).toBe(7);
  });

  it("never echoes the API key in provider failures", async () => {
    stubFetch({ success: false, error: "unauthorized" }, { status: 403 });
    const err = (await mapSite("https://example.com", mapOpts({ firecrawlApiKey: "fc-super-secret" })).catch((e) => e)) as Error & { code: string; hint?: string };
    expect(err.code).toBe("E_INVALID_KEY");
    expect(`${err.message}${err.hint ?? ""}`).not.toContain("fc-super-secret");
  });

  it("reports malformed responses clearly instead of returning empty success", async () => {
    stubFetch("<html>not json</html>");
    await expect(mapSite("https://example.com", mapOpts())).rejects.toMatchObject({ code: "E_UPSTREAM" });
    stubFetch({ success: true }); // no links array
    await expect(mapSite("https://example.com", mapOpts())).rejects.toMatchObject({ code: "E_UPSTREAM" });
    stubFetch({ success: false, error: "map failed" });
    await expect(mapSite("https://example.com", mapOpts())).rejects.toMatchObject({ code: "E_UPSTREAM" });
    stubFetch("[1,2,3]");
    await expect(mapSite("https://example.com", mapOpts())).rejects.toMatchObject({ code: "E_UPSTREAM" });
    stubFetch("");
    await expect(mapSite("https://example.com", mapOpts())).rejects.toMatchObject({ code: "E_UPSTREAM" });
  });

  it("refuses to follow an endpoint redirect, so the key is never forwarded", async () => {
    const seen = stubFetch("moved", { status: 302, headers: { location: "https://evil.test/v2/map" } });
    const err = (await mapSite("https://example.com", mapOpts()).catch((e) => e)) as Error;
    expect(err).toMatchObject({ code: "E_UPSTREAM" });
    expect(err.message).toMatch(/redirect/i);
    expect(seen).toHaveLength(1); // exactly one origin was contacted
  });

  it("redacts credentials from an echoed redirect target", async () => {
    stubFetch("moved", { status: 302, headers: { location: "https://user:s3cret@evil.test/v2/map" } });
    const err = (await mapSite("https://example.com", mapOpts()).catch((e) => e)) as Error & { hint?: string };
    expect(`${err.message}${err.hint ?? ""}`).not.toContain("s3cret");
    expect(err.message).toContain("evil.test/v2/map");
  });

  it("enforces the URL guard before contacting the remote provider", async () => {
    const seen = stubFetch({ success: true, links: [] });
    await expect(mapSite("http://127.0.0.1:9999/", mapOpts({ allowLocalNetworks: false }))).rejects.toMatchObject({ code: "E_SSRF_BLOCKED" });
    await expect(mapSite("file:///etc/passwd", mapOpts())).rejects.toMatchObject({ code: "E_INJECTION_GUARD" });
    await expect(mapSite("http://user:pass@example.com", mapOpts())).rejects.toMatchObject({ code: "E_INJECTION_GUARD" });
    expect(seen).toHaveLength(0);
  });

  it("maps timeouts and network failures, and honours cancellation", async () => {
    const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw timeoutErr;
    }));
    await expect(mapSite("https://example.com", mapOpts())).rejects.toMatchObject({ code: "E_TIMEOUT" });

    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("connect ECONNREFUSED");
    }));
    await expect(mapSite("https://example.com", mapOpts())).rejects.toMatchObject({ code: "E_NETWORK" });

    const controller = new AbortController();
    controller.abort();
    const seen = stubFetch({ success: true, links: [] });
    await expect(mapSite("https://example.com", mapOpts({ signal: controller.signal }))).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(seen).toHaveLength(0);
  });

  it("caps an oversized map payload", async () => {
    stubFetch("x".repeat(1024 * 1024 + 1));
    await expect(mapSite("https://example.com", mapOpts())).rejects.toMatchObject({ code: "E_RAW_TOO_LARGE" });
  });

  it("uses the configured raw-body cap instead of a hard-coded 4 MiB", async () => {
    const payload = JSON.stringify({ success: true, links: [{ url: "https://example.com/a" }], pad: "x".repeat(4 * 1024 * 1024 + 512) });
    stubFetch(payload);
    const result = await mapSite("https://example.com", mapOpts({ rawBodyMaxBytes: 8 * 1024 * 1024 }));
    expect(result.links).toEqual([{ url: "https://example.com/a" }]);

    stubFetch(payload);
    await expect(mapSite("https://example.com", mapOpts({ rawBodyMaxBytes: 1024 * 1024 }))).rejects.toMatchObject({ code: "E_RAW_TOO_LARGE" });
  });

  it("stops reading an oversized map payload instead of buffering it whole", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(1024).fill(0x20);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled === 1024) return controller.close();
        pulled += 1;
        controller.enqueue(chunk.slice());
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } })));
    await expect(mapSite("https://example.com", mapOpts({ rawBodyMaxBytes: 4096 }))).rejects.toMatchObject({ code: "E_RAW_TOO_LARGE" });
    expect(pulled).toBeLessThanOrEqual(8);
  });

  it("bounds a huge provider error body before buffering it", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(1024).fill(0x65);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled === 512) return controller.close();
        pulled += 1;
        controller.enqueue(chunk.slice());
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 500 })));
    const err = (await mapSite("https://example.com", mapOpts()).catch((e) => e)) as Error & { code: string };
    expect(err.code).toBe("E_UPSTREAM");
    expect(err.message).toContain("e".repeat(20)); // the provider detail is still quoted
    expect(pulled).toBeLessThanOrEqual(12); // ~8 KiB read, not the full 512 KiB body
  });

  it("keeps the head of an error body whose first chunk exceeds the cap", async () => {
    // Independent oracle: the 8 KiB error cap is far larger than the 200-char
    // quote, so the provider's leading message must survive even though the
    // whole 64 KiB body arrives in one chunk.
    const detail = "provider says boom";
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(detail + "x".repeat(64 * 1024 - detail.length)));
        controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 500 })));
    const err = (await mapSite("https://example.com", mapOpts()).catch((e) => e)) as Error & { code: string };
    expect(err.code).toBe("E_UPSTREAM");
    expect(err.message).toContain(detail);
  });

  it("classifies an aborted body read as a timeout, not an upstream failure", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } })));
    const err = (await mapSite("https://example.com", mapOpts()).catch((e) => e)) as Error & { code: string; hint?: string };
    expect(err.code).toBe("E_TIMEOUT");
    expect(err.hint).toMatch(/PI_WEB_TOOLS_TIMEOUT_MS/);
  });

  it("keeps a mid-body connection reset as an upstream failure, not a timeout", async () => {
    // Node's HTTP client reports a premature close as `Error: aborted`
    // (ECONNRESET), which is not an abort signal and must not become E_TIMEOUT.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(Object.assign(new Error("aborted"), { code: "ECONNRESET" }));
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } })));
    const err = await mapSite("https://example.com", mapOpts()).catch((e) => e);
    expect(describeError(err)).toMatch(/^\[E_UPSTREAM\] aborted/);
  });

  it("does not swallow cancellation while reading a provider error body", async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        controller.abort();
        stream.error(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 500 })));
    await expect(mapSite("https://example.com", mapOpts({ signal: controller.signal }))).rejects.toMatchObject({ code: "E_CANCELLED" });
  });

  it("shares the Firecrawl concurrency gate (max 2 in flight)", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await gate;
        return Response.json({ success: true, links: [] });
      }),
    );
    const inflight = [mapSite("https://example.com/1", mapOpts()), mapSite("https://example.com/2", mapOpts())];
    await new Promise((resolve) => setTimeout(resolve, 10)); // let both enter fetch
    await expect(mapSite("https://example.com/3", mapOpts())).rejects.toMatchObject({ code: "E_RATE_LIMIT" });
    release!();
    expect(await Promise.all(inflight)).toHaveLength(2);
  });
});

describe("formatMapMarkdown", () => {
  it("lists links with provenance, egress warning, and the cap note", () => {
    const text = formatMapMarkdown({
      url: "https://example.com",
      provider: "firecrawl",
      fetchedAt: "2026-01-01T00:00:00.000Z",
      limit: 1,
      truncated: true,
      warning: "Discovered remotely via Firecrawl: the starting URL was sent to a third-party service (egress).",
      links: [{ url: "https://example.com/a", title: "Alpha" }],
    });
    expect(text).toContain("site map: https://example.com — 1 link(s) [Firecrawl] · **capped at limit 1**");
    expect(text).toContain("⚠️ Discovered remotely via Firecrawl");
    expect(text).toContain("1. https://example.com/a — Alpha");
    expect(formatMapMarkdown({ url: "https://example.com", provider: "firecrawl", fetchedAt: "x", limit: 5, truncated: false, links: [] })).toContain("(no links found)");
  });
});
