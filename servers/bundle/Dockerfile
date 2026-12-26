# syntax=docker/dockerfile:1
#
# bundle — THE strad supplementary image. Forty-nine MCP servers, one container.
#
# BUILD CONTEXT IS THE REPO ROOT (not servers/bundle/), because this image is
# assembled from thirty-seven existing projects that live in different places:
#
#   servers/bundle-api      slack, serpapi-hotels, tailscale, monarch-money,
#                           gcs, google-flights
#   servers/remote-filesystem  remote-filesystem-tmp-public (strad's artifact store)
#   images/bundle-google    gmail, google-calendar, google-docs, google-sheets, google-drive,
#                           google-search-console
#   servers/onepassword     onepassword            (+ the `op` CLI, baked below)
#   servers/secrets         secrets                (Parameter + Secret Manager viewer)
#   servers/good-eggs       good-eggs              ┐
#   servers/fetchpet        fetchpet               ├ one shared Chromium
#   servers/pointsyeah      pointsyeah             ┘
#   servers/x-twitter       X
#   servers/telegram        telegram               (MTProto, USER session)
#   servers/whatsapp        whatsapp               (WhatsApp linked device; Baileys)
#   servers/messenger       messenger              (Facebook Messenger, read-only;
#                                                  supervises the Go bridge built below)
#   servers/bill-spend      bill-spend             (BILL Spend & Expense coding)
#   servers/aws-device-farm aws-device-farm        (real iOS hardware, driven over
#                                                  the session's Appium endpoint)
#   servers/liveoak         liveoak                (LiveOak Bank statements,
#                                                  read-only; Cognito + Apiture)
#   servers/icloud-photos   icloud-photos,         (iCloud Photos and Notes,
#                           icloud-notes           read-only; one iCloud.com web
#                                                  sign-in, SMS 2FA)
#   servers/ssh             ssh                    (break-glass shell + SFTP, one
#                                                  pinned host per slug)
#   servers/airtable        airtable               (bases, tables, records)
#   servers/flightaware     flightaware            (AeroAPI v4, read-only)
#   servers/digitalocean    digitalocean           (droplets, apps, databases)
#   servers/hetzner         hetzner                (Hetzner Cloud servers, power,
#                                                  firewalls, volumes)
#   servers/glitchtip       glitchtip              (GlitchTip issues and events,
#                                                  read-only; strad's own)
#   servers/discord         discord                (a bot's read of allowed servers
#                                                  and channels; strad's own)
#   servers/linear          linear                 (one Linear app: issues, comments,
#                                                  GraphQL, MCP Events; strad's own)
#   servers/github          github                 (a GitHub App's read of issues and
#                                                  pull requests, MCP Events;
#                                                  strad's own)
#   servers/yunmai          yunmai                 (one Yunmai account's scale
#                                                  weigh-ins, read-only; strad's own)
#   servers/vendor-billing  vendor-billing         (fixed billing reads: OpenRouter,
#                                                  OpenAI, a GCP billing export)
#   servers/postgres        postgres               (one Postgres database,
#                                                  read-only; strad's own)
#   servers/hatchbox        hatchbox               (one Hatchbox app: env vars
#                                                  and deploys; strad's own)
#   servers/image-tools     image-diff, svg-tracer (compare two images; trace a
#                                                  bitmap to SVG. Inputs are URLs)
#   servers/nutrition-facts nutrition-facts        (USDA + MenuStat data baked in
#                                                  at build; FatSecret live)
#   servers/diet-tracker    diet-tracker           (a macro diary in a Google Sheet,
#                                                  reached through core; strad's own)
#   servers/pulse-subregistry  pulse-subregistry
#   servers/strad-fetch     strad-fetch            (web fetching; strad's own fork)
#   servers/brightdata-browser  brightdata-browser (a remote browser at BrightData,
#                                                  driven step by step; strad's own)
#   servers/grafana         grafana                (proxies the pinned mcp-grafana
#                                                  Go binary, baked below)
#   servers/victorialogs    victorialogs           (proxies the pinned
#                                                  mcp-victorialogs Go binary, baked below)
#
# Each is built in its OWN stage with its OWN lockfile and its OWN node_modules,
# exactly as its standalone image builds it, and copied into /app/trees/<name>.
# Nothing is merged. That is on purpose: merging thirty-seven dependency trees is how you
# discover in production that two of them wanted different Playwright versions.
# The host (servers/bundle/host) imports across them by path — Node resolves each
# package's own imports from its own tree — and owns the one thing that MUST be
# shared: the browser.
#
# Base: the official Playwright image. It already carries Chromium (rev 1228) and
# every system library it needs at PLAYWRIGHT_BROWSERS_PATH=/ms-playwright, and
# every tree that touches Playwright pins 1.61.1 to match — so no build step ever
# downloads a browser. It is also the base for the non-browser stages, so the
# node_modules they produce are built by the same Node that will run them.

