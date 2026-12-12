# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

- Add durable project-specific notes here as they are discovered through real work.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.

## pi-web-tools notes

- Pi extension (pi package): entry point `extensions/index.ts`; core logic in `src/` is intentionally independent of the Pi API so it is unit-testable. Pi core packages (`@earendil-works/pi-*`, `typebox`) are peerDependencies with `"*"` — never add them to `dependencies`.
- `StringEnum` is replicated locally in `src/stringenum.ts` (identical output to `@earendil-works/pi-ai`'s helper) so tests/typecheck don't need the pi runtime.
- Tests: `npm test` (vitest, deterministic, no paid API calls). `test/integration.live.test.ts` is skip-gated on env keys.
- Verify loading with: `cd /tmp && pi -ne -e <repo-path> --no-builtin-tools -p "..."` (the `-ne` avoids a tool-name collision with the locally installed `~/.pi/agent/extensions/web-fetch`, which also registers `web_fetch`).
- Captain decisions live in `/Users/gregor/Agents/firstmate/data/pi-web-tools-plan-e1/report.md` §13: D1 serper default, D2 camoufox local-first, D3 single `web_fetch` + tier, D4 `place_details` deferred to v0.2, D5 no ddgs.
- Redirect hops in `src/fetch/light.ts` are re-validated with the strict URL guard (`allowLocalNetworks: false`) regardless of the caller's override; the only exemptions are a hop staying on the original host:port and hops to hosts on the `PI_WEB_TOOLS_ALLOWED_HOSTS` allowlist (per-host opt-in, parsed by `src/security/hostpatterns.ts`, empty by default — never broadened to IP literals or a bare `*`). Do not relax this: CI runners answer link-local addresses (Azure IMDS 404 at 169.254.169.254), so guard-relaxed hops make SSRF tests environment-dependent. Malformed allowlist entries throw `E_CONFIG` at `loadConfig` (fail closed).
- Keep output truncation separate from raw-response safety checks; see [resource limits](docs/security.md#resource-limits) and regression coverage in `test/content.test.ts`, `test/lightfetch.test.ts`, and `test/rendered.test.ts`.
- Remote Camoufox mode (`PI_WEB_TOOLS_CAMOUFOX_BASE_URL`, `camoufoxServerFetch` in `src/fetch/rendered.ts`) speaks the server's **HTTP** API (`POST /start` → `POST /tabs` → `POST /tabs/{tabId}/evaluate` → `DELETE /tabs/{id}?userId=` → `DELETE /sessions/{userId}`), not a Playwright `ws://` endpoint. The stock `python -m camoufox server` prints a Playwright WebSocket endpoint whose path is random unless pinned with `launch_server(ws_path=...)`, so never construct or guess a WebSocket path — validate the configured value as http(s) in `parseCamoufoxServer` (fail closed `E_CONFIG`). Each request owns one `pi-web-tools-*` session and closes only that tab/session; `POST /stop` is off-limits because it tears down every client's browser on the shared server.
