# bundle-api — six pure-API MCP servers in one strad bundle

`bundle-api` is a strad [`supplementary-image`](../../docs/src/content/docs/servers/adding.md)
bundle that hosts **six credential-free, pure-HTTP/API MCP servers** in a
single internal Node process:

| slug | upstream server | tools |
| --- | --- | --- |
| `slack` | Slack workspace (**forked** — see [`fork/slack/FORK.md`](fork/slack/FORK.md)) | messaging / channels / DMs |
| `serpapi-hotels` | SerpApi Google Hotels | hotel search |
| `tailscale` | Tailscale VPN | policy / devices / keys |
| `monarch-money` | Monarch Money (**forked** — see [`fork/monarch-money/FORK.md`](fork/monarch-money/FORK.md)) | personal finance |
| `gcs` | Google Cloud Storage | object storage |
| `google-flights` | Google Flights (**forked** — see [`fork/google-flights/FORK.md`](fork/google-flights/FORK.md)) | flight search |

None of these drives a browser or spawns a subprocess — they are all HTTP/API
wrappers — so unlike [good-eggs](../good-eggs) (which needs a Chromium base and
its own bundle) they colocate happily in one small `node:22-slim` image at ~$0
marginal cost each.

## Layout

```
servers/bundle-api/
  upstream/<slug>/       # PATCHED VENDOR of pulsemcp/mcp-servers@44f32a32
                         #   (each server's shared/ tool-logic factory)
  fork/slack/            # FORKED from the same monorepo @b1f13fe, and edited here
  fork/google-flights/   # FORKED from google-flights-mcp-server@0.2.6
  fork/monarch-money/    # FORKED from monarch-money-mcp-server-shared@0.0.6
  remote/                # NEW streamable-HTTP host over all six createMCPServer()s
  Dockerfile         # node:22-slim -> ghcr.io/tadasant/strad-bundle-api
```

The `upstream/<slug>` directories are each an upstream server's `shared/`
package, copied from upstream with the deltas below and nothing else. A change to
one lands here as a new row, with a check that fails if a re-vendor reverts it.

| Delta to `upstream/<slug>` | Why |
|---|---|
| all three `package.json`s: `zod` `^4.6.6`, not upstream's `^3.25.76` | every zod 3 is inside GHSA-mrhx-c7xc-m3w5, which no zod 3 release patches. `test/zod-floor.test.ts` at the repo root fails if a re-vendor reverts it (`HACKS.md` #194) |
| `gcs/src/tools/put-object.ts`, `put-object-from-path.ts`: `z.record(z.string(), z.string())` | zod 4's types require the key schema; the accepted `metadata` is the same string-to-string map. `tsc` fails if a re-vendor reverts it |

`remote/src/index.ts` reuses each one's `createMCPServer()` factory; **no tool
logic is reimplemented**. It swaps stdio for an Express front door speaking
`StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`), mounting each
server at `/<slug>`. strad's core gateway proxies to it over the private network
at `${bundle-api.PRIVATE_URL}/<slug>`.

`fork/` holds the three exceptions, under a different directory so that the
exception is visible from the path. Hashes and versions above are the points a
copy was last verified identical to upstream, which is what each fork diverges
from — not commits that touched the server in question.

**`fork/slack`.** Two deltas. Slack's message format is mrkdwn, not Markdown,
`~text~` is strikethrough, and a message that uses `~` as an "approximately" sign
posts successfully with whole paragraphs struck through — no error, anywhere.
Upstream's write tools call the format "Slack markdown" and never mention the
tilde, so the fix has to live in the tool definitions. The fork also **adds four
DM tools** — `slack_send_dm`, `slack_get_dm`, `slack_get_dms`, `slack_find_user`
— because upstream can address a channel and a thread but not a person, and
Slack's DM flow is a two-call dance no agent should have to know. And it serves
**MCP Events** (draft SEP-3415, poll and webhook delivery): a Socket Mode
ingest, inert until `SLACK_APP_TOKEN` is seeded, buffers `message_posted` for
`events/poll` and for the webhooks it POSTs, and
`slack_events_status` reports its state. `slack_list_files` and
`slack_scan_channel` reach files and replies inside threads, and
`slack_upload_file` posts an image or other binary file inline.
`slack_pin_message`, `slack_unpin_message` and `slack_list_pins` manage a
channel's pins. Twenty tools, eleven of them read-only. Every delta, the recipient-naming rules and the OAuth scopes are in
[`fork/slack/FORK.md`](fork/slack/FORK.md).

**`fork/google-flights`.** Three defects that each returned a confident, wrong
answer with no error attached: cabin class and passenger counts were encoded at
protobuf field numbers Google skips as unknown fields (so every search was
economy, one adult), the two baggage entries were read in the wrong order, and
`get_date_grid` returned a trailing 61-day price HISTORY rather than future
departure dates. Details and the evidence for each are in
[`fork/google-flights/FORK.md`](fork/google-flights/FORK.md).

**`fork/monarch-money`.** Three divergences. Two are its cookie sign-in and a
`create_manual_account` tool, both described in its `FORK.md`. The first was one
defect, of the same kind: `get_accounts(includeHoldings:
true)` reported `"holdings": []` for every account on a workspace where fourteen
of them held forty-four positions. The query asked for `account(id:) { holdings }`,
a field Monarch's schema does not have, so every request 400'd — and a bare
`.catch(() => [])` in the handler, over a `?? []` in the client, turned each 400
into an empty portfolio. Holdings hang off `portfolio.aggregateHoldings`, so the
fork reads the whole portfolio in ONE request (down from one per account, 56 of
them) and groups it by account, and every way the fetch can fail is now an error
rather than an empty array. An agent that hit the silent version bucketed asset
allocation off account names instead and understated money-market holdings by
about 20x. Details and the recorded responses are in
[`fork/monarch-money/FORK.md`](fork/monarch-money/FORK.md).

