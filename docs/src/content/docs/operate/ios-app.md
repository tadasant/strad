---
title: The iOS app
description: strad for iPhone — a home screen of tiles, one tap to an app a strad server ships or to the console, signed in through strad's own /mcp OAuth.
sidebar:
  order: 6
---

strad has an iPhone app. It is a home screen of tiles, and a tap on one opens it:

- an **app**: the MCP App a strad server ships, like a board of shortlisted options,
  rendered by the phone itself and running its tools as you;
- the **console**, or any page of it;
- any other **https page**.

The source is `ios/` in this repository. Its engineering design is
`ios/README.md`; this page is what it does and why.

## The home screen is yours to edit

A fresh install shows the console and the apps the build was configured with.
After that the phone owns the list. **Edit** (or the dashed **Add** tile) lets
you:

- **add an app**, from a list strad gives the phone of every server you can reach
  that ships one, or by typing its slug;
- add a console page (`/playground/granola`, say) or any https page;
- remove, rename and drag to reorder.

An app is named by what its server calls the app — the `title` on its `ui://`
resource — not by the tool it opens with. A tile still named after its slug or
that tool picks the name up the next time it opens; any other name stays.

None of that needs a new build. The list is kept on the phone. **Reset to the
default tiles** puts the build's list back.

Long-press a tile to open its web version in Safari or remove it. The first four
tiles are the app icon's quick actions. `strad://app/<slug>` opens an app from
anywhere that takes a link, and **Open strad app** in Shortcuts does the same by
slug.

## Signing in

