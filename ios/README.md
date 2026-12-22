# strad for iOS

The iPhone app for strad: a home screen of tiles, one tap to an app a strad server
ships or to the console. User-facing prose is
[docs: The iOS app](https://docs.strad.tadasant.com/operate/ios-app/) (the page in
`docs/src/content/docs/operate/ios-app.md`). This file is the engineering design
doc. Read it before changing anything here.

It is set up **the same way as the Zimmer iOS app** (`tadasant/zimmer`, `ios/`),
which is itself set up the way Motet's is, so one set of habits covers all three.
Where this file says "as Zimmer does", the Zimmer file of the same name is the
precedent.

## Layout

```
ios/
  Package.swift              SwiftPM: StradKit + StradPlatform libraries + StradKitTests
  Sources/StradKit/          Foundation-only logic. Builds and tests on Linux
    Auth/                    OAuth against strad's /mcp authorization server (DCR, PKCE,
                             a pure-Swift SHA-256), the token lifecycle
    Apps/                    The MCP Apps host rules the console enforces, and the bridge
    ClientCertificate/       Zimmer's client certificate: DER, the PKCS#10 request, the
                             X.509 read, where it is presented
    Configuration/           ServerURL, BuildEnvironment
    Home/                    Tile, HomeScreen, StradLink
    MCP/                     JSONValue, the Streamable HTTP MCP client
    Networking/              HTTPTransport, StradError
    Support/                 FixtureStrad (the UI tests' in-memory strad)
  Sources/StradPlatform/     Apple-only adapters (the Keychain, the Secure Enclave), behind #if canImport
  Tests/StradKitTests/       XCTest, run on Linux and macOS
  App/Strad.xcodeproj/       hand-written project: 2 targets, 3 configurations, 3 shared schemes
  App/Strad/                 SwiftUI app, Info.plist, privacy manifest, assets
  App/StradUITests/          XCUITest against the fixture
  bin/                       build-app, ci-swift, install-swift-toolchain, testflight, ui-test
  tools/                     app_store_connect.py (stdlib Python) and its tests, from Zimmer
```

- **Logic lives in `StradKit`, which imports only Foundation**, so every rule that
  could be wrong is tested on Linux with no Mac and no Apple account: the sign-in
  callback checks, refresh-once under concurrency, reading an SSE answer, which tool
  an app may call, the policy a page is loaded under, what a reorder does to the
  home screen. `App/` holds screens and wiring.
- **Swift 6 language mode**, strict concurrency as the static gate. No SwiftLint,
  no swift-format, as in Zimmer. Stateful services are actors (`AuthSession`,
  `MCPHTTPClient`, `AppBridge`); screen state is one `@MainActor AppModel`.
- **No dependencies.** No CocoaPods, no remote SwiftPM package, no fastlane, no
  xcodegen. The project uses Xcode 16's folder-synchronised groups, so adding a
  Swift file under `App/Strad/` needs no project edit. Its header has the
  two-minute recovery if Xcode ever refuses it.

## The home screen

A tile is data (`Tile`): a title, an optional SF Symbol, and one of three kinds.

| Kind             | Opens                                                                    |
| ---------------- | ------------------------------------------------------------------------ |
| `app(slug:)`     | the MCP App that slug's server ships, hosted natively (below)            |
| `console(path:)` | that console page on the configured gateway, in `SFSafariViewController` |
| `link(url:)`     | any https page, the same way                                             |