ARG PW=mcr.microsoft.com/playwright:v1.61.1-noble

# ---- bundle-api: six pure-API servers ---------------------------------------
FROM ${PW} AS build-api
WORKDIR /src
COPY servers/bundle-api/package.json servers/bundle-api/package-lock.json ./
COPY servers/bundle-api/fork/slack/package.json ./fork/slack/
COPY servers/bundle-api/upstream/serpapi-hotels/package.json ./upstream/serpapi-hotels/
COPY servers/bundle-api/upstream/tailscale/package.json ./upstream/tailscale/
COPY servers/bundle-api/upstream/gcs/package.json ./upstream/gcs/
COPY servers/bundle-api/fork/google-flights/package.json ./fork/google-flights/
COPY servers/bundle-api/fork/monarch-money/package.json ./fork/monarch-money/
COPY servers/bundle-api/remote/package.json ./remote/
RUN npm ci --no-audit --no-fund
COPY servers/bundle-api/fork ./fork
COPY servers/bundle-api/upstream ./upstream
COPY servers/bundle-api/remote ./remote
RUN npm run build && npm prune --omit=dev

# ---- bundle-google: gmail / calendar / docs / sheets / drive / search console
FROM ${PW} AS build-google
WORKDIR /src
COPY images/bundle-google/package.json images/bundle-google/package-lock.json ./
COPY images/bundle-google/vendor/mcp-elicitation/package.json ./vendor/mcp-elicitation/
COPY images/bundle-google/vendor/gmail-shared/package.json ./vendor/gmail-shared/
COPY images/bundle-google/vendor/google-calendar-shared/package.json ./vendor/google-calendar-shared/
COPY images/bundle-google/vendor/google-docs-shared/package.json ./vendor/google-docs-shared/
COPY images/bundle-google/vendor/google-sheets-shared/package.json ./vendor/google-sheets-shared/
COPY images/bundle-google/vendor/google-drive-shared/package.json ./vendor/google-drive-shared/
COPY images/bundle-google/vendor/google-search-console-shared/package.json ./vendor/google-search-console-shared/
RUN npm ci --no-audit --no-fund
COPY images/bundle-google/tsconfig.json ./
COPY images/bundle-google/vendor ./vendor
COPY images/bundle-google/src ./src
RUN npm run build && npm prune --omit=dev

# ---- onepassword -------------------------------------------------------------
FROM ${PW} AS build-op
WORKDIR /src
COPY servers/onepassword/package.json servers/onepassword/package-lock.json ./
COPY servers/onepassword/elicitation/package.json ./elicitation/
COPY servers/onepassword/shared/package.json ./shared/
COPY servers/onepassword/remote/package.json ./remote/
RUN npm ci --no-audit --no-fund
COPY servers/onepassword/elicitation ./elicitation
COPY servers/onepassword/shared ./shared
COPY servers/onepassword/remote ./remote
RUN npm run build && npm prune --omit=dev

# ---- secrets ------------------------------------------------------------------
# Google Cloud Parameter Manager + Secret Manager (viewer): parameter names,
# kinds, notes and non-secret values. Its client is fetch + node:crypto, so this
# tree's only dependency is the MCP SDK.
FROM ${PW} AS build-secrets
WORKDIR /src
COPY servers/secrets/package.json servers/secrets/package-lock.json ./
COPY servers/secrets/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/secrets/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- remote-filesystem --------------------------------------------------------
# strad's own artifact store: uploads to ONE GCS bucket and hands back a link.
# Its only dependencies are the MCP SDK, zod and @google-cloud/storage.
FROM ${PW} AS build-remotefs
WORKDIR /src
COPY servers/remote-filesystem/package.json servers/remote-filesystem/package-lock.json ./
COPY servers/remote-filesystem/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/remote-filesystem/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- telegram -----------------------------------------------------------------
# strad's own Telegram server, over MTProto with a USER session — the only
# protocol that can read a group the account joined and does not administer. Its
# dependencies are the MCP SDK and the MTProto client library.
FROM ${PW} AS build-telegram
WORKDIR /src
COPY servers/telegram/package.json servers/telegram/package-lock.json ./
COPY servers/telegram/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/telegram/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- whatsapp -----------------------------------------------------------------
# strad's own WhatsApp server, which is also the long-lived WhatsApp client: a
# linked device (Baileys) whose Signal state and message buffer live in GCS,
# sealed. Its dependencies are the MCP SDK and Baileys (with a WebAssembly
# Signal core, so nothing native is compiled here); it reaches GCS on Node's own
# fetch, with no client library.
FROM ${PW} AS build-whatsapp
WORKDIR /src
COPY servers/whatsapp/package.json servers/whatsapp/package-lock.json ./
COPY servers/whatsapp/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/whatsapp/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- messenger ----------------------------------------------------------------
# strad's own Facebook Messenger server, read-only. Two halves: the TypeScript
# MCP tree (the MCP SDK and nothing else; it reaches GCS on Node's own fetch),
# and strad-messenger-bridge, the Go program it supervises, which runs
# mautrix-meta headless. The bridge is AGPL-3.0 (servers/messenger/bridge/LICENSE)
# and is a separate program spoken to over loopback — never linked.
FROM ${PW} AS build-messenger
WORKDIR /src
COPY servers/messenger/package.json servers/messenger/package-lock.json ./
COPY servers/messenger/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/messenger/shared ./shared
RUN npm run build && npm prune --omit=dev