The app signs in to strad, not to Google directly. It is an OAuth client of
strad's own authorization server, the one in front of `/mcp`
([`/mcp` OAuth 2.1](/auth/overview/#mcp--oauth-21-interactive-clients)), and does
what claude.ai's connector does:

1. It **registers itself** (`POST /oauth/register`), so a gateway with
   registration on needs nothing configured for it. A gateway that has turned registration off
   (`dynamicRegistration: false`) answers `404 registration_disabled`, and the
   app then signs in as the pre-registered client `strad-ios` instead. That
   gateway must list it, with the app's redirect URI:

   ```yaml
   auth:
     mcpOAuth:
       clients:
         - clientId: strad-ios
           name: strad for iOS
           redirectUris: ["com.tadasant.strad:/oauth/callback"]
   ```

   A build of the app from before that fallback reports that the gateway runs
   no sign-in for apps. A phone already signed in holds a self-registered
   client id, so once the gateway also sets `allowUnlistedClients: false` its
   next refresh is refused and it asks you to sign in once more, this time as
   `strad-ios`. Turning `dynamicRegistration` off first, and
   `allowUnlistedClients` only after the phone has signed in again, avoids
   that.

2. It opens `/oauth/authorize` in the **system sign-in sheet**. That sheet is a
   real browser, so Google signs you in there. Google refuses to inside an
   embedded web view.
3. strad checks your Workspace domain and shows its **consent screen**: the client
   (_strad for iOS_, self-registered, or pre-registered by the gateway's
   operator), your account, and the servers the
   connection would reach. Leave **All servers its roles reach, including ones
   added later** chosen to let the phone follow the roster, or pick **Only the
   servers ticked below** and untick any the phone should not reach. The screen
   also says the code goes to an app on this device, because it does.
4. The phone trades the code for a token and keeps the refresh token in its
   Keychain, on this device only.

Sign-in is needed for apps. The console tile works without it.

The code comes back to the app on a link scheme of its own,
`com.tadasant.strad:/oauth/callback`, rather than on an https address. strad
admits that kind of redirect (a private-use scheme, RFC 8252 §7.1) for any client
that registers one in reverse-domain form. That costs the gateway nothing to
serve: no `apple-app-site-association` file, no team id in its config, and no
capability on the App ID. [Known limitations](/limitations/) has what it costs.

## Opening an app

An app tile is rendered by the phone, not by the console. The phone does
everything the console's [app host](/servers/apps/) does, under the same rules:

- It finds the app the way the spec does: the server's tool whose
  `_meta.ui.resourceUri` names a `ui://` page. It reads that page over `/mcp`
  with your token.
- The page runs in a web view with no cookies, no storage and no strad origin.
  The console's frame policy arrives with it as a response header, as it does in
  the console, sandbox included: nothing connects, nothing frames, nothing
  submits, and images, fonts and media load only from the https origins the
  resource declares.
- It is one document. A link opens in a browser view on top of the app, so
  closing it brings you back to the app as you left it. In-page anchors work, and
  any other navigation is refused.
- The page talks to the phone over the MCP Apps `postMessage` protocol. It may
  initialize, ping, ask for an http(s) link to be opened, and call **this
  server's** tools whose visibility includes `"app"`. The tool that declares the
  page is called when the page has loaded, and only if it is read-only.

Your token never enters the page. Every tool call the page makes is made by the
phone, to `/mcp?servers=<slug>`, as you.

## The console

The console signs in with Google, and it is a web page rather than an MCP App, so
it opens in Safari's in-app view (`SFSafariViewController`). That view is Safari
itself, running outside the app. Google admits it, and the app cannot read it.
Its cookies are the app's own and they persist, so you sign in to the console
there once. That sign-in is separate from Safari's.
**Settings → Open web pages in Safari** opens the console and links in Safari
instead, signed in as Safari is.

## The Zimmer button

A small Zimmer button floats in a corner of every screen: the home screen, an
open app, Settings, the editor, the console. Tap it, type or say what you want,
and send. The app starts a [Zimmer](https://github.com/tadasant/zimmer) Quick
Router session with your words and a description of the screen you were on, and
links to the session. The point is to look at a screen and ask for it to change.

- **One button, its own window.** It sits in a window above the app's, so it is
  over sheets and full-screen apps too, and touches anywhere else go straight
  through. Drag it anywhere; it settles against the nearer side and stays where
  you left it. **Settings → Zimmer → Show the Zimmer button** hides it.
- **What the screen says about itself.** Every screen declares an id (`home`,
  `settings`, `app:<slug>`), a title, and a few labelled fields: the tiles in
  order, whether you are signed in, which app is open and its status. An open
  app's page also gives its visible text, read when you tap the button. The
  console is Safari's view, which the app cannot read, so it gives only which
  console page is open.
- **What never goes.** A value a screen marks as a credential is never read.
  Everything else is checked against credential shapes (tokens, keys, PEM blocks,
  `password=…`, URL query strings) and those are removed on the phone. Each field
  and the whole description are capped. The sheet shows exactly what Zimmer will
  see, and **Include this screen** leaves it out.
- **Voice stays on the phone.** The mic uses on-device speech recognition only.
  Where the phone has no on-device model for the language, the mic says so rather
  than sending audio to Apple.
- **Connecting.** **Settings → Zimmer** (or the button itself, the first time)
  takes Zimmer's https address and connects over OAuth as `strad-ios`, the client
  Zimmer builds in for this app. The app finds Zimmer's sign-in through its
  published metadata and opens Zimmer's consent page in the system sheet. The
  grant reaches Zimmer's Quick Router and nothing else. The token is kept in this
  device's Keychain and refreshed as it expires. **Disconnect Zimmer** forgets it
  on the phone and revokes it at Zimmer. Zimmer is reached over the tailnet, so
  Tailscale has to be on.
- **Sending doesn't wait.** Send moves straight on to "Zimmer is on it" and the
  call runs in the background; the session's link fills in when Zimmer answers,
  and you can close the sheet before it does. If the send fails (no network, an
  edge refusal, a lapsed connection, a timeout), the sheet comes back on its
  own, over whatever screen you are on, holding your request, the screen it
  was about and what went wrong, with **Send again** one tap away. If the
  sheet is already open on another request, it says an earlier one didn't go
  through and **Show it** brings it in. Sent again unchanged, a request reuses
  the first try's idempotency key, so a send that did reach Zimmer before
  failing returns that session rather than starting a second; edited, it is
  a new request.
- **Open in Zimmer.** Once Zimmer answers, **Open in Zimmer** opens the session
  in the Zimmer iOS app, through its `zimmer://open?url=<session URL>` link. A
  phone without the Zimmer app, or with a build that predates that link, gets
  the session's web page in the browser instead.
  **Copy link** always copies the web page's https address.
- **What Zimmer receives.** Your words, as the request, and the screen as
  structured context: the app, the screen's id and title, a link that reopens it
  (`strad://app/<slug>` for an app), and its fields. Zimmer shows the router the
  screen as data, fenced off ahead of your words.

[Known limitations](/limitations/) has what this costs.

## Zimmer client certificate

The Zimmer button's MCP calls go to Zimmer's own MCP host,
`zimmer-mcp.tadasant.com` (`zimmer-staging-mcp.tadasant.com` for staging
Zimmer), where Cloudflare asks every connection for a client certificate and a
WAF rule refuses any request without one Cloudflare's managed CA signed, still
valid, not revoked, and on the edge's list. So a stolen Zimmer token is no use
without the phone: the certificate's key is made in the phone's Secure Enclave
and cannot leave it. With no certificate installed, the app sends no
certificate, and the edge refuses the call.

Only `/mcp` moves. Connecting (Zimmer's discovery documents, its sign-in page,
`/oauth/token`, `/oauth/revoke`) and the session links stay on Zimmer's address,
and the token is the one Zimmer issued for its own `/mcp`: the edge hands the
call to Zimmer under Zimmer's own hostname. Any other Zimmer address keeps `/mcp`
on that address. A build can move it with `ZIMMER_MCP_BASE_URL`, for Zimmer's own
hosts only and only to a host the app already names; any other value is ignored.
Set to Zimmer's own address, it keeps `/mcp` there.

To enrol a phone, in **Settings → Zimmer client certificate**:

1. Enter your name and check the device's. The app shows the name the request
   will carry, `strad-ios-<person>-<device>-<yyyymm>`.
2. Tap **Generate certificate request**. The phone makes a new key and a request
   for it.
3. **Share request** or **Copy request**, and send it to whoever enrols phones.
   The app shows the request's **label** (the name without `strad-ios-`), which
   is what the edge enrols. They have Cloudflare's managed CA sign it and pin its
   fingerprint at the edge. The key never leaves the phone.
4. When the signed certificate comes back as PEM, **Paste signed certificate**, or
   **Open signed certificate** from Files (`.pem` or `.crt`). The phone checks it
   was issued for that key and that name, and is in date, before keeping it.

The row then shows the certificate's name, its issuer and when it expires. Every
call the app makes to Zimmer presents it, to Zimmer's own hosts and no other
server, on every connection. The app keeps no cookies for Zimmer, so no cookie
can stand in for the certificate.

The CA signs for a year. In the last 30 days the row turns orange and the button
reads **Renew: generate a new request**: a new key under a new label (your
person and device, this month), signed and installed the same way. The old certificate keeps working until the new one
is in. **Remove certificates and keys** deletes everything, for good.

**Import .p12 for testing…** takes a PKCS#12 bundle and its password instead, for
a key made somewhere else. It replaces a Secure Enclave certificate, and the
reverse.

When the edge refuses a Zimmer call, the Zimmer button says so, and whether the
phone has no certificate, is waiting on one (not enrolled yet), has an expired
one, or has one the edge does not allow (not from its CA, revoked, or not on its
list), rather than asking you to connect to Zimmer again. The edge's refusal is a
403, and Cloudflare's block page or JSON (`cloudflare_error`) is told apart from
Zimmer's own 403, which carries a `Bearer` challenge, Zimmer's JSON error, or
Rails' "Blocked hosts" page. An empty 403 is Zimmer not listing its MCP host (a
server setting), and the Zimmer sheet says that instead of blaming the
certificate. A `cf-ray` header proves nothing on its own:
Zimmer's answers come through Cloudflare too. A 401 on the MCP host is always
Zimmer's, a token problem. "Zimmer no longer accepts this phone's
connection" is only ever Zimmer itself refusing the token.

A build pointed at Zimmer's own address, where Cloudflare Access with a
certificate policy is the edge, reads Access's 401 the same way.

## Settings

- **Your strad**: the gateway's https address. A TestFlight build comes with one.
- **Sign-in**: sign in, or sign out, which revokes the phone's refresh token at
  strad.
- **Zimmer**: Zimmer's address, connect or disconnect, and whether the Zimmer
  button shows.
- **Zimmer client certificate**: whether one is installed, its name and expiry,
  and generate or renew a request, install the signed certificate or a .p12, or
  remove them.
- **This build**: the version, the environment it was built for, and the gateway
  it is talking to.

## Builds

Every merge to `main` that changes `ios/` builds the app and uploads it to
TestFlight (`.github/workflows/testflight.yml`), once the repository's
`testflight` environment holds its App Store Connect key. Until then the upload
is skipped with a notice and the run stays green. Every pull request that touches
`ios/` builds, archives and runs the app on a simulator first
(`.github/workflows/ios.yml`, [Operations & CI](/operate/operations/)).
