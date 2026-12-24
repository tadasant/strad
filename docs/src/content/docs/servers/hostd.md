---
title: Running strad-hostd
description: Install the host daemon on a Mac, put it behind a local-tunnel slug, and see or stop what is in control of the machine.
---

`strad-hostd` serves MCP servers that operate the machine it runs on. Five are
built: a shell server, a browser server that drives the Chrome you already have
open, a computer-use server that operates apps through macOS Accessibility
without touching your mouse, a computer-use server that sees the screen and
drives the real mouse and keyboard, and a read-only Messages server that reads
your iMessage and SMS history. A sixth, `custody`, is opt-in: it captures a
credential in your browser, or generates an SSH key, and deposits it into
strad without the agent ever seeing it ([custody and deposit](/servers/hostd-custody/)). strad reaches them as
[`kind: local-tunnel`](/servers/local-tunnel-host/) slugs.
[The design page](/servers/hostd-design/) has the reasoning. To run it on any
machine with no tunnel, read `hostd/README.md`.

```mermaid
flowchart LR
  S["strad core"] -->|"CF-Access headers + Bearer key"| E["Cloudflare edge<br/>Access: Service Auth"]
  E -->|"outbound-only tunnel"| C["cloudflared<br/>(child of strad-hostd)"]
  C -->|"127.0.0.1:7311"| M["MCP listener<br/>/shell/mcp · /browser/mcp<br/>/computer-headless/mcp · /computer/mcp<br/>/messages/mcp · /custody/mcp"]
  M --> G["consent gate<br/>dialog · grants · kill switch"]
  G --> SH["shell"]
  G --> BR["browser"]
  G --> CU["custody<br/>(opt-in)"]
  CU -->|"same Chrome routes"| CH
  CU -->|"POST /_strad/deposit"| SC["strad core"]
  BR -->|"when connected"| EXT["bridge extension<br/>in the owner's Chrome<br/>(chrome.debugger)"]
  BR -.->|"else DevToolsActivePort"| CH["Chrome, over DevTools"]
  EXT -->|"ws to 127.0.0.1:7312/extension<br/>+ pairing token"| P
  G --> AX["strad-hostd-ax<br/>(its own LaunchAgent, Unix socket)"]
  AX --> ACC["Accessibility tree"]
  AX --> CG["screen capture · CGEvent input"]
  AX --> BN["banner · menu bar"]
  G --> MS["strad-hostd-messages<br/>(its own LaunchAgent, Unix socket,<br/>Full Disk Access)"]
  MS -->|"read-only"| DB["~/Library/Messages/chat.db<br/>+ Attachments"]
  P["status page<br/>127.0.0.1:7312"] -.->|"kill · disable"| G
  BN -.->|"kill · disable · owner input"| G
```

The status page is a separate listener. The tunnel's ingress names port 7311 and
nothing else, which is also why the Chrome extension connects there: its
socket, and the CRX a policy-installed Chrome fetches, are on the port nothing
outside the machine can reach. `strad-hostd-ax` and `strad-hostd-messages` are
LaunchAgents of their own that the daemon talks to over sockets in
`~/.strad-hostd`, because that is the only arrangement under which macOS
attributes their permission grants to the helper and not to `node`.

## Install

On the Mac, with Node 22.4 or newer and `cloudflared` installed
(`brew install node cloudflared`):

```bash
git clone https://github.com/tadasant/strad && cd strad
./hostd/install/install.sh --machine "My MacBook Pro" --suffix my-mbp \
  --hostname hostd.example.com
```

`--suffix` names the servers: `shell-my-mbp`, `browser-use-my-mbp-headless`,
`computer-use-my-mbp-headless`, `computer-use-my-mbp` and `imessage-my-mbp`. Those names appear in
the consent dialog, so make them the strad slugs. The script opens a browser for
`cloudflared tunnel login` the first time, creates a named tunnel called
`strad-hostd`, routes the hostname to it, and installs the LaunchAgent
`com.strad.hostd`. Leave out `--hostname` for a loopback-only daemon.