`HomeScreen` is the ordered list and every edit to it: add (an app is on the screen
once), remove, rename, reorder (SwiftUI's `onMove` contract). It is stored as one
JSON value in UserDefaults (`UserDefaultsHomeStore`, key `strad.home`), versioned,
with a `type` key per tile. One unreadable tile is skipped rather than losing the
rest, and an unreadable or newer store falls back to the seed without overwriting
the stored bytes until the person edits something.

**A fresh install shows the console** (`/connectors`, the console PWA's
`start_url`) **and one app tile per slug in `STRAD_DEFAULT_APPS`**, a build
setting `testflight.yml` passes from the `testflight` environment's
`STRAD_IOS_DEFAULT_APPS` variable. After that the phone owns the list: the editor
adds an app from a picker or by slug, adds a console page or a web page, removes,
renames, reorders. Nothing about adding an app needs a build.

**The picker** asks strad once: `tools/list` on bare `/mcp`, which strad answers
for every slug the grant reaches, and keeps each slug with a tool whose
`_meta.ui.resourceUri` names a `ui://` page (`DiscoveredApp.from(tools:resources:)`).

**An app's name** is the `title` its `ui://` resource is listed with in
`resources/list` — diet-tracker's is "Diet Tracker". Never the declaring tool's
title: that names the action the app opens with (`get_day` is "Get a day"), and a
tile titled with it reads as nonsense. A resource with no `title` leaves the app
named by its slug. A tile still named after its slug, or after the declaring
tool (what the picker named it before it read the resource), takes the app's
name when it opens, on the home screen too (`HomeScreen.adoptAppTitle`); any other
name stays. The picker reads `resources/list` only for the slugs that ship an app.

**Links.** `strad://app/<slug>`, `strad://console[/<path>]` and `strad://tile/<id>`
(`StradLink`). The first four tiles are published as home-screen quick actions,
and an "Open strad app" App Intent takes a slug, so Shortcuts and Siri can open an
app. All three go through the one parse.

## Signing in

The app is a **public OAuth client of strad's own authorization server**, the one
in front of `/mcp` (`src/auth/mcp-oauth/`). It is Zimmer's model on strad's server:

1. **Register** (`POST /oauth/register`, RFC 7591) with one redirect URI,
   `com.tadasant.strad:/oauth/callback`. strad answers with a `client_id` that is
   a sealed record of the registration. There is no client table and no operator
   step. The app registers afresh on every sign-in: a registration costs nothing,
   and rotating `STRAD_OAUTH_KEY` voids them all. A strad with registration off
   answers `404 registration_disabled`; the app then uses the fixed public client
   id `strad-ios` (`OAuthClient.preRegisteredClientID`), which that strad lists in
   `auth.mcpOAuth.clients` with `redirectUris: ["com.tadasant.strad:/oauth/callback"]`.
2. **Authorize** in `ASWebAuthenticationSession`, PKCE S256, `resource=<origin>/mcp`,
   `scope=mcp`. The sheet is a real browser, so Google signs the person in there
   (it refuses inside an embedded web view, `disallowed_useragent`). strad enforces
   the Workspace domain and shows its consent screen, which lists every slug the
   grant would reach as a checkbox and warns that the code goes to an app on the
   device.
3. **The callback** is checked for the scheme, `state`, and `iss` (RFC 9207, which
   strad always sends) before the code is traded, with the verifier, at
   `/oauth/token`.

Tokens: `AuthSession` keeps them in the Keychain (`KeychainTokenStore`,
`AfterFirstUnlockThisDeviceOnly`, service `com.tadasant.strad`), refreshes 60
seconds before expiry, makes one refresh however many requests find the token
stale, and signs out locally on `invalid_grant` or `invalid_client`. Signing out
revokes the refresh token at `/oauth/revoke`.

### Why a private-use scheme, and not an https callback

strad's registration admitted only `https` and loopback `http` redirect URIs. A
phone app has two ways past that:

- **An https callback** (iOS 17.4's `ASWebAuthenticationSession.Callback.https`),
  which needs strad to serve `/.well-known/apple-app-site-association` naming the
  app's team-prefixed id, the Associated Domains capability on the App ID, and an
  entitlement signed into every build.
- **A private-use URI scheme** (RFC 8252 §7.1), which needs a relaxation in
  `redirectUriProblem`.

The scheme won, for the reasons Zimmer's app chose it: no capability on the App
ID, no entitlement (so `ios/bin/testflight` signs in none), no AASA route, and no
Apple team id in strad's config. A gateway that is not Tadas's needs nothing new
to serve the app. The relaxation is narrow and is reviewed in
`src/auth/mcp-oauth/clients.ts`: only the reverse-domain form §7.1 requires (a
scheme with a dot, `scheme:/path`, no authority), which excludes `javascript:`,
`data:`, `file:` and every scheme a browser gives a meaning of its own. Open
registration could already register an `https` redirect to a host the registrant
owns, which is a better place to receive a stolen code than an app the victim
would first have to install. What changes is that the code can go to whichever app
on the device claims the scheme, so it is treated like a loopback redirect: PKCE
makes an intercepted code useless without the verifier, and the consent screen says
the code goes to an app on the device. `HACKS.md` #180 records it.

The scheme is **not** in `CFBundleURLTypes`. `ASWebAuthenticationSession` hands
the callback straight to the sheet that asked, and registering the scheme would
let any link on the phone deliver a "callback" into the app.

### Why `scope=mcp`

`mcp` asks for the client's whole ceiling, and the consent screen offers "all
servers its roles reach, including ones added later" (the default) or only the
slugs the person ticks. One `slug:` scope per tile would be narrower, and would
make adding an app a second consent and the picker unable to see past the tiles
already there. What the phone holds is a refresh token for what the person chose, kept in this device's Keychain only, which is the same reach
the console's Google session gives the same person on the same phone.

## Opening an app: a native MCP Apps host

The console hosts a server's `ui://` page in a sandboxed frame and runs its tool
calls as the signed-in person (`src/ui/apps.ts`). The phone does the same job
natively, and applies the same rules in the same order (`AppHost`, `AppBridge`;
each test in `AppHostTests` is named for the console behaviour it mirrors):

1. **Find the app** (`MCPApp.load`): `tools/list` on `/mcp?servers=<slug>`, the
   first tool whose `_meta.ui.resourceUri` names a `ui://` page, `resources/read`.
   A server that lists an app resource no tool points at is rendered without an
   opening call.
2. **Load it** in a `WKWebView` that has no origin of strad's. The page is handed
   over whole with `loadSimulatedRequest`, at `https://<slug>.app.invalid/`, a
   name that can never resolve and that nothing is fetched from. The simulated
   response carries the console's frame policy (`frameCsp`) as a
   `Content-Security-Policy` HEADER (`AppHost.responseHeaders`), `sandbox`
   included, so the page has an opaque origin, as in the console. The same policy
   is repeated as a `<meta>` that is the document's first bytes: a `<meta>` placed
   by matching the page's `<head>` text can be dodged (a `<head>` inside a comment,
   or body content ahead of it), and the first bytes cannot. The data store is
   non-persistent, and the OAuth token never enters the page.
   `<base target="_blank">` is injected, as `withBlankTarget` does.
3. **One document.** Every navigation after the first is refused, except a move to
   a fragment of it (an in-page anchor). A link the person taps, a
   `target="_blank"` and `ui/open-link` (http(s) only) open in a browser view ON
   TOP of the app, one at a time, so coming back finds the app where it was.
4. **The bridge.** An injected script replaces the page's `postMessage`. At the top
   level the page is its own `window.parent`, so what it posts there goes to
   `webkit.messageHandlers.stradHost` instead, main frame only. Replies are
   dispatched as `message` events from the page's own window, so a page that checks
   `event.source === window.parent` accepts them. The JSON goes over as a JS string
   literal, so no byte of it is parsed as code.
5. **What the page may do**: `ui/initialize`, `ping`, `ui/open-link`, and
   `tools/call` for THIS slug's tools whose visibility includes `"app"`. The
   declaring tool is called once the page has initialized, only if it is
   `readOnlyHint`, and is the one call exempt from visibility because the host
   makes it. Anything else is `-32601`.

`MCPHTTPClient` speaks Streamable HTTP to strad's stateless `/mcp`: `initialize`
once per client, then JSON-RPC POSTs whose answers arrive as JSON or SSE. A 401
refreshes once, and a 424 is "this sign-in does not reach the slug".

## The console, and web tiles

The console is a Google-signed-in web UI, not an MCP App, and Google refuses
OAuth in an embedded web view. So it opens in `SFSafariViewController`: Safari
itself, out of process. Google admits it, the app cannot read it, and its cookie
jar is the app's own and persists, so the console's sign-in happens once on the
phone. It is not Safari's jar (it has not been since iOS 11), so that first sign-in
is separate from Safari's. Settings → "Open web pages in Safari" sends the console
and links to Safari instead.

## The Zimmer button

One floating button over every screen that starts a Zimmer Quick Router session
with what the person said and what is on the screen. Logic in
`Sources/StradKit/Zimmer/` (tested on Linux), screens in `App/Strad/Zimmer/`.

- **The window.** `ZimmerOverlay` installs a `PassThroughWindow` at
  `windowLevel .normal + 1` from `SceneDelegate`, so the button is above every
  presentation (sheets, the app's full-screen cover, `SFSafariViewController`).
  The window answers a touch only on its button or on a sheet it presented. The
  button is UIKit because a SwiftUI hosting view claims hit tests for its whole
  frame. The composer (`ZimmerComposer`) is a sheet the overlay presents; its
  window takes key while it is up and hands it back after.
- **Screen context.** A screen calls `.screenContext(ScreenContext(...), probe:)`
  once at its root. `ScreenContextStore` keeps a `ScreenContextStack` (StradKit):
  registered on appear, updated in place, removed on disappear; the most recent
  still there is on top. Preferences cannot do this, because a sheet or a cover is
  a separate presentation. A `ScreenContentProbe` reads what is not in view state
  when the button opens: `AppScreen`'s reads the page's `innerText` in the
  `.defaultClient` content world, so the page cannot see or answer it.
- **Redaction.** `.secret(label)` fields carry no value at all.
  `ScreenContext.sanitized()` runs every other string through `SecretRedactor`
  and caps each field at 2,000 characters and the whole at 6,000. The preview in
  the sheet is built from the same sanitized value as the call.
- **The call.** `QuickRouterCall` builds the `tools/call` arguments: `prompt` is
  the person's words only, and the screen is Zimmer's structured `screen_context`
  (`ScreenContextBlock.json`: `source_app`, `screen_id`, `screen_title`,
  `deep_link`, `contents` as the fields in order, and no `contents` on a screen
  with a `.secret` field). A per-message `idempotency_key` makes a retry
  return the first session. `QuickRouterOutcome` reads the session id and URL from
  Zimmer's answer; the grant cannot call `get_session`, so the sheet links out.
  Zimmer allows 10 calls a minute per grant, and an eleventh is a tool error shown
  as is.
- **Open in Zimmer.** The Zimmer app handles no https links, so the button opens
  `ZimmerAppLink.url(for:)` — `zimmer://open?url=<session URL>`, the whole URL
  encoded to RFC 3986's unreserved set, the Zimmer app's contract — through
  SwiftUI's `openURL`, whose completion says whether iOS opened it. Not
  accepted (no Zimmer app, or one without the scheme), it opens the https
  session URL; a Zimmer app that takes the scheme but not `open` counts as
  accepted. No `canOpenURL`, so no `LSApplicationQueriesSchemes` entry.
  **Copy link** copies the https URL.
- **The send is optimistic.** The composer hands an `AskZimmerDraft` (the
  prompt, the screen, the include toggle, the idempotency key) to
  `AskZimmerOutbox` (StradKit), owned by `ZimmerModel`, and shows "Zimmer is on
  it" at once; the call runs in the outbox's task under a background-task
  assertion, so closing the sheet or leaving the app does not cancel it. A
  failure is queued as a `Failure` that can be claimed once: the sheet that sent
  it claims it if it is still up and not being dismissed
  (`ZimmerModel.composerLeaving`, re-checked when a swipe springs back), and
  otherwise `ZimmerOverlay` does when nothing is presented (on the failure,
  after a sheet closes, on becoming active, or when the button is tapped),
  opening a sheet restored from the draft with the error above it. A sheet up
  on another request shows a banner whose **Show it** claims the failure into
  that sheet. A restored draft sent unchanged keeps its idempotency key; edited,
  it gets a new one.
- **Connecting.** A second `AuthSession` with `OAuthClient.zimmer` and
  `OAuthDiscovery.discover` (RFC 9728, then RFC 8414; every endpoint https, the
  issuer compared exactly, S256 required), its own Keychain item (`zimmer.sign-in`),
  the client `strad-ios` (`ZIMMER_OAUTH_CLIENT_ID`, the client Zimmer builds in;
  the app never registers with Zimmer, which refuses a custom scheme from a
  registered client) and the redirect `com.tadasant.strad:/zimmer/oauth/callback`,
  which strad's sign-in refuses by path and vice versa. The grant is
  quick-router-only. Refresh tokens rotate on every use and the new one is kept.
  `/mcp?tool_groups=sessions`.
- **Where each call goes.** `ZimmerConnection.route` splits Zimmer's address from
  its MCP host (`ZimmerRoute`). Discovery, the sheet, `/oauth/token`,
  `/oauth/revoke`, the stored grant and session links stay on the address; only
  the MCP POST goes to the zone-mTLS host `ClientCertificateProfile.zoneMTLSHosts`
  names for it (`zimmer.tadasant.com` → `zimmer-mcp.tadasant.com`,
  `staging.zimmer.tadasant.com` → `zimmer-staging-mcp.tadasant.com`). The edge
  rewrites `Host` to the address, so the token's resource stays `<address>/mcp`
  and nothing about the token changes. Any other address keeps `/mcp` on itself.
  `ZIMMER_MCP_BASE_URL` (→ `ZimmerMCPBaseURL`, empty in every configuration)
  overrides the MCP host for Zimmer's own addresses only, and only with a host on
  the certificate's list (`ClientCertificateProfile.hosts`); any other value is
  ignored, so a build setting never sends a Zimmer token to a host the source does
  not name. Set to Zimmer's own address, it keeps `/mcp` there.
- **Dictation.** `SpeechDictation`: `SFSpeechRecognizer` with
  `requiresOnDeviceRecognition`, off where no on-device model exists. Its audio
  tap and result handler are built in nonisolated functions, because Swift 6
  traps a main-actor closure called on the audio thread.
- **The fixture** starts connected to `FixtureZimmer`, whose `quick_router`
  answers in Zimmer's format. `-StradFixtureZimmerFail <n>` fails its first n
  sends as an unreachable Zimmer, and `-StradFixtureZimmerHold` holds every answer
  back until the app is active again after the background (the test presses
  Home and activates it), so a test decides whether a send comes back with its sheet up
  or after it was closed; a clock cannot, on a simulator where one UI-test step
  has taken 28 s.
  `ZimmerButtonUITests` drives the button over the home screen, over an open
  app, and from Settings, and a send that fails with its sheet up and after it
  was closed.

`HACKS.md` #182 is what it costs.

### The client certificate

Zimmer's `/mcp` is reached on its own host, where Cloudflare's zone-level mTLS
asks every handshake for a client certificate and a WAF rule refuses (403) any
request without a verified, unrevoked, fingerprint-pinned one from Cloudflare's
managed CA, so a stolen Zimmer token is useless without the phone. The managed CA
signs the phone's CSR through Cloudflare's API and returns a PEM leaf, which is
installed exactly as any CA's would be. Logic in `Sources/StradKit/ClientCertificate/` (tested on
Linux), the Keychain in `Sources/StradPlatform/KeychainClientCertificateStore.swift`,
the screen in `App/Strad/Zimmer/ZimmerClientCertificateSection.swift`. It is the
CA's contract, and every part of it the CA decides is in one place,
`ClientCertificateProfile`.

- **The name** is exactly `CN=strad-ios-<person>-<device>-<yyyymm>` (the month in
  UTC) and no other subject attribute, or the CA's signer refuses the request.
  After `strad-ios-` it is 1 to 48 of `a-z`, `0-9` and `-`; a long device name is
  cut first, then the person. What follows `strad-ios-` is the edge's device
  label (`^[a-z0-9][a-z0-9-]{0,47}$`), shown beside the request, because the
  edge's enrolment is keyed by it and pins the certificate it issues. A renewal
  keeps the installed name's person and device under this month
  (`ClientCertificateProfile.renewalCommonName`): a new label, as the edge
  requires.
- **The key** is P-256, made by the Secure Enclave, with `privateKeyUsage` access
  control at `AfterFirstUnlockThisDeviceOnly`: no prompt per request, never in a
  backup, never on another phone. Every request makes a NEW key (a renewal too),
  tagged `keyTagPrefix.<id>`, so the installed certificate keeps serving until its
  replacement is installed. A request for the same name while one is pending
  reuses that key, so sharing it twice is harmless.
- **The request** (`CertificateSigningRequest`) is PKCS#10 built here, in DER,
  around the key's public point; the Secure Enclave signs the
  `CertificationRequestInfo` (`ecdsaSignatureMessageX962SHA256`, ecdsa-with-SHA256).
  A test checks it is byte-for-byte what OpenSSL makes for the same key and name,
  and another runs the whole enrolment through a real OpenSSL CA where `openssl` is
  installed. It leaves the phone by the share sheet or the clipboard.
- **The certificate** comes back as PEM, pasted or opened from Files (`.pem`,
  `.crt`; DER is read too). `X509Certificate` reads its CN, issuer, validity and
  key, and `ClientCertificateEnrollment.check` refuses it unless it is P-256, for
  the pending request's key, naming the request's CN, and in date. It is added in
  the app's default access group, which is the key's too (the app signs no
  `keychain-access-groups`), and the Keychain pairs the two into a `SecIdentity`,
  found again by the certificate's exact bytes. Then the previous key and
  certificate are deleted. `ClientCertificateRecord`, one generic-password item,
  remembers the key ids, the pending name and the installed certificate.
- **Presentation.** `URLSessionTransport(clientCertificate:)` answers a task's
  `NSURLAuthenticationMethodClientCertificate` challenge through
  `ClientCertificatePresenter`: `.useCredential` with
  `URLCredential(identity:certificates: nil, persistence: .forSession)` when the
  challenge is https on port 443 from one of `ClientCertificateProfile.hosts`
  (Zimmer's two zone-mTLS MCP hosts, and its production and staging hosts and
  their Access edge hosts from the Access-mTLS design, switched off at the edge),
  and
  `.performDefaultHandling` (no certificate) for anything else; the identity is
  not even read then. Never Zimmer's native-app hosts, never strad, never the
  address typed into Settings. That list is the one place this directory writes a
  hostname, on purpose: where a certificate goes must not follow a setting.
  `ZimmerModel` keeps TWO URLSessions for Zimmer. The MCP call has one of its own,
  which presents the certificate; discovery, `/oauth/token` and `/oauth/revoke`
  go on the other, which presents none. Zimmer's address and its MCP host are
  both `*.tadasant.com` on Cloudflare, so one session could coalesce `/mcp` onto
  the HTTP/2 connection opened to Zimmer's address without a certificate, and
  every call would be the WAF's 403; sessions never share connections.
  `ASWebAuthenticationSession` is the system browser and cannot present it.
- **No cookies.** Every `URLSessionTransport` has no cookie jar at all
  (`httpCookieStorage = nil`, `httpShouldSetCookies = false`, accept policy
  `.never`): Access mints a `CF_Authorization` cookie on a request it admits, and a
  kept one would let later requests through without the certificate. The
  zone-mTLS host mints none, and the rule costs nothing there.
- **Refusals.** `ZimmerRoute.edge` (`ClientCertificateEnrollment.edge(for:)`)
  says which edge fronts the MCP host, and `MCPHTTPClient(edge:)` turns that
  edge's refusal into `StradError.edgeRefused` instead of a token refresh
  (`ClientCertificateEnrollment.isEdgeRefusal(_:edge:)`):
  - `.zoneMTLS`: the WAF answers 403. Cloudflare's block page (`cf-error-details`,
    "Sorry, you have been blocked", "Cloudflare Ray ID") or JSON
    (`"cloudflare_error": true`) is the edge's; a 403 with Zimmer's `Bearer`
    challenge, Zimmer's JSON error, or Rails' "Blocked hosts" page (a missing
    `Host` rewrite) is Zimmer's. An EMPTY 403 is Rails refusing a Host not on
    `ZIMMER_ALLOWED_HOSTS`, a server setting, and so is the "Blocked hosts" page;
    unless it carries a `Bearer` challenge, `MCPHTTPClient` throws
    `StradError.hostNotAllowed` for it
    (`ClientCertificateEnrollment.isUnlistedHostRefusal`), and the sheet says so
    rather than blaming the certificate. Any other 403 is the edge's. A 401 or
    a redirect is never this edge's: it has no login redirect and sends no 401,
    so a 401 is a token problem and refreshes once. `cf-ray` alone decides
    nothing: Zimmer's answers come through Cloudflare too. The sheet says whether the phone has no certificate, is waiting on
    one (not enrolled), has an expired one, or has one the edge does not allow.
  - `.access`: Zimmer's own 401 carries `WWW-Authenticate: Bearer …
