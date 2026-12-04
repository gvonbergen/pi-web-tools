/**
 * Site URL discovery: Firecrawl `POST /v2/map`.
 *
 * Remote-only by design: Firecrawl is a third-party service, so `web_map`
 * works only when the operator configured one (cloud key, or
 * PI_WEB_TOOLS_FIRECRAWL_BASE_URL for a self-hosted server) and is never used
 * as a silent fallback. The starting URL leaves this machine (egress); the
 * result is a list of links, never page text.
 */

import { FIRECRAWL_DEFAULT_BASE_URL } from "../config.ts";
import { WebToolsError } from "../errors.ts";
import { dedupeByUrl } from "../normalize.ts";
import { assertHostResolvesSafe, parseAndValidateUrl, type UrlGuardOptions } from "../security/urlguard.ts";
import { readBodyCapped, readBodyUpTo } from "./body.ts";
import { isCustomFirecrawlEndpoint, withFirecrawlSlot } from "./rendered.ts";

/** Build the map endpoint from a base URL (trailing-slash safe). */
export function firecrawlMapEndpoint(baseUrl?: string): string {
  const base = (baseUrl?.trim() || FIRECRAWL_DEFAULT_BASE_URL).replace(/\/+$/, "");
  return `${base}/v2/map`;
}

/**
 * Provider-side hard max for `limit` is 100000; we cap far lower so a single
 * call cannot flood the context window. The provider default (5000) is never
 * used — a limit is always sent.
 */
export const MAP_LIMIT_MAX = 100;
export const MAP_LIMIT_DEFAULT = 50;

/** Enough of an error response to quote a provider message; bounded before buffering. */
const MAP_ERROR_BODY_MAX_BYTES = 8 * 1024;

/** Map is synchronous; allow twice the per-request budget, never more than 60s. */
const MAP_TIMEOUT_CEILING_MS = 60_000;

/** Titles/descriptions are optional decorations; keep them short. */
const MAP_FIELD_MAX_CHARS = 200;