With `swift` on the Mac (`xcode-select --install`) it also builds the two
native helpers, `strad-hostd-ax` and `strad-hostd-messages`, signs them, copies
them to `~/.strad-hostd/bin`, and installs a LaunchAgent for each,
`com.strad.hostd-ax` and `com.strad.hostd-messages`. Without `swift` the
computer-use and Messages servers are served and refuse every request until
their helper exists; `--no-helper` skips the build on purpose.

Re-run it to upgrade. It keeps the config, the keys and the tunnel, and adds any
server the config predates. `./hostd/install/uninstall.sh` removes it, and
`--purge` also deletes `~/.strad-hostd`.

A re-run is built to finish with nobody at the Mac, over the shell the daemon
serves, and to leave the machine reachable when it does not:

| The service is…              | The installer…                                                                                                                                                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| loaded, plist unchanged      | runs `launchctl kickstart -k`. Nothing is unloaded, so launchd restarts it even if the installer dies on that line. This is the ordinary upgrade.                                                                           |
| not loaded                   | runs `launchctl bootstrap`, up to six times over 31 seconds.                                                                                                                                                                |
| loaded, plist changed        | hands it to a one-shot LaunchAgent, `<label>.reload`, which unloads it, waits up to 30 seconds for it to be gone, and loads it again. launchd re-runs the one-shot every 30 seconds until that works, with or without the installer. |

On an upgrade the one-shot is the only thing that unloads a service. It is not a
descendant of the daemon. Before it is armed the new plist has to pass `plutil
-lint` and the service must not be disabled, and its own bootstrap is a canary: if
launchd refuses it, the service stays loaded, running what it last started. That
is the old process, with the new build on disk, so the installer reports it. If
launchd refuses the new plist after the unload, the old plist goes back and the
service is loaded on that. `~/Library/Logs/<label>.reload.log` is its log.

A bootstrap still refused after its six tries on a service that was not loaded
arms the same one-shot, so launchd keeps trying with no installer alive. A re-run
stops whatever one-shot it finds before it starts on that service.

A helper that fails does not stop the daemon step. Each failure is printed where
it happens, again before the daemon restarts (that restart can end the shell the
installer came from), and again at the end, with a non-zero exit. A refused
`launchctl` call prints its exit code, what `launchctl error` says about it, the
process's launchd manager, the plist's mode and lint, the service's disabled
state and `launchctl print` for the service.

A build that cannot load stops the installer before it replaces the installed
one. After restarting the daemon the installer waits up to 30 seconds for a new
pid answering `/healthz` on the MCP port. If none does it rolls back to the
previous build, kept at `~/.strad-hostd/app.previous`, leaves the failed one at
`app.failed`, and exits non-zero. Only a build that has passed this check can
become `app.previous`, so a run that never confirmed its build cannot push out the
last one that worked. The check needs the installer alive: one killed by the
restart leaves the daemon loaded but unchecked.

One install runs at a time: a second exits with an error while the first is alive.

An unattended installer should still run in its own session, logging to a file,
so that it outlives the grant that started it and its exit code reaches the log.
macOS has no `setsid` binary, so use perl:

```bash
( perl -MPOSIX -e 'POSIX::setsid() != -1 or die "setsid: $!"; exec @ARGV' \
    /bin/bash -lc './hostd/install/install.sh; echo "EXIT $?"' \
    > ~/.strad-hostd/install.log 2>&1 < /dev/null & ) ; sleep 3
```

Run from the daemon's shell without that, ending the grant kills it mid-run. The
daemon's shutdown kills the process group of each command, and launchd kills the
daemon's own group; a new session is in neither.