resource_metadata=`; Access's 401 does not, and Access also answers 403 or a
    redirect; Zimmer's own 403 carries a `Bearer` challenge, and Access's does
    not. The sheet says whether the certificate is missing, expired or not
    trusted.
  - `.none`: any other Zimmer has no edge in front, and every 401 there
    refreshes once.

  Either edge's refusal is read as such with or without a certificate installed:
  counted as Zimmer's, it would spend a refresh and ask the person to connect
  again, which cannot get past the edge.

- **Expiry.** The CA signs for 365 days. Settings warns in the last 30
  (`ClientCertificateProfile.renewalWarning`) and offers the renewal.
- **PKCS#12** (`SecPKCS12Import`) is the testing path, stored under its own label
  and replacing a Secure Enclave certificate, and the reverse.
- **HTTP/3.** The zone advertises HTTP/3, and a client certificate over HTTP/3
  through the edge is unconfirmed. URLSession has no public switch that turns
  HTTP/3 off for a session, so nothing here forces HTTP/1.1 or HTTP/2; it is
  checked when the server side is turned on.
- **The fixture** has no Secure Enclave (a simulator has none): its key is a fixed
  point and its signature a placeholder. `-StradFixtureClientCertificate
installed` (or `expiring`) starts it with a certificate.

`HACKS.md` #184 is what it costs.

## Running the checks

Every check is a script, and every CI step is one line that calls it. Each script
**skips** on a machine without its toolchain and **fails** when `CI` is set.

| Script                                  | Does                                                                                   | Needs                |
| --------------------------------------- | -------------------------------------------------------------------------------------- | -------------------- |
| `ios/bin/ci-swift`                      | `swift build && swift test` on the package                                             | Swift (Linux or Mac) |
| `ios/bin/install-swift-toolchain [dir]` | Swift 6.2 for Linux into `dir`, once; prints the shim path                             | Linux                |
| `ios/bin/build-app [--configuration …]` | Simulator build, unsigned                                                              | Xcode                |
| `ios/bin/testflight check`              | Ad hoc signed Release archive + assertions on it, and that no entitlement is signed in | Xcode                |
| `ios/bin/testflight upload`             | The same archive, signed at export, uploaded, processing awaited                       | Xcode + ASC key      |
| `ios/bin/ui-test [--configuration …]`   | `StradUITests` on a simulator against the fixture; screenshots, video, result bundle   | Xcode + simulator    |

On Linux: `STRAD_SWIFT_SHIM=$(ios/bin/install-swift-toolchain)/swift ios/bin/ci-swift`.

CI is `.github/workflows/ios.yml`, path-filtered to `ios/**` and the two iOS
workflows, with the fork-PR guard on every job: `app` (GitHub-hosted `xcode-27`)
runs the App Store Connect helper's tests, `testflight check` and `ci-swift`; `ui`
(`macos-26`, because a simulator overloads the `xcode-27` runner) runs
`ui-test --configuration Staging --base-url https://ui-test.invalid`, and keeps
the `ios-ui-test` artifact (the screenshots the tests attach, a video, the result
bundle). `ui-test` runs the tests a second time, on a rebooted simulator, only
when the first run started no test and its runner failed to bootstrap
(`tools/ui_test_bootstrap.py`, run 47593782483); a failing test is never retried.
`swift_linux` (`ubuntu-24.04`) runs `ci-swift` against the pinned
toolchain.

## Configurations and what a build is pointed at

`Debug`, `Release`, `Staging`, as Zimmer's. `Staging` is `Debug` plus
`STRAD_BUILD_ENVIRONMENT=staging`, and keeps `DEBUG` so the fixture exists. One
bundle id for all of them: `com.tadasant.strad`.

**No hostname is written in this directory's source**, except the client
certificate's host list (above), on purpose. The gateway a build opens
on is `STRAD_DEFAULT_BASE_URL` (→ `StradDefaultBaseURL`), passed by `--base-url`
or by `testflight.yml` from `STRAD_IOS_BASE_URL`, https only. Settings lets a
person type another. `StradBuildEnvironment` is a label shown as a strip on
non-production builds.

**The fixture.** `-StradFixture` (Debug and Staging only) swaps strad for
`FixtureStrad`, an in-memory gateway whose every slug ships a small app that
speaks the real bridge protocol, and starts signed in. `-StradFixtureSeed a,b`
seeds the home screen, `-StradFixtureApps a,b` is what the fake grant reaches, and
`-StradFixtureOpen <slug>` opens an app at launch. A fixture run keeps its home
screen in memory.

## Distribution

`.github/workflows/testflight.yml` runs `ios/bin/testflight upload` on every push
to `main` that touches the app, and on dispatch. Fenced the way Zimmer's is: (1)
only `push` to `main` and `workflow_dispatch`; (2) the job refuses any ref but
`main` and any repository but this one; (3) the key is a `testflight`
**environment** secret behind a `main`-only branch policy; (4) a GitHub-hosted
ephemeral runner. The checkout is pinned by SHA.

The archive is signed ad hoc and `-exportArchive -allowProvisioningUpdates` with
the App Store Connect API key (Admin role) signs it with Apple's cloud-managed
certificate. One key is the whole credential. `STRAD_SIGNING=archive` (dispatch
input `signing=archive`) is the fallback. `CFBundleVersion` is
`run_number.run_attempt`. The export retry, the build-collision guard and the
processing wait are Zimmer's `tools/app_store_connect.py`, unchanged but for its
docstring.

**Until the `testflight` environment has its key, the workflow skips the upload
with a notice and stays green.**

## What a human does, once

Each unblocks the next. The one an agent has done is marked. Steps 2 to 4 need a
browser signed in to Tadas's Apple ID, which an agent does not sign in to.

1. Accept any pending agreements at developer.apple.com and in App Store Connect →
   Business.
2. Register the App ID `com.tadasant.strad` (Certificates, IDs & Profiles →
   Identifiers), explicit, with no capabilities.
3. Create the App Store Connect app record for it (Apps → New App: iOS, name
   "strad", bundle id `com.tadasant.strad`, SKU `strad-ios`).
4. Reuse the Admin Team API key the Zimmer and Motet workflows use, or create one
   (Users and Access → Integrations).
5. In `tadasant/strad`, the `testflight` environment with a `main`-only
   deployment-branch policy, and its variables `APPLE_TEAM_ID` (the same team as
   the Zimmer app's), `STRAD_IOS_BASE_URL` and `STRAD_IOS_DEFAULT_APPS` _(done by
   an agent, 2026-11-30)_. Its secrets `APP_STORE_CONNECT_API_KEY_ID`,
   `APP_STORE_CONNECT_API_ISSUER_ID` and `APP_STORE_CONNECT_API_KEY_P8` are step
   4's key.
6. After the first build processes, add internal testers in TestFlight.

## What is not verified

- **The client certificate on a device.** The Secure Enclave key, the Keychain
  identity, the PKCS#12 import, a real handshake with the zone-mTLS edge, its WAF
  403, and its `Host` rewrite keeping Zimmer's token valid on the MCP host. CI
  proves the request and the certificate parsing against OpenSSL (including an
  RSA CA shaped like Cloudflare's managed one), the host split and scoping, and
  the refusal reading against recorded-shape responses.

- **The Zimmer button against a real Zimmer.** The OAuth connection, the consent
  page and a real `quick_router`; and on-device dictation, which a simulator does
  not run. The UI tests drive the fixture.
- **Open in Zimmer reaching the Zimmer app.** The simulator has no Zimmer app,
  so the UI test proves the web fallback (Safari comes up) and the link's
  encoding is unit-tested; nothing here has opened a session in the Zimmer app.
- **Anything on a device.** The Keychain, the sign-in sheet against a real Google
  login, a real app's page in the web view, the console in `SFSafariViewController`.
  The UI tests drive the fixture, because an agent cannot complete a Google
  sign-in.
- **Anything signed.** No TestFlight build exists until the key is in the
  `testflight` environment.
- **In Xcode.** The project has only been read by `xcodebuild` in CI. Tadas's Mac
  has the Command Line Tools and no Xcode; `StradKit` and `StradPlatform` were built
  there with them.
- **A real app's page.** The bridge is tested against `FixtureStrad`'s page and in
  `AppBridgeTests`. A server's own page that relies on a host feature the console
  has and this does not (`x-strad/search`, `x-strad/hash`, keyboard forwarding:
  console-only conveniences for a browser's address bar and keys) loses only that
  convenience.
