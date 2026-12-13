---
title: "strad-hostd: custody and deposit"
description: Capture a credential in the owner's browser into an opaque handle and deposit it into strad's store, so the value never reaches a model, a transcript or Zimmer.
---

An agent can click through a provider's "generate token" page in your
browser. It must not read the token. Anything a tool returns goes to the model
provider and into Zimmer's transcript, and a transcript keeps it. So the only
control that works is that the tool never returns the value.

The `custody` server in strad-hostd does that. It captures a credential into
an opaque handle that stays on the Mac, and its `deposit` tool posts the value
straight to strad, which stores it as a new secret parameter. The agent works
with the handle and the value's shape. It never sees the value itself.

```mermaid
sequenceDiagram
  participant A as agent (via strad /mcp)
  participant C as hostd custody server
  participant B as owner's Chrome
  participant S as strad core
  participant G as Parameter / Secret Manager
  A->>C: click_and_capture(tab, "#generate")
  C->>B: taint tab, click, read new value
  C-->>A: handle h_… + shape {length, prefix}
  Note over C: shell, computer-use and browser reads<br/>are refused while the vault is live
  A->>C: deposit(handle, slug, VARIABLE)
  C->>S: POST /_strad/deposit/{slug}/{VARIABLE}<br/>Bearer = HMAC(custody slug key)
  S->>G: create secret parameter (console identity)
  S-->>C: {path, version}
  C-->>A: {deposited, path, version}
  A->>C: release_tab(tab)
```

## The tools

The server is `/custody/mcp`, slug `custody-<suffix>`. It uses the same
`request_control` → `grant_id` → `end_control` consent flow as every hostd
server. Its consent dialog says it can capture a credential and send it to
strad.

| Tool                | What it does                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `list_tabs`         | The owner's tabs, each marked `tainted` or not. A tainted tab's title and URL are hidden.                                                                    |
| `click_and_capture` | Taints the tab, clicks, and captures the value that appears. Returns a handle and a shape.                         |
| `capture_copy`      | Clicks a page's Copy button and captures what the page copies, before it reaches the clipboard. Returns a handle and a shape. |
| `capture_download`  | Clicks a download, reads the new file from the Downloads folder into a handle, and deletes the file.               |
| `release_tab`       | Navigates a tainted tab to `about:blank` and lifts its taint.                                                      |
| `generate_keypair`  | Generates an ed25519 SSH keypair. Holds the private key as a handle; returns the public key and its fingerprint.  |
| `list_handles`      | This grant's handles: held, deposited (with path and version), discarded, burned or expired.                       |
| `discard_handle`    | Drops a handle and zeroes its bytes.                                                                               |
| `deposit`           | Posts a handle's value to a strad, named by `destination` (default: this machine's own), as `/strad/<env>/mcp/<slug>/static/<VARIABLE>`. With `json_field`, posts one field of a JSON handle instead. Returns the destination, the path and the version. |

A shape is the value's length, its kind (`token`, `json`, `pem`, `text`), the
longest well-known non-secret prefix it starts with (`sk-or-v1-` rather than
`sk-`, `ghp_`, `lin_api_`, `sk-ant-` and similar) and, for JSON, its top-level
key names. Two flags say the value is probably not the key:

- `looks_masked` — it carries an ellipsis (`...`, `…`) or mask characters
  (`•`, `●`, `·`, or three or more `*`) — in a text value, in a key-like word of it, so it is a provider's display of a key, such as the
  `sk-or-v1-abc...xyz` preview a key list shows. custody never holds one.
- `suspect_truncated`, with `expected_min_length` — it is shorter than that
  prefix is issued at. It is held, because a provider can change its format,
  but it is most likely a partial or display copy: discard it and capture the
  full value.

### One field of a JSON credential: `json_field`

A downloaded service-account key is a JSON document, and a reader often wants
one field of it: the state store's `STRAD_STATE_GCS_PRIVATE_KEY` is the
`private_key` alone. `deposit` takes `json_field` for that:

```text
deposit {handle, gateway: true, variable: "STRAD_STATE_GCS_PRIVATE_KEY", json_field: "private_key"}
deposit {handle, gateway: true, variable: "STRAD_STATE_GCS_CLIENT_EMAIL", json_field: "client_email"}
discard_handle {handle}
```

The field is read in the daemon, from the held bytes. strad receives that
field's string and nothing else, and no result carries it. custody refuses,
and sends nothing, when the handle is not a JSON object or has no non-empty
string under that top-level name. The refusal names the document's top-level
keys, which the handle's shape already shows, and never a value.

A `json_field` deposit leaves the handle **held**, and its result says
`"handle_held": true`. One key file usually feeds two names, and ending the
handle on the first would mean minting a second key for the other. So the
hold on the shell and browser reads lasts until you `discard_handle` it, or
the handle expires. A whole-handle deposit ends the handle, as before.