# The Go half. Built with cgo, because its database is SQLite (mattn/go-sqlite3),
# on bookworm, whose glibc (2.36) is older than the noble runtime's (2.39), so
# the binary runs there. go.sum pins every module; `go build` verifies it.
FROM golang:1.27-bookworm AS build-messenger-bridge
WORKDIR /src
COPY servers/messenger/bridge/go.mod servers/messenger/bridge/go.sum ./
# go.mod replaces mautrix-meta with strad's patched copy in third_party/, so the
# copy has to be in place before the download resolves the module graph.
COPY servers/messenger/bridge/third_party ./third_party
RUN go mod download
COPY servers/messenger/bridge ./
RUN CGO_ENABLED=1 go build -trimpath -buildvcs=false -ldflags="-s -w" \
      -o /out/strad-messenger-bridge . && \
    test -x /out/strad-messenger-bridge

# ---- bill-spend ---------------------------------------------------------------
# strad's own BILL Spend & Expense server: re-codes card transactions to the
# right chart-of-accounts value, and re-reads the transaction to prove the write
# landed — BILL's update endpoint can answer 200 SUCCESS and discard it. Its only
# dependency is the MCP SDK; every call is one HTTPS request with a static header.
FROM ${PW} AS build-bill-spend
WORKDIR /src
COPY servers/bill-spend/package.json servers/bill-spend/package-lock.json ./
COPY servers/bill-spend/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/bill-spend/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- aws-device-farm ----------------------------------------------------------
# strad's own AWS Device Farm server: puts a build on a REAL iPhone and drives it
# over the remote-access session's own Appium endpoint. Its dependencies are the
# MCP SDK and the Device Farm client of the AWS SDK; the WebDriver half is plain
# `fetch`, so no browser and no Appium client library are pulled in.
FROM ${PW} AS build-aws-device-farm
WORKDIR /src
COPY servers/aws-device-farm/package.json servers/aws-device-farm/package-lock.json ./
COPY servers/aws-device-farm/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/aws-device-farm/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- liveoak ------------------------------------------------------------------
# strad's own LiveOak Bank server: lists and fetches account statements through
# the portal's Cognito login and Apiture API, as a remembered device whose keys
# are sealed in GCS. Its dependencies are the MCP SDK and the portal's own
# Cognito client library (amazon-cognito-identity-js); no browser.
FROM ${PW} AS build-liveoak
WORKDIR /src
COPY servers/liveoak/package.json servers/liveoak/package-lock.json ./
COPY servers/liveoak/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/liveoak/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- icloud-photos --------------------------------------------------------------
# strad's own iCloud Photos and iCloud Notes servers (two mounts, one tree, one
# sign-in): read-only access to one Apple account's photo library and notes
# through iCloud.com's web services, with the trusted session
# sealed in the shared state bucket. Its one dependency is the MCP SDK; the SRP
# sign-in is native BigInt and Apple serves the JPEGs, so nothing native.
FROM ${PW} AS build-icloud-photos
WORKDIR /src
COPY servers/icloud-photos/package.json servers/icloud-photos/package-lock.json ./
COPY servers/icloud-photos/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/icloud-photos/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- ssh ----------------------------------------------------------------------
# strad's own SSH server: command execution and SFTP on one host per slug, with
# the private key and the pinned host key read from the slug's own namespace.
# Its dependencies are the MCP SDK and ssh2 (pure JS; its optional native
# cpu-features addon is a speed-up, and a build without a compiler skips it).
FROM ${PW} AS build-ssh
WORKDIR /src
COPY servers/ssh/package.json servers/ssh/package-lock.json ./
COPY servers/ssh/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/ssh/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- airtable / flightaware / digitalocean / hetzner -------------------------
# strad's own servers over four plain HTTPS APIs, each authenticated by one
# static key. Their only dependency is the MCP SDK; no browser.
FROM ${PW} AS build-airtable
WORKDIR /src
COPY servers/airtable/package.json servers/airtable/package-lock.json ./
COPY servers/airtable/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/airtable/shared ./shared
RUN npm run build && npm prune --omit=dev

FROM ${PW} AS build-flightaware
WORKDIR /src
COPY servers/flightaware/package.json servers/flightaware/package-lock.json ./
COPY servers/flightaware/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/flightaware/shared ./shared
RUN npm run build && npm prune --omit=dev