export interface MapSiteOptions extends UrlGuardOptions {
  firecrawlApiKey?: string;
  /** Firecrawl server base URL; defaults to the cloud endpoint. */
  firecrawlBaseUrl?: string;
  /** Upper bound on returned links (clamped into 1..MAP_LIMIT_MAX). */
  limit: number;
  /** Independent raw-response safety cap (see LightFetchOptions.rawBodyMaxBytes). */
  rawBodyMaxBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface MapLink {
  url: string;
  title?: string;
}

export interface MapResult {
  /** The mapped URL, exactly as requested. */
  url: string;
  links: MapLink[];
  provider: "firecrawl";
  fetchedAt: string;
  /** True when the provider returned more links than the requested limit. */
  truncated: boolean;
  /** Effective limit applied to the request. */
  limit: number;
  warning?: string;
}

/** Clamp a caller-supplied limit into the supported range. */
export function clampMapLimit(value: number | undefined): number {
  if (!Number.isFinite(value)) return MAP_LIMIT_DEFAULT;
  const n = Math.floor(value as number);
  if (n < 1) return 1;
  if (n > MAP_LIMIT_MAX) return MAP_LIMIT_MAX;
  return n;
}

/**
 * Ask the configured Firecrawl server for the URLs it can discover under
 * `rawUrl`. Returns at most `limit` de-duplicated http(s) links.
 */
export async function mapSite(rawUrl: string, opts: MapSiteOptions): Promise<MapResult> {
  // Same URL safety surface as fetching: http(s) only, no credentials in the
  // URL, no private/loopback/link-local targets (DNS-resolved, rebinding-aware).
  const url = parseAndValidateUrl(rawUrl, opts);
  await assertHostResolvesSafe(url, opts);

  if (!opts.firecrawlApiKey && !isCustomFirecrawlEndpoint(opts.firecrawlBaseUrl)) {
    throw new WebToolsError("E_RENDERER_UNAVAILABLE", "No Firecrawl server is configured for URL mapping", {
      hint: "Set FIRE_CRAWL_API_KEY for the cloud host (api.firecrawl.dev), or point PI_WEB_TOOLS_FIRECRAWL_BASE_URL at a self-hosted Firecrawl server.",
    });
  }
  const limit = clampMapLimit(opts.limit);

  return withFirecrawlSlot(async () => {
    if (opts.signal?.aborted) throw new WebToolsError("E_CANCELLED", "Cancelled");
    const budgetMs = Math.min(Math.max(opts.timeoutMs, 1) * 2, MAP_TIMEOUT_CEILING_MS);
    const timeout = AbortSignal.timeout(budgetMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetch(firecrawlMapEndpoint(opts.firecrawlBaseUrl), {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          // Keyless self-hosted servers must not receive an empty/invalid
          // Authorization header — omit it entirely when no key is configured.
          ...(opts.firecrawlApiKey ? { authorization: `Bearer ${opts.firecrawlApiKey}` } : {}),
        },
        // Minimal body: the two documented fields we need. Params that newer
        // cloud schemas added (and older self-hosted builds reject) stay out.
        body: JSON.stringify({ url: rawUrl, limit }),
        signal,
        // Never follow a redirect: a hop to another origin would forward the
        // API key. 3xx responses are reported instead.
        redirect: "manual",
      });
    } catch (err) {
      if (opts.signal?.aborted) throw new WebToolsError("E_CANCELLED", "Cancelled");
      const e = err as Error;
      if (e.name === "TimeoutError" || e.name === "AbortError") {
        throw new WebToolsError("E_TIMEOUT", `Firecrawl map request timed out after ${budgetMs}ms`, {
          hint: "Raise PI_WEB_TOOLS_TIMEOUT_MS, or lower limit — mapping large sites can be slow.",
        });
      }
      throw new WebToolsError("E_NETWORK", `Firecrawl map network error: ${e.message}`);
    }

    if (res.status >= 300 && res.status < 400) {
      const target = res.headers.get("location");
      await res.body?.cancel();
      throw new WebToolsError("E_UPSTREAM", `Firecrawl map endpoint redirected (HTTP ${res.status})${target ? ` to ${truncate(redactLocation(target), 200)}` : ""}; redirects are not followed so the API key is never forwarded to another origin`, {
        hint: "Point PI_WEB_TOOLS_FIRECRAWL_BASE_URL at the final (redirect target) URL.",
      });
    }
    if (!res.ok) {
      const body = await readBodyUpTo(res, Math.min(opts.rawBodyMaxBytes, MAP_ERROR_BODY_MAX_BYTES), opts.signal)
        .then((read) => new TextDecoder().decode(read.bytes))
        .catch((err: unknown) => {
          if (err instanceof WebToolsError && (err.code === "E_CANCELLED" || err.code === "E_TIMEOUT")) throw err;
          return "";
        });
      if (res.status === 401 || res.status === 403) {
        throw new WebToolsError("E_INVALID_KEY", `Firecrawl rejected the API key (HTTP ${res.status})`, {
          hint: "Check FIRE_CRAWL_API_KEY; self-hosted instances that require a key need one even when PI_WEB_TOOLS_FIRECRAWL_BASE_URL points at them.",
        });
      }
      if (res.status === 402) throw new WebToolsError("E_QUOTA_EXHAUSTED", "Firecrawl credits exhausted (HTTP 402)");
      if (res.status === 408) throw new WebToolsError("E_TIMEOUT", "Firecrawl reported a map timeout (HTTP 408)", { hint: "Lower limit, or raise PI_WEB_TOOLS_TIMEOUT_MS." });
      if (res.status === 429) {
        const retryAfter = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
        throw new WebToolsError("E_RATE_LIMIT", "Firecrawl rate limit (HTTP 429)", Number.isFinite(retryAfter) && retryAfter >= 0 ? { retryAfterSeconds: retryAfter } : undefined);
      }
      if (res.status === 400 || res.status === 422) {
        throw new WebToolsError("E_BAD_REQUEST", `Firecrawl rejected the map request (HTTP ${res.status}): ${truncate(body, 200)}`, {
          hint: "This build may not accept the request body; web_map sends only url and limit.",
        });
      }
      throw new WebToolsError("E_UPSTREAM", `Firecrawl map returned HTTP ${res.status}: ${truncate(body, 200)}`);
    }

    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (contentLength > opts.rawBodyMaxBytes) {
      await res.body?.cancel();
      throw new WebToolsError("E_RAW_TOO_LARGE", `Firecrawl map response body of ${contentLength} bytes exceeds the safety cap of ${opts.rawBodyMaxBytes} bytes`, {
        hint: "Lower limit — the response should be a small link list (operator env: PI_WEB_TOOLS_RAW_BODY_MAX_BYTES).",
      });
    }
    let raw: Uint8Array;
    try {
      raw = await readBodyCapped(res, opts.rawBodyMaxBytes, opts.signal);
    } catch (err) {
      if (err instanceof WebToolsError && err.code === "E_RAW_TOO_LARGE") {
        throw new WebToolsError("E_RAW_TOO_LARGE", `Firecrawl map response exceeds the safety cap of ${opts.rawBodyMaxBytes} bytes`, {
          hint: "Lower limit — the response should be a small link list (operator env: PI_WEB_TOOLS_RAW_BODY_MAX_BYTES).",
        });
      }
      throw err;
    }
    return normalizeMapResponse(new TextDecoder().decode(raw), rawUrl, limit);
  });
}

