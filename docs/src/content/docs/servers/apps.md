---
title: Apps in the console
description: The strad console as an MCP Apps host. How a server ships a page over MCP, how the console renders it behind its sign-in, and what the page can and cannot do.
---

A server can ship its own page over MCP, and the console renders it at
`/apps/<slug>`, behind the same Google sign-in as the rest of the console. The
page is the **server's** code, not strad's. That is how a private server gets a
UI without its source living in this repo.

This follows the MCP Apps extension,
[SEP-1865](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx).
`/mcp` already relays `tools/list`, `resources/read` and `tools/call`, so any MCP
Apps client pointed at `/mcp?servers=<slug>` can render the same page. The
console is one more such client.

## What a server ships

- A **resource** with a `ui://` URI and mimeType `text/html;profile=mcp-app`:
  one self-contained HTML document.
- A **tool** whose `_meta.ui.resourceUri` names it. That is the tool the host
  calls to open the app, and whose result the page receives.
- Optionally `_meta.ui.csp.resourceDomains` on the resource: the `https://`
  origins its images, fonts and media load from.

## What the console does

`GET /apps/<slug>` checks the signed-in human's entitlement to the slug, the
same check the playground makes. It finds the tool that carries
`_meta.ui.resourceUri` (the deprecated flat `ui/resourceUri` is also read) and
renders a thin bar plus a sandboxed iframe. A server whose app resource no tool
names is still rendered, just without an initiating tool call.

The iframe loads `GET /apps/<slug>/frame`, which does a `resources/read` and
serves the HTML with a `Content-Security-Policy` of its own:

- `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox`, without
  `allow-same-origin`. The document gets an **opaque origin**, whether it is
  framed or opened directly. It cannot read the console's cookies or storage, or
  call a console route as the signed-in human.
- `connect-src 'none'`: no `fetch`, no XHR, no WebSocket.
- Images, fonts and media only from `data:`, `blob:` and the declared
  `resourceDomains`. Each entry must be a bare `https://` origin, so one
  carrying a `;` or a path is dropped rather than spliced into the header.

Once the page sends `ui/notifications/initialized`, the host calls the
declaring tool and sends the page `ui/notifications/tool-input` and
`ui/notifications/tool-result`, as the spec's lifecycle does. That opening call
is host-initiated, so it is not bound by the tool's `visibility`. Two guards keep
it from being a way to run a tool by link:

- It happens only for a declaring tool annotated `readOnlyHint: true`. A tool
  that writes waits for the page to ask.
- A GET of `/apps/<slug>` that another site started (`Sec-Fetch-Site` other
  than `same-origin` or `none`) gets a page that says so and runs nothing. The
  console's session cookie is `SameSite=Lax`, so it rides on a cross-site
  top-level GET, and this is the check that makes that harmless. That page's
  Open button is a same-origin link, so one click opens the app.

The bridge also belongs to the FIRST document the frame loads. Every document
the frame could hold has the same opaque origin, so the window is the only
identity. Three layers keep a second document out:

- The host page's own CSP is `frame-ancestors 'none'; frame-src
  <origin>/apps/<slug>/frame`. Nothing may frame the host, and the frame may load
  exactly that one path, so a link, a `location =` or a meta refresh to anywhere
  else is refused before any of its script runs. The policy names
  `gateway.publicUrl` when it is set, and the request's `Host` beside it, so an
  edge proxy that rewrites `Host` to the platform's ingress name does not break
  the frame, and neither does opening the console on another hostname.
- The served page gets `<base target="_blank">`, which sends plain links out as
  new tabs.
- If the frame loads a second document anyway (its own frame route again), the
  host removes the frame and the bridge with it.

## The launcher, and installing an app

`GET /apps` lists every app the signed-in human may open: each enabled slug
they are entitled to with a tool, allowed by the slug's `tools:` policy, whose
`_meta.ui.resourceUri` names a `ui://` page — or, failing that, a listed
resource of the MCP App mimeType, the same two tests the host page finds an app
by. It is a destination on the
console's nav bar, behind the same gate. Finding the apps means listing every
entitled slug's tools, so it reads the registry's long-lived upstream
connections in parallel, five seconds each, and keeps each answer for five
minutes. A tool list does not depend on who asks; the entitlement filter runs
per request. A slug that did not answer is named under "Did not answer" and
asked again on the next load, rather than silently missing.