FROM ${PW} AS build-digitalocean
WORKDIR /src
COPY servers/digitalocean/package.json servers/digitalocean/package-lock.json ./
COPY servers/digitalocean/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/digitalocean/shared ./shared
RUN npm run build && npm prune --omit=dev

FROM ${PW} AS build-hetzner
WORKDIR /src
COPY servers/hetzner/package.json servers/hetzner/package-lock.json ./
COPY servers/hetzner/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/hetzner/shared ./shared
RUN npm run build && npm prune --omit=dev

# glitchtip: strad's own, over GlitchTip's Sentry-compatible API. Read-only; its
# only dependency is the MCP SDK.
FROM ${PW} AS build-glitchtip
WORKDIR /src
COPY servers/glitchtip/package.json servers/glitchtip/package-lock.json ./
COPY servers/glitchtip/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/glitchtip/shared ./shared
RUN npm run build && npm prune --omit=dev

# discord: strad's own, over Discord's REST API as a bot. Read-only; its only
# dependency is the MCP SDK.
FROM ${PW} AS build-discord
WORKDIR /src
COPY servers/discord/package.json servers/discord/package-lock.json ./
COPY servers/discord/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/discord/shared ./shared
RUN npm run build && npm prune --omit=dev

# linear: strad's own, over Linear's GraphQL API as an OAuth app. It parses every
# document a caller sends, so graphql-js is a runtime dependency.
FROM ${PW} AS build-linear
WORKDIR /src
COPY servers/linear/package.json servers/linear/package-lock.json ./
COPY servers/linear/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/linear/shared ./shared
RUN npm run build && npm prune --omit=dev

# github: strad's own, over GitHub's REST API as a GitHub App. Read-only; its only
# dependencies are the MCP SDK and zod.
FROM ${PW} AS build-github
WORKDIR /src
COPY servers/github/package.json servers/github/package-lock.json ./
COPY servers/github/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/github/shared ./shared
RUN npm run build && npm prune --omit=dev

# yunmai: strad's own, one Yunmai account's weigh-ins over the YUNMAI app's
# cloud API. Read-only; its only dependency is the MCP SDK.
FROM ${PW} AS build-yunmai
WORKDIR /src
COPY servers/yunmai/package.json servers/yunmai/package-lock.json ./
COPY servers/yunmai/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/yunmai/shared ./shared
RUN npm run build && npm prune --omit=dev

# vendor-billing: strad's own, four fixed read-only billing reads. Its only
# dependency is the MCP SDK.
FROM ${PW} AS build-vendor-billing
WORKDIR /src
COPY servers/vendor-billing/package.json servers/vendor-billing/package-lock.json ./
COPY servers/vendor-billing/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/vendor-billing/shared ./shared
RUN npm run build && npm prune --omit=dev

# postgres: strad's own, over node-postgres. Read-only; its dependencies are the
# MCP SDK, pg and pg-cursor, all pure JavaScript.
FROM ${PW} AS build-postgres
WORKDIR /src
COPY servers/postgres/package.json servers/postgres/package-lock.json ./
COPY servers/postgres/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/postgres/shared ./shared
RUN npm run build && npm prune --omit=dev

# hatchbox: strad's own. Its dependencies are the MCP SDK and ssh2 (the env-var
# reads are one SSH exec against a pinned host key), both pure JavaScript.
FROM ${PW} AS build-hatchbox
WORKDIR /src
COPY servers/hatchbox/package.json servers/hatchbox/package-lock.json ./
COPY servers/hatchbox/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/hatchbox/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- good-eggs / fetchpet / pointsyeah (browser servers) ---------------------
FROM ${PW} AS build-x-twitter
WORKDIR /src
COPY servers/x-twitter/package.json servers/x-twitter/package-lock.json ./
COPY servers/x-twitter/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/x-twitter/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- image-tools ---------------------------------------------------------------
# strad's own image servers: image-diff and svg-tracer, two mounts over one tree.
# sharp (libvips, from its prebuilt platform package) decodes and encodes;
# potrace traces. No browser, no credential. The CPU work runs in a worker
# thread so a large image never stalls this process's event loop.
FROM ${PW} AS build-image-tools
WORKDIR /src
COPY servers/image-tools/package.json servers/image-tools/package-lock.json ./
COPY servers/image-tools/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/image-tools/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- nutrition-facts -----------------------------------------------------------
# strad's own nutrition evidence server. Its LOCAL DATA is built here, at image
# build time: `npm run data` downloads USDA FoodData Central's Foundation, SR
# Legacy and FNDDS releases and NYC Open Data's MenuStat CSV — each pinned by
# SHA-256 in servers/nutrition-facts/shared/src/data/sources.ts, so a download
# that changed under its URL fails this stage by name — and writes two gzipped
# JSON files (~2 MB together) into /src/data. Nothing large is in git. USDA
# Branded (a 449 MB release) is NOT baked; the server reads it live, with a key.
#
# Two stages, so the downloads are cached on the DATA BUILDER alone: the first
# copies only `src/data` and the two modules it imports, so an edit anywhere
# else in the server reuses this layer instead of fetching ~32 MB again.
FROM ${PW} AS data-nutrition-facts
WORKDIR /src
COPY servers/nutrition-facts/package.json servers/nutrition-facts/package-lock.json ./
COPY servers/nutrition-facts/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/nutrition-facts/shared/tsconfig.json ./shared/
COPY servers/nutrition-facts/shared/src/data ./shared/src/data
COPY servers/nutrition-facts/shared/src/nutrients.ts servers/nutrition-facts/shared/src/text.ts ./shared/src/
RUN npm run build && npm run data

