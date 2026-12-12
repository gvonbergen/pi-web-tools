import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebToolsError } from "../src/errors.ts";
import { firecrawlScrapeEndpoint, isCustomFirecrawlEndpoint, autoFetch, camoufoxServerFetch, probeCamoufox, probeCamoufoxServer, renderedFetch, runCamoufoxBridge } from "../src/fetch/rendered.ts";

const GUARD = { allowLocalNetworks: true, rawBodyMaxBytes: 32 * 1024 * 1024 };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("firecrawl client", () => {
  const opts = {
    ...GUARD,
    renderer: "firecrawl" as const,
    bridgeScript: undefined as string | undefined,
    firecrawlApiKey: "fc-key",
    python: "python3",
    maxChars: 65536,
    timeoutMs: 2000,
  };

  it("caps multibyte markdown without splitting a character", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: { markdown: "界😀x" } })));
    const result = await renderedFetch("http://127.0.0.1/", { ...opts, maxChars: 2 });
    expect(result.markdown).toBe("界😀");
    expect(result.truncated).toBe(true);
    expect(result.bytes).toBe(8);
    expect(result.warning).toContain("3 characters; returning the first 2 characters");
  });

  it("posts to the scrape endpoint and maps markdown", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        expect(url).toBe("https://api.firecrawl.dev/v2/scrape"); // cloud default when no base URL is configured
        expect((init.headers as Record<string, string>).authorization).toBe("Bearer fc-key");
        const body = JSON.parse(String(init.body));
        expect(body.formats).toContain("markdown");
        return Response.json({ data: { markdown: "# Rendered page", metadata: { title: "T", sourceURL: "https://example.com" } } });
      }),
    );
    const result = await renderedFetch("https://example.com", opts);
    expect(result.tier).toBe("rendered");
    expect(result.provider).toBe("firecrawl");
    expect(result.markdown).toContain("Rendered page");
    expect(result.warning).toMatch(/third-party/); // remote egress caveat
  });

  it("targets a configured local server, normalizing trailing slashes", async () => {
    for (const [base, expected] of [
      ["http://localhost:3002", "http://localhost:3002/v2/scrape"],
      ["http://localhost:3002/", "http://localhost:3002/v2/scrape"],
      ["http://localhost:3002///", "http://localhost:3002/v2/scrape"],
      ["http://127.0.0.1:3002/fc", "http://127.0.0.1:3002/fc/v2/scrape"],
    ] as const) {
      const seen: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          seen.push(url);
          return Response.json({ data: { markdown: "# ok" } });
        }),
      );
      const result = await renderedFetch("https://example.com", { ...opts, firecrawlBaseUrl: base });
      expect(result.markdown).toContain("ok");
      expect(seen).toEqual([expected]);
    }
    expect(firecrawlScrapeEndpoint("http://h/")).toBe("http://h/v2/scrape");
    expect(firecrawlScrapeEndpoint(undefined)).toBe("https://api.firecrawl.dev/v2/scrape");
  });

  it("maps 402 to E_QUOTA_EXHAUSTED", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("payment", { status: 402 })));
    await expect(renderedFetch("https://example.com", opts)).rejects.toMatchObject({ code: "E_QUOTA_EXHAUSTED" });
  });

  it("maps 429 to E_RATE_LIMIT", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("rate", { status: 429 })));
    await expect(renderedFetch("https://example.com", opts)).rejects.toMatchObject({ code: "E_RATE_LIMIT" });
  });

  it("allows a keyless request against a custom (self-hosted) endpoint and omits the Authorization header", async () => {
    const seen: Array<Record<string, string>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        seen.push(init.headers as Record<string, string>);
        return Response.json({ data: { markdown: "# keyless ok" } });
      }),
    );
    const result = await renderedFetch("https://example.com", { ...opts, firecrawlApiKey: undefined, firecrawlBaseUrl: "http://localhost:3002" });
    expect(result.markdown).toContain("keyless ok");
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]!)).not.toContain("authorization"); // no empty/invalid auth header for keyless servers
  });

  it("still requires a key for the hosted cloud endpoint, even when an explicit base URL points back at the cloud", async () => {
    await expect(renderedFetch("https://example.com", { ...opts, firecrawlApiKey: undefined })).rejects.toMatchObject({ code: "E_RENDERER_UNAVAILABLE" });
    await expect(
      renderedFetch("https://example.com", { ...opts, firecrawlApiKey: undefined, firecrawlBaseUrl: "https://api.firecrawl.dev/" }),
    ).rejects.toMatchObject({ code: "E_RENDERER_UNAVAILABLE" });
  });

  it("treats cloud host variants as hosted regardless of scheme or case (still requires a key)", async () => {
    expect(isCustomFirecrawlEndpoint("https://API.FIRECRAWL.DEV")).toBe(false);
    expect(isCustomFirecrawlEndpoint("https://Api.Firecrawl.dev")).toBe(false);
    expect(isCustomFirecrawlEndpoint("https://api.firecrawl.dev:443")).toBe(false);
    expect(isCustomFirecrawlEndpoint("http://api.firecrawl.dev")).toBe(false);
    expect(isCustomFirecrawlEndpoint("http://API.FIRECRAWL.DEV")).toBe(false);
    expect(isCustomFirecrawlEndpoint("http://localhost:3002")).toBe(true);
    expect(isCustomFirecrawlEndpoint(undefined)).toBe(false);
    expect(isCustomFirecrawlEndpoint("")).toBe(false);
    await expect(
      renderedFetch("https://example.com", { ...opts, firecrawlApiKey: undefined, firecrawlBaseUrl: "https://API.FIRECRAWL.DEV" }),
    ).rejects.toMatchObject({ code: "E_RENDERER_UNAVAILABLE" });
    await expect(
      renderedFetch("https://example.com", { ...opts, firecrawlApiKey: undefined, firecrawlBaseUrl: "http://api.firecrawl.dev" }),
    ).rejects.toMatchObject({ code: "E_RENDERER_UNAVAILABLE" });
  });

  it("sends a Bearer key to a custom endpoint when one is configured", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        expect((init.headers as Record<string, string>).authorization).toBe("Bearer fc-key");
        return Response.json({ data: { markdown: "# keyed ok" } });
      }),
    );
    const result = await renderedFetch("https://example.com", { ...opts, firecrawlBaseUrl: "http://localhost:3002" });
    expect(result.markdown).toContain("keyed ok");
  });

  it("throws E_RENDERER_UNAVAILABLE without a key on the cloud default", async () => {
    await expect(renderedFetch("https://example.com", { ...opts, firecrawlApiKey: undefined })).rejects.toMatchObject({ code: "E_RENDERER_UNAVAILABLE" });
  });

  it("rejects SSRF targets before calling the remote service", async () => {
    await expect(renderedFetch("http://127.0.0.1:9000/", { ...opts, allowLocalNetworks: false })).rejects.toMatchObject({ code: "E_SSRF_BLOCKED" });
  });
});

