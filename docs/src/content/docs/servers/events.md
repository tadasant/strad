---
title: MCP Events (draft)
description: How strad serves MCP Events — events/list, events/poll and webhook delivery through core, slug-prefixed and entitled like tools — and its five event sources, Slack's message_posted, Gmail's and WhatsApp's message_received, Linear's comments and issues, and GitHub's issues and pull requests.
---

A trigger that fires when something happens needs a feed of things that
happened. MCP Events is that feed, as an MCP extension: a server lists event
types, and a client either polls each one with a cursor or subscribes a webhook
that the server POSTs to. strad serves **poll** and **webhook** delivery, not
push (`events/stream`), and it has five event sources: Slack's
`message_posted`, behind `slack-zimmer`; Gmail's
[`message_received`](#gmail-message_received), on any gmail mount given its
own key; WhatsApp's [`message_received`](#whatsapp-message_received), on a
WhatsApp slug that switches it on; Linear's
[`comment_created`, `issue_created` and `issue_updated`](#linear-comments-and-issues),
on a Linear slug given its own key; and GitHub's
[six issue and pull request events](#github-issues-and-pull-requests), on a GitHub
slug given its own key.

:::caution
MCP Events is SEP-3415, an Extensions Track SEP. It merged on 2026-11-19, but it
is in no released MCP specification, and the wire can still change. The commit strad is built against is pinned in
`docs/mcp-events-spec-pin.md` at the repository root. See
[Limitations #131](/limitations/).
:::

## The wire

Three things, all on the ordinary `/mcp` endpoint:

- **The extension.** The `initialize` result carries
  `capabilities.extensions["io.modelcontextprotocol/events"] = {}` when a slug
  selected for the request serves events. Core does not decide that from config.
  It asks each selected upstream's own handshake, in parallel, with a 3-second
  bound per slug. A slow or failing slug counts as "no" for that request. The
  handshake is the cached connection's. For a bundle slug it is asked again on
  the first use after five minutes, so a bundle redeployed with events switched
  on is advertised within about that window, without a core restart. A
  `local-tunnel` slug is never asked: it is a machine that is often off, and
  nothing on one serves events. A slug with an `oauth:` connector is asked the
  same way. Under a store provider, on one nobody has connected yet, a failed
  `events/list` skips the slug quietly, and a failed poll or subscribe answers
  NotFound saying it is not connected yet, the way a failed tool call does.
- **`events/list`** only asks a slug whose handshake advertised events, so an
  unconfigured, offline or tools-only slug is skipped quietly. A listing that
  fails after the handshake advertised events is a fault, and exports
  `mcp.events_list_failed` at ERROR. One case is held first: nothing answered, and
  the bundle hosting the slug is not answering anything else either. A bundle
  being replaced in a deploy looks like that for some tens of seconds. Core logs
  `mcp.events_list_unreachable` at Info and asks again every ten seconds, whether
  or not a client does. It logs `mcp.events_list_recovered` when the slug answers,
  or the ERROR if it refuses or has not answered in two minutes. A third such outage in
  half an hour is the ERROR at once. The caller gets the other slugs'
  events at once either way.
- **`events/list`** `{cursor?}` returns `{events: [...]}`, the union over the
  selected slugs. Each name is prefixed `<slug>__`, like a tool:
  `slack-zimmer__message_posted`. There is one page and no `nextCursor`.
  strad's event types carry a `title` for display (`Slack message
  posted`, `Gmail message received`, `Linear comment created`). Core passes
  an upstream's `title` through unprefixed, and a client that gets none
  displays `name`.
- **`events/poll`** `{name, arguments, cursor, maxEvents?, maxAgeMs?}` returns
  `{events, cursor, truncated, hasMore, nextPollMs}`. Core strips the prefix,
  forwards the poll to that slug's upstream, and prefixes the names in the
  answer. A `null` cursor means "from now": no events, and a cursor to poll from
  next time.
- **`events/subscribe`** and **`events/unsubscribe`** are webhook mode; see
  [Webhook delivery](#webhook-delivery). Core strips the prefix and forwards
  them with a `_meta` of its own: `strad/principal`, the authenticated caller,
  and `strad/name`, the prefixed name. Whatever `_meta` the client sent is
  dropped, so no caller can subscribe as someone else.

Core holds no event state. The cursor belongs to the upstream and is opaque to
core, so a poll is one stateless round trip, like every other `/mcp` request.

The `Mcp-Method` and `Mcp-Name` headers the draft asks clients to send are
accepted. Core does not check them yet.

## Who may poll what

A poll, a subscribe or an unsubscribe is allowed for a slug the request **selected**. That is the same set a
tool call is checked against: the slugs the token is entitled to, narrowed by
`?servers=`. Anything else is Forbidden, `-32024`. That covers a slug the token
cannot reach, one it did not select, and one that does not exist. The refusal
does not say which, so it cannot be used to probe for slugs.

A slug's `tools:` policy does not apply to events. It names tools, and an event
type is not a tool. A caller that should not see a slug's events should not be
entitled to the slug.

| Error                 | Code     | When                                                               |
| --------------------- | -------- | ------------------------------------------------------------------ |
| InvalidParams         | `-32602` | the name is not `<slug>__<event>`; a bad argument; a foreign cursor |
| NotFound (`event`)    | `-32023` | the slug serves no such event type, or is not configured for events |
| Forbidden             | `-32024` | the slug is not selected for this request; a subscribe with no principal |
| ResourceExhausted     | `-32025` | the subscription cap (100), or too many verifications to one host  |
| Unsupported           | `-32026` | `events/subscribe` with a `delivery.mode` other than `webhook`     |
| CallbackEndpointError | `-32027` | the webhook endpoint failed verification; `data.reason` says how   |

An upstream's own refusal reaches the caller with its code and its message. That
matters for the one refusal every deployment sees first: a Slack mount without
its app-level token answers NotFound and names `SLACK_APP_TOKEN`.

## Slack: `message_posted`

The Slack server (`servers/bundle-api/fork/slack`) holds one Slack **Socket
Mode** connection and buffers what arrives. Socket Mode is an outbound
WebSocket, so strad needs no public route and no signing secret for it.

**The event.** A message posted in a channel, a private channel or a direct
message the bot is a member of. The event id is `slack:<channel_id>:<ts>`, which
is the dedupe key. The payload:

| Field          | Notes                                                       |
| -------------- | ----------------------------------------------------------- |
| `channel_id`   |                                                             |
| `channel_type` | `channel`, `group` (a private channel) or `im`              |
| `ts`           | the message's Slack timestamp                               |
| `thread_ts`    | present on a thread reply only; a parent is top-level       |
| `user_id`      | absent on a bot or integration post                         |
| `bot_id`, `username` | present on a bot or integration post                  |
| `is_dm`        | `channel_type` is `im`                                      |
| `mentions_bot` | the text contains `<@BOT_USER_ID>`                          |
| `permalink`    | built from the workspace URL, with no extra API call       |
| `text`         | Slack mrkdwn, cut to 4,000 characters                      |

**What is never an event.** The bot's own posts, so a trigger cannot fire on its
own reply. Edits, deletes, joins, topic changes and every hidden subtype, because
none of them is a message being posted. Group DMs.

**The arguments.** All optional, and each one only narrows. An unknown argument
is refused rather than ignored, because a filter that is silently dropped widens
a trigger.

| Argument              | Default | Narrows to                                              |
| --------------------- | ------- | ------------------------------------------------------- |
| `addressed_to_bot`    | —       | a DM to the bot, or text containing `<@BOT_USER_ID>`    |
| `channel_ids`         | —       | these conversations                                     |
| `include_dms`         | `true`  | `false` drops DMs                                       |
| `thread_ts`           | —       | that thread: its parent and its replies                 |
| `top_level_only`      | —       | messages that are not thread replies                    |
| `include_bot_authors` | `true`  | `false` drops bot and integration posts                 |

### The buffer

Events are kept for 7 days in one sealed object, beside a lease object, in
strad's [state store](/operate/state-store/): the bucket the
[WhatsApp](/servers/whatsapp/) bridge also uses, in a `slack-events/` folder of
the ingest's own.

- **Sealed.** AES-256-GCM under `SLACK_EVENTS_STATE_ENCRYPTION_KEY`, the
  ingest's own key, with the object's name as authenticated data. The bucket
  holds no readable message text.
- **One writer.** A process claims the lease when it starts, so the newest one
  owns it. A process that finds the lease is someone else's closes its socket and
  stops writing. This matters more for Slack than for WhatsApp. Slack spreads one
  app's events across all of its open Socket Mode connections, so two live
  sockets would each get half the stream.
- **Written every couple of seconds**, not per event, and on SIGTERM.
- **A heartbeat in the lease.** The owner refreshes it every 30 seconds. A
  superseded process takes the lease back once the heartbeat is 90 seconds old,
  so a newer container that dies or rolls back does not leave the feed down
  until somebody restarts the old one.
- **Merging after a write conflict re-sequences.** The other writer's events
  that are new to this buffer get fresh sequence numbers, above every cursor
  already handed out, so a client never steps over them.
- **The cursor is a sequence number** that grows with the clock, so a cursor
  from one process still works after a deploy, and after the buffer is lost.
- **`truncated: true`** means an event after the cursor was evicted, by age or
  by the 20,000-event cap.

### Backfill

Every time the socket says hello, on the first connection and on every
reconnect, the ingest re-reads each conversation the bot is in, from two minutes
before the last moment any process held a live socket. Top-level messages come
from `conversations.history`. Replies come from `conversations.replies`, which
is asked only for a parent whose latest reply falls inside the gap. The dedupe
on `channel:ts` drops what the buffer already holds.

**The gap is not given up until it has been read.** `live_through` does not
move while a backfill is owed. A conversation that fails is counted, the others
are still read, and the gap is re-read on the next pass. That pass is the
settle pass below, a retry every five minutes while the socket is up, or the
next reconnect.

It runs once more about 75 seconds after connecting. During a deploy the old
and new containers overlap, and Slack can hand some events to the old socket in
that window. The old process is about to lose the lease and will not write them,
so this second backfill picks them up.

A first-ever boot backfills nothing. "From now" is the only honest start for a
buffer that has never been live.

### The mention that invites the bot

Someone @mentions the bot in a channel it is not in, and accepts Slack's offer
to invite it. Slack sends that message as
[`app_mention`](https://docs.slack.dev/reference/events/app_mention) only. The
bot was not a member when it was posted, so there is no `message` event for it.
The ingest drops `app_mention` (see below), so it reads that message back when
the bot joins:

- **What it waits for.** The bot's own join, as either the join notice (a
  `message` with subtype `channel_join` or `group_join`) or
  `member_joined_channel`. The `message.*` subscriptions already carry the
  notice. `member_joined_channel` needs its own.
- **What it reads.** That one conversation, from 10 minutes before the join up
  to the join, threads included. `conversations.info` says what kind of conversation it is.
- **What becomes an event.** Only a message that mentions the bot. The rest of
  what was said before the bot arrived is not replayed, and neither is an older
  mention. The same rule applies when a reconnect's backfill meets a join inside
  its gap: what was said while the bot was out of the conversation, before a join
  or between a leave and the next join, is skipped.
- **Once.** The event id is the message's own `channel:ts`, so both join events,
  a reconnect and a late `message` all reach one occurrence.
- **A failed read** is retried once a minute, five reads in all. An unreadable
  thread does not cost what was read around it. `live_through` waits meanwhile, so a process
  that starts before the retries finish meets the join notice in its own backfill.
  The status tool shows the last join, how many mentions it found, and how many
  joins are still owed.

`app_mention` is not ingested, although it would carry this message. For an
ordinary mention in a joined channel Slack sends it beside the `message`, with
the same `ts` and no `channel_type`. Whichever arrived first would be the
payload, with a private channel reported as public and a group DM let in. It
also needs a scope (`app_mentions:read`) that nothing else here does.

### Webhook delivery

`message_posted` lists `delivery: ["poll", "webhook"]`. A client that would
rather be told than ask subscribes a URL, and the Slack mount POSTs each event
to it. Polling keeps working beside it, from the same buffer and in the same
cursor space, so a client can do both and use poll to catch up.

**Subscribe.** `events/subscribe` with
`{name, arguments, delivery: {mode: "webhook", url, secret}, cursor, maxAgeMs?, ttlMs?}`
answers `{id, refreshBefore, cursor, truncated}`, and on a refresh adds
`deliveryStatus` `{active, lastDeliveryAt, lastError, failedSince?}`.

- **The key** is `(principal, url, name, arguments)`, the principal being the
  one core authenticated. Calling `events/subscribe` again with the same key
  refreshes it. `id` is `sub_` plus 32 hex characters of a SHA-256 over the key:
  stable across refreshes and restarts, and not accepted as input anywhere.
- **The URL** must be `https`, carry no credentials, and not name a loopback,
  private or reserved address. Otherwise `-32602`.
- **The secret** is the client's: `whsec_` and the base64 of 24 to 64 random
  bytes. strad never generates one, never logs one and never returns one. A new
  secret on a refresh replaces the old one, and both sign for ten minutes.
- **The TTL.** `ttlMs` is a suggestion. The grant is 1 hour when it is omitted,
  at least 1 minute, and at most 24 hours. `ttlMs: null` asks for no expiry and
  gets 24 hours: strad does not grant no-expiry.
- **The cursor.** `null` starts from now. Any cursor `events/poll` handed out
  starts after it. One older than what the buffer still holds starts at the
  oldest event held, and the answer says `truncated: true`. `maxAgeMs` skips
  events older than that, and says `truncated` if it skipped any.
- **`events/unsubscribe`** `{name, arguments, delivery: {url}}` removes the
  subscription with that key. None: NotFound, `data.kind: "subscription"`.

**Verification.** Before the first delivery to a URL, strad POSTs a signed
`{"type":"verification","challenge":"<nonce>"}` while `events/subscribe` waits.
The endpoint proves it wants deliveries by answering `2xx` with
`{"challenge":"<nonce>"}`; strad compares in constant time. Anything else fails
the subscribe with `-32027` CallbackEndpointError: `data.reason` is
`challenge_failed` when the endpoint answered without the nonce (a redirect to a
login page, a login page, a `401`), or `connection_refused`, `timeout` or
`tls_error` when it did not answer. A verified `(principal, url)` stays verified
while subscribed, up to a day after its last subscribe. At most five
verifications per host per minute, then `-32025`. Challenge-echo is the only
method built: no allowlist, no `/.well-known/mcp-webhook-receiver.json`.

**Delivery.** One POST per event:

```
POST <url>
content-type: application/json
webhook-id: msg_<random>
webhook-timestamp: <unix seconds>
webhook-signature: v1,<base64 HMAC-SHA256(secret, id + "." + timestamp + "." + body)>
x-mcp-subscription-id: sub_<32 hex>

{"eventId":"slack:C…:17…","name":"slack-zimmer__message_posted","timestamp":"…","data":{…},"cursor":"v1.…"}
```

- **Signing** is [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md),
  checked in the tests against the specification's own test vector.
- **`eventId`** is the same as on the poll path, so a receiver that dedupes on
  it fires once whichever path an event arrived by.
- **`cursor`** is the watermark: every event at or before it was acknowledged
  or given up. It never runs ahead of an unacknowledged event, so it is always
  safe to persist and to poll from.
- **Retries.** Five attempts: at once, then after 30 seconds, 2½, 7½ and 14½
  minutes. The `webhook-id` stays the same and the timestamp and signature are
  new each time. An event can get a second round (below), nine attempts in all
  over about 29 minutes. `2xx` is accepted. `410` and `413` are not retried. Anything
  else is, `429` included. A request is given 10 seconds.
- **Order.** At most ten events are in flight per subscription, oldest first
  (up to twenty when ten are stuck in their last round, so that the receiver has
  something else to accept), so arrival order is close to buffer order but not guaranteed.
- **Sustained failure suspends, it does not discard.** An event whose five
  attempts all fail is given up only if the endpoint has answered since that
  event's first attempt with a `2xx`, `410` or `413`: the endpoint is up and
  refuses this one. If it answered early and has been silent since, it may have
  gone down in the middle of a burst, so an event that failed with anything but a
  `4xx` (`429` counts as a failure, not a refusal) gets one more round of
  attempts, starting 30 seconds later, and is judged on that round. If
  it has not answered at all, the subscription is suspended
  (`deliveryStatus.active: false`). Nothing is given up and the watermark holds.
  The next refresh reactivates it, and delivery resumes from the watermark, out
  of the buffer, for as long as the buffer keeps the events (7 days by default).
  A refresh reactivates whichever container it lands on: it records its time,
  and a suspension older than the last refresh does not stand.
- **`lastError`** is cleared by the next answer from the endpoint, a `2xx` or a
  deliberate `410` or `413`, so a healthy subscription refreshes with
  `lastError: null`.
- **A gap.** If the buffer evicted events the subscription had not been sent,
  strad POSTs a signed `{"type":"gap","cursor":"<fresh>"}` first, and carries on
  from the oldest event it still holds.
- **SSRF.** The host is resolved again on every attempt, every address it
  resolves to must be globally routable, and the connection is made to the
  address that was checked, with the hostname kept for TLS and `Host`. Every
  IPv4-mapped or IPv4-compatible IPv6 address is refused, in any spelling, and
  an IP-literal URL is held to the same rule.
  Redirects are never followed. A refused address is reported as
  `connection_refused`, never with the far end's own words.
- **Edge credentials.** A receiver behind an access gateway (Zimmer's sits
  behind Cloudflare Access) needs strad's credential on each request. A
  callback URL under a prefix in `SLACK_EVENTS_WEBHOOK_ACCESS_PREFIXES` gets
  `CF-Access-Client-Id` and `CF-Access-Client-Secret` from
  `ZIMMER_APPROVAL_CF_ACCESS_CLIENT_ID` and `_SECRET`, on the challenge and on
  every delivery. A prefix is a host AND a path —
  `https://zimmer.tadasant.com/webhooks/mcp_events/` — over `https` on the
  default port; a whole host is refused. A subscriber chooses its URL, so a
  token sent to any URL would be handed to whoever subscribes, and a token sent
  to any path on a host could be presented to whatever else that host's edge
  admits it to. Dot segments are resolved before the match, so a path cannot
  climb out of the prefix, and since no redirect is followed the headers cannot
  travel on.

**One engine, five sources.** Subscribe, verification, signing, retries,
suspension and the watermark are one module, written once in the Slack tree
(`fork/slack/src/events/webhook/`) and copied into the Gmail, WhatsApp, Linear and GitHub
trees by `npm run eventswebhook:sync`. CI fails if the copies drift. What differs per
source is the buffer, the matching and the payload.

**Where subscriptions live.** In `webhooks.bin`, sealed under the ingest's key
in its folder of the [state store](/operate/state-store/), beside the buffer.
Any container may write it, because a subscribe can land on one that does not
hold the lease. Only the lease holder delivers, and it re-reads the registry
every 15 seconds. A restarted container resumes delivering from the persisted
watermark with no resubscribe. Expired subscriptions are dropped.

### `slack_events_status`

A read-only tool, listed on every Slack slug. It reports the state
(`not_configured`, `connecting`, `connected`, `reconnecting`, `superseded`, …),
when the socket opened, the last backfill and how much it recovered, the last
conversation the bot joined and the mentions found before it, the buffer's
size and age, the last GCS write, and the lease. On the lease holder it lists
the webhook subscriptions: id, name, the callback's host (never its path or
secret), active or suspended, the last delivery and error, and the cursor. It
names the URL prefixes that get edge credentials, never the credential. When events
are not configured it names the missing variables. It never shows their values.

### Turning it on

The ingest needs six variables on the component serving the slug:

| Variable                            | What                                                           |
| ----------------------------------- | -------------------------------------------------------------- |
| `SLACK_APP_TOKEN`                   | the Slack app-level token, `xapp-…`, scope `connections:write` |
| `SLACK_BOT_TOKEN`                   | the bot token the tools already use                            |
| `SLACK_EVENTS_STATE_ENCRYPTION_KEY` | 32 random bytes, base64 or hex (`openssl rand -base64 32`)     |
| `STRAD_STATE_GCS_BUCKET`            | the shared [state store](/operate/state-store/) bucket         |
| `STRAD_STATE_GCS_CLIENT_EMAIL`      | its service account                                            |
| `STRAD_STATE_GCS_PRIVATE_KEY`       | that service account's `private_key`                           |

`SLACK_EVENTS_STATE_PREFIX` (default `slack-events`, and always `slack-events`
or a folder under it) and `SLACK_EVENTS_RETENTION_DAYS` (default 7, at most 30)
are optional. So are the three webhook edge-credential variables:
`SLACK_EVENTS_WEBHOOK_ACCESS_PREFIXES` (plain config, comma-separated `https`
URL prefixes with a path ending in `/`) and `ZIMMER_APPROVAL_CF_ACCESS_CLIENT_ID` / `_SECRET` (secret,
the slug's own namespace). The two token names are the ones a deployment that
already sends strad's confirmation calls through Zimmer's edge seeds per slug
(`confirmationHeaders:` on the gmail slugs): one token, one meaning — strad
calling Zimmer behind Access — under one pair of names. All three or none: a partial set turns the headers
off, says why on `slack_events_status`, and leaves polling and every other
webhook untouched.

**How they reach the container.** The first three are the slug's own. Use
`params: true` on the slug, with the `gcp-parameter-store` provider: the slug's
whole namespace lands on its component, so seeding
`/strad/prod/mcp/slack-zimmer/static/SLACK_APP_TOKEN` and
`.../SLACK_EVENTS_STATE_ENCRYPTION_KEY` in the console is the step. The three
`STRAD_STATE_GCS_*` are the deployment's, seeded once at
`/strad/prod/gateway/static/` and shared with the WhatsApp bridge. They reach
this slug only if its `env:` names them, as `"${STRAD_STATE_GCS_BUCKET}"` and
so on. Add those three references only once all three are seeded; a deploy
picks up the rest. Do **not** put any of the six behind `mayBeUnseeded:` before
they are seeded. That marks the whole slug `unconfigured` until they land,
which takes the existing Slack tools down with it.

The bucket and its service account are made in GCP by hand, once per
deployment, and are the same ones the WhatsApp bridge uses. See
[State store](/operate/state-store/) and [Limitations #131](/limitations/).

Until all six are present the mount is inert. It opens no socket, makes no
Slack or GCS call, lists no event types and does not advertise the extension.
The other Slack tools are unaffected.

On the Slack side, the app needs Socket Mode turned on, an app-level token, and
bot event subscriptions for `message.channels`, `message.groups` and `message.im`.
`member_joined_channel` is a fourth, optional one. While the socket is up it makes
[the inviting mention](#the-mention-that-invites-the-bot) independent of the join
notice, which Slack says it
[sometimes withholds](https://docs.slack.dev/reference/events/message/channel_join).
A join during a gap is found only by its notice.
It needs `channels:read` and `groups:read`, which backfill already uses.
Backfill reads with the history scopes the bot already has
(`channels:history`, `groups:history`, `im:history`) and lists its
conversations with `channels:read`, `groups:read` and `im:read`.

**One instance.** The component that holds the socket must run one instance.
The lease stops a second one from writing, but each socket still takes its share
of Slack's events until the lease check closes it.

## Gmail: `message_received`

Every gmail mount can publish `message_received`: a message arrived in the
mailbox. A mount publishes it only once it has its own key, so turning it on
for `gmail-zimmer-ro` touches no other mailbox on the bundle. Zimmer's inbox
triage trigger is the consumer it was built for, and the rules below are that
trigger's rules.

### Hearing about new mail: push, with polling as the catch-up

Gmail has a push API. `users.watch` makes Gmail publish a notification to a
Google Cloud Pub/Sub topic whenever the mailbox changes. The notification says
only that something changed (`{emailAddress, historyId}`), so the mount then
reads what changed with `users.history.list`, from the history id it stored
last time.

The last hop is a Pub/Sub **pull** subscription, which the mount long-polls.
A push subscription would POST to a public URL, and in strad that would have
to be core: a bundle has no public ingress. Core would then need an
unauthenticated route that checks Google's OIDC token and forwards to the
right bundle mount. A pull is outbound only, the way Slack's Socket Mode is,
and Pub/Sub answers it as soon as a notification is published. So a new
message is read within a few seconds of Gmail publishing it.

| Mode | Configured by | How soon a message is read | Gmail quota while idle |
| ---- | ------------- | -------------------------- | ---------------------- |
| push | `GMAIL_EVENTS_PUBSUB_TOPIC` and `_SUBSCRIPTION` | seconds | one `history.list` a minute (2 units), one `watch` a day (100) |
| poll | neither | up to 15 seconds | one `history.list` every 15 s (8 units a minute) |

Gmail allows 6,000 quota units a minute per user, so polling would not run
into a rate limit. Push wins on latency, and costs nothing while the mailbox is
quiet. In push mode the history is still read once a minute, because Gmail
says a notification can be delayed or dropped. A watch that fails (a missing
grant, a topic in the wrong project) drops the mount back to the 15-second
poll until a watch succeeds, retried every 10 minutes. The watch is renewed
once a day; Gmail stops publishing after 7 days without one.

**A history id Gmail no longer keeps** (about a week; Gmail answers 404) is
recovered by searching for mail received since 10 minutes before the last
complete read, then reading on from the mailbox's current history id. **A
first-ever boot** reads nothing older than itself.

### The event

The event id is `gmail:<message_id>`, the Gmail API message id. It is the
dedupe key, and the key Zimmer's `compare_trigger_fires` joins on. There is one
event per message, not per thread. The payload:

| Field             | Notes                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------- |
| `message_id`      | the Gmail API message id                                                                |
| `thread_id`       | the Gmail API thread id                                                                 |
| `permalink`       | `https://mail.google.com/mail/?authuser=<mailbox>#all/<message_id>`, the tools' Gmail URL |
| `from`, `to`, `subject` | the headers, cut to 1,000 characters. **Written by the sender: untrusted.**       |
| `snippet`         | Gmail's snippet of the body, cut to 500 characters. **Untrusted.**                      |
| `received_at`     | Gmail's `internalDate`, ISO 8601. Also the event's `timestamp`.                         |
| `label_ids`       | Gmail's labels when the message was read                                                |
| `is_automated`, `automated_reason` | Zimmer's automated-mail verdict; see below                             |

**What is never an event.** A message labelled `SENT`, `DRAFT`, `SPAM` or
`TRASH` when it is read, and a message From the mailbox's own address: the
same mail Zimmer's email trigger never fires on.

**The arguments.** Both optional. An unknown argument is refused.

| Argument            | Default | Narrows to                                                                 |
| ------------------- | ------- | -------------------------------------------------------------------------- |
| `query`             | —       | messages this Gmail search matches, decided by Gmail for each message      |
| `include_automated` | `false` | `true` keeps automated mail                                                |

**Automated** is Zimmer's definition, rule for rule: an `Auto-Submitted`
header with any value but `no`, a `List-Id` header, a `CATEGORY_PROMOTIONS`,
`CATEGORY_SOCIAL` or `CATEGORY_FORUMS` label, a no-reply or mail-system sender
(`no-reply@`, `mailer-daemon@`, `notifications@`, …), or an auto-reply or
bounce subject. `automated_reason` names which, never what the sender wrote.

**`query` is Gmail's own search.** strad cannot evaluate Gmail's search
language itself, so for each message it asks Gmail: the query AND the
message's own `rfc822msgid:`. The answer is remembered with the event, so a
poll's answer does not change later. Gmail's search index can trail delivery
by a few seconds. A message the index does not have yet is **undecided**: a
poll or a delivery stops just before it and picks it up once it is indexed.
After 30 minutes unindexed, it is decided as not matching, and a warning says
so. A query is decided from the moment it is first used, or from the oldest
cursor a subscriber brings, never back through the whole buffer. If the
sender's Message-ID is not one clean search token, strad checks a two-second
window around the message's receive time instead. Each answer costs 5 quota units, or 10 when the message is not a match.

### The buffer, the lease and webhooks

Slack's rules apply as they are written above: a sealed 7-day buffer
(`GMAIL_EVENTS_RETENTION_DAYS`, at most 30), a sequence-number cursor, one
reading process by lease, a superseded process answering polls from the
owner's persisted buffer, and the same webhook engine and edge-credential
rule. The folder is `gmail-events/<slug>` in the
[state store](/operate/state-store/), and everything in it is sealed under the
mount's own key. Only the lease holder calls `watch` and pulls the
subscription, so two containers never split the notifications.

### Turning it on

| Variable                            | Read under                 | What                                                                 |
| ----------------------------------- | -------------------------- | -------------------------------------------------------------------- |
| `GMAIL_EVENTS_STATE_ENCRYPTION_KEY` | the slug's own name only   | 32 random bytes, base64 or hex. Switches the ingest on.              |
| `STRAD_STATE_GCS_BUCKET`, `_CLIENT_EMAIL`, `_PRIVATE_KEY` | the usual way | the shared state store                                 |
| `GMAIL_EVENTS_PUBSUB_TOPIC`         | the slug's own name only   | optional, with the next: `projects/<project>/topics/<topic>`         |
| `GMAIL_EVENTS_PUBSUB_SUBSCRIPTION`  | the slug's own name only   | optional: `projects/<project>/subscriptions/<name>`, a pull subscription |
| `GMAIL_EVENTS_WEBHOOK_ACCESS_PREFIXES` | the slug's own name only | optional, as `SLACK_EVENTS_WEBHOOK_ACCESS_PREFIXES`, with the same two `ZIMMER_APPROVAL_CF_ACCESS_*` |

"The slug's own name only" means the bundle host ignores the bare name, so a
value set for one slug never starts an ingest on another gmail mount. The
mailbox credential is the mount's own: the ingest calls Gmail through the same
client as the tools, and works on a `gmail.readonly` consent.

For push, in Google Cloud, once:

1. A Pub/Sub topic **in the project that owns the mailbox's OAuth client**.
   Gmail refuses a watch on a topic in any other project.
2. `roles/pubsub.publisher` on that topic for
   `gmail-api-push@system.gserviceaccount.com`. An organization with
   domain-restricted sharing needs an exception for that account.
3. A **pull** subscription on the topic, and `roles/pubsub.subscriber` on it
   for the state store's service account (`STRAD_STATE_GCS_CLIENT_EMAIL`),
   which is what pulls it. No new credential.

Without the Pub/Sub pair the mount polls every 15 seconds, and everything else
works the same. A half-set or malformed pair is reported and polls.

Turn it on for **one** slug per mailbox. Each configured slug is its own
ingest with its own buffer and its own Gmail reads.

## WhatsApp: `message_received`

The WhatsApp server can publish `message_received`: a message arrived on the
paired account. It is off until the slug's `env:` sets
`WHATSAPP_EVENTS_ENABLED: "true"`. Built for Zimmer, whose only WhatsApp feed
for the account is a nightly batch sweep, so a direct message can start work as it
arrives.

### Where the events come from

The [bridge](/servers/whatsapp/) already holds the one socket on the linked
device, and WhatsApp pushes every message down it. So there is nothing to poll
upstream and no Pub/Sub: each message WhatsApp delivers live is buffered for
the tools and handed to the event in the same step. A message that arrives
while the socket is down is delivered by WhatsApp on reconnect, and becomes an
event then.

**What is never an event.** A history sync (the backlog the phone replays
after pairing, or on demand) is not new. A message this bridge sent is
Zimmer's own post: an event for it would be a self-loop. A reaction is not a
message to answer. Zimmer's WhatsApp trigger drops the last two as well. Status
updates, broadcast lists and channels are never buffered at all.

### The event

The event id is `whatsapp:<chat_id>:<message_id>`. A WhatsApp message id is
unique within its chat, not across chats, so the chat is part of the key.
There is one event per message: a burst of five messages in a group is five
events.

| Field                 | Notes                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| `message_id`          | WhatsApp's message id                                                                              |
| `chat_id`             | the chat's JID, as `whatsapp_get_messages` takes it                                                |
| `chat_name`           | the group's subject or the contact's name. **Untrusted.**                                          |
| `is_group`            | `true` for a `…@g.us` chat                                                                         |
| `sender_jid`          | a phone JID where the bridge knows it, otherwise a LID                                             |
| `sender_name`         | the contact-book name, else the push name, else the number. **Untrusted.**                         |
| `push_name`           | the name the sender's own phone attached, or `null`. **Untrusted.**                                |
| `from_me`             | sent by the paired account from its phone or another linked device                                 |
| `timestamp`           | the sender's clock, ISO 8601. Also the event's `timestamp`.                                        |
| `type`, `media_type`  | `text`, `image`, `video`, `audio`, `document`, `sticker` or `other`; `media_type` is the attachment kind or `null` |
| `text`                | the text or caption, cut to 2,000 characters. **Untrusted.** `text_truncated` says when it was cut. |
| `quoted_message_id`   | the message this one replies to, or `null`                                                         |
| `mentions_self`, `reply_to_self` | it @mentions the paired account; it replies to one of the account's messages            |

The payload is a summary. It carries no attachment and no media key: read the
chat with `whatsapp_get_messages` and a file with `whatsapp_get_attachment`.

**The arguments.** All optional. An unknown argument is refused, so a typo
cannot widen a trigger.

| Argument          | Default | Narrows to                                                                 |
| ----------------- | ------- | -------------------------------------------------------------------------- |
| `chat_ids`        | —       | these chats, as `whatsapp_list_chats` lists them (at most 100); a direct chat matches under its phone JID or its LID, where the bridge knows both |
| `include_from_me` | `false` | `true` keeps messages the account sent from its own devices                |
| `include_groups`  | `true`  | `false` is the direct-messages-only filter: one-to-one chats only          |

`include_from_me` is the name and the default of the same setting on Zimmer's
WhatsApp trigger.

### The buffer and webhooks

Slack's rules apply as written above: a 7-day buffer
(`WHATSAPP_EVENTS_RETENTION_DAYS`, at most 30), a sequence-number cursor in
arrival order rather than the sender's clock, and the same webhook engine and
edge-credential rule.

What is different is where it lives. The buffer and the webhook registry are
`events/buffer.bin` and `events/webhooks.bin` in the bridge's own folder of the
[state store](/operate/state-store/), sealed under the bridge's
`WHATSAPP_STATE_ENCRYPTION_KEY`, the key that already seals every chat it
holds. There is no separate key and no separate lease: the process holding the
bridge's lease is the one receiving messages, so it is the one that writes the
buffer and delivers. `whatsapp_logout`, and pairing a different account, wipe
the event buffer with the chats; a cursor from before reads as `truncated`.

### Turning it on

| Variable                                  | What                                                                  |
| ----------------------------------------- | --------------------------------------------------------------------- |
| `WHATSAPP_EVENTS_ENABLED`                 | `"true"` switches it on. Anything else is off.                        |
| `WHATSAPP_EVENTS_RETENTION_DAYS`          | optional, days kept, default 7, at most 30                            |
| `WHATSAPP_EVENTS_WEBHOOK_ACCESS_PREFIXES` | optional, as `SLACK_EVENTS_WEBHOOK_ACCESS_PREFIXES`, with the same two `ZIMMER_APPROVAL_CF_ACCESS_*` |

Nothing else: the bridge's key and the shared state store are already on any
slug that serves WhatsApp. A WhatsApp slug is one container's one mount, so
the switch on its `env:` is per slug.

## Linear: comments and issues

The [Linear server](/servers/linear/) publishes three event types, once its slug
has a key of its own:

| Event             | Fires when                                                         | Event id |
| ----------------- | ------------------------------------------------------------------ | -------- |
| `comment_created` | somebody comments on an issue or on a passage of its description, a reply included | `linear:comment:<comment id>` |
| `issue_created`   | somebody makes an issue                                            | `linear:issue:<issue id>` |
| `issue_updated`   | somebody changes an issue                                          | `linear:issue_history:<entry id>:<entry's updatedAt, ms>` |

**The app's own comments and changes are never events**, so a trigger cannot
fire on its own reply. The server asks Linear which user the app is before it
reads anything else. Linear sometimes credits a bot and no user, for a comment
written under a name of the app's choosing. Those are matched on the app's client
id, its record id and its name.

Also never an event: an edited comment, a comment on a document, a project or an
update, and anything from before the first time the events were switched on.
Neither is a person's edit that Linear grouped with one of the app's: an entry
the app had any part in is left out, because counting it would let a trigger
answer itself.

### Hearing about a change

| Way in | Configured by | How soon |
| ------ | ------------- | -------- |
| polling | the key alone | up to 30 seconds |
| Linear's webhook | `LINEAR_WEBHOOK_SIGNING_SECRET`, and `inboundWebhook: true` on the slug | seconds, with a poll every 2 minutes behind it |

**The webhook says that something changed, and the poll says what.** A delivery
starts the same read the poll makes: comments created and issues updated since
just before the last complete read. Nothing in the delivery becomes part of an
event. So an event has one id and one shape whichever way it was heard about, a
delivery Linear sends twice is one event, and a replayed one costs a read. The
server reads once more five seconds later, in case the first read was ahead of
Linear's own replicas.

Linear retries a failed delivery three times, after a minute, an hour and six
hours, and may then switch the webhook off. The poll is why that loses nothing.

A read is two requests, and polling alone makes about 240 an hour of the 5,000
Linear allows an app. Deliveries that keep coming space their reads out, from 2
seconds apart to 30, so an hour of bulk edits costs about what polling does. At a rate limit the server waits as long as Linear says.
After an outage it reads everything since the last complete read, back to the
retention limit.

**An issue update is a history entry.** Linear records who changed what in the
issue's history, groups edits made close together into one entry, and revises
the entry. A revised entry is a new event that lists every field the entry
covers, so one field can be named by two events.

### The payloads

Both kinds carry the issue: `issue_id`, `issue_identifier`, `issue_url`,
`issue_title` (**untrusted**, cut to 300 characters), `team_id`, `project_id` and
`state_type` (`triage`, `backlog`, `unstarted`, `started`, `completed`,
`canceled`, `duplicate`). `state_type` is the state when the event was read.

| `comment_created` adds | Notes |
| ---------------------- | ----- |
| `comment_id`, `comment_url`, `created_at` | |
| `parent_comment_id` | the thread's first comment on a reply, otherwise `null` |
| `author_id`, `author_type`, `author_name` | the type is `user`, `app` or `integration`, or `null` when Linear names nobody |
| `body` | Markdown, cut to 4,000 characters. **Untrusted.** `body_truncated` says when it was cut. |

| `issue_created` and `issue_updated` add | Notes |
| --------------------------------------- | ----- |
| `actor_id`, `actor_type`, `actor_name` | as `author_*` above |
| `changed_at` | |
| `changed_fields` | names, never values: `title`, `description`, `state`, `assignee`, `delegate`, `priority`, `estimate`, `due_date`, `project`, `project_milestone`, `cycle`, `team`, `parent`, `labels`, `sla`, `relations`, `attachment`, `releases`, `archived`, `trashed`, `converted_to_project`. Empty on `issue_created`. |

**The arguments** are the same on all three. All optional, and an unknown one is
refused.

| Argument              | Default | Narrows to |
| --------------------- | ------- | ---------- |
| `author_ids`          | —       | these Linear user ids |
| `team_ids`            | —       | issues in these teams |
| `project_ids`         | —       | issues in these projects |
| `issue_ids`           | —       | these issues, by UUID or identifier |
| `include_app_authors` | `true`  | `false` keeps what a member of the workspace did, and drops other apps, integrations and unknown authors |

### The buffer and webhooks

Slack's rules apply as written above: a sealed 7-day buffer, a sequence-number
cursor, one reading process by lease, and the same delivery engine and
edge-credential rule. The three types share one buffer and one cursor space. The
folder is `linear-events/<slug>` in the [state store](/operate/state-store/).
Subscriptions are one object per event type, `webhooks-<event>.bin`.

### Turning it on

| Variable                             | Read under               | What |
| ------------------------------------ | ------------------------ | ---- |
| `LINEAR_EVENTS_STATE_ENCRYPTION_KEY` | the slug's own name only | 32 random bytes, base64 or hex. Switches the events on. |
| `STRAD_STATE_GCS_BUCKET`, `_CLIENT_EMAIL`, `_PRIVATE_KEY` | the usual way | the shared state store |
| `LINEAR_WEBHOOK_SIGNING_SECRET`      | the slug's own name only | optional: the signing secret of the webhook in Linear |
| `LINEAR_EVENTS_RETENTION_DAYS`       | the slug's own name only | optional, days kept, default 7, at most 30 |
| `LINEAR_EVENTS_STATE_PREFIX`         | the slug's own name only | optional, the folder, always under `linear-events/` |
| `LINEAR_EVENTS_WEBHOOK_ACCESS_PREFIXES` | the slug's own name only | optional, as `SLACK_EVENTS_WEBHOOK_ACCESS_PREFIXES`, with the same two `ZIMMER_APPROVAL_CF_ACCESS_*` |

"The slug's own name only" is Gmail's rule: a value set for one slug never
starts an ingest on another. The events belong to the mount, so the slug has to
be the mount: named `linear`, or on `path: /<its own slug>`. Turn them on for one
slug per app. `get_events_status` says how it is going, and names what is missing.

**Linear's webhook** needs a public route, which a bundle does not have, so core
serves it:

```yaml
- slug: linear
  kind: supplementary-image
  # …
  inboundWebhook: true
```

1. Deploy with that field. Core then answers
   `POST https://<your gateway>/mcp-webhook/linear`.
2. In the app's settings in Linear, switch webhooks on with that URL, for
   comments and issues.
3. Seed the signing secret Linear shows as `LINEAR_WEBHOOK_SIGNING_SECRET` in the
   slug's namespace, and deploy.

Core checks nothing on that route, because Linear has no strad token to send. It
passes the raw body and `Linear-Signature` to the mount, which compares the HMAC
in constant time before it parses anything, and refuses a delivery sent more than
a minute away from now. With no signing secret it refuses every delivery. An edge
proxy in front of the gateway has to let the path through. See
[a provider's webhook](/intro/architecture/#a-providers-webhook).

## GitHub: issues and pull requests

The [GitHub server](/servers/github/) publishes six event types, once its slug has
a key of its own:

| Event                    | Fires when                                                              | Event id |
| ------------------------ | ----------------------------------------------------------------------- | -------- |
| `issue_closed`           | an issue is closed, with how: `completed`, `not_planned` or `duplicate` | `github:issue_event:<id>` |
| `issue_reopened`         | a closed issue is opened again                                          | `github:issue_event:<id>` |
| `issue_commented`        | somebody comments on an issue                                           | `github:issue_comment:<id>` |
| `pull_request_commented` | somebody comments on a pull request, or on a line of its diff           | `github:issue_comment:<id>` or `github:review_comment:<id>` |
| `pull_request_merged`    | a pull request is merged                                                | `github:issue_event:<id>` |
| `pull_request_closed`    | a pull request is closed without merging                                | `github:issue_event:<id>` |

The ids are GitHub's own. A merge is `pull_request_merged` alone, although GitHub
also records a close.

**The App's own comments are never events**, so a trigger cannot fire on its own
reply. The server asks GitHub which App it is before it reads anything else, and
leaves out comments by `<app>[bot]` and comments the App wrote for a person who
authorized it. One case gets through: a comment **on a diff** that the App wrote
with a person's authorization. GitHub credits it to the person and names no App.
This server cannot write, so any of these comes from something else that uses the
same App. If that something closes issues or merges, those are events too, with
`include_bots: true`.

Also never an event: an edit, a review's verdict and summary (read those with
`get_pull_request`), a reopened pull request, an issue being opened, and anything
from before a repository was first read. A comment in a review is an event when
the review is submitted, not when it was drafted.

### Hearing about a change

| Way in | Configured by | How soon |
| ------ | ------------- | -------- |
| polling | the key alone | up to a minute |
| the App's webhook | `GITHUB_APP_WEBHOOK_SECRET`, and `inboundWebhook: true` on the slug | seconds, with a poll every 2 minutes behind it |

**The webhook says where something changed, and the poll says what.** A delivery
starts the same read the poll makes, of the one repository it names. Nothing else
in the delivery is used. So an event has one id and one shape whichever way it was
heard about. A redelivery is recognised by its `X-GitHub-Delivery` and does
nothing. The server reads once more five seconds later, in case the first read was
ahead of GitHub's own replicas. GitHub never retries a failed delivery, and the
poll is what finds it.

A read is three requests, for the repository's issue events, issue comments and
review comments, plus one for each issue that has a new comment and one for each
new review. They are conditional, and GitHub does not count a "not modified"
answer against the rate limit, so a quiet repository costs nothing. Deliveries
that keep coming space their reads out, from 2 seconds apart to a minute.

Each repository keeps its own place. One that fails is retried on its own, a rate
limit holds back only that account's repositories, and after an outage a
repository is read from where it stopped, back to the retention limit.
`get_events_status` says how each one is going.

### The payload

| Field | Notes |
| ----- | ----- |
| `repository`, `number`, `url` | |
| `title` | **Untrusted**, cut to 300 characters |
| `author_login`, `author_type` | who opened it |
| `actor_login`, `actor_type` | who closed, reopened, merged or commented. The type is `User`, `Bot`, `Organization` or `Mannequin`; `null` when GitHub names nobody |
| `labels` | when the event was read |
| `state`, `state_reason` | on a close, reopen or merge, what that change made them. On a comment, when the event was read. The reason is `null` on a pull request |
| `occurred_at` | |
| `merged` | pull request events only |
| `comment_id`, `comment_url`, `comment_kind` | comment events only. The kind is `conversation` or `review` |
| `body`, `body_truncated` | comment events only. Markdown, cut to 4,000 characters. **Untrusted** |

**The arguments** are the same on all six. All optional, all only narrow, and an
unknown one is refused, as is a repository the server is not configured for.

| Argument       | Default | Narrows to |
| -------------- | ------- | ---------- |
| `repos`        | —       | these repositories, `owner/name` |
| `numbers`      | —       | these issue or pull request numbers |
| `issue_author` | —       | issues and pull requests this login opened. A GitHub App's login ends in `[bot]` |
| `actor_logins` | —       | what these logins did |
| `labels`       | —       | those with at least one of these labels |
| `include_bots` | `false` | `true` adds what bots and other Apps did |

"Tell me when an issue we filed is closed" is `issue_closed` with
`issue_author: "our-app[bot]"`. `include_bots` is about who did it, not who opened
it: a merge queue or an agent that closes issues is a bot, and its closes need
`include_bots: true`.

### The buffer and webhooks

Slack's rules apply as written above: a sealed 7-day buffer, a sequence-number
cursor, one reading process by lease, and the same delivery engine and
edge-credential rule. The six types share one buffer and one cursor space. The
folder is `github-events/<slug>` in the [state store](/operate/state-store/).
Subscriptions are one object per event type, `webhooks-<event>.bin`.

### Turning it on

| Variable                             | What |
| ------------------------------------ | ---- |
| `GITHUB_EVENTS_STATE_ENCRYPTION_KEY` | 32 random bytes, base64 or hex. Switches the events on. |
| `STRAD_STATE_GCS_BUCKET`, `_CLIENT_EMAIL`, `_PRIVATE_KEY` | the shared state store |
| `GITHUB_APP_WEBHOOK_SECRET`          | optional: the App's webhook secret, at least 16 characters |
| `GITHUB_EVENTS_RETENTION_DAYS`       | optional, days kept, default 7, at most 30 |
| `GITHUB_EVENTS_STATE_PREFIX`         | optional, the folder, always under `github-events/` |
| `GITHUB_EVENTS_WEBHOOK_ACCESS_PREFIXES` | optional, as `SLACK_EVENTS_WEBHOOK_ACCESS_PREFIXES`, with the same two `ZIMMER_APPROVAL_CF_ACCESS_*` |

Each `GITHUB_*` variable is read under the slug's own name only.

**The App's webhook** needs a public route, which core serves on a slug with
`inboundWebhook: true`:

1. Make a secret, `openssl rand -hex 32`, and seed it as
   `GITHUB_APP_WEBHOOK_SECRET` in the slug's namespace. Deploy with the field.
2. In the App's settings, switch the webhook on. The URL is
   `https://<your gateway>/mcp-webhook/github`, the content type
   `application/json`, and the secret is the same one.
3. Subscribe the App to four events: Issues, Issue comment, Pull request, and
   Pull request review comment.

The mount compares `X-Hub-Signature-256` with its own HMAC of the raw body, in
constant time, before it parses anything. With no secret it refuses every
delivery. GitHub signs no time, so an old delivery can be replayed by whoever has
one, and a replay costs one read. See
[a provider's webhook](/intro/architecture/#a-providers-webhook).