FROM ${PW} AS build-nutrition-facts
WORKDIR /src
COPY servers/nutrition-facts/package.json servers/nutrition-facts/package-lock.json ./
COPY servers/nutrition-facts/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/nutrition-facts/shared ./shared
RUN npm run build && npm prune --omit=dev
COPY --from=data-nutrition-facts /src/data ./data

# ---- diet-tracker --------------------------------------------------------------
# strad's own macro diary. It holds no credential: its sheet is reached through
# core's /_strad/reach. Its only dependency is the MCP SDK.
FROM ${PW} AS build-diet-tracker
WORKDIR /src
COPY servers/diet-tracker/package.json servers/diet-tracker/package-lock.json ./
COPY servers/diet-tracker/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/diet-tracker/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- pulse-subregistry -------------------------------------------------------
FROM ${PW} AS build-pulse-subregistry
WORKDIR /src
COPY servers/pulse-subregistry/package.json servers/pulse-subregistry/package-lock.json ./
COPY servers/pulse-subregistry/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/pulse-subregistry/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- strad-fetch -------------------------------------------------------------
# strad's own web-fetching server, forked from @pulsemcp/pulse-fetch. It is a
# pure-HTTP server despite the company it keeps below: jsdom parses the page,
# nothing launches a browser. See servers/strad-fetch/FORK.md.
FROM ${PW} AS build-strad-fetch
WORKDIR /src
COPY servers/strad-fetch/package.json servers/strad-fetch/package-lock.json ./
COPY servers/strad-fetch/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/strad-fetch/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- brightdata-browser ------------------------------------------------------
# strad's own remote browser server. playwright-core is only a CDP client here:
# the browser runs at BrightData, and this tree never touches the shared
# Chromium.
FROM ${PW} AS build-brightdata-browser
WORKDIR /src
COPY servers/brightdata-browser/package.json servers/brightdata-browser/package-lock.json ./
COPY servers/brightdata-browser/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/brightdata-browser/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- grafana -----------------------------------------------------------------
# The proxy half of the Grafana mount: it supervises the pinned mcp-grafana
# binary (fetched in the stage below) over stdio and forwards one MCP surface to
# it. Its only dependency is the MCP SDK — the server itself is Go.
FROM ${PW} AS build-grafana
WORKDIR /src
COPY servers/grafana/package.json servers/grafana/package-lock.json ./
COPY servers/grafana/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/grafana/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- mcp-grafana, the pinned Go binary ---------------------------------------
# Grafana ships its MCP server as a Go executable and a Docker image, and as
# nothing else: there is no npm package to build into a tree. So the binary is
# baked in, exactly like `op` below.
#
# THE CHECKSUM IS PINNED HERE, NOT FETCHED. The Zimmer-side bootstrap this mount
# replaces downloaded the release's own `checksums.txt` alongside the tarball and
# compared the two — which proves the download was not corrupted in flight, and
# proves nothing at all about the release, since both files come from the same
# server. The digests below are in the repo: they were verified against the
# published v0.17.1 assets when this landed, they are reviewable in the diff, and
# a re-tagged or substituted release now fails the BUILD rather than shipping.
#
# Both architectures are here because the digest must be selectable without a
# network round-trip. Only amd64 is built today (App Platform), and an arm64
# build — a laptop, a future runner — must not silently fall back to it.
FROM ${PW} AS fetch-mcp-grafana
ARG MCP_GRAFANA_VERSION=0.17.1
ARG MCP_GRAFANA_SHA256_AMD64=d6c2db06c16177eef6d24b7d53b5515f0e1c9fd209317a9ed867884598c763b3
ARG MCP_GRAFANA_SHA256_ARM64=5719e72b9faa65874d271332a6db63d1fae08e2443fe65ee3ab765f785b73bbe
ARG TARGETARCH=amd64
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) asset=x86_64; want="${MCP_GRAFANA_SHA256_AMD64}" ;; \
      arm64) asset=arm64;  want="${MCP_GRAFANA_SHA256_ARM64}" ;; \
      *) echo "mcp-grafana: no pinned digest for TARGETARCH=${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    curl -fsSL -o /tmp/mcp-grafana.tar.gz \
      "https://github.com/grafana/mcp-grafana/releases/download/v${MCP_GRAFANA_VERSION}/mcp-grafana_Linux_${asset}.tar.gz"; \
    echo "${want}  /tmp/mcp-grafana.tar.gz" | sha256sum -c -; \
    mkdir -p /out; \
    tar xzf /tmp/mcp-grafana.tar.gz -C /out mcp-grafana; \
    chmod 755 /out/mcp-grafana; \
    rm -f /tmp/mcp-grafana.tar.gz; \
    rm -rf /var/lib/apt/lists/*; \
    test "$(/out/mcp-grafana --version)" = "${MCP_GRAFANA_VERSION}"

# ---- victorialogs ------------------------------------------------------------
# The proxy half of the VictoriaLogs mount, the same shape as grafana's: it
# supervises the pinned mcp-victorialogs binary (fetched below) over stdio. Its
# only dependency is the MCP SDK.
FROM ${PW} AS build-victorialogs
WORKDIR /src
COPY servers/victorialogs/package.json servers/victorialogs/package-lock.json ./
COPY servers/victorialogs/shared/package.json ./shared/
RUN npm ci --no-audit --no-fund
COPY servers/victorialogs/shared ./shared
RUN npm run build && npm prune --omit=dev

# ---- mcp-victorialogs, the pinned Go binary ----------------------------------
# VictoriaMetrics ships its MCP server (Apache-2.0) as a Go executable and a
# Docker image and nothing else, so it is baked in the way mcp-grafana is above,
# with the digests of the published v1.9.0 release assets pinned in the repo for
# the same reason. There is no `--version` to assert: the binary reads only its
# environment and exits without `VL_INSTANCE_ENTRYPOINT`. The digest is the
# version check, and the bundle smoke test boots it and counts its tools.
FROM ${PW} AS fetch-mcp-victorialogs
ARG MCP_VICTORIALOGS_VERSION=1.9.0
ARG MCP_VICTORIALOGS_SHA256_AMD64=66f68c07f780ec41c9283df19d1df77a7824a1830fdcdb4b6a5ebb84f0b1f871
ARG MCP_VICTORIALOGS_SHA256_ARM64=35c4cdbf28eab62c0dc160d64001a7e16f6dd5f68689f85430e89149d72b5078
ARG TARGETARCH=amd64
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) asset=x86_64; want="${MCP_VICTORIALOGS_SHA256_AMD64}" ;; \
      arm64) asset=arm64;  want="${MCP_VICTORIALOGS_SHA256_ARM64}" ;; \
      *) echo "mcp-victorialogs: no pinned digest for TARGETARCH=${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    curl -fsSL -o /tmp/mcp-victorialogs.tar.gz \
      "https://github.com/VictoriaMetrics/mcp-victorialogs/releases/download/v${MCP_VICTORIALOGS_VERSION}/mcp-victorialogs_Linux_${asset}.tar.gz"; \
    echo "${want}  /tmp/mcp-victorialogs.tar.gz" | sha256sum -c -; \
    mkdir -p /out; \
    tar xzf /tmp/mcp-victorialogs.tar.gz -C /out mcp-victorialogs; \
    chmod 755 /out/mcp-victorialogs; \
    rm -f /tmp/mcp-victorialogs.tar.gz; \
    rm -rf /var/lib/apt/lists/*

# ---- tailscale (userspace tailscaled, for tailnet egress) --------------------
# Started by the host ONLY on a component rendered with a bundle `tailnet:`
# block (servers/bundle/host/src/tailnet.ts); on every other component the two
# binaries sit on disk unused. Userspace networking, because App Platform gives
# a container no TUN device. Pinned and checksum-verified against Tailscale's
# published digests, for the same reason as mcp-grafana above: a rebuild of an
# old commit must yield the same binary.
FROM ${PW} AS fetch-tailscale
ARG TAILSCALE_VERSION=1.104.7
ARG TAILSCALE_SHA256_AMD64=e56693ff74a64f2591b7e819c280635a100aae1ddfb0ef058fcd052b7cd8d16c
ARG TAILSCALE_SHA256_ARM64=d6bed2720310b328b861f943d7b4016c5358a9bad60575eb51e8143b79068484
ARG TARGETARCH=amd64
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) want="${TAILSCALE_SHA256_AMD64}" ;; \
      arm64) want="${TAILSCALE_SHA256_ARM64}" ;; \
      *) echo "tailscale: no pinned digest for TARGETARCH=${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    curl -fsSL -o /tmp/tailscale.tgz \
      "https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_${TARGETARCH}.tgz"; \
    echo "${want}  /tmp/tailscale.tgz" | sha256sum -c -; \
    mkdir -p /out; \
    tar xzf /tmp/tailscale.tgz -C /tmp; \
    install -m 755 "/tmp/tailscale_${TAILSCALE_VERSION}_${TARGETARCH}/tailscaled" /out/tailscaled; \
    install -m 755 "/tmp/tailscale_${TAILSCALE_VERSION}_${TARGETARCH}/tailscale" /out/tailscale; \
    rm -rf /tmp/tailscale.tgz "/tmp/tailscale_${TAILSCALE_VERSION}_${TARGETARCH}" /var/lib/apt/lists/*; \
    test "$(/out/tailscale version | head -1)" = "${TAILSCALE_VERSION}"

FROM ${PW} AS build-goodeggs
WORKDIR /src
COPY servers/good-eggs/package.json servers/good-eggs/package-lock.json ./
COPY servers/good-eggs/shared/package.json ./shared/
COPY servers/good-eggs/remote/package.json ./remote/
RUN npm ci --no-audit --no-fund
COPY servers/good-eggs/shared ./shared
COPY servers/good-eggs/remote ./remote
RUN npm run build && npm prune --omit=dev

FROM ${PW} AS build-fetchpet
WORKDIR /src
COPY servers/fetchpet/package.json servers/fetchpet/package-lock.json ./
COPY servers/fetchpet/shared/package.json ./shared/
COPY servers/fetchpet/remote/package.json ./remote/
RUN npm ci --no-audit --no-fund
COPY servers/fetchpet/shared ./shared
COPY servers/fetchpet/remote ./remote
RUN npm run build && npm prune --omit=dev

FROM ${PW} AS build-pointsyeah
WORKDIR /src
COPY servers/pointsyeah/package.json servers/pointsyeah/package-lock.json ./
COPY servers/pointsyeah/shared/package.json ./shared/
COPY servers/pointsyeah/remote/package.json ./remote/
RUN npm ci --no-audit --no-fund
COPY servers/pointsyeah/shared ./shared
COPY servers/pointsyeah/remote ./remote
RUN npm run build && npm prune --omit=dev

# ---- the host ----------------------------------------------------------------
FROM ${PW} AS build-host
WORKDIR /src
COPY servers/bundle/host/package.json servers/bundle/host/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY servers/bundle/host/tsconfig.json ./
COPY servers/bundle/host/src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime -----------------------------------------------------------------
FROM ${PW}

LABEL org.opencontainers.image.source="https://github.com/tadasant/strad"
LABEL org.opencontainers.image.description="strad's single supplementary image — 49 MCP servers (API, Google, X.com, Telegram, WhatsApp, Messenger, iCloud Photos and Notes, web fetching, Grafana, VictoriaLogs, banking, Airtable, FlightAware, DigitalOcean, Hetzner Cloud, GlitchTip, Discord, Linear, GitHub, Yunmai scale, a BrightData browser, Postgres, Hatchbox, vendor billing, image diff/tracing, nutrition facts, a macro diary, 1Password, secrets, browser) over streamable-HTTP, one shared Chromium, credential-free."
LABEL org.opencontainers.image.licenses="MIT"

# --- 1Password CLI (op), pinned ----------------------------------------------
# The 1Password server talks to 1Password by shelling out to `op` (spawn('op'),
# no configurable path), so the binary must be on PATH. PINNED on purpose: never
# resolve "latest" at build time, so rebuilding an old commit yields the same
# binary. gVisor (App Platform's sandbox) runs it fine — execve works.
ARG OP_VERSION=2.34.1
ARG TARGETARCH=amd64
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl unzip; \
    curl -fsSL -o /tmp/op.zip \
      "https://cache.agilebits.com/dist/1P/op2/pkg/v${OP_VERSION}/op_linux_${TARGETARCH}_v${OP_VERSION}.zip"; \
    unzip -o /tmp/op.zip op -d /usr/local/bin; \
    chmod 755 /usr/local/bin/op; \
    rm -f /tmp/op.zip; \
    apt-get purge -y --auto-remove unzip; \
    rm -rf /var/lib/apt/lists/*; \
    test "$(op --version)" = "${OP_VERSION}"

# SIZE, honestly: ~3.9GB, and the Playwright base is ~85% of it (it ships Firefox
# and WebKit, which nothing here launches). `rm -rf`ing them buys nothing — the
# layer that contains them is still pulled. Slimming this means a `node:22-slim`
# runtime with Chromium and its system libraries copied in, which is a real piece
# of work and a real risk of a missing .so surfacing only in staging. It is a
# follow-up, and the trade is stated here rather than pretended away. Note the
# fleet-wide footprint still fell: this replaces THREE Playwright-based images.
ENV NODE_ENV=production
WORKDIR /app

# The thirty-seven trees, each with the node_modules it was built against.
#
# `--link` on every COPY below. Without it a layer is keyed on the one under it,
# so editing one server rebuilds, re-exports and re-uploads the layer of every
# tree listed after it. With it a layer does not depend on the ones beneath, and is
# reused until its own tree changes. A linked layer cannot see the filesystem beneath it: it would
# replace a symlinked destination directory rather than follow it, and none of
# these destinations is one.
COPY --link --from=build-api /src /app/trees/bundle-api
COPY --link --from=build-google /src /app/trees/bundle-google
COPY --link --from=build-op /src /app/trees/onepassword
COPY --link --from=build-secrets /src /app/trees/secrets
COPY --link --from=build-remotefs /src /app/trees/remote-filesystem
COPY --link --from=build-goodeggs /src /app/trees/good-eggs
COPY --link --from=build-fetchpet /src /app/trees/fetchpet
COPY --link --from=build-pointsyeah /src /app/trees/pointsyeah
COPY --link --from=build-x-twitter /src /app/trees/x-twitter
COPY --link --from=build-telegram /src /app/trees/telegram
COPY --link --from=build-whatsapp /src /app/trees/whatsapp
COPY --link --from=build-messenger /src /app/trees/messenger
# Where the messenger tree's supervisor looks for it (DEFAULT_BINARY in
# servers/messenger/shared/src/sidecar.ts), next to the tree that runs it.
COPY --link --from=build-messenger-bridge /out/strad-messenger-bridge /app/trees/messenger/bin/strad-messenger-bridge
COPY --link --from=build-bill-spend /src /app/trees/bill-spend
COPY --link --from=build-aws-device-farm /src /app/trees/aws-device-farm
COPY --link --from=build-liveoak /src /app/trees/liveoak
COPY --link --from=build-icloud-photos /src /app/trees/icloud-photos
COPY --link --from=build-ssh /src /app/trees/ssh
COPY --link --from=build-airtable /src /app/trees/airtable
COPY --link --from=build-flightaware /src /app/trees/flightaware
COPY --link --from=build-digitalocean /src /app/trees/digitalocean
COPY --link --from=build-hetzner /src /app/trees/hetzner
COPY --link --from=build-glitchtip /src /app/trees/glitchtip
COPY --link --from=build-discord /src /app/trees/discord
COPY --link --from=build-linear /src /app/trees/linear
COPY --link --from=build-github /src /app/trees/github
COPY --link --from=build-yunmai /src /app/trees/yunmai
COPY --link --from=build-vendor-billing /src /app/trees/vendor-billing
COPY --link --from=build-postgres /src /app/trees/postgres
COPY --link --from=build-hatchbox /src /app/trees/hatchbox
COPY --link --from=build-image-tools /src /app/trees/image-tools
COPY --link --from=build-nutrition-facts /src /app/trees/nutrition-facts
COPY --link --from=build-diet-tracker /src /app/trees/diet-tracker
COPY --link --from=build-pulse-subregistry /src /app/trees/pulse-subregistry
COPY --link --from=build-strad-fetch /src /app/trees/strad-fetch
COPY --link --from=build-brightdata-browser /src /app/trees/brightdata-browser
COPY --link --from=build-grafana /src /app/trees/grafana
COPY --link --from=build-victorialogs /src /app/trees/victorialogs

# The two upstream MCP servers in this image that are Go binaries. Each goes on
# PATH because that is where its tree's supervisor looks for it
# (DEFAULT_BINARY), and each is spawned per mount with an allowlisted
# environment — see servers/grafana/shared/src/config.ts and
# servers/victorialogs/shared/src/config.ts for what each is and is not handed.
COPY --link --from=fetch-mcp-grafana /out/mcp-grafana /usr/local/bin/mcp-grafana
COPY --link --from=fetch-mcp-victorialogs /out/mcp-victorialogs /usr/local/bin/mcp-victorialogs

# tailscaled + tailscale, on PATH where src/tailnet.ts spawns them. Inert unless
# the component was rendered with `tailnet:`.
COPY --link --from=fetch-tailscale /out/tailscaled /usr/local/bin/tailscaled
COPY --link --from=fetch-tailscale /out/tailscale /usr/local/bin/tailscale

# The host: the only new code in this image.
COPY --link --from=build-host /src/node_modules /app/host/node_modules
COPY --link --from=build-host /src/dist /app/host/dist
COPY --link servers/bundle/host/package.json /app/host/package.json
COPY --link servers/bundle/scripts /app/scripts

# The telemetry bootstrap, vendored from telemetry/bundle by `npm run
# telemetry:sync` (CI fails if the copies drift). It lives INSIDE the host tree
# so its bare `@opentelemetry/*` imports resolve from /app/host/node_modules.
# With no OTEL_EXPORTER_OTLP_ENDPOINT it starts nothing and logs one line — the
# image is identical whether or not anything is collecting.
COPY --link servers/bundle/otel /app/host/otel

# App Platform sets PORT; 8080 is the internal_ports value strad binds.
ENV PORT=8080
EXPOSE 8080

# boot.sh is `exec node --import /app/host/otel/instrument.mjs
# /app/host/dist/index.js`, after moving a tailnet auth key, if the component
# has one, out of the environment Node starts with (see the script).
# --import runs the bootstrap to completion BEFORE the host loads, which is what
# lets it publish the Chromium hooks on globalThis in time for the first launch.
CMD ["/app/scripts/boot.sh"]