`click_and_capture` finds the value in one of two ways. With
`capture_selector`, it reads that element: an input's value, a copy button's
`data-clipboard-text`, or the element's text. Without it, it diffs the page:
it reads every credential-shaped string (16 or more characters, letters and
digits, no spaces, not a URL) from text, input and textarea values, copy
buttons' `data-clipboard-text`, and open shadow roots, before the click and again after it until the new set has held
still for a second. Then:

- anything that was on the page before the click is not the new credential;
- a masked string is never chosen. A provider that adds the new key's preview
  to its list as it opens the reveal dialog puts exactly that on the page,
  often before the dialog renders;
- what is left must be one value. If several are left, it keeps none and
  returns their selectors, so the next call can name one — even when one
  contains the other. "Take the longer" would hold a key glued to its
  neighbours (a `Copy` label, a snippet quoting `api_key="…"`), which passes
  the prefix and length check, deposits broken, and arms the filter with a
  string the bare key never matches. A value inside a shadow root comes back
  with no selector, because no document selector reaches it.
- if only a masked preview appeared, it keeps none and says so: the full value
  is somewhere the diff cannot read, such as a closed shadow root, or behind a
  reveal button.

In both modes a value that was already on the page before the click, or a
masked one, is refused rather than held. Navigation to the provider's page is
the browser server's job, as before.

### A key the page hands out only through its Copy button

Some providers show a new key once, as a masked preview (`sk-or-v1-abc…xyz`),
next to a Copy button. The full value is in the page's JavaScript and nowhere
in the document, so neither `click_and_capture` mode can read it; its masked
refusal says to use `capture_copy` instead:

```text
capture_copy(tab_id, copy_selector: "[role=dialog] button[aria-label=Copy]")
→ {"handle":"h_…","shape":{"length":73,"kind":"token","prefix":"sk-or-v1-"},
   "tab_tainted":true,"clipboard":"untouched"}
```

custody taints the tab, then arms a **copy trap** in the page just before its
own click. The trap replaces the three ways a page copies text —
`navigator.clipboard.writeText`, `navigator.clipboard.write` with a
`text/plain` item, and `document.execCommand("copy")`, whose page `copy`
listeners run against a private `DataTransfer` — with versions that record the
text and write nothing. The page's promise resolves and its "Copied!" shows.
The value goes from the page to this process, into a handle, and nowhere else.
The trap is taken out again before the call returns.

What binds the capture to the click:

- **The system clipboard is never read.** Not before, not after. Whatever the
  owner had on it is never in hostd's memory, so it cannot be held, deposited
  or returned, and it is still there afterwards: the clipboard is left
  untouched, not restored, because a restore would mean reading it.
- **Only a copy after a trusted press on the named element counts.** The trap
  listens for `pointerdown`, `mousedown` and `click` in the capture phase and
  requires `isTrusted` and the element in the event's path (the element as
  armed, or as the selector finds it at that moment, so a button the page
  re-rendered still counts). A copy the page makes before that, or after a
  click that landed on something covering the element, is swallowed and not
  recorded. This guards against confusion, not against a hostile page: the
  trap runs in the page's own world, so the page can read or forge its state.
  That gains the page nothing it did not have, because the value is the
  page's own and only goes into a handle.
- **Exactly one value.** No copy: nothing is kept. Two different copies from
  one click: nothing is kept, and their shapes are returned. A masked copy:
  refused, as everywhere else in custody. The vault's own length and mask
  checks still apply, and the held value arms the egress filter like any
  other.