`npm test` at this level runs all three forks' suites — Vitest over each fork's
TypeScript sources, with `tsc` still running first — which is what stops a
re-vendor from quietly reverting any of them.

Per request we mint a fresh, stateless MCP `Server` + transport and reuse the
factory's `registerHandlers`. Each factory is created ONCE at startup (tailscale
memoizes an OAuth client; monarch threads a single session store). Credentials
are read LAZILY, when a tool is invoked — this image holds none; strad injects
them onto the component at deploy time.

## Credentials (injected downstream, never baked in)

The image is credential-free. Each server reads its own env vars at runtime;
strad supplies them via the config `env:` map (`${NAME}` refs resolved onto this
bundle only). Non-exhaustive, per server:

- **slack** — `SLACK_BOT_TOKEN` (required). Bot-token OAuth scopes: `channels:read`,
  `channels:history`, `groups:read`, `groups:history`, `chat:write`,
  `reactions:write`, `files:read`, `files:write` for the channel tools;
  `pins:write` (pin and unpin) and `pins:read` (list pins); the DM
  tools additionally need `im:read` + `im:history` (list and read DMs),
  `im:write` (open a DM that does not exist yet), `users:read` (name a recipient
  by anything but an ID), and optionally `users:read.email` (address by email)
  and `mpim:read` (list group DMs). A missing scope fails the call, not the boot
  — see [`fork/slack/FORK.md`](fork/slack/FORK.md) and HACKS.md #59 and #198.
- **serpapi-hotels** — `SERPAPI_API_KEY` (required)
- **tailscale** — `TAILSCALE_API_KEY` **or** `TAILSCALE_OAUTH_CLIENT_ID` + `TAILSCALE_OAUTH_CLIENT_SECRET`; optional `TAILSCALE_TAILNET`, `TAILSCALE_API_URL`
- **monarch-money** — optional at boot (`MONARCH_SESSION_TOKEN`, or `MONARCH_EMAIL` + `MONARCH_PASSWORD` [+ `MONARCH_TOTP`/`MONARCH_EMAIL_OTP`]); `MONARCH_SESSION_PASSPHRASE`, `MONARCH_STATE_DIR`
- **gcs** — `GCS_PROJECT_ID` (required) + auth (`GCS_SERVICE_ACCOUNT_KEY_JSON`/`_FILE`, or ADC); optional `GCS_BUCKET`
- **google-flights** — none (public endpoints)

> **Colocation note.** `gcs` is the only server here that reads `GCS_*`.
> strad's artifact store — the one that used to collide with it on `GCS_BUCKET` —
> is [`servers/remote-filesystem`](../remote-filesystem), a tree of its own, and
> it reads slug-namespaced names instead.

## Capability toggles

Several servers expose a **read-only / read-write / tool-group** env var, read
synchronously when a request registers handlers. This image only **exposes and
honors** them; it does NOT bake in read-only vs read-write variants — that split
is a tadasant-internal config decision.

| server | upstream env var | values | default |
| --- | --- | --- | --- |
| `slack` | `ENABLED_TOOLGROUPS` | `readonly`, `write` (CSV) | all groups |
| `tailscale` | `TOOL_GROUPS` | `policy`,`devices`,`keys` (+ `_readonly` each) | all, read+write |
| `monarch-money` | `MONARCH_ENABLED_TOOL_GROUPS` | `readonly`, `manage` | all tools |
| `gcs` | `GCS_ENABLED_TOOLGROUPS` | `readonly`, `readwrite`, `delete` (CSV) | all groups |
| `serpapi-hotels` | — (none) | | |
| `google-flights` | — (none) | | |

`monarch-money` and `gcs` also accept exact-name allow/deny lists
(`MONARCH_ENABLED_TOOLS`/`MONARCH_DISABLED_TOOLS`,
`GCS_ENABLED_TOOLS`/`GCS_DISABLED_TOOLS`), and `gcs` accepts `GCS_BUCKET` to pin
all operations to one bucket. These are unique names and pass straight through.

### The slug-namespaced toggle override

Several upstreams read the same generic var names (`ENABLED_TOOLGROUPS`), and a
single process-wide value can't configure two servers independently. So `remote/`
ALSO accepts a **slug-namespaced override** for any toggled server:

```
<SLUG>_<UPSTREAM_VAR>
```

e.g. `SLACK_ENABLED_TOOLGROUPS=readonly` configures slack without touching any
other server that reads the same bare name.
When set, the override is applied onto the bare upstream name for the duration
of that one registration only (synchronously, before any `await`, so it never
leaks across concurrent requests). Unset → the bare upstream var applies as-is.
The same slug-prefixed form works for every toggled server
(`TAILSCALE_TOOL_GROUPS`, `MONARCH_MONEY_MONARCH_ENABLED_TOOL_GROUPS`,
`GCS_GCS_ENABLED_TOOLGROUPS`).

## Build

```
npm ci
npm run build   # builds every fork/ and upstream/ workspace, then remote/
node remote/build/index.js
```