**Each app installs as its own app.** The host page at `/apps/<slug>` links its
own manifest, `/apps/<slug>/manifest.webmanifest`, and carries
`apple-mobile-web-app-title` set to the server's `title:` (or its slug). The
manifest's `id` is `/apps/<slug>`, not the console's `/ui`, so a browser keeps
it as a separate install with its own icon. `start_url` is `/apps/<slug>`, so
the icon opens straight into the app. `scope` is `/`, the same as the console's,
because the sign-in round trip (`/console/login` → Google →
`/console/oauth/callback`) and the bar's link to `/connectors` have to stay in
the installed window. The name comes from the host page: an install started
from the sign-in page in front of an app is named after the slug, because that
page is served to a caller with no session and reads no config. To install one
on an iPhone: open `/apps/<slug>` in
Safari, tap Share, then **Add to Home Screen**. The
[installed console page](/operate/console-pwa/#installing-an-app-on-its-own)
has the rest.

**The manifest is in front of the gate, and looks nothing up.** A browser
fetches `<link rel="manifest">` without cookies unless told otherwise, and
whether iOS sends them is not documented, so a gated manifest risks an app that
installs with no name or start URL. So it answers every slug-shaped path the
same way, built from the path and a `?name=` the gated host page writes on the
link. A slug that does not exist gets a manifest named after itself. An
anonymous caller learns only what it typed: not which slugs exist, not what
they are called, not who may open them.

**Per-app icon: the strad mark, for now.** Every app installs with the console's
icon. MCP lets a server declare `icons` (on the server or a tool), and using
them was not done, for three reasons:

- An icon fetch is uncredentialed, like the manifest, so a declared icon would
  need an ungated route that answers per slug. That reveals which slugs ship an
  icon, and what it looks like, to anyone.
- A declared icon is usually an `https://` URL, which core would have to fetch:
  a new outbound path, needing the SSRF guard `strad-fetch` has.
- An SVG icon has to be rasterised to a PNG for `apple-touch-icon`, which means
  an image library in core.

The name is what tells two installed apps apart on a home screen.

## What the page can do

The host answers JSON-RPC over `postMessage` from its own frame and no other
window:

| Method | Answer |
| --- | --- |
| `ui/initialize` | host info, and `hostContext` with the theme |
| `ping` | `{}` |
| `ui/open-link` | opens an `http(s)` URL in a new tab, without an opener |
| `tools/call` | runs one of **this server's** tools |

Notifications the host acts on: `ui/notifications/initialized`,
`notifications/tools/list_changed` (see the next section), and the `x-strad/`
ones below.

A `tools/call` is POSTed to `/apps/<slug>/tools/call`. It is the playground's
call route under another surface name, so it gets the same locks: the human's
own entitlement, the slug's `tools:` policy on the action, no console-login-token
sessions, and a JSON-only body a cross-site form cannot send. Every name is
re-namespaced onto this slug, so a page cannot reach another server. A tool whose
`_meta.ui.visibility` leaves out `"app"` is refused, as the spec requires.

So an app gives a human nothing the playground does not already give them over
the same server. It is a better face on the same authority.

## The app's own tools (WebMCP)

The spec lets an app register tools of its own, which the HOST calls: the app
declares `appCapabilities.tools` in `ui/initialize`, the host sends it
`tools/list` and `tools/call`, and the app announces a change with
`notifications/tools/list_changed`. The console turns those into
[WebMCP](https://webmachinelearning.github.io/webmcp/) tools on the host page,
so a browser agent that reads `document.modelContext` in the top frame, like the
Zimmer extension's interactive mode, can drive the app. An agent never sees the
frame itself: it has an opaque origin, and an agent that approves pages by
origin has nothing there to approve.

- **Only when both sides can.** The host looks for `document.modelContext`
  (or `navigator.modelContext`, for older Chrome builds). With neither, or with
  an app whose first `ui/initialize` declares no `tools` capability, the host
  never sends `tools/list` and the page behaves exactly as before.
- **When.** After `ui/notifications/initialized`, and not before, the host lists
  the app's tools (following `nextCursor`) and registers each one with
  `registerTool` under the app's own name, carrying its title, description,
  `inputSchema` and `readOnlyHint`, with `destructiveHint` as WebMCP's
  `consequentialHint`. On `notifications/tools/list_changed` it
  lists again and replaces the whole set, so an app can scope its list to the
  view it is showing. A burst of changes costs one more listing, at least 250 ms
  later, and only the newest list is registered. A listing that fails or times
  out (10 seconds) keeps the tools already registered. Everything is
  unregistered when the bridge closes.
- **A call.** A tool's `execute` sends `tools/call` into the frame and waits up
  to 30 seconds. The agent gets `structuredContent` when there is one, else the
  text when every content block is text, else `{content}`. An `isError` result
  comes back as `{isError: true, content}` rather than a thrown error, because
  WebMCP turns a thrown error into a bare "tool rejected" and the agent would
  never see why. An agent that aborts a call has it cancelled in the app with
  `notifications/cancelled`. Input that is not a JSON object is refused before
  the app sees it. These are the only requests the host sends the frame, under
  ids of its own, and a reply to any other id is dropped.
- **Untrusted.** A name has to be a WebMCP name (`[A-Za-z0-9_.-]`, at most 128
  characters). A missing description falls back to the title, then the name. A
  schema has to be a JSON object under 16,000 characters and is forced to
  `type: "object"`. The host reads at most 100 entries of one reply and five
  pages, keeps at most 50 tools, and refuses a result over 1 MB. Every tool is
  marked `untrustedContentHint`, because its description and result are the
  app's words. A tool the browser refuses to register is logged to the console
  and dropped.
- **Not the server's tools.** A call runs the app's JavaScript in the browser
  and reaches no server. If the app then calls a server tool, that call goes
  through `/apps/<slug>/tools/call` with every lock above. The frame carries
  `allow="tools 'none'"`, so an app that also registers on its own
  `document.modelContext` is refused there, and the agent sees each tool once.

Chrome ships WebMCP behind a flag, and this has not yet driven an app through
the Zimmer extension. [Limitation 187](/limitations/) has the details.

## Console extensions

They are prefixed `x-strad/` because the spec does not define them. An app that
ignores them still works, and other hosts never send them.

- **Keys.** Key presses go to whichever document has focus, and a click on the
  console bar would take it from the app. So the host focuses the frame on load
  and forwards `←` `→` `↑` `↓` and `Esc`, pressed anywhere on the host page and
  outside a text field, as a notification
  `x-strad/key {key: "ArrowLeft" | …}`. An app should route it through its own
  `keydown` handler.
- **Location.** The frame has an opaque origin and cannot see the address bar.
  The host appends its own query and `#hash` to the frame's `src`, so the app
  reads where a link or a refresh meant to land from its own `location.search`
  and `location.hash`: `/apps/<slug>?view=week#item-3` frames the app with
  `view=week` in its query and `#item-3` as its hash. Two params are the
  host's and are never forwarded: `uri`, the host's own choice of `ui://` page,
  and `token`, the console's sign-in token. The frame's query also carries the
  host's `uri` ahead of the app's params, and the params are re-encoded on the
  way, so read them with `URLSearchParams` rather than as raw text. Treat both
  as untrusted input: anyone can write a link, and all that stands between it
  and your app is the Open click a link from another site gets. An app that
  sends `x-strad/search {search}` or `x-strad/hash {hash}` has it mirrored onto
  the address bar with `history.replaceState` (or `pushState`, for a hash that
  asks for an entry — see History), so a filter or a selection is a link
  someone can share. A mirrored search replaces every param except `uri`,
  which the host keeps, and it never writes a `token`. The Open prompt carries
  the hash over too.
- **History.** Back and Forward belong to the host page. The frame cannot keep
  its own: in Chromium, traversing an entry the frame pushed, or the host
  setting the frame's `#hash`, reloads an opaque-origin frame, and the host
  closes an app whose frame loads twice. So an app that wants Back sends
  `x-strad/hash {hash, push: true}` for a route change that should be a step —
  opening an item, switching views — and the host pushes an entry instead of
  replacing one. It pushes only while the page has transient user activation
  (a click in the frame counts), so an app cannot fill the tab's history on
  its own and its first report on load is never an entry. A hash the address
  bar already shows is never a second entry either, and without `push` the
  hash replaces the current entry, which suits paging from one item to the
  next. On Back or Forward the host sends the restored hash down as a
  notification, `x-strad/hash {hash}`, in the address bar's encoding. The app
  should go there without reloading, keep its own `location.hash` in step, and
  report the route as usual: that report matches the address bar and adds
  nothing, and a late report of a hash Back has already moved past is
  dropped. Only the hash has history. The query always replaces, and after
  Back the address bar keeps the app's latest query rather than the older
  entry's.

## On a phone

[strad's iOS app](/operate/ios-app/) is a second host for the same pages. It reads
a server's app over `/mcp` with its own OAuth token and renders it in a web view
with no cookies and no origin, under the rules above: the frame's policy, one
document, `tools/call` for the slug's own app-visible tools, and the declaring
tool called on load only when it is read-only. It does not ask an app for its
own tools, because a phone has no WebMCP to register them on. It answers `ui/initialize`, `ping`,
`ui/open-link` and `tools/call`. The console extensions below are browser
conveniences for the address bar and keyboard, and the phone does not offer them;
a page that uses them still runs, without them.

The two hosts name an app differently. The console uses the server's `title:`
from config, or its slug. The phone has no config, so it uses the `title` the
server lists its `ui://` resource with, or the slug — never the title of the tool
that opens it, which names an action (diet-tracker's `get_day` is "Get a day").

## What it does not do

- **No model.** The console is a deterministic client: it calls the declaring
  tool on load and whatever the page asks for after that. `ui/message`,
  `ui/update-model-context` and the other methods that exist for an LLM host
  answer "not supported".
- **No separate-origin sandbox proxy.** The spec describes a sandbox proxy
  iframe on a different origin for web hosts. The console gets its isolation
  from the CSP `sandbox` directive instead: an opaque origin with no network.
  [Known limitations](/limitations/) carries the difference.