When it refuses, it says what to try next: an element covered by an overlay
(a password manager's, a cookie banner) names that, and to close it or bring
the tab forward; a missing element says nothing was clicked; a page that
copied nothing says to check the selector, wait longer, or use
`click_and_capture` if the key is revealed some other way. A page that took
its own reference to `writeText` before the trap was armed copies past it,
straight to the real clipboard, and the trap sees nothing. For that case,
"copied nothing", and a page that navigated away after the click, also
overwrite the clipboard with an empty string, from an isolated world (so a page
that patched `writeText` cannot fake it) and under focus emulation, and the
result says whether that worked.
The shell is refused for the whole call, so nothing reads the clipboard in
between.

Why this is not an exfiltration route: the tool is on the custody server only
(not browser, shell or computer-use), it clicks one element the caller names in
one tab, it takes only what that page's script hands the clipboard API after
that click, and the value goes only into a handle, which can only be deposited
to a destination strad declares. A page could make its Copy button copy
anything, but it could equally display anything: a page's own text is what
every capture trusts. Pointing it at another Copy button on the same page
captures that value into custody, the same as `capture_selector` would.

### Generating a key instead of capturing one

Some credentials are not shown on any page. strad's [SSH server](/servers/ssh/)
logs in with a private key, and its public half has to be installed on the
host. `generate_keypair` makes that key inside custody:

```text
generate_keypair(comment: "strad ssh-example-staging", label: "staging login key")
→ {"handle":"h_…","shape":{"kind":"pem","length":411,"lines":7},
   "key_type":"ed25519",
   "public_key":"ssh-ed25519 AAAAC3Nza… strad ssh-example-staging",
   "fingerprint":"SHA256:…"}
```

The private key is an unencrypted OpenSSH `ed25519` key, the same thing
`ssh-keygen -t ed25519 -N ''` writes. It goes straight into the vault and is
held exactly like a captured value: the same hold, the same egress filter, the
same expiry, ended by `discard_handle` or the grant, burned if it shows up in
a result or an argument. It is refused while a shell command is running, for
the same reason a capture is. No tab is involved, so nothing is tainted.

The public key and fingerprint are public and meant to travel. Deposit the
handle (for an SSH slug, as `SSH_PRIVATE_KEY`), and put `public_key` in the
host's `authorized_keys`, or in whatever installs it there. The filter only
matches the private key's forms, so the public line passes through results
and arguments untouched. Only `ed25519` is offered.

## What hostd enforces

This is enforced in the daemon. It is not a convention a skill asks agents to
follow. One vault is shared by every server on the daemon, and every tool
call on every server goes through one place
(`hostd/src/mcp/server.ts`, `hostd/src/custody/enforce.ts`).

**The vault is live** while it holds a handle, while a tab is tainted, or
while a capture is running. While it is live:

- **shell** refuses every call. It runs as you, so it could read the Downloads
  folder, the clipboard, Chrome's profile and the daemon's own state.
- **computer** and **computer-headless** refuse every call. A screenshot or an
  Accessibility read of a window showing the token is the token.
- **browser** refuses `read_page`, `evaluate_script`, `take_screenshot` and
  `list_tabs` on every tab (`list_tabs` because it carries each page's own
  title). On a tainted tab it also refuses everything except `navigate_tab`
  and `close_tab`. Reads are refused on every tab because the DevTools route
  and the extension route name the same tab differently, so "is this the
  tainted tab" cannot be answered across them.
- **messages** is not affected. It reads the Messages database, not the
  screen.

Two things lift a tab's taint: closing it, and custody's `release_tab`, which
navigates it to `about:blank`. A navigation through the browser server does
not, because a `#fragment` navigation leaves the page and the secret where
they were. When a custody grant ends for any reason (`end_control`, expiry,
idle, the kill switch), the daemon blanks every tab that grant tainted and
drops every handle it held. If a tab cannot be blanked but is still open, it
stays tainted until a custody grant releases it.

A capture also **will not start while a shell command is running**. The hold is
checked when a call begins, so a command started before the capture
(`sleep 20; pbpaste`) would otherwise run straight through it.

**The egress filter** is the backstop. Every result any server returns, and
every set of arguments any caller sends, is checked for the exact value of
every live handle, and of every handle deposited or discarded under a custody
grant that is still running: the value itself, its JSON-escaped, base64, base64url and
URL-encoded forms, and for a JSON or PEM credential, its secret fields and
the long lines of a PEM body, and any credential-shaped word in a value that
was captured with text around it. A match withholds the result, and what it says depends on what each
matching handle WAS:

- **held** — the handle is **burned**. A burned handle cannot be deposited,
  because its value is readable outside custody. Revoke it at the provider
  and capture a new one.
- **deposited** — the copy in strad is readable outside custody, and it needs
  rotating.
- **discarded** — nothing is burned and nothing is in strad. The value stays a
  tripwire until the custody grant ends, because a credential discarded unused
  is still live at its provider. If it was discarded as the wrong capture, the
  page is showing that same non-secret text again; `end_control` on custody
  ends the filter.

Values stay watched after a deposit or discard because the token may still be
on the clipboard or in a window. A masked preview is never a handle's value,
so a key list that shows previews on every load never trips the filter.
This is an exact match on a known value, so it does not guess what looks
secret.

The cost: from capture until release, other sessions on the same Mac cannot
use shell or computer-use. A refusal says why and how to end the hold. The
status page shows how many secrets custody holds and how many tabs are
tainted.

Nothing the daemon writes down holds a value either. The audit log, the status
page and the notifications replace every value the vault holds or has just
deposited with `[secret h_…]`, and every daemon key and deposit bearer by
name, before the shape scrubber runs. A deposit is recorded as
`deposit: h_… → destination:slug/VARIABLE`: which secret, where, and when
(`servers/hostd`, "status page").

## The deposit route

`POST /_strad/deposit/{slug}/{VARIABLE}` on strad core, with body
`{"value": "…"}`. It only writes:

- **No read.** There is no GET, any other verb is a 405, and no answer
  contains a value.
- **Create-only, and no shadowing.** The answer is 409 if the name already
  exists under `static/` or `oauth/`, and also if it already resolves for that
  slug from any layer: the gateway namespace, or core's environment. A new
  `static/` copy would outrank those, which is an overwrite in everything but
  name. A write-only door that could replace a live credential could point an
  agent's traffic at an attacker's account, so that is ruled out entirely. To
  rotate a credential, use the console.
- **Not a name that steers.** The answer is 403 for any of these:
  - A name the target slug steers with: a `${NAME}` in any URL-shaped field of
    its entry (`url:`, `oauthRefresh.tokenUrl`, `resource`, `discoveryProxy`,
    a builtin's URL options), because that value decides where its traffic,
    refresh token or client secret goes; or one its `env:` puts under a
    process-control or switch key.
  - A name a process reads as configuration rather than as a credential:
    `NODE_*`, `LD_*`, `DYLD_*`, `STRAD_*`, `OTEL_*`, the `*_PROXY` names, `PATH`
    and similar.
  - A capability switch: `*_ALLOW_*` (`GLITCHTIP_ALLOW_WRITE`,
    `STRAD_FETCH_ALLOW_PRIVATE_HOSTS`), `*_ENABLED_TOOLS`, `*_DISABLED_TOOLS`,
    `READ_ONLY`. A deposit supplies a secret; it never widens what a server may
    do.
  - A `SLUG__NAME`. That is how a bundle names one slug's own variable, so on
    a shared bundle it would land as another slug's.
  - A slug that is itself a `local-tunnel` machine, whose keys a human places.
  - On a `params: true` slug, a name any server on the same bundle already
    sets in `env:`. The slug's namespace lands on the bundle's one
    environment last, so it would replace that value, a literal or another
    credential's. The slug's own `KEY: "${KEY}"` is the exception: a deposit
    of `KEY` supplies it.

  A `params: true` slug takes any other name, declared by its config or not,
  from any `deposit:` caller. Such a slug loads its whole namespace into its
  container's environment, which is why the lists above are refused on every
  slug rather than relaxed for declared names.

- **One namespace per form.** The slug form's path is always
  `/strad/<env>/mcp/<slug>/static/<VAR>`, built from the literal `static` kind
  and two shape-checked segments. No spelling reaches `oauth/`. The gateway
  namespace has its own reserved form, below.
- **Secret parameters only.** The value is stored in Secret Manager behind a
  `__REF__`, with the per-parameter `secretAccessor` grant, like any secret
  created in the console.

### The gateway form: any shared name

`POST /_strad/deposit/_gateway/{VARIABLE}` creates
`/strad/<env>/gateway/static/<VARIABLE>`: the namespace every slug's
`${NAME}` falls back to when its own namespace does not have the name. Two
kinds of name live there and nowhere else, so the slug form cannot seed them:

- a bundle's `tailnet.authKey` (see [tailnet egress](/operate/tailnet/)),
  which the renderer reads from the gateway namespace alone: it has no
  per-slug fallback;
- the [state store](/operate/state-store/)'s three names,
  `STRAD_STATE_GCS_BUCKET`, `STRAD_STATE_GCS_CLIENT_EMAIL` and
  `STRAD_STATE_GCS_PRIVATE_KEY`. They are deployment-wide by design: core's
  OAuth grant store reads them through the gateway's own provider, and every
  stateful server names them in its `env:` and resolves them from the gateway
  layer.

Any other name is accepted too: a credential several slugs share, under one
name, belongs here. `_gateway` has an underscore, which no slug can, so the
two forms cannot collide.

Core creates it unless one of these holds, and answers 403 if one does:

- **A boot key.** A name core or a bundle hydrates for itself: `STRAD_TOKENS`,
  `STRAD_INTERNAL_TOKEN`, `ADMIN_BOOTSTRAP_TOKEN`, `CONSOLE_SESSION_SECRET`,
  `STRAD_OAUTH_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
  `OTEL_EXPORTER_OTLP_HEADERS`, `SENTRY_DSN`, and the resolver's own
  `STRAD_PARAMS_*`. Create-only does not protect an UNSET one: a depositor
  who created `STRAD_TOKENS`, `CONSOLE_SESSION_SECRET` or `STRAD_OAUTH_KEY`
  would be minting a gateway token, a console session or an OAuth grant.
- **A process-control name or a capability switch**, the slug route's lists
  without the `STRAD_*` entry: `NODE_*`, `LD_*`, the `*_PROXY` names, `PATH`,
  `*_ALLOW_*`, `*_ENABLED_TOOLS` and the rest. `STRAD_*` is allowed here,
  because nothing loads the gateway namespace wholesale: a `STRAD_*` parameter
  there is read where some `${NAME}` names it, or by the one reader meant to
  read it by name (core's grant store reads the state store's three). The
  strad names that steer a process are the boot keys above.
- **A name a `local-tunnel` entry reads.** A machine's key resolves through
  this namespace like any slug's, so creating an unset one would mint a
  deposit caller or a way onto the machine. The slug route refuses a
  `local-tunnel` target for the same reason.
- **A name any server steers with**: a `${NAME}` in a URL-shaped field of any
  server (`url:`, `oauthRefresh.tokenUrl`, ...), or one an `env:` puts under a
  process-control or switch key. A URL decides where that slug's traffic,
  refresh token or client secret goes.
- **A name the gateway's own config reads**, anything outside `servers:` and
  `bundles:`.
- **A name the caller's `deposit.gatewayVariables:` leaves out**, when the
  caller lists any. The list is optional narrowing; with none, every name the
  rules above pass is open — unless the caller lists `deposit.into:`. A
  caller `into:` narrows reaches the gateway only through names it lists,
  because a gateway name is every slug's fallback, the slugs `into:` leaves
  out included.

The first two are asked by the schema of a `gatewayVariables:` entry too; the
rest depend on the config that runs, so the route asks them on every call and
`config:check` reports a listed name that fails one. And it is create-only:
the answer is 409 if the name exists in the gateway namespace, or resolves
from any layer: the store, or core's environment.

The console store's `consoleEnv.SECRETS_NAMESPACES` must cover
`/strad/<env>/gateway/static/`, the same as for a console write there.
Otherwise the answer is 503 `store_unavailable`.

`into:` does not narrow this form, and nothing here widens the slug form:
`STRAD_*` stays refused on every slug.

On the Mac, the custody `deposit` tool takes `gateway: true` in place of
`slug`:

```text
deposit {handle, gateway: true, variable: "STRAD_TAILNET_OAUTH_CLIENT_SECRET"}
```

It refuses a call that passes both or neither, and sends nothing.

A deposited state-store name reaches core's grant store on its next read: the
route invalidates the gateway provider's cache after the write. A stateful
server in a bundle gets it on the next deploy, which resolves its `env:`
`${STRAD_STATE_GCS_*}` from the gateway layer. All three must exist before a
consumer works; a deposit of one or two is not an error, and the missing ones
are named by the consumer, as for a console write.

What this costs: any holder of a `deposit:` caller's key can create any
gateway name that the deployment does not already resolve, apart from the
refusals above. A gateway name is a fallback for every slug, so a name some
slug reads and nobody has seeded becomes, once created, the value that slug
uses. Two cases are worth spelling out.

A tailnet key decides which tailnet a bundle joins. Say a misbehaving caller
creates it first with a key for a different tailnet. The bundle then joins
that tailnet as an ephemeral
node with `--shields-up`, so nothing can connect in. Only the `ssh` tree dials
through it, and only to tailnet addresses. Host keys are pinned strictly, so a
fake host is refused at key exchange, before the private key signs anything.
The worst case is a denial of service plus connection-attempt metadata, not
access. Rotating the key stays a human act in the console.

For the state store: a holder of the key can create the store's location and
credential while the deployment has none. Seeded first with a bucket and
service account the holder controls, every stateful server and core's grant
store would keep their state there. Every object is AES-256-GCM sealed under
a per-consumer key the deposit cannot touch (core's is derived from its OAuth
key), so the holder could not open what lands there, but could withhold,
delete or replay it: WhatsApp, Messenger and iCloud logins that will not
persist, and OAuth grant records a revocation might not stick to. Create-only
is checked per name, in the gateway namespace and core's environment. So it
cannot replace a name already there. But it can fill in a name a half-seeded
store lacks, and it can shadow a store some consumer still reads only under
its own older names (the WhatsApp bridge's `WHATSAPP_GCS_*`) or from a slug's
own namespace. That consumer then refuses a mismatched pair at boot: a denial
of service, not a read. Changing a store stays a human act in the console.

The consent behind all of it is one line of checked-in config: the caller's
`deposit:` block. A deployment that wants less lists `gatewayVariables:`.

Core performs the write through `store.create()` with the console's own admin
credential, so the encoding, the version and the grant come from the same
code as a console create. No new IAM is involved. See
[secrets IAM](/operate/secrets-iam/). The answer is
`{"protocol":1,"path":"…","version":"v1"}`.

### Who may call it: a derived bearer

The custody server is a `local-tunnel` slug, so strad already holds its bearer
key: the `${NAME}` in that entry's `Authorization` header. The daemon holds
the same key. The deposit bearer is `HMAC-SHA256(key, "strad-deposit-v1")`,
base64url-encoded. Both sides compute it and neither stores it, so **nothing
new is seeded anywhere**. The bearer does not open the slug, so a deposit
bearer seen in transit is not a way into the Mac. The other direction does
hold: **whoever holds the slug key can deposit.** That is strad, the Mac's
`~/.strad-hostd/config.json`, and so a shell-server grant on the Mac while
custody holds nothing. Custody deposits are therefore only as private as the
other hostd servers' keys, which that file already holds. Core identifies the
caller by which entry's key matched, never by anything the caller claims. The
derivation lives in `src/secrets/deposit-wire.ts`, vendored into hostd by
`npm run deposit:sync`.

A minted bearer was the alternative. It would have meant one more credential
for a human to create, paste into the Mac's config and store in strad, for the
same exposure: both copies would sit in the same file on the same machine.

Turn it on in the checked-in config:

```yaml
- slug: custody-my-mbp
  kind: local-tunnel
  url: https://hostd.example.com/custody/mcp
  entitlements: [admin]
  timeoutMs: 120000
  headers:
    CF-Access-Client-Id: "${HOSTD_CF_ACCESS_CLIENT_ID}"
    CF-Access-Client-Secret: "${HOSTD_CF_ACCESS_CLIENT_SECRET}"
    Authorization: "Bearer ${HOSTD_CUSTODY_KEY}"
  deposit: {} # present is the consent; every list below is optional
```

Each list only narrows what that consent covers:

```yaml
deposit:
  into: [linear, granola] # omitted, any slug
  paramsVariables: # exact pairs on params: true slugs that pass into:
    ssh-example-staging: [SSH_PRIVATE_KEY]
  gatewayVariables: # omitted, any gateway name the route does not refuse
    [STRAD_TAILNET_OAUTH_CLIENT_SECRET, STRAD_STATE_GCS_PRIVATE_KEY]
  stores: [zimmer-production] # omitted, every declared deposit store
```

- The `Authorization` header must be exactly `Bearer ${NAME}`. The schema
  refuses `deposit:` otherwise.
- `into:` narrows the slugs the machine may deposit into.
  `paramsVariables:` names exact (slug, variable) pairs on `params: true`
  slugs that pass `into:` even when it leaves the slug out. For a caller with
  no `into:` it changes nothing, since every slug is already open. The schema
  refuses a listed slug that is not `params: true`, and a listed name the
  route would refuse anyway. A listed slug that does not exist grants nothing.
- `gatewayVariables:` narrows the gateway form to exactly the names it lists.
  The schema refuses an entry the route refuses on every config (a boot key,
  a process-control name), and `config:check` fails one a `local-tunnel`
  entry, a `url:` or the gateway's own config reads.
- `stores:` narrows the [deposit stores](#another-store-deposit-stores) the
  machine may write to. Each name must be a declared store. A replace needs
  the store named here, whatever else the caller lists.
- A caller with `into:` is narrowed everywhere: it reaches the gateway form
  only through `gatewayVariables:` and the deposit stores only through
  `stores:`.
- `deposit:` is honoured from the **checked-in** config only. A runtime
  roster write that adds or changes it is refused.
- **To revoke it,** remove the `deposit:` block (a deploy), or rotate the
  slug's key in the console. Rotating takes effect at once, and the Mac needs
  the new key before its custody slug works again.

On the Mac:

```bash
strad-hostd add custody --suffix my-mbp   # mints the custody key; off by default
# then set custody.stradUrl in ~/.strad-hostd/config.json, e.g. "https://strad.example.com"
strad-hostd keys                          # prints the key to store under HOSTD_CUSTODY_KEY
```

`custody` is the one server that `init` and the installer do **not** turn on.
Enabling it creates the key the deposit bearer is derived from, and a
credential that can write into strad's store should go on a machine because
someone decided it should, not because the installer was re-run.

## Another strad: named destinations

By default `deposit` goes to one strad, `custody.stradUrl`. A machine can also
deposit into other strad deployments, such as another organisation's, without
that strad getting any access to the machine. Each one is a named entry in the
Mac's own config:

```json
"custody": {
  "stradUrl": "https://strad.example.com",
  "stradName": "mine",
  "destinations": {
    "pulsemcp": {
      "url": "https://strad.pulsemcp.com",
      "key": "<minted by strad-hostd destination add>",
      "title": "PulseMCP's strad"
    }
  }
}
```

- **A name, never a URL.** `deposit` takes `destination: "pulsemcp"`. Its
  input schema lists exactly these names (the default's, then each
  configured one), and any other value is
  refused before anything is sent: `No deposit destination named "…"`. A
  prompt cannot add a host. Only the owner, editing this file, can.
- **Omitting it means the default.** No `destination` means `stradUrl` with the
  custody slug's derived bearer. `stradName` (default `"default"`)
  is the name that destination also answers to, so a list a human approved can
  say "mine" out loud.
- **Each destination has its own key.** The bearer is
  `depositToken(destination key)`, the same derivation as the default, so the
  other strad's route needs no change. The key is a fresh random string, not
  the custody slug key, and the schema refuses one equal to any server or
  client key on the machine. The strad holding it can deposit and can open
  nothing on the Mac.
- `list_handles` and the deposit result say which destination a handle went to.

Add one on the Mac:

```bash
strad-hostd destination add pulsemcp --url https://strad.pulsemcp.com --title "PulseMCP's strad"
# prints:  custody deposit → pulsemcp (strad.pulsemcp.com)  <key>
strad-hostd keys        # prints it again later
```

`destination add` tells a running daemon to re-read its config, so a deposit
naming the new destination goes through straight away, with no restart. What
does wait for a restart is the `deposit` tool's advertised list of names — its
description and the `destination` enum are built when the daemon boots — so a
client that checks arguments against that enum may refuse the new name until
then. `strad-hostd destination remove pulsemcp` drops one the same way: a
running daemon stops depositing there at once. Delete the key from that strad
too.

### What the other strad needs

The deposit route accepts a bearer derived from the `${NAME}` key of an
enabled `local-tunnel` entry that declares `deposit:`. The other strad has no
tunnel to this machine and should not have one, so its entry is a deposit
caller only. Its `url` is a name that never resolves, so strad never dials
anything:

```yaml
- slug: custody-my-mbp
  kind: local-tunnel
  title: The owner's Mac (custody deposits only)
  description: Lets strad-hostd custody on the owner's Mac deposit secrets here, write-only. Never dialled.
  url: https://custody-my-mbp.invalid/
  entitlements: []
  headers:
    Authorization: "Bearer ${HOSTD_CUSTODY_DEPOSIT_KEY}"
  deposit:
    into: [linear, granola] # optional; omitted, any slug
```

- `HOSTD_CUSTODY_DEPOSIT_KEY` is the key `destination add` printed, stored in
  that strad's own store under the entry's namespace
  (`/strad/<env>/mcp/custody-my-mbp/static/HOSTD_CUSTODY_DEPOSIT_KEY`) through
  its console. A deposit cannot seed it: the route refuses a `local-tunnel` slug.
  Store it **before** the entry deploys, because the deploy's preflight refuses
  an unseeded `${NAME}`, or list it in the entry's `mayBeUnseeded:` until it
  lands. On a strad using the `env` secrets provider it is an App Platform
  secret instead.
- `entitlements: []` means no role can reach the slug through `/mcp`. The
  `.invalid` name reads as `offline` on that strad, which is not degraded
  ([limitation #152](/limitations/)).
- No Cloudflare Access headers and no custody slug key. Those open the Mac,
  and this strad has no reason to hold them.
- To revoke it there, delete the entry or the key. On the Mac,
  `destination remove`.

### Verifying a deposit into another strad

The deposit answers `201` with the path and version only after that strad's
`store.create()` succeeded, so the receipt is the other strad's own account of
the write. An independent check is `list_parameters` on **that** strad's
`secrets` server. This strad's `secrets` server cannot do it, because it reads
this deployment's store. If the other strad's `secrets` slug is console-only
(no `env:`, no viewer key), its admins can see the parameter and its timestamp
in its console. For an agent to check it, that strad needs a viewer key on its
`secrets` slug (`parametermanager.parameterViewer`, never `parameterAccessor`),
a role that allows only `list_parameters` there, and a token for that role in
the agent's MCP config.

## Another store: deposit stores

A named destination is another strad. A **deposit store** is a store this
strad writes for its owner that is not one of its own slug namespaces:
Zimmer's parameter store, say, or a plain Secret Manager project a deploy
workflow reads. The value still goes laptop → core over TLS, and core writes
it the way that store's reader reads it.

The route is `POST /_strad/deposit/_store/{store}/{target}`, with body
`{"value": "…"}` or `{"value": "…", "replace": true}`. `target` is one
percent-encoded segment: a whole parameter path, or a secret id. In the tool
it is the `store` and `target` arguments:

```json
{ "handle": "h_3kd9…", "store": "zimmer-production",
  "target": "/zimmer/production/secrets/static/TRANSCRIPT_STORAGE_BUCKET" }
```

A store is reachable when a secrets server in the checked-in config declares
it in `depositStores:`, by any `deposit:` caller. A caller that lists
`deposit.stores:` reaches only the stores it lists, a caller narrowed by
`deposit.into:` reaches only stores it lists, and a replace always needs the
store in the caller's own list:

```yaml
- slug: custody-my-mbp
  kind: local-tunnel
  deposit:
    stores: [zimmer-production] # optional; omitted, every declared store
- slug: secrets
  kind: supplementary-image
  consoleEnv:
    ZIMMER_SECRETS_ADMIN_KEY_JSON: "${ZIMMER_SECRETS_ADMIN_KEY_JSON}"
    DEPLOY_DEPOSIT_SERVICE_ACCOUNT_KEY_JSON: "${DEPLOY_DEPOSIT_SERVICE_ACCOUNT_KEY_JSON}"
  consoleStores:
    - project: zimmer-secrets-prod
      namespaces: ["/zimmer/production/secrets/"]
      adminKeyVar: ZIMMER_SECRETS_ADMIN_KEY_JSON
  depositStores:
    - name: zimmer-production
      format: parameter
      project: zimmer-secrets-prod
      prefixes: ["/zimmer/production/secrets/static/"]
    - name: deploy-workflow
      format: secret-manager
      project: my-deploy-secrets
      keyVar: DEPLOY_DEPOSIT_SERVICE_ACCOUNT_KEY_JSON
      prefixes: ["app-"]
      labels: { app: my-app }
```

Adding a store is a config entry. It needs no code.

### The two formats

| `format`         | What is written                                                                                                                              | With which credential                                                                                     |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `parameter`      | A secret parameter, exactly as the console writes one: the value in Secret Manager behind a `__REF__`, base64url-encoded, with its grant.    | The `consoleStores:` entry for the same project, through its `adminKeyVar`. The project must be one.      |
| `secret-manager` | A plain Secret Manager secret, the bytes as they are. A new secret gets automatic replication and the entry's `labels:`.                     | The entry's own `keyVar:`, a `consoleEnv:` key, never a console admin key. The schema refuses one.        |

Use `parameter` for a reader that resolves strad's envelope, such as Zimmer's
resolver for `zimmer-secrets-*`. Use `secret-manager` for a reader that calls
Secret Manager directly, such as a GitHub workflow over OIDC.

The `secret-manager` key is meant to be deposit-only. Give its service account
a custom role holding exactly `secretmanager.secrets.get`,
`secretmanager.secrets.create`, `secretmanager.versions.list` and
`secretmanager.versions.add` on that project. With it the key can check that a
secret exists and has a version, create one, and add a version. It cannot read
a value, list the project's secrets or delete anything. If an earlier deposit's
first version failed and left a secret empty, the next deposit fills it rather
than answering `exists`. The schema refuses a `secret-manager` store on any
project the config fronts as a parameter store, and a prefix that spells a
strad-owned id. Every prefix must end in `-` or `_`.

### What a deposit store refuses

- **A target outside the prefixes.** A target is one prefix plus ONE segment.
  For `parameter` that segment is an environment-variable name, and for
  `secret-manager` it is the rest of a secret id. A prefix grants a directory,
  never the tree under it. Process-control names such as `NODE_OPTIONS` are
  refused as they are on the slug route.
- **Anything under `/strad/`.** strad's own namespaces go through the slug
  route and its refusals, on the deployment that owns them. The schema refuses
  such a prefix, and the route refuses such a target.
- **A store nobody declared, or one the caller's list leaves out.** A name no
  enabled secrets server declares is a 403, and so is a store the caller's
  `deposit.stores:` does not name, when the caller lists any. A store
  with no `depositStores:` entry, like the CI store, cannot be reached by any
  spelling.
- **An existing value, unless replace is asked AND allowed.** The default is
  create-only, and an existing target is a 409. `replace: true` in the body
  writes a new version, and only where the store's entry says `replace: true`.
  Otherwise it is a 403. The old versions stay. A plain (non-secret) parameter
  is never replaced with a secret. A replace also needs the store named in the
  caller's own `deposit.stores:`: an overwrite takes consent on both sides,
  never inherited from `deposit: {}`. `replace` on the slug or gateway route is a
  400, because strad's own namespaces stay create-only.
- **A read.** Existence is checked from metadata: a parameter listing, or a
  secret's resource. No answer carries a value.

### Verifying a store deposit

The receipt names the path and the version the write produced. For a replaced
secret parameter, the parameter keeps its version, and `valueVersion` (in the
tool's result, `value_version`) is the new Secret Manager version behind it.
For an independent check, use that store's own metadata: the console's store
picker on this strad shows the parameter and its timestamp, and
`gcloud secrets versions list` shows a Secret Manager secret's versions with
their times. Neither reads a value.

## Verifying a deposit

Check for the parameter and its timestamp with the `secrets` server's
`list_parameters` (a viewer can do it). Never verify a deposit by reading the
value back.

## Limits

Read [limitation #141](/limitations/) before relying on this. In brief: a
daemon restart loses every handle; capture is a heuristic that a page can
defeat; `capture_download` watches the Downloads folder rather than Chrome's
download events; a value that reached the model in some way the filter does
not cover is not caught; and the macOS halves have run only on the owner's
Mac, not in CI.

**Background tabs.** A capture is meant to run in a background tab, so it
never takes the owner's focus. Chrome does not deliver DevTools mouse input to
a hidden page: `mouseMoved` never answers, and the page's click listener never
fires. That is why the first background-tab captures on the owner's Mac timed
out after 30 seconds. hostd works around it by wrapping each click in
`Emulation.setFocusEmulationEnabled`. For that one click, the page sees itself
as visible and focused, and the click arrives with `isTrusted: true`. The tab
does not come forward, and emulation is switched off as soon as the click is
sent. A page that checks `document.visibilityState` during the click sees
`visible`. If the page still reads hidden under emulation, hostd sends no input
and the call fails at once: "The tab is hidden … Bring the tab to the front".
The taint is lifted, because nothing was clicked. Emulation is for the click only: once it is sent, the page gets `blur` and reads `hidden` again. A provider that closes its reveal dialog on blur, or puts the token only on the clipboard, can still defeat a background capture. Bring that tab forward with the browser server's `activate_tab` and capture there. The fix has been tested
against a windowed Chrome on Linux. It has not yet been tested on the owner's
Mac or through the extension route.

## Not built yet

- **A CI caller.** A second kind of caller with its own bearer and its own
  namespace fence, so a workflow can move a GitHub Actions secret into strad.
- **Rotation in strad's own store.** The slug and gateway routes stay
  create-only, so overwriting there stays in the console. Only a deposit store
  whose entry says `replace: true` can be written over.
