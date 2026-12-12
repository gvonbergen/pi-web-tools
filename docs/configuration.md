# Configuration

All configuration is environment-only (no config files in v0.1). Precedence: env var > compiled default. Secrets are read from the environment only and are never stored in repo files, logs, or tool output.

| Variable | Meaning | Default |
|---|---|---|
| `SERPER_API_KEY` | Serper.dev key (`X-API-KEY`) | unset → Serper disabled |
| `BRAVE_API_KEY` | Brave Search API key (`X-Subscription-Token`) | unset → Brave disabled |
| `FIRE_CRAWL_API_KEY` | Firecrawl key | unset → Firecrawl disabled on the cloud endpoint; optional when `PI_WEB_TOOLS_FIRECRAWL_BASE_URL` points at a self-hosted server |
| `PI_WEB_TOOLS_FIRECRAWL_BASE_URL` | Firecrawl server base URL (self-hosted/local server); `/v2/scrape` (rendered fetch) and `/v2/map` (`web_map`) are appended | `https://api.firecrawl.dev` |
| `PI_WEB_TOOLS_SEARCH_PROVIDER` | `serper` \| `brave` — default provider | `serper` if its key is present, else `brave` |
| `PI_WEB_TOOLS_RENDERER` | `camoufox` \| `firecrawl` — rendered-tier engine | `camoufox` (local-first); falls to `firecrawl` only when explicitly selected |
| `PI_WEB_TOOLS_CAMOUFOX_BASE_URL` | Remote Camoufox server for the camoufox renderer: `host:port` shorthand or full `http(s)` base URL | unset → local Python bridge |
| `PI_WEB_TOOLS_CAMOUFOX_API_KEY` | Optional bearer key for a key-gated remote Camoufox server | unset → no `Authorization` header |
| `PI_WEB_TOOLS_RAW` | `1` enables the `provider_raw` escape hatch | `0` |
| `PI_WEB_TOOLS_CACHE_TTL_MS` | search cache TTL | `300000` (5 min) |
| `PI_WEB_TOOLS_CACHE_MAX_ENTRIES` | cache capacity (LRU) | `500` |
| `PI_WEB_TOOLS_MAX_CALLS_PER_SESSION` | per-session call budget across providers (`0` = unlimited) | `0` |
| `PI_WEB_TOOLS_ALLOW_LOCAL_NETWORKS` | `1` allows private/loopback/link-local targets (dev only; disables SSRF blocking) | `0` |
| `PI_WEB_TOOLS_ALLOWED_HOSTS` | comma-separated host allowlist exempt from SSRF/private-address checks (e.g. `*.v7n.ch,v7n.ch`) | empty (no exceptions) |
| `PI_WEB_TOOLS_FETCH_MAX_CHARS` | default for per-call [`maxChars`](../README.md#web_fetch) (characters of returned content; `PI_WEB_TOOLS_FETCH_MAX_BYTES` is a deprecated alias) | `2097152` |
| `PI_WEB_TOOLS_RAW_BODY_MAX_BYTES` | [raw-response safety cap](security.md#resource-limits); minimum 1 MiB (lower values fail startup with `E_CONFIG`) | `33554432` (32 MiB) |
| `PI_WEB_TOOLS_TIMEOUT_MS` | per-request timeout | `30000` |
| `PI_WEB_TOOLS_PYTHON` | python3 executable for the Camoufox bridge | `python3` |
| `PI_WEB_TOOLS_PROVIDER_CONCURRENCY` | in-process provider-call semaphore | `3` |

## Behavior notes

- **No silent fallbacks.** If the selected provider's key is missing, tools throw `E_NO_PROVIDER` / `E_PROVIDER_MISSING` with setup guidance; they never silently switch providers.
- **Firecrawl server URL.** `PI_WEB_TOOLS_FIRECRAWL_BASE_URL` points the Firecrawl renderer (and `web_map`) at a self-hosted/local server (e.g. `http://localhost:3002`); the client appends `/v2/scrape` for rendered fetches and `/v2/map` for `web_map`, so give the bare base URL only. Trailing slashes are stripped automatically. The value must be a bare http(s) URL — schemes other than http/https, embedded `user:pass@` credentials, and query strings/fragments fail extension load with `E_CONFIG` (fail closed).
- **Firecrawl authentication.** The cloud host (`api.firecrawl.dev`, including scheme/case variants) requires `FIRE_CRAWL_API_KEY` and sends it as a Bearer token; requests without it fail with `E_RENDERER_UNAVAILABLE`. A self-hosted server configured via `PI_WEB_TOOLS_FIRECRAWL_BASE_URL` can run keyless: with no key configured, no Authorization header is sent at all — no empty or placeholder header. If a key is set, it is still sent as a Bearer token, so the same configuration works for authenticated self-hosted instances too. Keyless is a property of the *server*, not of the override: many self-hosted builds reject every route with `403 Invalid API Key` unless a key is sent, so point `FIRE_CRAWL_API_KEY` at them as well (`web_map` then reports `E_INVALID_KEY` on those 403s).
- **Remote Camoufox server.** `PI_WEB_TOOLS_CAMOUFOX_BASE_URL` points the camoufox renderer at an operator-run Camoufox server instead of launching a local browser. Accepted values are the `host:port` shorthand (e.g. `10.8.0.2:9377`, normalized to `http://10.8.0.2:9377`) or a full `http(s)` base URL; anything else fails extension load with `E_CONFIG`. **The protocol is HTTP, not WebSocket.** The server the captain named (`10.8.0.2:9377`) answers `/openapi.json` as `camofox-browser` v1.19.0, an HTTP REST front end for Camoufox — there is no `ws://` path to configure, and a `ws://` value is rejected on purpose. (A stock `python -m camoufox server` is *not* what this speaks: that server prints a Playwright WebSocket endpoint whose path is random unless pinned with `launch_server(ws_path=...)`, so never guess a path.) The client drives five documented routes: `POST /start` (idempotent, issued on every request), `POST /tabs` with a per-request `userId`, `POST /tabs/{tabId}/evaluate` returning the page's `outerHTML`/`location.href`/`document.title` from one fixed IIFE, then `DELETE /tabs/{tabId}?userId=` and `DELETE /sessions/{userId}`. Session ownership is explicit: every request creates its own `pi-web-tools-*` session and closes only that tab and session. `POST /stop` is never called — it closes every session on the shared server. When the server is configured, the local `pip install camoufox` probe is skipped and there is no pre-flight check before a fetch (so a transient outage is never cached): connection failures surface from the request itself, a 401/403 reports `E_INVALID_KEY` (check `PI_WEB_TOOLS_CAMOUFOX_API_KEY`), other HTTP errors report `E_UPSTREAM`, and the renderer never silently falls back to launching a local browser. `/web-tools-status` alone calls `GET /health` and distinguishes reachable / API key rejected / unreachable on each run. Rendered output carries the same egress warning as Firecrawl, because the page is fetched by a remote service. Responses are read with a streaming byte cap derived from `PI_WEB_TOOLS_RAW_BODY_MAX_BYTES` and abort with `E_RAW_TOO_LARGE` when exceeded. `PI_WEB_TOOLS_CAMOUFOX_API_KEY` adds the bearer key when the server gates its routes.
- **`web_map` is Firecrawl-only.** URL discovery has no local engine and never falls back: with no Firecrawl server configured the tool registers but every call fails with `E_RENDERER_UNAVAILABLE`. It sends a minimal `{url, limit}` body (`limit` 1–100, default 50), returns de-duplicated http(s) links, and uses a bounded timeout of 2× `PI_WEB_TOOLS_TIMEOUT_MS` (capped at 60 s). Firecrawl's map API defaults `ignoreQueryParameters` to `true`, so query-string variants may be omitted provider-side before client-side de-duplication; distinct query strings the provider does return are kept. It shares the Firecrawl concurrency gate with the rendered renderer (max 2 in flight).
- Tools are registered dynamically: only configured providers are advertised; with no keys, search tools still register but every call fails with an actionable error.
- `PI_WEB_TOOLS_ALLOW_LOCAL_NETWORKS=1` is a developer convenience that disables all SSRF blocking; do not enable it in environments that touch untrusted URLs.
- `PI_WEB_TOOLS_ALLOWED_HOSTS` is a narrow per-host SSRF exception (see [security.md](security.md)): exact hostnames (`v7n.ch`) or wildcard subdomains (`*.v7n.ch`, matches subdomains at any depth but **not** the apex — list the apex explicitly too). IP literals, bare `*`, schemes/ports/paths, and any other malformed pattern make the extension fail to load with `E_CONFIG` (fail closed). Matched hosts skip only the private-address/DNS checks; everything else — including redirects to non-allowlisted hosts — behaves exactly as before.

## Example: settings.json env hooks

```json
{
  "env": {
    "SERPER_API_KEY": "...",
    "PI_WEB_TOOLS_SEARCH_PROVIDER": "serper",
    "PI_WEB_TOOLS_ALLOWED_HOSTS": "*.v7n.ch,v7n.ch"
  }
}
```

## Example: local Firecrawl server

```bash
export PI_WEB_TOOLS_FIRECRAWL_BASE_URL=http://localhost:3002   # self-hosted server
export PI_WEB_TOOLS_RENDERER=firecrawl                          # opt in to the remote renderer
# FIRE_CRAWL_API_KEY is optional here: a keyless self-hosted server is used without an Authorization header.
```

The scrape endpoint becomes `http://localhost:3002/v2/scrape`, and `web_map` uses `http://localhost:3002/v2/map`. Without the base-URL override the cloud endpoints (`https://api.firecrawl.dev/v2/scrape`, `.../v2/map`) are used, unchanged.

## Example: remote Camoufox server

```bash
export PI_WEB_TOOLS_CAMOUFOX_BASE_URL=10.8.0.2:9377   # operator-run Camoufox server (host:port shorthand)
# PI_WEB_TOOLS_RENDERER stays at its camoufox default; the server takes over the rendered tier.
# PI_WEB_TOOLS_CAMOUFOX_API_KEY is only needed when the server gates its routes with a bearer key.
```

The renderer talks HTTP to that server (`POST /start` → `POST /tabs` → `POST /tabs/{tabId}/evaluate` → close tab → destroy session) and never launches a local browser. Unset the variable to get the local Python bridge back, unchanged. If you are standing up your own server, note that a plain `python -m camoufox server` picks a random port and a random `ws_path`; pin both explicitly (e.g. `launch_server(host="0.0.0.0", port=9377, ws_path="pinned-path")`) so the endpoint is reproducible — the client will not guess a path.
