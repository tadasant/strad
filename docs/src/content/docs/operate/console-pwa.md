---
title: The console as an installed app
description: The strad console is a Progressive Web App — installable from the browser, with a service worker that caches its brand shell and, deliberately, nothing else.
sidebar:
  order: 5
---

The strad console is installable. Open `/connectors` in a browser that offers it, install,
and you get a home-screen or dock icon that opens the console in its own window
with no address bar.

Nothing about how the console is built changed to make that true. The pages are
still whole server-rendered documents with the theme inlined — no build step, no
client framework, no bundle. A Progressive Web App needs three things on top of
that — a manifest, icons, a service worker — plus, in strad's case, one page of
its own. All of it is static text Express hands out:

| Path                               | What it is                                               |
| ---------------------------------- | -------------------------------------------------------- |
| `/manifest.webmanifest`            | The app manifest: name, icons, colours, start URL, `id`. |
| `/sw.js`                           | The service worker. Scope `/`.                           |
| `/pwa/icon.svg`, `/pwa/icon-*.png` | The mark, at the sizes an installer asks for.            |
| `/pwa/offline`                     | One static page, shown when the gateway is gone.         |

They are built by `src/ui/pwa.ts` and the icons are inlined in
`src/ui/pwa-icons.ts` as base64 PNG. That is not squeamishness about binaries: the
runtime is `dist/` and nothing else — the Dockerfile compiles `src/` and copies
the output — so an asset that is not a TypeScript module never reaches the
container.

## What is installable, and what is not

**The console is.** `start_url` is `/connectors` and `scope` is `/`, so the
server roster, every per-server view and the splash at `/` are all inside the
installed window. Clicking the brand mark stays in the app instead of throwing you
back into a browser tab.

**`id` is pinned to `/ui`, and it is not a path anything fetches.** It is the
string a browser keys the installed app on, so pinning it is what lets `start_url`
move without an already-installed console re-installing itself as a second app
beside the first. Leaving it to default would make it track `start_url`, which is
the one thing it must not do. `test/pwa.test.ts` asserts both values together.

**Each MCP App is, on its own.** `/apps/<slug>` links its own manifest, so it
installs as a separate app — `id: /apps/<slug>`, named after the server, opening
straight into the app. See below.

**These docs are not.** This site is a separate Astro build on a different origin,
deployed to Cloudflare Pages. A service worker cannot cross an origin, and there
is no manifest here. Making the docs installable would be a change in `docs/`,
not in the gateway.

**`/mcp` is not, and could not be.** It is a JSON-RPC endpoint for agents. There
is nothing to install.

## Installing an app on its own

Every [MCP App](/servers/apps/) the console renders can go on a home screen as
its own icon, separate from the console. `/apps` lists the ones you may open.

On an iPhone:

1. Open `https://<your-gateway>/apps/<slug>` in **Safari** and sign in.
2. Tap **Share**, then **Add to Home Screen**. The name is pre-filled with the
   server's `title:` (or its slug); keep it or change it.
3. Tap the new icon. It opens in its own window, with no address bar, straight
   into the app.

On Chrome or Edge, open the same page and use **Install app** from the address
bar or the menu.

| Path                                | What it is                                                               |
| ----------------------------------- | ------------------------------------------------------------------------ |
| `/apps/<slug>/manifest.webmanifest` | That app's manifest. `id` and `start_url` are `/apps/<slug>`; scope `/`. |