/**
 * Tolerant reader for the map payload. Current v2 returns
 * `{ success, links: [{ url, title?, description? }] }`; older/self-hosted
 * builds may return bare strings. Unparseable payloads raise a clear
 * E_UPSTREAM rather than an empty success.
 */
export function normalizeMapResponse(bodyText: string, rawUrl: string, limit: number): MapResult {
  let payload: unknown;
  try {
    payload = bodyText.trim() === "" ? {} : JSON.parse(bodyText);
  } catch {
    throw new WebToolsError("E_UPSTREAM", `Firecrawl map returned a non-JSON response: ${truncate(bodyText, 200)}`);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new WebToolsError("E_UPSTREAM", "Firecrawl map returned an unexpected response shape (expected a JSON object)");
  }
  const record = payload as Record<string, unknown>;
  if (record.success === false) {
    const detail = typeof record.error === "string" ? record.error : typeof record.message === "string" ? record.message : "no error detail";
    throw new WebToolsError("E_UPSTREAM", `Firecrawl map failed: ${truncate(detail, 200)}`);
  }
  const rawLinks = record.links;
  if (!Array.isArray(rawLinks)) {
    throw new WebToolsError("E_UPSTREAM", `Firecrawl map response has no links array (keys: ${Object.keys(record).slice(0, 8).join(", ") || "none"})`);
  }

  const links: MapLink[] = [];
  for (const entry of rawLinks) {
    const target = typeof entry === "string" ? entry : entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>).url : undefined;
    if (typeof target !== "string" || target.trim() === "") continue;
    // Only http(s) links survive: a map response is data, and `javascript:` /
    // `data:` / `file:` targets are not fetchable through this tool.
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const title = entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>).title : undefined;
    links.push({ url: parsed.toString(), ...(typeof title === "string" && title.trim() ? { title: truncate(title.trim(), MAP_FIELD_MAX_CHARS) } : {}) });
  }

  const deduped = dedupeByUrl(links, { keepQuery: true });
  const truncated = deduped.length > limit;
  return {
    url: rawUrl,
    links: deduped.slice(0, limit),
    provider: "firecrawl",
    fetchedAt: new Date().toISOString(),
    truncated,
    limit,
    warning: "Discovered remotely via Firecrawl: the starting URL was sent to a third-party service (egress).",
  };
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

/** Strip any `user:pass@` from a redirect target before echoing it in an error. */
function redactLocation(target: string): string {
  try {
    const u = new URL(target);
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
      return u.toString();
    }
  } catch {
    // Unparseable: echoed (truncated) as-is.
  }
  return target;
}