:::caution[These steps happen on the machine, by hand]
strad's rule is that operating a feature never needs a shell on a box. This one
cannot meet it: the box is a personal laptop, and installing software on it,
answering its TCC prompts and logging it in to Cloudflare are things only its
owner can do. See [limitation #101](/limitations/). Everything after install goes
through a deploy or strad's console.
:::

## Lock the hostname

The hostname is public and discoverable from Certificate Transparency logs.
Follow [Locking the tunnel down](/servers/local-tunnel-host/#locking-the-tunnel-down): a
self-hosted Access application for the hostname, a service token, and a policy
whose action is **Service Auth**. `Allow` sends a service token to a login page.

## Sign the helper, then grant it

macOS decides who holds Accessibility and Screen Recording by the code
signature. The install signs `strad-hostd-ax` with the first of: an identity
you name (`--sign-identity` or `STRAD_HOSTD_SIGN_IDENTITY`), a Developer ID
Application certificate already in the keychain, or a self-signed certificate
called `strad-hostd-ax` that it creates in your login keychain and trusts for
code signing, which asks for your login password in a dialog once. Any of those
is stable across rebuilds; an ad-hoc signature is not, and would drop both
grants every time you upgrade.

Then grant it. `strad-hostd helper --request-access` asks the running helper
to make macOS put up its own prompts for **Accessibility** (both computer-use
servers) and **Screen & System Audio Recording** (`computer-use-*` only, for
screenshots); asking through the helper's own connection is what attributes
the prompts to the helper rather than to your terminal. Or add
`~/.strad-hostd/bin/strad-hostd-ax` by hand under both headings in System
Settings › Privacy & Security. Restart the helper afterwards:

```bash
launchctl kickstart -k gui/$(id -u)/com.strad.hostd-ax
strad-hostd helper
```

The second line reports what the helper holds. Until Accessibility is granted,
`request_control` on either computer-use server refuses with
`helper_unavailable` and shows no dialog: nothing the person at the screen can
click in ten seconds would fix it.

macOS 15 asks again, roughly monthly, whether the helper may keep recording the
screen. Every capture that does not go through the system's own picker gets
that prompt, and only the person at the Mac can answer it. A screenshot taken
while the approval has lapsed fails with `screen_recording_denied`.

## Give the Messages helper Full Disk Access

The Messages server reads `~/Library/Messages/chat.db`, which macOS lets no
program read without **Full Disk Access**. The grant goes to
`strad-hostd-messages` and to nothing else: not to `node`, not to the shell
server, not to `strad-hostd-ax`. There is no API that asks for it, so it is
one drag at the Mac:

```bash
strad-hostd messages --grant
```

That opens System Settings › Privacy & Security › Full Disk Access and shows
`~/.strad-hostd/bin/strad-hostd-messages` in Finder. Drag it into the list (or
press **+**, then ⌘⇧G and paste the path), switch it on, and restart the helper:

```bash
launchctl kickstart -k gui/$(id -u)/com.strad.hostd-messages
strad-hostd messages
```

The second line says whether `chat.db` is readable. Until it is,
`request_control` on the Messages server refuses with `helper_unavailable` and
shows no dialog. The grant is keyed on the helper's signature (identifier
`com.strad.hostd-messages`), so an upgrade signed by the same certificate keeps
it.

Two settings on the Mac decide how complete and how fresh the history is:

- **Messages in iCloud** (Messages › Settings › iMessage › Enable Messages in
  iCloud). With it on, a Mac that was asleep or off catches up when it wakes,
  and history from your other devices lands here. With it off, what arrived
  while the Mac slept may never reach it.
- **The Mac awake.** iMessage exists only on Apple hardware, and a sleeping Mac
  receives nothing. A read run while the Mac sleeps does not reach it at all:
  the tunnel is down and strad reports the slug `offline`. A nightly sweep
  needs the Mac awake when it runs (plugged in with **Prevent automatic
  sleeping when the display is off**, or `caffeinate`), or it reads the gap
  the next time it runs. An always-on Mac signed in to the same Apple ID
  removes the question.

## Let Chrome be driven

The browser server has two ways into the Chrome you use, and takes the first
that is there.

**The extension, for a machine nobody is at.** `strad-hostd extension` on the
Mac prints the install with your paths and pairing token: `chrome://extensions`
› Developer mode › Load unpacked › `~/.strad-hostd/app/extension`, then the
token pasted into its options page. It stays installed while developer mode
does, and shows a "started debugging this browser" bar on each tab it
attaches unless Chrome runs with `--silent-debugger-extension-api`. The daemon
must be running, and the status page says "Chrome extension: connected" once
it is paired. The command also writes a configuration profile that
force-installs the extension from the daemon with the token in managed
storage, for a Mac Chrome considers managed: on a personal Mac Chrome filters
a force-install from outside the Web Store as a sensitive policy and installs
nothing, so that file is for an MDM-enrolled or domain-bound machine only.

**DevTools, otherwise.** Open `chrome://inspect/#remote-debugging` and turn on
remote debugging for the running browser (Chrome 144 or newer). Chrome asks
"Allow remote debugging?" each time the daemon connects, and only a person can
answer, so this route cannot run unattended. Launching Chrome with
`--remote-debugging-port` does not work for your default profile: Chrome has
ignored that flag there since version 136, without an error.

:::caution[What the extension hands over]
With it installed, every account that Chrome is signed in to can be driven by
anything that holds a browser key and gets past the consent dialog, with no
prompt from Chrome. Under the unattended setting below, the dialog refuses
nothing. A prompt injection in one agent's page reaches all of those accounts.
What remains is the daemon's: a key per server, a grant per task, the audit
log, and the kill switch, which also detaches the debugger from every tab.
Keep these slugs `admin`-only. See [limitation #112](/limitations/).
:::

## Register the slugs

One entry per server. They share the hostname and differ by path and by key:

```yaml
- slug: shell-my-mbp
  kind: local-tunnel
  url: https://hostd.example.com/shell/mcp
  entitlements: [admin]
  timeoutMs: 330000
  headers:
    CF-Access-Client-Id: "${HOSTD_CF_ACCESS_CLIENT_ID}"
    CF-Access-Client-Secret: "${HOSTD_CF_ACCESS_CLIENT_SECRET}"
    Authorization: "Bearer ${HOSTD_SHELL_KEY}"
  recovery:
    machine: "My MacBook Pro"
    commands:
      - "launchctl kickstart -k gui/$(id -u)/com.strad.hostd"
    notes: "Check http://127.0.0.1:7312 on that machine: if it says remote control is OFF, its owner switched it off on purpose."
```

`timeoutMs` is above the default because `run_command` can wait up to 300
seconds. It does not slow a listing down: strad
[bounds those separately](/intro/architecture/#a-local-tunnel-listing-that-times-out-asks-whether-the-machine-is-there).
The computer-use servers are `/computer-headless/mcp` and
`/computer/mcp`, with the default timeout. The Messages server is
`/messages/mcp` (`imessage-my-mbp`), with the default timeout and the same
headers: its own `Authorization: Bearer` key, the shared Access token. No
tunnel or Access change is needed for it, because the tunnel routes every path
on the daemon's port. `strad-hostd keys` on the Mac prints
each server's bearer key. Seed it, and the Access token's id and secret, under
that slug's `static/` namespace at `/ui/secrets` **before** the config that
references them deploys: an unset `${NAME}` fails the render, and the render is
the whole spec.

The custody server is `/custody/mcp` (`custody-my-mbp`). Its entry also
carries a `deposit:` block, which is what lets it write secrets into strad.
[Custody and deposit](/servers/hostd-custody/) covers that entry and the
on-Mac step, `strad-hostd add custody`. The installer does not enable it.

Keep these slugs `admin`-only unless you have read
[what entitlement means here](/servers/hostd-design/#security-model).

## Using it

Every server starts the same way:

1. `request_control` with a `purpose` of at most two sentences. A dialog appears
   on the machine and the call blocks for up to ten seconds. Only a mouse
   click on **Allow**, **Reject** or **Disallow and cool down** answers it: no
   key does, so someone typing in another app when it appears cannot decide it
   by accident. Pass the optional `session` too — the URL of the session you
   act for (`https://…/sessions/1234`), or an id or title — and the banner
   says whose work this is, as `says it's for: zimmer.example.com · session
   1234 ↗`, linked only when it is an https URL (its query and fragment are
   dropped, and the host is always in the label). It is the caller's own
   claim, shown as one: nothing on the wire carries who is calling, and it
   grants nothing.
2. Pass the returned `grant_id` to every other tool.
3. `end_control` when done.

A plain **Reject** refuses that one request and nothing more: the next
`request_control` gets a fresh dialog. A server is held off, with no dialog, for
`consent.rejectCooldownSeconds` (60) only when you kill one of its grants or
answer **Disallow and cool down**; it is refused as `cooldown` until then.

An unanswered dialog is a **denial** by default. To let requests through when
nobody objects, set `"consent": { "onTimeout": "allow" }` in
`~/.strad-hostd/config.json` and restart. Read the design page's consent section
first: with that setting and nobody at the screen, the dialog protects nothing.

### What a read takes out

`read_page` and `evaluate_script` redact token-shaped values before the result
leaves the Mac, because a page that lists credentials in full (an API-tokens
settings page, a project's DSN) is otherwise a read away from a transcript.
Each one becomes `[redacted:token]`, and the result gains
`"redacted": <count>` with a note saying so. What counts as token-shaped:

- a known prefix: `ghp_`/`gho_`/`ghs_`…, `github_pat_`, `xox[abposr]-`,
  `xapp-`, `sk-` (OpenAI, Anthropic, OpenRouter), `glpat-` and GitLab's other
  prefixes, `sk_live_`/`rk_live_`, `whsec_`, `lin_api_`, `sntrys_`/`sntryu_`,
  `AKIA`/`ASIA`, `AIza`, `ya29.`, `GOCSPX-`, `npm_`, `hf_`, `dop_v1_`,
  Airtable's `pat…`, Shopify's `shpat_`, 1Password's `ops_`, Telegram bot
  tokens, SendGrid's `SG.`, Twilio's `SK…`, Replicate's `r8_`, Grafana's
  `glsa_`, and JWTs;
- a URL's userinfo when it has a password or a key-length user, which is a
  Sentry or GlitchTip DSN and a `postgres://user:pass@` string;
- a PEM block, or a BEGIN line followed by base64 to the end of the page (a
  BEGIN line quoted in prose is left);
- a value right after a word that names one (`token:`, `"api_key": "…"`,
  `"access_token": "…"`, `refreshToken=…`, `Bearer …`);
- 48 or more hex characters (a GlitchTip or legacy Sentry token is 64; a git
  SHA, at 40, is left alone, and so is a `sha256:` digest);
- 40 or more base64 characters that look random: upper and lower case, digits,
  and high per-character entropy. In a URL path only the random-looking
  segment goes, so `docs.google.com/document/d/[redacted:token]/edit` keeps
  its host.

`read_page`'s `elements` format keeps each `selector` verbatim, since
`click_element` needs it, and judges an `href` (and `read_page`'s own `url`)
by its query and fragment only, so a link with a random id in its path still
works. Redaction runs before `max_chars` clips, and before an element's label
is cut to 80 characters, so a clip cannot halve a token into pieces too short
to recognise. A page's exception text, which `evaluate_script` and `read_page`
return on failure, is redacted too.

On a **credential page** the browser server does not read at all: `read_page`
`text` and `html` and `evaluate_script` are refused, and `elements` still
lists buttons. The defaults are GlitchTip's `/profile/auth-tokens`, Sentry's
`/settings/…auth-tokens`, GitHub's `/settings/tokens` and
`/settings/personal-access-tokens`, GitLab's personal access tokens page, and
the API-key pages of DigitalOcean, Stripe, OpenAI, Anthropic and Cloudflare.
`browser.credentialPages` in `~/.strad-hostd/config.json` replaces the list
(URL globs, `*` for any run of characters); `[]` turns the refusal off and
leaves redaction on.

This is a heuristic ([limitation #164](/limitations/)). A credential with no
known prefix, too short, or not random enough passes through. To take a
credential, use [custody](/servers/hostd-custody/), whose capture tools never
return a value and are not touched by any of this.

### Copying a secret a page shows once

A console that mints a token (GitHub's new-token page, say) shows it once,
behind a copy button. Use `click_element` on that button. Its click is a real
mouse event, sent with focus emulation on, so the page's own
`navigator.clipboard.writeText` runs as if the owner had clicked: the value goes
to the Mac's clipboard and the result says only `{"clicked":"button","url":…}`.
From there, a step on the shell server can pipe `pbpaste` into wherever the
value belongs and then clear the clipboard. Do not read the value with
`read_page`, `evaluate_script` or `take_screenshot`, and do not read the clipboard back through
any tool: the point of the copy is that the value never reaches a transcript.
`evaluate_script` can click too, but it does not turn on focus emulation, so a
background tab refuses the write.

To DEPOSIT such a secret into strad, do not use this route: the shell is
refused while custody holds anything. Use custody's
[`capture_copy`](/servers/hostd-custody/), which clicks the Copy button itself
and takes the value into a handle before it reaches the clipboard.

A page that carries a password manager's overlay works the same way. Chrome
will not let an extension debug a tab that holds another extension's frame, so
the bridge takes those frames out of the page while it is attached and puts
them back afterwards ([limitation #149](/limitations/)).

The browser server cannot sign in with a passkey or security key. Neither
backend sends anything in the DevTools `WebAuthn` domain, which is the one that
could stand in for an authenticator, and Chrome's passkey sheet is browser UI
that page input does not reach. The computer-use servers drive real input on
the Mac, and nothing but the consent dialog keeps them off that sheet. The
ceremony itself still needs the owner's fingerprint, device or key.

### Reading Messages

`imessage-*` serves three tools after the three control tools, all read-only:
`imessage_list_chats`, `imessage_get_messages` and `imessage_get_attachment`.
It cannot send, and reading marks nothing as read.

`imessage_get_messages` pages by `rowid`, the database's own row number, which
only grows. Pass the `next_after_rowid` of the last call as `after_rowid` and
you get exactly the message rows stored since, in the order this Mac stored
them, across every chat or within one. That is the cursor a nightly sweep
stores. Two things it does not give you: chronological order (messages a woken
Mac syncs from iCloud get new rowids, so `sent_at` can go backwards across a
page), and an edit or unsend made later to a message the sweep already read.
Without a cursor you get the newest messages, and `before_rowid` pages back
from there. A cursor past every rowid the database has ever handed out comes
back with a `warning`, because it means the database was rebuilt and its
numbering restarted.

Senders are phone numbers and email addresses, and each comes with the name
your Contacts on the Mac give it: `sender_name` on a message, `name` on each
of a chat's `participants`. A number matches on E.164, with the Mac's region
supplying a country code the contact or the handle lacks; an email matches
lowercased. No match leaves the name `null` and the handle as it was. The
names come from Contacts' own files, read under the same Full Disk Access
grant, so there is no second prompt; the book is re-read every ten minutes,
and when it cannot be read the result carries a `contacts_warning`: names are
`null` if the book has never been read, or the last read's if a re-read
failed. A short code (fewer than seven digits) is never named. Attachments come back by `attachment_id`; HEIC, HEIF and TIFF
photos, and any JPEG, PNG or WebP over 3.5 MB, are converted to a JPEG at most
2048 pixels on a side on the Mac, and anything else comes back as a file with
its MIME type. An attachment Messages in iCloud has not downloaded to this
Mac is an error saying so.

`init` and `add` write `"onTimeout": "allow"` on this server alone, so a read
with nobody at the screen is granted when the dialog's window closes. The
dialog still shows, the grant still notifies and is audited, and the kill
switch still ends it; the rest of the machine keeps `deny`. Set it to `"deny"`
under `capabilities.messages` in `~/.strad-hostd/config.json` to require
someone at the screen.

### Unattended

The configuration for a Mac nobody is sitting at, all of it:

```json
{ "consent": { "onTimeout": "allow", "windowSeconds": 3 } }
```

plus the extension above. Three seconds is the shortest window the daemon
accepts. Every `request_control` then succeeds after three seconds unless
someone happens to be there to reject it, and `approved_by` says `"timeout"`.
The default stays `deny`; this is the owner's setting, in a file only they can
write.

## Several sessions from the same Mac

Claude Code sessions on the Mac itself reach the same daemon over HTTP, each
with a key of its own, rather than each spawning a `stdio` process: a `stdio`
process cannot use the extension, and on a Mac with the helper's LaunchAgent
installed it cannot reach the helper either, which takes one controller.

```bash
strad-hostd key add browser claude-1
claude mcp add --transport http hostd-browser http://127.0.0.1:7311/browser/mcp \
  --header "Authorization: Bearer <the key it printed>"
```

One `key add` per session and per server; the daemon picks a new key up at
once. The dialog and the status page show the client's name after the
server's, so a grant reads `browser-use-my-mbp-headless (claude-1)`. Grants are
independent: several sessions can hold the browser at once, they share one
`chrome.debugger` attachment per tab, and a tab one grant opened is not
closable by another. `key revoke browser claude-1` ends that session's access
without touching the rest.

The two computer-use servers differ on one axis. `computer-use-*-headless`
reads and operates apps through the Accessibility tree: `read_ui_tree` shows a
window's buttons, fields and menus with ids, `perform_action` presses one,
`set_value` fills one, and the mouse never moves. Its dialog is the ordinary
one. `computer-use-*` takes the machine: `take_screenshot`, then `click`,
`type_text` and `press_keys` on the real cursor and keyboard. Its dialog says
so, its banner is red, and your first key or click ends the grant.

## See it, stop it, turn it off

| | |
| --- | --- |
| What is in control right now | `http://127.0.0.1:7312`, or `strad-hostd status` |
| Stop one grant and what it started | the grant's **Kill** button, or `strad-hostd kill <grant_id>` |
| Keep a server from asking again for a minute | **Kill** its grant (any of the kill routes above, or the banner's), or answer its dialog with **Disallow and cool down** |
| Turn everything off | **Disable everything**, `strad-hostd disable`, or `touch ~/.strad-hostd/DISABLED` |
| Turn it back on | **Turn back on**, or `strad-hostd enable` |
| Whether the Chrome extension is paired | the status page's header, `strad-hostd status`, or `get_control_status` |

The machine posts a notification when a grant starts and when it ends, naming
the server and the purpose. With the helper installed, a banner also sits at
the top of the screen for the life of every grant, on every Space and above
every window. Orange means background control (shell, browser, Accessibility,
Messages); red means the mouse and keyboard are taken, and any key or click you
make ends that grant — with the banner shown or put away. It has three sizes,
or it can be put away into the menu bar, and the helper remembers your pick for
the next grant:

| Size | What it shows |
| --- | --- |
| **Hidden** (**Minimize**) | nothing on screen: the banner is put away into the menu bar, and the menu-bar icon's **Show banner** brings it back as compact or details, whichever you used last |
| **Sliver** | a fixed-width pill: how many grants, the tool running now, **Show** (compact or details, whichever you used last), **Hide** (into the menu bar) and **Kill** |
| **Compact** (the default) | each grant's server, the session it says it acts for, its whole purpose, and ONE line for what it is doing — `▶ run_command: npm test — running 12s`, plus how many more calls or left-running commands there are — with **Details**, **Minimize**, **Kill** and **Disable everything**, and a **Kill** per grant when there is more than one |
| **Details** | adds, per grant, when it started, when it expires and how many calls it has made, up to three calls in flight and three shell commands still running after the call that started them returned (with the count of any more), the last five calls with ✓ or ✗ and how long each took, and a **Kill** per grant |

**Kill** is on the three sizes, and in the menu bar whatever the banner is
doing. The menu-bar icon carries the same state: a dashed circle when nobody
has control, a power symbol when everything is disabled, and while a grant is
in force the grant's colour and count — radio waves for background control, a
moving cursor for the mouse and keyboard. While a call is running, or a
command a call started is still running, the icon ANIMATES (the waves fill
outward; the cursor clicks), four frames a second, and it holds still between
calls. With **Reduce motion** on in Accessibility settings it does not
animate; `defaults write strad-hostd-ax statusIconAnimation never` (or
`always`, or `auto`, the default) overrides that either way.
The icon is a status item named `strad-hostd`, owned by the bundle identifier
`com.strad.hostd-ax` that is linked into the helper's binary, so macOS and a
menu-bar manager such as Bartender remember its position and whether it is
shown across every restart of the helper. To keep it always in view, allow
**strad-hostd-ax** under System Settings › Menu Bar › **Allow in the Menu Bar**,
⌘-drag it toward the right end of the menu bar, past the notch, and put it in
Bartender's shown section.
Its menu has **Show banner** when the banner is put away, a Kill per grant with
its session and current call, and the four choices. The text of a
call is caller-authored, so before it reaches the screen the daemon scrubs
the obvious secrets — `Authorization` and cookie headers, `password=`-shaped
pairs, credential-looking flags, `curl -u` passwords, URL userinfo,
well-known token prefixes, JWTs, private keys, long opaque runs — and caps it
at 240 characters. Text typed or set into a field (`type_text`, `set_value`)
is shown only as its length. That is a heuristic: a password passed as a bare
word in a shell command is shown as written. The audit log, the status
page and the grant notifications get the same scrubbing, after an exact pass
described below. The banner is part of the screen, so a
screenshot a foreground grant takes includes it: in compact that is every
grant's purpose, session and current call, and in **Details** the rest. In
compact the banner's height changes only when a grant starts or ends, not per
call; it is still taller than a single line, and **Minimize** (put away) and
the sliver are what stay out of a foreground grant's way.

The daemon re-sends the banner's state every two seconds, and whenever a call
starts or finishes, so a
helper that restarts redraws it on the next tick, and the helper acts for one
connection only: it refuses to read a tree, capture the screen or post input
unless the daemon that reported the grants is the one asking, and unless a
grant that covers it is in force.

That is a gate against the daemon's own bugs and against another process
driving the helper around the grant table while the daemon is up. It is not a
privilege boundary. A command run through the shell slug runs as you, and can
stop the daemon, edit `~/.strad-hostd/config.json`, unload either LaunchAgent
or replace the helper — which is the shell slug's blast radius, and why it
stays `admin`-only.

Disabling ends every grant, kills what they started, detaches the Chrome
extension from every tab, stops the tunnel, and survives a reboot. A `touch`ed file takes effect within two seconds. A command
that moved itself into a new session (`setsid`, a launchd job) is out of reach of
all of these: this is an unsandboxed shell. strad then reports the slugs `offline`.

`~/.strad-hostd/audit.jsonl` records each request, decision and tool call,
including the commands that ran. It stays on the machine, and it never holds
a custody value or a daemon key; other text is scrubbed by shape. Every entry
is redacted before it is written, and the same redaction applies to the
status page (its activity table, purposes, running commands and calls, and
`/state.json`), to the banner's call text, to the grant notifications that
Notification Center keeps, and to the daemon's own log lines (the exact pass
only). It runs in two passes. The first is exact: every
value custody holds or has just deposited is replaced by `[secret h_…]`,
naming the handle, and every key the daemon holds is replaced by name (each
server and client key, each custody destination key, and the deposit bearer
derived from it). The second is the banner's shape scrubber, which a summary
made only of ids (a deposit, a tab or handle id) skips so that a long variable
name stays readable. Text typed or set into a field is recorded as its length
only. A password passed as a bare word in a shell command is still recorded as
written. A deposit is recorded as
`deposit: h_… → destination:slug/VARIABLE` (`deposit: h_….field → …` for a
`json_field` deposit), so the record still shows which secret went where, and
when.

The first time a daemon with this redaction starts, it rewrites what an older
daemon left on disk, once: `audit.jsonl`, where every free-text tool summary
(a command, a script, a URL, a selector, typed text) is cut to the tool's name,
every purpose is removed, and everything else is scrubbed as above (a line
the new daemon wrote is stamped and left alone), and the launchd logs
`~/Library/Logs/com.strad.hostd.{out,err}.log`, scrubbed line by line.
`~/.strad-hostd/at-rest-redaction` records that it ran. Overwriting a file on
APFS does not erase the old blocks, and an earlier Time Machine backup or
local snapshot still has the old file, so a secret an older daemon recorded
should be treated as exposed on that disk (`HACKS.md` #168).