describe("tier=auto escalation", () => {
  it("escalates at most once and degrades gracefully when no renderer exists", async () => {
    // autoFetch with an SPA served locally + no camoufox/firecrawl → light result with renderingUnavailable.
    const { createServer } = await import("node:http");
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<!doctype html><html><body><div id="root"></div></body></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    try {
      const result = await autoFetch(`http://127.0.0.1:${addr.port}/`, {
        ...GUARD,
        renderer: "camoufox",
        python: "definitely-not-a-real-python-binary",
        maxChars: 65536,
        timeoutMs: 2000,
      });
      expect(result.tier).toBe("light");
      expect(result.needsRendering).toBe(true);
      expect(result.renderingUnavailable).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not escalate on SSRF/unsupported errors", async () => {
    await expect(
      autoFetch("file:///etc/passwd", { ...GUARD, renderer: "firecrawl", firecrawlApiKey: "k", python: "python3", maxChars: 1000, timeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: "E_INJECTION_GUARD" });
  });
});

describe("camoufox probe + bridge", () => {
  it.each([
    ["escaped", "界".repeat(600)],
    ["utf8", "界".repeat(600)],
  ])("accepts HTML within the byte cap over %s JSON transport", async (mode, html) => {
    const result = await runCamoufoxBridge(mode, {
      ...GUARD, renderer: "camoufox", python: "python3",
      bridgeScript: "test/fixtures/size-bridge.py", rawBodyMaxBytes: 2000,
      maxChars: 1000, timeoutMs: 2000,
    });
    expect(result.html).toBe(html);
  });

  it.each(["html-overflow", "transport-overflow"])("rejects %s independently", async (mode) => {
    await expect(runCamoufoxBridge(mode, {
      ...GUARD, renderer: "camoufox", python: "python3",
      bridgeScript: "test/fixtures/size-bridge.py", rawBodyMaxBytes: 2000,
      maxChars: 1000, timeoutMs: 2000,
    })).rejects.toMatchObject({ code: "E_RAW_TOO_LARGE" });
  });

  it("caps Camoufox extracted output by characters", async () => {
    const result = await renderedFetch("http://127.0.0.1/", {
      ...GUARD, renderer: "camoufox", python: process.execPath,
      bridgeScript: "test/fixtures/unicode-bridge.cjs", maxChars: 2, timeoutMs: 2000,
    });
    expect(result.markdown).toBe("界😀");
    expect(result.truncated).toBe(true);
    expect(result.warning).toContain("returning the first 2 characters");
  });

  it("probe returns a boolean without throwing", async () => {
    const ok = await probeCamoufox("python3");
    expect(typeof ok).toBe("boolean");
  });

  it("probe fails fast for a missing interpreter", async () => {
    expect(await probeCamoufox("no-such-python")).toBe(false);
  });

  it("bridge rejects with E_RENDERER_UNAVAILABLE when the interpreter is missing", async () => {
    await expect(
      runCamoufoxBridge("https://example.com", { ...GUARD, renderer: "camoufox", python: "no-such-python", maxChars: 1000, timeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: "E_RENDERER_UNAVAILABLE" });
  });

  it("bridge cleanup: abort kills the child process (no orphan)", async () => {
    // Use a python script that sleeps long enough to be killed mid-flight.
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "pwt-test-"));
    const script = join(dir, "slow_bridge.py");
    writeFileSync(script, "import time, sys\ntime.sleep(30)\n");
    const controller = new AbortController();
    const opts = { ...GUARD, renderer: "camoufox" as const, python: "python3", bridgeScript: script, maxChars: 1000, timeoutMs: 30_000, signal: controller.signal };
    const p = runCamoufoxBridge("https://example.com", opts);
    setTimeout(() => controller.abort(), 100);
    await expect(p).rejects.toMatchObject({ code: "E_CANCELLED" });
  });

  it("bridge output over the raw-response safety cap rejects with E_RAW_TOO_LARGE", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "pwt-test-"));
    const script = join(dir, "bomb_bridge.py");
    writeFileSync(script, "import sys\nsys.stdout.write('A' * (7 * 1024 * 1024))\n");
    const opts = { ...GUARD, renderer: "camoufox" as const, python: "python3", bridgeScript: script, rawBodyMaxBytes: 1024 * 1024, maxChars: 1000, timeoutMs: 30_000 };
    await expect(runCamoufoxBridge("https://example.com", opts)).rejects.toMatchObject({ code: "E_RAW_TOO_LARGE" });
  });

  it("autoFetch does not escalate to the rendered tier on E_RAW_TOO_LARGE", async () => {
    // A raw-safety overflow from the light tier must rethrow rather than
    // escalate: the rendered tier would hit the same safety limit.
    const { createServer } = await import("node:http");
    const { gzipSync } = await import("node:zlib");
    const server = createServer((_req, res) => {
      const bomb = gzipSync(Buffer.alloc(10 * 1024 * 1024, 0));
      res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip", "content-length": String(bomb.length) });
      res.end(bomb);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    try {
      await expect(
        autoFetch(`http://127.0.0.1:${addr.port}/`, {
          ...GUARD,
          renderer: "camoufox",
          python: "python3",
          rawBodyMaxBytes: 32 * 1024 * 1024,
          maxChars: 65536,
          timeoutMs: 2000,
        }),
      ).rejects.toMatchObject({ code: "E_RAW_TOO_LARGE" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// ─── remote Camoufox server (PI_WEB_TOOLS_CAMOUFOX_BASE_URL) ─────────────────

describe("remote camoufox server client", () => {
  const SERVER = "http://camoufox.test:9377";
  const opts = {
    ...GUARD,
    renderer: "camoufox" as const,
    camoufoxServer: SERVER,
    python: "python3",
    maxChars: 65536,
    timeoutMs: 2000,
  };

  /** Mock the camofox-browser HTTP API; records every call for assertions. */
  function mockServer(handler: (method: string, path: string, body: any) => { status?: number; json?: unknown }) {
    const calls: Array<{ method: string; path: string; body?: any; authorization: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const u = new URL(url);
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method: init.method ?? "GET", path: u.pathname, body, authorization: new Headers(init.headers).get("authorization") });
        const out = handler(init.method ?? "GET", u.pathname, body);
        return Response.json(out.json ?? {}, { status: out.status ?? 200 });
      }),
    );
    return calls;
  }

  const pageResult = { ok: true, result: { html: "<html><head><title>T</title></head><body><p>Rendered remotely</p></body></html>", url: "https://example.com/", title: "T" } };

  it("drives the HTTP API and cleans up only its own session", async () => {
    const calls = mockServer((_m, path, body) => {
      if (path === "/tabs") return { json: { tabId: "tab-1", url: body.url, httpStatus: 200 } };
      if (path.endsWith("/evaluate")) return { json: pageResult };
      return { json: { ok: true } };
    });
    const result = await renderedFetch("https://example.com", opts);

    expect(result.provider).toBe("camoufox");
    expect(result.tier).toBe("rendered");
    expect(result.markdown).toContain("Rendered remotely");
    expect(result.finalUrl).toBe("https://example.com/");
    expect(result.warning).toMatch(/remote service \(egress\)/);

    const seen = calls.map((c) => `${c.method} ${c.path}`);
    expect(seen).toContain("POST /start");
    expect(seen).toContain("POST /tabs");
    expect(seen).toContain("POST /tabs/tab-1/evaluate");
    // Owns its tab and session: both are cleaned up.
    expect(seen.some((s) => s.startsWith("DELETE /tabs/tab-1"))).toBe(true);
    expect(seen.some((s) => s.startsWith("DELETE /sessions/"))).toBe(true);
    // Never stops the shared server.
    expect(seen.filter((s) => s.endsWith("/stop"))).toEqual([]);

    const opened = calls.find((c) => c.path === "/tabs")!.body;
    expect(opened.sessionKey).toBe("pi-web-tools");
    expect(opened.userId).toMatch(/^pi-web-tools-/);
    expect(opened.url).toBe("https://example.com");
    // The evaluate expression is a fixed IIFE literal, never page-derived.
    expect(calls.find((c) => c.path.endsWith("/evaluate"))!.body.expression).toBe(
      "(() => ({ html: document.documentElement.outerHTML, url: location.href, title: document.title }))()",
    );
  });

  it("re-issues the idempotent /start on every request so a restarted server is re-started", async () => {
    const calls = mockServer((_m, path, body) => (path === "/tabs" ? { json: { tabId: "t", url: body.url } } : path.endsWith("/evaluate") ? { json: pageResult } : { json: { ok: true } }));
    await renderedFetch("https://example.com", opts);
    await renderedFetch("https://example.org", opts);
    expect(calls.filter((c) => c.path === "/start")).toHaveLength(2);
  });

  it("sends the bearer key on every route, including both cleanup DELETEs", async () => {
    const calls = mockServer((_m, path, body) => (path === "/tabs" ? { json: { tabId: "t", url: body.url } } : path.endsWith("/evaluate") ? { json: pageResult } : { json: { ok: true } }));
    await renderedFetch("https://example.com", { ...opts, camoufoxApiKey: "sekret" });
    await probeCamoufoxServer(SERVER, { apiKey: "sekret" });
    const keys = calls.map((c) => `${c.method} ${c.path.replace(/\/sessions\/.*/, "/sessions/{id}")}`);
    expect(keys).toEqual(["POST /start", "POST /tabs", "POST /tabs/t/evaluate", "DELETE /tabs/t", "DELETE /sessions/{id}", "GET /health"]);
    expect(calls.map((c) => c.authorization)).toEqual(Array(6).fill("Bearer sekret"));
  });

  it("sends no Authorization header at all when no key is configured", async () => {
    const calls = mockServer((_m, path, body) => (path === "/tabs" ? { json: { tabId: "t", url: body.url } } : path.endsWith("/evaluate") ? { json: pageResult } : { json: { ok: true } }));
    await renderedFetch("https://example.com", opts);
    await probeCamoufoxServer(SERVER);
    expect(calls).toHaveLength(6);
    expect(calls.map((c) => c.authorization)).toEqual(Array(6).fill(null));
  });

  it("aborts reading an oversized remote response instead of buffering it", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(120);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/evaluate")) {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled++;
            if (pulled > 1000) controller.close();
            else controller.enqueue(chunk);
          },
        });
        return new Response(body, { status: 200 });
      }
      if (path === "/tabs") return Response.json({ tabId: "t" });
      void init;
      return Response.json({ ok: true });
    }));
    // transport cap = 1024 * 6 + 64 KiB ≈ 70 KiB; an unbounded read would pull all 1000 chunks (~64 MiB).
    await expect(renderedFetch("https://example.com", { ...opts, rawBodyMaxBytes: 1024 })).rejects.toMatchObject({ code: "E_RAW_TOO_LARGE" });
    expect(pulled).toBeLessThan(10);
  });

  it("reports an unreachable server without launching a local browser", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw Object.assign(new Error("connect ECONNREFUSED 10.8.0.2:9377"), { code: "ECONNREFUSED" }); }));
    await expect(renderedFetch("https://example.com", { ...opts, python: "definitely-not-a-real-python-binary" })).rejects.toMatchObject({
      code: "E_RENDERER_UNAVAILABLE",
      message: /camoufox\.test:9377/,
    });
  });

  it("maps HTTP failures onto stable codes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "unauthorized" }, { status: 401 })));
    await expect(renderedFetch("https://example.com", opts)).rejects.toMatchObject({ code: "E_INVALID_KEY" });

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "boom" }, { status: 500 })));
    await expect(renderedFetch("https://example.com", opts)).rejects.toMatchObject({ code: "E_UPSTREAM", message: /HTTP 500/ });
  });

  it("surfaces evaluate failures and cleans up the tab it opened", async () => {
    const calls = mockServer((_m, path, body) => {
      if (path === "/tabs") return { json: { tabId: "tab-9", url: body.url } };
      if (path.endsWith("/evaluate")) return { status: 404, json: { error: "Tab not found" } };
      return { json: { ok: true } };
    });
    await expect(renderedFetch("https://example.com", opts)).rejects.toMatchObject({ code: "E_UPSTREAM" });
    expect(calls.some((c) => c.method === "DELETE" && c.path === "/tabs/tab-9")).toBe(true);
  });

  it("honours the caller's abort signal", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      // DELETEs are the bounded cleanup after cancellation: answer them at once.
      if ((init.method ?? "GET") === "DELETE") return Response.json({ ok: true });
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 5000);
        init.signal?.addEventListener("abort", () => { clearTimeout(t); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
      });
      return Response.json({});
    }));
    const controller = new AbortController();
    const p = renderedFetch("https://example.com", { ...opts, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await expect(p).rejects.toMatchObject({ code: "E_CANCELLED" });
  });

  it("enforces the raw-response safety cap on remote HTML", async () => {
    mockServer((_m, path, body) => {
      if (path === "/tabs") return { json: { tabId: "t", url: body.url } };
      if (path.endsWith("/evaluate")) return { json: { ok: true, result: { html: "<html>" + "x".repeat(4096) + "</html>", url: "https://example.com", title: "T" } } };
      return { json: { ok: true } };
    });
    await expect(renderedFetch("https://example.com", { ...opts, rawBodyMaxBytes: 1024 * 1024, maxChars: 1000 })).resolves.toMatchObject({ tier: "rendered" });
    mockServer((_m, path, body) => {
      if (path === "/tabs") return { json: { tabId: "t", url: body.url } };
      if (path.endsWith("/evaluate")) return { json: { ok: true, result: { html: "<html>" + "x".repeat(6 * 1024 * 1024) + "</html>", url: "https://example.com", title: "T" } } };
      return { json: { ok: true } };
    });
    await expect(renderedFetch("https://example.com", { ...opts, rawBodyMaxBytes: 1024 * 1024 })).rejects.toMatchObject({ code: "E_RAW_TOO_LARGE" });
  });

  it("probes the remote health endpoint", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true, engine: "camoufox", browserConnected: true })));
    expect(await probeCamoufoxServer(SERVER)).toBe("ok");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: false }, { status: 503 })));
    expect(await probeCamoufoxServer(SERVER)).toBe("unreachable");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "unauthorized" }, { status: 401 })));
    expect(await probeCamoufoxServer(SERVER)).toBe("unauthorized");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED"); }));
    expect(await probeCamoufoxServer(SERVER)).toBe("unreachable");
  });

  it("keeps using the local bridge when no server is configured", async () => {
    const calls = mockServer(() => ({ json: { ok: true } }));
    await expect(renderedFetch("https://example.com", { ...GUARD, renderer: "camoufox", python: "no-such-python", maxChars: 1000, timeoutMs: 1000 })).rejects.toMatchObject({ code: "E_RENDERER_UNAVAILABLE" });
    // No HTTP calls at all: the local bridge is spawned, and it fails to start.
    expect(calls).toEqual([]);
  });
});