The manifest is served in front of the gate and builds its answer from the path
and a `?name=` the gated page wrote, without looking anything up. Why, and what
that does and does not reveal, is on [the apps page](/servers/apps/#the-launcher-and-installing-an-app).
The icon is the strad mark for every app, for the reasons given there too.

An installed app uses the same service worker as the console, and the worker
caches none of it. An app page is a navigation, so it goes to the network every
time, and the per-app manifest is not in the shell list.

## What the service worker caches

This is the part worth reading carefully, because the console is a bad candidate
for a naive service worker. It serves per-user authenticated HTML behind the SSO
gate, and `POST /ui/:server/reveal` returns plaintext secret material. A
cache-first worker over `/ui/*` would write both to disk, outlive sign-out, and
hand them to whoever opens the browser next on a shared machine.

So the worker does not cache by _strategy_. It caches by **list**:

```js
const SHELL = [
  "/pwa/offline",
  "/pwa/icon.svg",
  "/pwa/icon-192.png",
  "/pwa/icon-512.png",
  "/pwa/icon-maskable-512.png",
  "/manifest.webmanifest",
];
```

Every entry is static, identical for every visitor, and served **in front of** the
SSO gate — which is also why serving them ungated is safe. None of them carries a
slug, an identity, a bucket, a config value or a hostname.

The worker has exactly one cache write, `cache.addAll(SHELL)` during install, and
exactly one cache read, a `match()` for a request whose pathname is in that list.
A response from `/connectors`, `/ui/:server`, `/console` or a reveal cannot reach either,
because there is no code path that would put one there.

Every other request is declined outright:

| Request                                              | What the worker does                |
| ---------------------------------------------------- | ----------------------------------- |
| Any `POST` — create, rotate, note, reveal, delete    | Nothing. No `respondWith()` at all. |
| Any cross-origin GET (the fonts)                     | Nothing.                            |
| A subresource GET — `/api/secrets/readiness`, `/mcp` | Nothing.                            |
| A shell path                                         | Served from the cache.              |
| A page navigation                                    | Network, always. Never stored.      |

"Nothing" is literal: with no `respondWith()`, the browser's own network path
handles the request, unobserved and unstored.

## Offline

The one navigation the worker answers from the cache is the one where the network
threw. Open the installed app with the gateway unreachable and you get
`/pwa/offline` — a static page that says the connection is gone and offers a
retry.

It says nothing else, and that is deliberate. A precached document is written once
and shown to whoever opens the app next, so a version that varied by request, by
signed-in identity or by config would freeze one visitor's answer on disk. It
names no server, no bucket and no person, and it does not claim the session is
still good.

There is no offline console. The console is a live view of a running gateway — the
roster, the secret states, the parameter forms are all read from it on request —
so there is nothing meaningful to serve from a cache, and the things that _would_
be worth caching are exactly the things that must not be.

## Updating it

The cache is named `strad-shell-v2`, in `SHELL_CACHE`. The worker's `activate`
deletes every cache whose name is not the current one, so **renaming the cache is
also the eviction**. Bump it whenever a cached byte changes without the worker
script changing — an edit to the offline page's copy is the case that matters.

Three of the routes are served `Cache-Control: no-cache`: `/sw.js`, so a deploy
that changes the worker takes effect on the next visit; and `/manifest.webmanifest`
and `/pwa/offline`, because `cache.addAll()` is an ordinary fetch and would
otherwise be answered from the HTTP cache — a freshness window there is a window
in which a re-installing worker precaches the _old_ bytes. The icons keep an hour;
their bytes do not change without `pwa-icons.ts` changing.

`?v=2` is not an escape hatch. The worker looks up `url.pathname`, which drops the
search, so a query-stringed shell URL is answered from the same cached entry as
the bare path. Renaming the cache is the remedy.

## Signing in, and signing out

Sign-out is unchanged: `GET /console/logout` drops every console cookie. The
service worker is left registered, which is harmless — it holds no authenticated
response, so there is nothing for a purge to remove. The next visit to `/connectors` hits
the network, finds no session, and gets the sign-in wall like any other browser.

The registration script runs on the sign-in wall too, so an install can be started
before signing in. It lands on `/connectors`, which is gated, and the gate does its job.

Signing in is the one flow the install genuinely changes, and it is worth knowing
about before you install.

:::caution[Signing in from an installed app]
Google sign-in is live in production. Open an installed app on an expired
session and the gate does **not** redirect you to Google. It answers with a
"Sign in to continue" page, inside the app window, whose button goes to
`/console/login`, which redirects on to `accounts.google.com`. The trip starts
from your tap inside the app window rather than from a server redirect, which is
meant to keep it — and the cookie it ends with — in that window, and you come
back through `/console/oauth/callback` to the page you opened. Whether iOS
honours that is not yet known.

The gate shows that page instead of the automatic `302` for a top-level
navigation that:

- opens an app or the launcher (`/apps`, `/apps/<slug>`), or
- comes from a browser that has run a console page as an installed app. The
  registration script sets a `strad_standalone` cookie when
  `display-mode: standalone` (or iOS's `navigator.standalone`) is true. It is
  a marker, not a credential.

Everything else keeps the redirect: an ordinary tab, a fetch, a frame, a POST.
On a browser whose installed window shares the tab's cookie jar (Chrome
desktop), the marker reaches the tabs too, and they get one extra tap.

This has **not** been exercised on a real iPhone. See
[Known limitations](/limitations/#42-the-installed-consoles-sign-in-leaves-the-app-window).
:::

One smaller consequence of the same scope: an offline navigation to
`/console/oauth/callback` renders the offline page rather than a browser error.
That consumes the trip without spending the authorization code, so the code is
still good — sign in again once the network is back.

## Theme

`theme_color` and `background_color` are both `#0f1116` — the `--bg` custom
property from the console's inlined stylesheet. `layout()` pins
`data-theme="dark"`, so there is one answer rather than two, and the installed
window's chrome matches the page it frames instead of flashing white before the
first paint.
