# fetchpet — strad supplementary-image server

The [Fetch Pet](https://www.fetchpet.com) MCP server, packaged as a strad
`supplementary-image` bundle: its own container, published to
`ghcr.io/tadasant/strad-server-fetchpet`, run as an **internal-only** App
Platform component that the strad core gateway proxies to over the private
network at `http://bundle-fetchpet:8080/mcp`. Its 4 tools are namespaced
`fetchpet__*` at the gateway.

## Layout

```
servers/fetchpet/
  shared/    # VENDORED from pulsemcp/mcp-servers (the tool logic), + strad deltas
  remote/    # NEW: streamable-HTTP entrypoint over shared/ (this repo)
  Dockerfile # builds shared -> remote, ships Chromium via the Playwright base
```

- **`shared/`** started as a copy of
  [`pulsemcp/mcp-servers` `experimental/fetchpet/shared`](https://github.com/pulsemcp/mcp-servers/tree/main/experimental/fetchpet).
  It holds the Playwright automation and the 4 claim tools
  (`prepare_claim_to_submit`, `submit_claim`, `get_claims`,
  `get_claim_details`). Keep it as close to upstream as the deltas below allow —
  a change that is not one of them belongs upstream, then re-vendored. `remote/`
  reuses `createMCPServer()` from it; nothing is reimplemented.

  The strad deltas, all of them driven by running inside the collapsed bundle:

  | Delta                                                    | Why                                                                                                       |
  | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
  | `setSharedBrowserProvider()` (`server.ts`)               | one Chromium for three browser servers; this one opens a context on it instead of launching its own         |
  | `telemetry.ts`                                           | a browser launch and a Chromium crash are the two things an operator needs, and only this process sees them |
  | `login.ts` + a retried login (`server.ts`)               | see below                                                                                                   |
  | `describeLoginPage()`, the sign-in backoff (`server.ts`, `login.ts`) | a login that fails says what Fetch served, and repeated failures stop reaching Fetch; see "Login" above |
  | `openAuthenticated()`, `isLoginUrl()`                    | a session Fetch expires after boot is signed back into; see "A session that expires" below                 |
  | `attachments.ts`, the `*_base64` / `*_url` parameters, `*_path` off by default | a remote caller can attach an invoice, and none can read the bundle's disk; see "Attachments" below |
  | `test/`                                                  | the two above, over a fake browser, with no Fetch account                                                   |
  | `package.json`: `zod` `^4.6.6`, not upstream's `^3.25.76` | every zod 3 is inside GHSA-mrhx-c7xc-m3w5, which no zod 3 release patches (`HACKS.md` #194); `test/zod-floor.test.ts` at the repo root fails if a re-vendor reverts it |

- **`remote/`** is the only new logic: it swaps the upstream stdio transport for
  an Express + `StreamableHTTPServerTransport` front door. Mirrors the upstream
  `local/src/index.ts` step for step (and the merged `servers/good-eggs` remote).

## Login

Fetch's sign-in page is a React app with floating labels: the email field is
`<input type="email">` with no `placeholder` and no `autocomplete`. `login.ts`
holds the two selectors, each a union over every shape the field has carried, and
they are used with a WAITING locator — a non-waiting `page.$` probe returns null
whenever the React tree has not rendered yet, which on a contended container is
most boots.

A failed login is **retried**, not cached for the life of the process: the failed
attempt closes its browser context, and a later caller starts a fresh one.
Concurrent callers share one attempt. Inside the bundle, the host marks the mount
`degraded` on a failure and clears the mark when an attempt succeeds. The
standalone container takes the other option the factory offers — one server per
process has nothing to serve without a login, so `remote/` exits and lets App
Platform restart it.

Retries **back off**. The first failure is retried by the very next call, so a
container that lost one race at boot costs nobody a wait. After that each failure
in a row doubles a quiet period, from one minute up to fifteen, and a call inside
it fails at once with the last error and the seconds until the next attempt is
allowed. A failed re-sign-in (below) counts too, and so does one that Fetch
accepts but that leaves its pages still showing the login form; either retires
the client, so the next call comes back through the same backoff, and a call
still holding the retired client is told to retry. Only a portal page actually
read signed in resets the count — a sign-in that reports success is not proof. Without it, every tool call
against a failing login is a fresh sign-in at Fetch, and a run of agent retries
looks, from Fetch's side, like the credential stuffing its bot defences exist to
stop. The cost, stated: a login that starts working again can wait up to fifteen
minutes for the next attempt, or a redeploy.

When a login field never appears, the error names the field and says **what
appeared instead**: the URL without its query, the page title, the start of its
visible text, and the requests that failed while the page loaded — a
`fetchpet.com` 4xx/5xx or a request that got no response at all as host and
path, anyone else's unanswered request as host only. A bare
`Timeout 30000ms exceeded` cannot tell a bot check from a maintenance page from
a changed form, and the bundle's stdout, where a debug screenshot would go,
reaches nobody. Each probe of the page is bounded at three seconds, so a page
whose scripts spin cannot hold the sign-in open. The account's email and
password are scrubbed from the description: when the email step succeeded and
the password step did not, a two-step page can render the typed email as text.

## A session that expires

The login above runs once, and the process holds the signed-in page for as long
as it lives. Fetch's session does not last that long. Once it lapses, every
portal URL answers with `/login?redirect=…`. Nothing errors and the mount is not
degraded, but a scrape that does not check reads the login form as an account
with no claims. On 2026-12-13 that is how `get_claims` answered `No claims
found`, `get_claim_details` could not find a claim the account has, and
`prepare_claim_to_submit` could not find the "Submit a claim" button.

So every tool loads its page through `openAuthenticated()`. It waits for the
page's own content or the login form, whichever renders first. If it lands on
the login form (a `/login` URL, or a password field on screen), it signs in
again on the same context and loads the page once more. If Fetch still answers
with its login form after a fresh sign-in, the call fails with an error that
says so. It never returns an empty result in that case.

Concurrent calls that find the session gone share one re-sign-in. Its outcome
reaches the host through the same callbacks as the boot login, so a re-sign-in
that fails marks the mount `degraded` and one that works clears the mark.

Two gaps remain. `submit_claim` does not re-sign-in. It acts on the modal
`prepare_claim_to_submit` left open, and a sign-in would close that modal, so a
session that lapses between the two fails the submit and the claim has to be
prepared again. And the check looks for the login form, not for a signed-in
page: an interstitial that is neither a `/login` URL nor a visible password
field (a new verification step, say) would still be read as the page itself.

## Attachments

Fetch's upload field reads a file, and a caller behind strad is on another
machine: a path from its disk names nothing here, and fails with `ENOENT`.
`prepare_claim_to_submit` takes each attachment in exactly one of these forms:

| Form                                                              | Limit                                | Use it when                                                    |
| ----------------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------- |
| `invoice_file_url` / `medical_records_url`                        | 15 MB, 30 s end to end, https only   | the file can be uploaded somewhere first (a signed link works) |
| `invoice_file_base64` + `invoice_file_name`, and the records pair | 2.5 MB decoded                       | the file is small and on the caller's machine                  |
| `invoice_file_path` / `medical_records_path`                      | refused unless opted in (see below)  | the server runs locally, and the path is on its disk           |

The inline cap comes from core's 4 MB request-body limit, after base64's 4/3
and the JSON envelope. A URL is fetched from the bundle container, which sits
on App Platform's private network, so the fetch is guarded. Every hop must be
https. No host may be or resolve to a private, loopback, link-local (cloud
metadata), CGNAT, multicast or reserved address, and the resolved address is
checked at connect time, so a name that resolves inward is refused rather than
raced. At most three redirects are followed, each re-checked, and the whole
download has one deadline. There is no host allowlist: the address rules are
what keep the fetch off the private network. An error names the host only,
never the path or query, because share links carry their secret in either.

Inline and URL files never touch disk. Each reaches the upload field as an
in-memory payload (name, MIME type, bytes), so nothing can be deleted before
Fetch's page reads it. The summary shows the file name.

The path form is refused unless the process sets `FETCHPET_ALLOW_LOCAL_PATHS=true`.
Inside the bundle, a path would let a caller entitled only to `fetchpet` upload
any file the container can read to Fetch, `/proc/self/environ` included, and
that file carries other mounts' credentials. A local run that wants paths sets
the variable.

The URL guard's address tables are a third copy, after strad-fetch's and
image-tools'. They are not a vendored seam, so a change to one belongs in all
three.

## Browser lifecycle (proven on App Platform gVisor)

`chromium.launch()` costs ~1s every time with no cold-start to warm away, so the
browser is launched **once** at startup (background login) and kept alive;
`shared/` holds a single logged-in Fetch Pet page and reuses it. Per HTTP request
we mint a cheap, stateless MCP `Server` + transport that share that one browser.
Chromium runs `--no-sandbox --disable-dev-shm-usage` (set by `shared/`), peaks
~545MB RSS (→ size the bundle at 1GB), and is CPU-bound (1 vCPU serialises
rendering).

## Environment

| Var                    | Required | Notes                                                       |
| ---------------------- | -------- | ----------------------------------------------------------- |
| `FETCHPET_USERNAME`    | yes      | Fetch Pet account email. `FETCHPET_EMAIL` is accepted alias |
| `FETCHPET_PASSWORD`    | yes      | Fetch Pet account password                                  |
| `PORT`                 | no       | default `8080` (App Platform `internal_ports`)              |
| `HEADLESS`             | no       | forced to `true` in-container                               |
| `TIMEOUT`              | no       | Playwright operation timeout ms (shared default `30000`)    |
| `FETCHPET_DOWNLOAD_DIR`| no       | download dir (default `/tmp/fetchpet-downloads`)            |
| `FETCHPET_ALLOW_LOCAL_PATHS` | no | `true` lets `*_path` attachments read this process's disk. Unset in the bundle |

`FETCHPET_USERNAME` / `FETCHPET_PASSWORD` are **credentials**; the rest are
optional capability/config. strad injects the credentials as SECRET env vars
scoped to this bundle only (see `src/deploy/appspec.ts`). No credential is baked
into the image.

## Build & run locally

```bash
cd servers/fetchpet
docker build -t strad-fetchpet:local .
docker run --rm -p 18082:8080 \
  -e FETCHPET_USERNAME=you@example.com \
  -e FETCHPET_PASSWORD=... \
  strad-fetchpet:local
# GET  http://localhost:18082/healthz
# POST http://localhost:18082/mcp   (streamable-HTTP MCP)
```

The image is published by `.github/workflows/release-fetchpet-image.yml`.
