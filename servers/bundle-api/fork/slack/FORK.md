# slack — a fork, not a vendor copy

Everything under `servers/bundle-api/upstream/` is a vendor copy whose only
deltas are listed in `../../README.md`: other fixes go upstream, then get
re-vendored. This directory is one of three exceptions, and
it sits in `fork/` so that the difference is visible from the path.

**Forked from** [`pulsemcp/mcp-servers`](https://github.com/pulsemcp/mcp-servers)
`experimental/slack/shared`, commit
[`b1f13fedeb9be97ac03514d637a4616f760b6dee`](https://github.com/pulsemcp/mcp-servers/commit/b1f13fedeb9be97ac03514d637a4616f760b6dee)
— the source of the published `slack-workspace-mcp-server` (`com.pulsemcp/slack`)
v0.0.7. At that commit the vendored copy was byte-identical to upstream.

## Why it is forked

Seven reasons, in the order they arrived: the message format upstream describes
wrongly, the conversation type upstream cannot address at all, the file
download upstream reports as a success the caller cannot use, the feed of
new messages upstream does not have, the history and thread content
upstream cannot reach past one page, the image upstream cannot post, and the pins
upstream has no tool for.

### 1. mrkdwn is not Markdown

Slack's message format is **mrkdwn**, and mrkdwn is not Markdown. It shares
punctuation with Markdown and disagrees about what the punctuation means. The
disagreement that costs something is `~`: a tilde-delimited span is
STRIKETHROUGH.

An agent posting a travel answer in `#general` used `~` as an "approximately"
sign six times in one message — `~750 som`, `~$9`, `~5000-7000 som`, `~$23-34`.
They paired off with each other and struck through large runs of the message.
Nothing errored. `chat.postMessage` accepted the text, returned `ok`, the tool
reported success, and there was no signal at all until a human read the channel.

Upstream's three write tools describe their text parameter as

> Supports Slack markdown formatting: `*bold*`, `_italic_`, `` `code` ``,
> ` ```code blocks``` `, and `<URL|link text>`.

which calls the format markdown — the exact assumption that produces the bug —
and omits the one construct that silently wrecks a message. A description-only
change can fix that, so it is worth having upstream too; it is not worth waiting
for, because the fix has to reach a running server, and this repo owns the one
Tadas's sessions will talk to.

#### The mrkdwn delta

Four files, plus one new module. No tool is renamed and none is removed.

| File | Change |
| --- | --- |
| `src/mrkdwn.ts` | **New.** The rules as shared strings, a linter for the constructs that render wrong, and the advisory built from it. |
| `src/tools/post-message.ts` | Description leads with the mrkdwn trap; `text` param carries the rules; a successful post appends the advisory. |
| `src/tools/reply-to-thread.ts` | Same three changes. |
| `src/tools/update-message.ts` | Same three changes, plus the 4,000-character `chat.update` cap — which is what made the original message unrepairable. |
| `src/tools/upload-snippet.ts` | Documents the **opposite**: snippet content is a file body, uploaded verbatim, and no mrkdwn applies to it. |

`test/mrkdwn.test.ts` pins all of it, including the parts a careless re-vendor
would revert.

#### Advise, never rewrite

The server does **not** escape or rewrite the caller's text, and a test asserts
that the bytes handed to `chat.postMessage` are the bytes the caller passed.

`~`, `**` and `[text](url)` all have legitimate uses in a Slack message. A server
that silently edits the words a caller chose fails in exactly the way this fork
exists to prevent — quietly, with a success result — and it fails in a way the
caller cannot detect by reading the response. So the check runs after the send
and reports. Verbatim output of `mrkdwnAdvisory()` over an excerpt of the message
that started this, quoted from a real run rather than written by hand:

```
⚠️ Slack mrkdwn warning: this posted successfully, but Slack does NOT render
it the way it was written. mrkdwn is not Markdown.

• 3 tilde pair(s) — Slack has STRUCK THROUGH the text between each pair
    "750 som each ("
    "500 som pp, or 2000–3000 som ("
    "5000-7000 som for a 4x4; Dover cars run"
  mrkdwn has no backslash escape: write "approx." or "≈", or wrap the value in `backticks`.

To repair: slack_update_message with channel_id "C012AB3CDEF" and message_ts "1700000000.000100". Note that chat.update caps text at 4,000 characters — a message long enough to post is not always short enough to edit.
```

Each quoted span ENDS at the closing tilde, which is why they read as fragments:
that is exactly the run of text Slack ate. `test/mrkdwn.test.ts` pins the first
one character-for-character.

An advisory is the only in-band signal available: the message has already
posted, which is the whole shape of the failure.

#### What the linter deliberately does not report

- **Underscore italics.** `_` pairs the way `~` does, so `snake_case_name` really
  can come out italicised. But identifiers, paths and filenames carry underscores
  constantly, and a rule that fires on all of them teaches a reader to skip the
  advisory. The rule is stated in the tool description, where it costs nothing.
- **Anything inside `` ` `` or ` ``` `.** Slack resolves code spans before the
  inline delimiters, so a tilde in there is literal. Two tildes separated *only*
  by a code span still pair up, and still get reported.

### 2. Upstream cannot address a person

Upstream posts to a channel and replies in a thread. It has no tool that opens or
addresses a DM, so "tell Tadas his Claude account needs re-authenticating" had
nowhere to go but a channel — which is the wrong room for a message meant for one
person, and it is the message Zimmer needs to send when an account falls into
`needs_reauth`.

Slack's DM flow is two calls: `conversations.open` with a user ID returns a `D…`
channel, and then it is an ordinary `chat.postMessage`. Exposing those as two
tools would be the faithful translation and the worse surface — a two-step dance
around an intermediate id, for one message. So `slack_send_dm` takes a person and
some text, and the open is an implementation detail.

#### The DM delta

Four tools added, one shared resolver, six client functions. Upstream's nine
tools are untouched.

| File | Change |
| --- | --- |
| `src/tools/send-dm.ts` | **New.** `slack_send_dm` — resolve, open, post, in one call. Carries the mrkdwn rules and advisory, like every other tool that takes text. |
| `src/tools/get-dm.ts` | **New.** `slack_get_dm` — read the conversation with one person, by name or by `D…` id. |
| `src/tools/get-dms.ts` | **New.** `slack_get_dms` — list the DM conversations, most recently active first. |
| `src/tools/find-user.ts` | **New.** `slack_find_user` — turn "who is Tadas" into a user ID, and say why each candidate matched. |
| `src/tools/resolve-user.ts` | **New.** The one place a recipient becomes an id. Not a tool. |
| `src/slack-client/lib/{open-dm,get-dms,list-users,find-users,get-user,lookup-user-by-email}.ts` | **New.** One function per Slack method, in the shape the rest of `lib/` already has. |
| `src/slack-client/lib/slack-error.ts` | **New.** Carries Slack's `needed` scope into the error message. |
| `src/server.ts`, `src/types.ts`, `src/tools.ts`, `src/slack-client/slack-client.integration-mock.ts` | The interface, the shapes, the registration table, the mock. |

`test/dm.test.ts` pins it.

#### Naming a recipient

One parameter, four forms: a user ID (`U012AB3CDEF`), an email address, a handle
with or without the `@`, or a display or real name. Matching is
case-insensitive, exact beats prefix beats substring, and — as the tie-break —
a hit on a handle beats one on a display name beats one on a real name beats one
on an email.

**That second half is load-bearing.** Ranking on closeness alone lets a weak
field win on a technicality: `annoy-bot` is a prefix match for "ann" and the
Joanna whose real name contains it is only a substring match, so a comparison
that ignores WHICH field matched hands the DM to the bot and reports no
ambiguity at all.

**A recipient that is not decisively one person is an error, never a guess.** It
comes back naming the candidates with their IDs and sends nothing. Three things
count as not decisive, and each one refuses:

- a rival as close as the winner. What counts as a rival depends on how strong
  the win is: an EXACT hit is a real claim to be the person named, so only
  another exact hit on the same field ties it — but a prefix or substring hit is
  not a claim, it is a coincidence of letters, so at those ranks any
  equally-close candidate is a rival whatever field it matched on. That is the
  `annoy-bot` case: preferring the handle there would DM a bot on a technicality;
- a non-exact winner found while the directory listing was truncated, because
  the better match may sit on a page that was never read;
- a resolved account that is deactivated (`users.info` and `users.lookupByEmail`
  both return those; `users.list` does not).

This is the one place where the cheaper behaviour — take the best-sorted match —
is unacceptable. A channel post to the wrong room is embarrassing; a private
message to the wrong person is not walkable back.

The id form is `^[UW][A-Z0-9]{7,}$`, case-SENSITIVE and length-bounded, and both
halves matter: a looser `^[UW][A-Z0-9]{2,}$/i` also matches "will", "wes" and
"una" — ordinary handles this very parameter invites — and routes them down the
id path, where they resolve to a fabricated id and die at the send on a Slack
error naming nothing the caller wrote. An id that Slack answers `user_not_found`
for is refused rather than passed on; an id the directory merely could not be
READ for still sends, with the result line saying the identity is unverified.

The cost of the friendlier identifier is a directory scan (`users.list`,
paginated, filtered here — Slack has no server-side user search) and the
`users:read` scope. An email skips it via `users.lookupByEmail`, and a user ID
skips it entirely.

#### Scopes, and the one that is missing

The DM calls are gated on scopes the channel tools never needed:

| Call | Scope |
| --- | --- |
| `conversations.open` | `im:write` |
| `conversations.list?types=im` | `im:read` |
| `conversations.list?types=im,mpim` | `im:read` **and** `mpim:read` |
| `conversations.history` on a `D…` | `im:history` |
| `users.list`, `users.info` | `users:read` |
| `users.lookupByEmail` | `users:read.email` |
| `chat.postMessage` to a `D…` | `chat:write` — already held |

The token installed on the Tadasant workspace holds `im:history`, `im:read`,
`users:read` and `chat:write`, and NOT `im:write`, `mpim:read` or
`users:read.email`.

So `openDm()` treats a refusal to OPEN (`missing_scope`, `not_allowed_token_type`,
`restricted_action`) as a reason to look rather than a reason to stop: it scans
the DMs that are already open and uses the one for that user. A token that can
list an existing DM and post into it can send the message, and refusing would be
refusing work it can plainly do. The scan cannot conjure a FIRST conversation, so
when there is none the error repeats the scope Slack itself named and gives the
other way out — the recipient DMs the bot once, which opens the conversation from
their side. `HACKS.md` #59 is the whole picture.

Every one of these scans is page-capped, and a cap that stops early is reported
rather than swallowed. "No DM exists with this person" and "I stopped looking"
are different answers, and only one of them should make a caller believe a
conversation is absent — so `findDmChannel` throws instead of returning null, and
`slack_find_user` says the directory was larger than it read.

Group DMs are opt-in (`include_group_dms`, default false) for the same reason
from the other end: `mpim:read` is a second scope, and Slack fails the WHOLE
`types=im,mpim` listing without it. Defaulting it on would turn every DM listing
into an error on a token that can list one-to-one DMs perfectly well.

#### Which tier the tools land in

`slack_send_dm` is a write tool. `slack_get_dm`, `slack_get_dms` and
`slack_find_user` are read-only, and `slack_get_dm` is built so that stays true:
it resolves an EXISTING conversation with `conversations.list` rather than
calling `conversations.open`, which would create one. A read-only tier that
leaves a new row in someone's sidebar is not read-only. The `slack-readonly`
slug's allow-list in `infra/strad.staging.yaml` names all three.

### 3. A downloaded file lands where the caller is not

Upstream's `slack_download_file` writes the attachment into `tmpdir()` and
returns `Path: file://<localPath>`. That is correct for a server running as a
subprocess of its caller, which is what upstream assumes. Served through a
gateway it is not: the mount runs in its own container, so the path names nothing
the caller can open.

The failure is the same shape as the mrkdwn one — **it reports success**. A
Zimmer session asked to read a 39MB zip of tax documents attached to a Slack
message called the tool, got `File downloaded successfully` and a path, could not
read the path, and abandoned the documents for weaker evidence. Nothing errored
and nothing retried.

Slack offers no URL to hand over instead. `url_private` and
`url_private_download` both require `Authorization: Bearer <bot token>`, so
passing one through would mean passing the workspace credential. The only
unauthenticated form, `permalink_public`, is minted by `files.sharedPublicURL` —
a **user-token** method a bot token cannot call, which makes the file public to
anyone holding the link until `files.revokePublicURL` is called. Wrong on both
counts, and the second is worse than the bug.

So the fork mints its own: a short-lived, single-use signed URL, served by a
route this tree also implements.

#### The download delta

| File | Change |
| --- | --- |
| `src/download-link.ts` | **New.** Mint and verify the signed token, and the spent-nonce ledger that makes a link single-use. |
| `src/tools/download-file.ts` | Returns `download_url` + `expires_at` + a `curl` line. Writes nothing to disk. |
| `src/slack-client/lib/download-file.ts` | `downloadFile` → `openFile`: returns the live response so the bytes stream. Redirects are followed only within one origin, because undici drops the Authorization header cross-origin. Every request, the first included, goes to `https://files.slack.com` or is refused. |
| `src/server.ts` | `handleDownload` — verify, re-check with `files.info`, open the stream. Plus the `download:` option it is configured by. |
| `src/tools.ts` | Threads a third `ctx` argument to tool factories, so the twelve tools that need none keep their signatures. |

`test/download-link.test.ts` and `test/download-file.test.ts` pin it: the tool
returns a URL and never a path, a link works once, a failed GET gives the link
back, and a link minted for one slug does not verify at another.

#### Nothing is stored

The GET streams from Slack straight through to the caller. There is no temporary
file and no bucket object, so there is nothing to retain, expire or clean up —
which is the property that mattered for the documents that prompted it.

The other half of this lives outside the tree: the bundle host serves
`GET /<mount>/download/:token`, and the gateway proxies it at
`/mcp-download/<slug>/<token>`. See strad's `servers/slack-attachments` page.

### 4. Upstream has no feed of what happened

Upstream can read a channel when asked, and cannot say that something was just
posted. A trigger that fires on a new message needs that feed, and the
alternative was a second Slack client in Zimmer, polling `conversations.history`
on a cron with its own copy of the bot token. This fork serves the feed as
**MCP Events** (draft SEP-3415, poll and webhook delivery): one event type,
`message_posted`, behind `events/list`, `events/poll` and
`events/subscribe`/`events/unsubscribe`. strad core prefixes and entitles it.
See strad's `servers/events` page.

Inert unless `SLACK_APP_TOKEN`, `SLACK_EVENTS_STATE_ENCRYPTION_KEY` and strad's
shared state store (`STRAD_STATE_GCS_*`) are set: no
socket, no GCS, no Slack call, no event types listed, no extension advertised.
No existing tool changed.

| File | Change |
| --- | --- |
| `src/events/config.ts` | **New.** The six required variables — three of them the shared state store's — the `slack-events/` folder rule, and the error that names whichever are missing. |
| `src/events/normalize.ts` | **New.** One Slack message to one `message_posted` payload, or nothing: the bot's own posts, non-posting subtypes, hidden events, group DMs and `app_mention` are dropped. Also recognises the bot's own join. Event id `slack:<channel_id>:<ts>`. |
| `src/events/buffer.ts` | **New.** The ring buffer, the subscription arguments, and the cursor (a clock-based sequence, so it survives a deploy). |
| `src/events/store.ts` | **New.** The sealed buffer object (magic `SLE1`, this ingest's own key) and its heartbeating lease, in this ingest's folder of the shared bucket. |
| `src/events/state-store.ts` | **Generated.** strad's state store, vendored from `src/state/store.ts` in strad by `npm run statestore:sync`: the GCS JSON API on Node's `fetch`, the seal, the lease. Edit the source, never this copy. |
| `src/events/slack-api.ts` | **New.** `auth.test`, `apps.connections.open`, `users.conversations`, `conversations.info`, `conversations.history`, `conversations.replies`. |
| `src/events/ingest.ts` | **New.** The Socket Mode client: ack every envelope first, buffer second, backfill on every hello, read back the mention that invited the bot when it joins, stand down when the lease is lost. |
| `src/events/protocol.ts` | **New.** `events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`, and the extension, advertised only when configured. |
| `src/events/webhook/` | **New.** Webhook delivery (draft SEP-3415): the Standard Webhooks signature (`signing.ts`), the SSRF-guarded HTTPS transport (`transport.ts`), the persisted subscriptions (`registry.ts`), and verification, retries, suspension and the watermark (`delivery.ts`), and the cursor's wire form (`cursor.ts`). Generic over the event source: it is also Gmail's engine, copied into `images/bundle-google/src/events/webhook/` by `npm run eventswebhook:sync`, so edit it HERE. strad's `docs/servers/events` and `HACKS.md` #140. |
| `src/tools/events-status.ts` | **New.** `slack_events_status`, read-only. |
| `src/server.ts`, `src/tools.ts`, `src/index.ts` | One ingest per process, threaded to the status tool and the handlers; `close()` flushes the buffer. |

`test/events.test.ts` pins the event id,
what is dropped, the cursor, backfill across a restart, the inviting mention, the lease handover, and
the unconfigured mount.

### 5. Upstream reads one page, and never a thread reply

Upstream's `slack_get_channel` reads the newest page of `conversations.history`,
at most 100 messages, and says "increase message_limit" when there is more.
That page holds TOP-LEVEL messages only. A thread reply is not in it, and
neither is a file attached to a thread reply. An agent asked whether some
documents had been shared read the newest page, found nothing, and said they had
never been posted. They had been, weeks earlier, as a file in a thread reply.
Seven of the eighteen files in that channel were reachable only from inside a
thread. Nothing errored: the tool answered truthfully about the one page it read
and said nothing about what it had not.

So the delta is reach and signposting together:

| File | Change |
| --- | --- |
| `src/tools/get-channel.ts` | `cursor`, `oldest`, `latest`. Every page prints `next_cursor` when older messages exist and says that replies and their files are not in it. Each thread parent gets a `🧵 Thread:` line with its reply count and the `thread_ts` to open. |
| `src/tools/get-thread.ts` | `cursor`, for a thread longer than 200 replies. The description says replies and their files are read here. |
| `src/tools/list-files.ts` | **New.** `slack_list_files`: `files.list` by channel, user, `ts_from`/`ts_to`, types, page. Per file: name, title, type, size, uploader, time, permalink, and every message it is attached to from `shares`. For a thread reply that includes the `thread_ts`. Falls back to `files.info` (at most 25 per call) when `files.list` omits `shares`. |
| `src/tools/scan-channel.ts` | **New.** `slack_scan_channel`: a bounded substring scan over history AND the replies of each thread it passes, with a coverage report on every answer. |
| `src/tools/time-bounds.ts` | **New.** One parser for every time bound: a Slack ts, Unix seconds or an ISO date. A malformed bound is refused, because Slack answers one with an empty page. |
| `src/slack-client/lib/list-files.ts` | **New.** `files.list`, carrying Slack's `needed` scope into its error. |
| `src/server.ts`, `src/types.ts`, `src/tools.ts`, the mock | The interface, `shares`, the registration. |

`test/history-files.test.ts` pins it.

#### No search, on purpose

`search.messages` and `search.files` need a user token with `search:read`. This
mount holds a bot token, which cannot call them. So there is no search tool, and
nothing is dressed up as one. `slack_scan_channel` is a scan and says so, in its
name, its description and its result. It reads at most 2,000 top-level messages
and opens at most 200 threads per call. Every answer reports what span it
covered, whether it reached the start, which threads it did not open and why. A
"no match" therefore comes with the limits of what was read. On the first
rate-limited thread read it stops opening threads and lists the rest; any other
failed thread is named and skipped, and a failed history page ends the scan
with what it found so far and the cursor to retry from. `HACKS.md` #175.

#### Scopes

`files.list` and `files.info` need `files:read`. `conversations.history` and
`.replies` need `channels:history` and `groups:history`. All three were in the
token's last measured scope set (see the DM section above), and the live mount
already serves `slack_download_file` (`files.info`) and thread reads. No scope
change.

The two new tools are in the read-only group, and `slack-readonly` allows
them.

### 6. Upstream cannot post an image

Upstream's only upload is `slack_upload_snippet`, and it takes a string. A
coach agent that rendered a progress chart as a PNG could only post a LINK to
it — a sign-in-gated artifact URL — when what the reader wanted was the picture
in the DM. `slack_upload_file` posts bytes: an image renders inline, and it can
go into a thread with a caption.

| File | Change |
| --- | --- |
| `src/tools/upload-file.ts` | **New.** `slack_upload_file`: `channel_id`, exactly one of `source_url` and `content_base64`, and optional `filename`, `title`, `initial_comment`, `alt_text`, `thread_ts`. A caption is a message, so it carries the mrkdwn rules and gets the advisory. A missing filename is derived from the URL or from the bytes' magic number, because Slack picks the preview from the extension. |
| `src/fetch-source.ts` | **New.** The `source_url` fetch. https only, the webhook transport's `guardedLookup` (every resolved address must be globally routable, and the socket goes to the address that was checked), an IP literal checked directly, at most three redirects each re-checked, a 50 MB cap read as the body arrives, a 30 s timeout. |
| `src/slack-client/lib/upload-file.ts` | **New.** The external-upload flow over bytes: `files.getUploadURLExternal` (with `alt_txt`), the POST, `files.completeUploadExternal` (with `thread_ts`, `initial_comment`). `upload-snippet.ts` is now this with UTF-8 text. Errors carry Slack's `needed` scope. |
| `src/server.ts`, `src/tools.ts`, the mock | `uploadFile` on the interface; the tool in the `write` group; a `fetchSource` seam in `ToolContext` for tests. |

`test/upload-file.test.ts` pins it: the bytes Slack gets are the caller's, the
thread, caption and alt text reach Slack's two calls, both-or-neither sources is
refused before Slack is called, and the fetch refuses http, credentials, private
and IPv4-mapped literals, a hostname that resolves to loopback, a redirect onto
any of those, a fourth redirect, an oversized body and a server that never
answers.

**Why a URL as well as base64.** An agent that rendered a chart has it on its
own disk; the cheap way across is to upload it to the artifact store and hand
over the signed link, so the bytes never ride through the model's context as
base64. Base64 stays for small files and for bytes no URL reaches, at most
3 MB of them: core parses the `/mcp` body with a 4 MB limit, so the tool's own
cap is set below it and its error points at `source_url`.

`files.completeUploadExternal` rarely answers with a permalink, so the tool
reads one with `files.info` (`files:read`, already held) and reports the upload
as a success whether or not that read works.

#### Scopes

`files.getUploadURLExternal` and `files.completeUploadExternal` need
`files:write`, which `slack_upload_snippet` already needed and the installed
token already holds (HACKS.md #59's measured set). No scope change. A token
without it fails the call with `missing_scope — this call needs the OAuth
scope: files:write`.

### 7. Upstream cannot pin a message

An agent that posted a reference message and was asked to pin it could not, so a
person did it by hand. Three tools, each one Slack call.

| File | Change |
| --- | --- |
| `src/tools/pin-message.ts`, `src/tools/unpin-message.ts` | **New.** `slack_pin_message` and `slack_unpin_message`: `channel_id`, `message_ts`. In the `write` group. |
| `src/tools/list-pins.ts` | **New.** `slack_list_pins`: `channel_id`. Per pin: `ts`, author, who pinned it and when, the text cut at 500 characters, the permalink. In both groups, and `slack-readonly` allows it. |
| `src/slack-client/lib/pins.ts` | **New.** `pins.add`, `pins.remove`, `pins.list`. |
| `src/server.ts`, `src/types.ts`, `src/tools.ts`, the mock | The interface, `PinnedItem`, the registration. |

`test/pins.test.ts` pins it.

**A repeat is a success that says so.** Slack answers a second pin with
`already_pinned`, and an unpin of an unpinned message with `no_pin` or
`not_pinned`. The message is already how the caller asked for it, so neither is
an error. The result says nothing changed, and the unpin also points at
`slack_list_pins`, because a mistyped `ts` gets the same answer.

#### Scopes

`pins.add` and `pins.remove` need `pins:write`; `pins.list` needs `pins:read`.
An app that lacks them needs both added and a reinstall. Until then
the three calls fail with
`missing_scope — this call needs the OAuth scope: pins:write` (or `pins:read`),
and the other tools are unaffected. `HACKS.md` #198.

All twenty tools are read-only apart from upstream's five writes,
`slack_send_dm`, `slack_upload_file`, `slack_pin_message` and
`slack_unpin_message`.

## zod 4

`package.json` declares `zod: ^4.6.6`, not upstream's `^3.25.76`: every zod 3
is inside GHSA-mrhx-c7xc-m3w5, which no zod 3 release patches.
`src/events/protocol.ts` names the key schema of its two `z.record`s, which
zod 4's types require. A validation error's text follows zod 4's wording. `HACKS.md` #194.

## Re-vendoring

There is no sync script and no drift test here, because the point of `fork/` is
that it **has** drifted. To pick up upstream changes, diff
`experimental/slack/shared/src` at the new commit against this tree, apply what
is relevant by hand, re-run `npm test`, and update the commit recorded above. The
tests are the guard rail: they fail if a re-vendor drops the delta.
