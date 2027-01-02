# WhatsApp MCP server

strad's WhatsApp server is also the long-lived WhatsApp client behind it: ONE
**linked device** of one real account, driven by
[Baileys](https://github.com/WhiskeySockets/Baileys), that sits in chats the
account is in — including a group someone created on their phone — buffers what
it sees, and posts as the account.

The full page, with setup and operations, is `docs/servers/whatsapp` on the
docs site. This file is what someone working in the tree needs.

## Unofficial, and said so

WhatsApp's Cloud API cannot join a group a consumer created, so the only way in
is the multi-device protocol WhatsApp Web speaks. Automating an account that way
is against WhatsApp's Terms of Service and the account can be banned. Every tool
description says this. Sending is human-paced (typing indicator, 3 s spacing,
refused past 6/minute or 60/hour) to keep the risk down, not to remove it.

## Tools

| Tool                    | Group     |                                                        |
| ----------------------- | --------- | ------------------------------------------------------ |
| `whatsapp_status`       | readonly  | `connected && paired` is the only healthy state         |
| `whatsapp_list_chats`   | readonly  | where a chat id (JID) comes from                        |
| `whatsapp_get_messages` | readonly  | the buffer, oldest first; `after` is an inclusive cursor |
| `whatsapp_get_attachment` | readonly | one message's file: PDF text, an image block, a one-time link |
| `whatsapp_send_message` | readwrite | posts AS the account; recorded `sent_by_bridge: true`   |
| `whatsapp_delete_message` | readwrite | delete the account's own message for everyone, within two days |
| `whatsapp_get_group`    | readonly  | one group live: settings, members, roles, join requests  |
| `whatsapp_create_group` | readwrite | create and set up a group; the name is the retry key     |
| `whatsapp_update_group` | readwrite | name, description, settings; sends only what differs     |
| `whatsapp_add_group_members` | readwrite | add 1-5 people by number, rationed, one answer each |
| `whatsapp_set_group_admin` | readwrite | make a member an admin, or undo it                    |
| `whatsapp_review_join_requests` | readwrite | approve or reject people waiting to join         |
| `whatsapp_get_group_invite` | readwrite | the invite link: a read, but anyone holding it can join |
| `whatsapp_revoke_group_invite` | readwrite | kill the link you name, get a new one             |
| `whatsapp_pin_message`  | readwrite | pin or unpin for 24h, 7d or 30d                          |
| `whatsapp_pair`         | admin     | a pairing code, or `{"method":"qr"}` a QR PNG — no shell |
| `whatsapp_logout`       | admin     | unlink and delete everything persisted                  |

The eight readwrite group tools refuse unless `WHATSAPP_GROUP_ADMIN_ENABLED` is
exactly `true`. They are listed either way.

The names and shapes are a contract with Zimmer's `whatsapp` trigger, which
polls `whatsapp_get_messages` every minute. Do not rename a tool or a field
without changing Zimmer in step. `servers/bundle/scripts/smoke.mjs` pins the seventeen
names against the built image.

## Environment

Required: `WHATSAPP_STATE_ENCRYPTION_KEY` (32 bytes, base64 or hex), this
server's own; and strad's shared state store, `STRAD_STATE_GCS_BUCKET`,
`STRAD_STATE_GCS_CLIENT_EMAIL`, `STRAD_STATE_GCS_PRIVATE_KEY` (strad's
`docs/operate/state-store`). The legacy `WHATSAPP_GCS_BUCKET`,
`WHATSAPP_GCS_CLIENT_EMAIL`, `WHATSAPP_GCS_PRIVATE_KEY` and `WHATSAPP_GCS_PREFIX`
are read when their successors are unset; two names that disagree about the
bucket or the folder are refused (`HACKS.md` #138).
Optional: `WHATSAPP_STATE_PREFIX` (default `whatsapp`; must be `whatsapp` or a
folder under it),
`WHATSAPP_BUFFER_MAX_MESSAGES` (1000), `WHATSAPP_BUFFER_MAX_AGE_DAYS` (30),
`WHATSAPP_GROUP_ADMIN_ENABLED` (off unless exactly `true`: lets the group tools
write),
`WHATSAPP_PUBLIC_SLUG` — the gateway slug attachment download links are
addressed to. Unset (or outside strad, with no `STRAD_PUBLIC_URL` /
`STRAD_INTERNAL_TOKEN`), attachments are still read and the result says why
there is no link.

There is no device-name variable. The pairing identity is Baileys'
`Browsers.macOS("Chrome")` preset (`PAIRING_BROWSER` in `src/socket.ts`), so the
phone lists the device as Chrome on Mac OS: a custom OS name is what the phone
refuses a pairing code over ("Couldn't link device").

The MCP Events `message_received` event (`src/events/`) is off unless
`WHATSAPP_EVENTS_ENABLED` is `true`. With it: `WHATSAPP_EVENTS_RETENTION_DAYS`
(7), and `WHATSAPP_EVENTS_WEBHOOK_ACCESS_PREFIXES` with
`ZIMMER_APPROVAL_CF_ACCESS_CLIENT_ID` / `_SECRET` for a webhook behind
Cloudflare Access. It needs nothing else: its buffer is sealed under this
server's own key, in this server's folder. strad's `docs/servers/events` has
the event.

Missing any required variable is a supported state: the tools list and every
call fails naming what is missing, and the server never opens a socket. That is
every bundle container except the one this slug is bundled onto.

## Layout

| File              | What it owns                                                                     |
| ----------------- | -------------------------------------------------------------------------------- |
| `src/socket.ts`   | the ONLY Baileys import (lazy), the `WaSocket` seam, the in-memory auth state, the CDN downloader |
| `src/bridge.ts`   | lifecycle: start, pair, reconnect/backoff, ingest, flush, the tool operations     |
| `src/normalize.ts`| wire message → buffered record; which messages exist, `type`, `text`, quotes, the media descriptor |
| `src/attachment.ts`| attachment metadata, the size/time caps, PDF text (`unpdf`)                     |
| `src/download-link.ts`| the sealed single-use download token                                         |
| `src/buffer.ts`   | per-chat buffer, caps, the `after`/`has_more` read, sticky `sent_by_bridge`      |
| `src/store.ts`    | what is persisted where, the lease, conditional auth writes                       |
| `src/crypto.ts`   | this server's seal format (`WAS1`, its key) over the shared AES-256-GCM          |
| `src/state-store.ts`| GENERATED from strad's `src/state/store.ts` (`npm run statestore:sync`): GCS, the in-memory double, the seal, the lease. Never edit the copy |
| `src/pacing.ts`   | human-paced sending                                                               |
| `src/groups.ts`   | running a group: the switch, the add caps and their ledger, retries, reading back |
| `src/events/`     | `message_received`: the arguments and buffer, the payload, the sealed objects, the handlers. `events/webhook/` is GENERATED (`npm run eventswebhook:sync`) from the Slack tree; never edit the copy |

## One instance

Two processes on one linked device kick each other off and both write its Signal
state. The component must not scale (the renderer refuses `instanceCount > 1`
for a bundle serving `/whatsapp`); the lease in `store.ts` handles the overlap a
deploy creates anyway. Read the header of `src/store.ts` before changing how
state is written.

## Tests

```
cd servers/whatsapp && npm test
```

Vitest over the TypeScript sources, run on every PR by the `servers (whatsapp)`
CI leg. The server tests drive the tools through a real MCP client against a
fake socket (`test/fake-socket.ts`) and an in-memory GCS with real generation
preconditions: pairing and the 515 restart, restore after a restart, the
get_messages cursor, the `_self` flags against a phone JID and a LID, edits and
deletes, history sync, `sent_by_bridge` surviving an echo, pacing refusals, two
processes on one account, 401 and 440, logout, a state sealed under another
key, and no configuration; attachments (`test/attachments.test.ts`) — the
descriptor kept live and from history sync and across a restart, a PDF's text,
an image block, the single-use link, an expired copy re-uploaded by the phone,
the size and time caps, a re-upload the phone never answers, a media URL off
WhatsApp's hosts, a tampered file, a dropped CDN connection, a history copy
that must not undo an edit, and a pre-descriptor message recovered from the
phone — against a local stand-in for
WhatsApp's CDN serving really encrypted bytes; a send that fails after delivery, overlapping pair
calls, logout racing a flush, a message held through a chat-load failure, and
403. The auth-state round trip runs against real Baileys, the console guard
against real libsignal, and `GcsBlobStore` — strad's own GCS JSON-API client on Node's
`fetch` — against a local stand-in for the JSON API and the token endpoint
(`test/gcs.test.ts`). That is what checks that a read reports the generation a
later conditional write needs, that the signed JWT verifies, and that a body
cut off mid-read is retried.
The group tools (`test/groups.test.ts`) run against `FakeGroupServer`, which
refuses and times out the way Baileys surfaces each: a refusal is an error whose
`data` is WhatsApp's code, and a timeout is an empty answer. Covered: the whole
job end to end, the switch, lost answers before and after WhatsApp applied them,
one group from two creates at once, a fast run of creates, every per-person
answer, the caps across a restart, WhatsApp's own rate limit, a number WhatsApp files under another form,
and a logout mid-add.
The event (`test/events.test.ts`) runs through the same client and fake
socket: off without its switch, the eventId and payload, a history sync, a
reaction and the bridge's own send never being events, each filter, refused
arguments, the sealed buffer surviving a restart, a signed webhook delivery,
and logout wiping the buffer.
Nothing in CI talks to WhatsApp. Every identifier in the fixtures is invented.
