# pointsyeah — strad supplementary-image server

The [PointsYeah](https://www.pointsyeah.com) award-flight search MCP server,
packaged as a strad `supplementary-image` bundle: its own container, published
to `ghcr.io/tadasant/strad-server-pointsyeah`, run as an **internal-only** App
Platform component that the strad core gateway proxies to over the private
network at `http://bundle-pointsyeah:8080/mcp`. Its 3 tools are namespaced
`pointsyeah__*` at the gateway.

## Layout

```
servers/pointsyeah/
  shared/    # PATCHED VENDOR of pulsemcp/mcp-servers (the tool logic; deltas below)
  remote/    # NEW: streamable-HTTP entrypoint over shared/ (this repo)
  Dockerfile # builds shared -> remote, ships Chromium via the Playwright base
```

- **`shared/`** is copied from
  [`pulsemcp/mcp-servers` `experimental/pointsyeah/shared`](https://github.com/pulsemcp/mcp-servers/tree/main/experimental/pointsyeah),
  with the deltas in the table below and nothing else.
  It holds the Cognito auth + award-search logic and the 3 tools
  (`set_refresh_token`, `search_flights`, `get_search_history`). A change to it
  lands here as a row in the table, with a test in `test/` that fails if a
  re-vendor reverts it.

  | Delta to `shared/` | Why |
  |---|---|
  | `package.json`: `zod` is `^4.6.6`, not upstream's `^3.25.76` | every zod 3 is inside GHSA-mrhx-c7xc-m3w5; the tool schemas accept the same inputs on zod 4. `test/vendor-deltas.test.ts` (`HACKS.md` #194) |
- **`remote/`** is the only new logic: it swaps the upstream stdio transport for
  an Express + `StreamableHTTPServerTransport` front door, and injects a
  browser-reusing `PlaywrightSearchDeps` (see below). Nothing in `shared/` is
  reimplemented.

## Browser lifecycle (the strad-specific change)

Most of PointsYeah's work is plain `fetch()` (Cognito auth, result polling,
history). A browser is used **only** by `search_flights`, to let the site
perform its client-side request encryption. Upstream `defaultClientFactory()`
launches a **fresh Chromium per search** and tears it down after — on App
Platform gVisor that ~1s launch cost is paid every call.

`remote/` instead injects a `PlaywrightSearchDeps` that launches **one** browser
at process start, keeps it alive, and opens a fresh browser **context** per
search (cookie-isolated, ~700ms). The context is closed after each search; the
browser is not. `shared/` is untouched — the reuse is purely which dependency
object `PointsYeahClient` is constructed with. Chromium runs
`--no-sandbox --disable-dev-shm-usage`, peaks ~545MB RSS (→ 1GB bundle), and is
CPU-bound (1 vCPU serialises rendering).

## Environment

| Var                       | Required | Notes                                                                       |
| ------------------------- | -------- | --------------------------------------------------------------------------- |
| `POINTSYEAH_REFRESH_TOKEN`| no       | AWS Cognito refresh token. Optional — can be set at runtime via `set_refresh_token`. Expires in ~30–90 days |
| `ENABLED_TOOLGROUPS`      | no       | comma-separated groups to enable (`readonly`,`write`,`admin`; default all)   |
| `PORT`                    | no       | default `8080` (App Platform `internal_ports`)                              |

`POINTSYEAH_REFRESH_TOKEN` is the **credential** but is not required to boot: the
server always starts and registers all tools; auth-requiring tools return a
"call set_refresh_token" error until a token is present. strad injects it as a
SECRET env var scoped to this bundle only. No credential is baked into the image.

## Build & run locally

```bash
cd servers/pointsyeah
docker build -t strad-pointsyeah:local .
docker run --rm -p 18083:8080 \
  -e POINTSYEAH_REFRESH_TOKEN=... \
  strad-pointsyeah:local
# GET  http://localhost:18083/healthz
# POST http://localhost:18083/mcp   (streamable-HTTP MCP)
```

The image is published by `.github/workflows/release-pointsyeah-image.yml`.

## Tests

```bash
cd servers/pointsyeah
npm ci
npm test          # npm run build && vitest run --config vitest.config.ts
```

Vitest over the TypeScript sources, matching the repo root and the other strad
server trees. The suite covers the PointsYeah client's **request-building** (the
Cognito `InitiateAuth` envelope, the search URL the browser is navigated to, the
six Cognito cookies injected before it navigates, and the raw — never `Bearer` —
id token `api2.pointsyeah.com` expects) and its **response-shaping** (the token
expiry taken from the access token's own `exp` claim, the `create_task` envelope,
and how an HTTP failure becomes an error carrying its status code, which is what
`withAuth`'s 401 retry reads).

Two things about how it is arranged:

- **The tests live in `test/` at the tree root, not in `shared/`.** `shared/` is
  a vendor copy and a re-vendor overwrites it, so a test file added there
  would be a merge conflict every time. From the tree root the suite imports the
  vendored TypeScript sources directly, and a re-vendor never touches it.
- **Nothing in the suite reaches PointsYeah.** `fetch` is stubbed and the
  Playwright surface is the injected `PlaywrightSearchDeps`, so no socket is
  opened, no browser is launched, and no refresh token is needed. Every JWT in
  the file is synthetic.

`tsconfig.json`'s `include` is `src/**/*` in both workspaces, so `test/` and
`vitest.config.ts` compile into nothing — `npm run build` output is unchanged by
them.
