---
title: iCloud Photos
description: How strad reads one Apple account's iCloud Photos library — newest first, one photo at a time as Apple's own JPEG, a video as a one-time download — with the Apple ID signed in once by a human and the trusted session sealed in strad's state store.
---

Take a picture on the phone, and a minute or two later an agent can look at it.
That is the job, and it decides the design: the server has to be reachable
whenever an agent is, so it runs in strad, not on a laptop.

`icloud-photos` is strad's own MCP server. The source is in
`servers/icloud-photos/`, and it is mounted at `/icloud-photos` inside the bundle
image. It is read-only: nothing in it can delete, upload, edit, favourite or move
a photo.

Its sign-in is shared. [iCloud Notes](/servers/icloud-notes/), mounted at
`/icloud-notes` from the same tree, reads with the same sealed session, so one
`start_login` and one texted code serve both, and `logout` on either signs both
out.

:::caution
Apple publishes no API for a personal photo library. This server signs in the way
iCloud.com does in a browser, and Apple can change that at any time. Only part of
it has run against Apple's real servers. See
[What has and has not been proven](#what-has-and-has-not-been-proven).
:::

## Tools

| Tool                | Group    | What it does                                                                                           |
| ------------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `get_status`        | readonly | signed in or not, when the trust runs out, any code pending; `check: true` also asks Apple             |
| `list_photos`       | readonly | newest first by when they were taken, or added (`sort: "added"`); `since` (`"30m"`, `"2h"`, an ISO time), `album_id`, a cursor |
| `get_photo`         | readonly | one photo as an image block — `thumb`, `medium` (default) or `large` — plus its details                  |
| `get_video_download_url` | readonly | a one-time URL for a video's file — `small` (default), `medium`, `large` or `original` — to fetch with curl |
| `list_albums`       | readonly | the library's own albums and folders                                                                   |
| `start_login`       | admin    | sign in with the stored Apple ID and password; Apple texts a six-digit code                            |
| `submit_login_code` | admin    | answer the code; the session is trusted for about two months                                           |
| `logout`            | admin    | delete the sealed session and any pending sign-in (iCloud Notes reads it too)                          |

An item in `list_photos` carries `photo_id`, `taken_at` (UTC), `taken_at_local`,
`minutes_ago`, `added_at`, `filename`, `kind` (`photo`, `live_photo`, `video`),
the original's size, `favorite` and `edited`, and a video's `duration_seconds`.
Hidden and Recently Deleted items are never listed, and `get_photo` and
`get_video_download_url` refuse them.

The list is newest first because that is how Apple ranks it. CloudKit's
`…ByAssetDate` indexes, for the library and for an album alike, give the newest
item rank 0 and count up into the past, so a page is read `ASCENDING` from a
rank and `next_cursor` is the rank after the page. A rank is a position, not an
item: a photo that arrives between two pages moves every rank up by one, so the
next page repeats one item (a deletion skips one). `since` stops the list at the
first item taken before it; the "nothing has reached iCloud yet" note appears
only when the first page reaches an item older than `since` with nothing visible
before it.

**By date taken, an old capture date hides a new arrival.** An AirDropped, saved
or imported video keeps the date it was shot, so it lands wherever that date
ranks, and `since: "1h"` stops long before reaching it. `sort: "added"` ranks by
the date an item reached the library instead (CloudKit's `…ByAddedDate` index),
and `since` then means added since. It lists the whole library only, so it does
not combine with `album_id`. That index may rank hidden and deleted items too, so
the server reads past them to fill a page, up to ten reads; a page that is still
short carries a `note` to continue from `next_cursor`. Those items are never
returned, but cursors are ranks, so gaps between them can show how many there are.
A `since` that comes back empty in the default order
says to try it.

The list covers the account's own library. Anything in an **iCloud Shared Photo
Library** is in a different CloudKit zone, which this server does not read, so a
photo or video moved there (or sent there by the camera) is missing from every
list.

## Why cloud, and not the Mac

Two places hold the library: iCloud, and the Photos library on a Mac that syncs
it. strad-hostd already reads the Mac's Messages database, so the second was
possible. It was not chosen.

- **Freshness.** A photo reaches iCloud when the phone uploads it — usually within
  a minute or two on Wi-Fi or cellular. The Mac then has to download it, which it
  only does while awake and online. iCloud is one hop; the Mac is two.
- **Reachability.** iCloud is always up. A laptop is asleep, closed or on a plane
  at exactly the moments "the picture I just took while I was out" comes up.
- **Permissions.** Reading the Photos library on the Mac needs Full Disk Access or
  a Photos grant for strad-hostd, and a library set to "Optimize Mac Storage" keeps
  only thumbnails for most photos.

The Mac route stays the fallback if Apple closes the web route, or if the account
turns on Advanced Data Protection and leaves web access off.

## How it signs in

The Apple ID and its password are secrets a human seeds once in strad's console.
No tool takes them, the password is never returned, and `get_status` shows the
Apple ID only masked (`t•••@example.com`).

1. **SRP.** `start_login` signs in to `idmsa.apple.com` with Secure Remote
   Password. What crosses the wire is a proof derived from the password, never the
   password.
2. **SMS code.** Apple wants a second factor, and this server asks for it by text
   message to the account's trusted phone number. (A browser asks a trusted
   device over a separate websocket protocol, which this server does not
   implement.) A human reads the code and calls `submit_login_code` with it from
   the console playground on the admin slug, within 15 minutes.
3. **Trust.** The server asks Apple to trust the session. Apple answers with a
   trust token it honours for about two months, and `get_status` reports roughly
   when that runs out.

What a sign-in mints — the iCloud cookies, the session token and the trust token —
is sealed with AES-256-GCM under `ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY` into
`{prefix}/session.sealed` in strad's [state store](/operate/state-store/). A
sign-in waiting for its code is `{prefix}/login.sealed`, so the code can be
answered on whichever container the next call lands on.

### After that, it is silent

Reads use the sealed session. When its cookies lapse, the session token buys new
ones; when that lapses too, the server signs in again with the password and the
trust token, which Apple accepts without a code. That silent sign-in is claimed
in the sealed session before it runs, so it happens at most once every ten
minutes across every instance — a failed one counts too — and Apple may email the
account about each one. If Apple refuses the password (it was changed), the server
records that and stops rather than trying it again: a stale password retried on
every read is how an Apple ID gets locked.

Every CloudKit request carries iCloud.com's `Origin`. Apple checks it before it
reads the cookies: without it, a healthy session gets `421 Missing validate
token`, and from any other origin `421 Invalid or missing Origin header`. A read
that gets either revives the session once, as for a lapsed cookie, since the
first wording may also mean a lapsed validate cookie. If the revived session is
refused the same way, the read reports the server's own headers as the fault and
says that signing in again will not help. It never signs in silently for it.

When Apple stops honouring the trust token, reads stop. The session records
`reauthRequired`, so every container refuses at once without asking Apple, and
**nothing texts the phone** until a human runs `start_login` again.

## Advanced Data Protection

With Advanced Data Protection on, the library is end-to-end encrypted and web
access is off by default. To use this server the account needs **Settings →
[name] → iCloud → Access iCloud Data on the Web** turned on, and a trusted device
has to approve the server's session once. `submit_login_code` asks Apple to send
that approval prompt when it sees ADP — a read never prompts the account's
devices — and reads ask Apple for the session's Photos keys, at most once a minute,
when the library refuses them. Without web access, this server cannot read the
library at all; that is what ADP is for.

## Photos are Apple's own JPEGs

Apple stores JPEG renditions beside every original: a thumbnail of about 360
pixels and a medium of roughly 1–2 thousand pixels on the long edge, and an
edited photo carries its edited renditions. `get_photo` returns those, so a HEIC
original never needs converting and an edit is what the agent sees.

Apple does not make every rendition for every item: a screenshot can carry a
thumbnail and no medium. When the asked-for size is missing, `get_photo` serves
the original if it is itself a PNG or a JPEG (`rendition: "original"`, a PNG
image block for a PNG), and only then a smaller rendition — so a screenshot is
read at its own resolution, not as a thumbnail. A HEIC or movie original is never
downloaded, nor an original whose size Apple does not state, and an edited photo
never falls back to its pre-edit original. Over about 3.7 MB — 5 MB once base64-encoded, the most a client
takes — a rendition is skipped too. Any result that is not the size asked for
says so, with `requested` and `fell_back`, the reason. A video or Live Photo
comes back as its still frame.

The download goes to the signed link iCloud hands out, on
`*.icloud-content.com` only, with no cookies — the link is its own credential and
never appears in a tool result or a log line.

## Videos are a one-time download

A phone video can be hundreds of megabytes, so its bytes never pass through an
agent's context. `get_video_download_url` returns a ready-to-run `curl` command;
the agent runs it, and the file, sound included, is on its disk.

Apple keeps smaller transcodes beside the file the phone recorded. `size` picks
one:

| `size`     | CloudKit field | What                                                                      |
| ---------- | -------------- | ------------------------------------------------------------------------- |
| `small`    | `resVidSmall`  | the default, about 360p: enough to transcribe speech                        |
| `medium`   | `resVidMed`    | about 720p                                                                  |
| `large`    | `resVidFull`   | Apple's full-size version; for an edited video, the edit at full size       |
| `original` | `resOriginal`  | the file as recorded, before any edit; a Live Photo's `resOriginalVidCompl` |

Apple does not keep every size of every video. A missing one is replaced by the
next size up, then down, and the result carries `requested`. `original` is never
substituted, and never stands in for another size while an edited file exists:
it is the version from before the edit. When only the pre-edit file exists, a
`note` says so. A Live Photo serves its motion half.

The link is strad's, not Apple's:
`{STRAD_PUBLIC_URL}/mcp-download/{ICLOUD_PHOTOS_PUBLIC_SLUG}/{token}`, served
through core to this mount. It needs no header, so it is a secret while it lives:

- **It works once, for 15 minutes.** Spent links are remembered in memory, so a
  restart, or a second instance of the bundle, can honour one again inside its
  fifteen minutes. A link that produced no bytes is handed back, and
  HTTP 502 and 503 mean the same command can be run again in a minute. A transfer that breaks off part-way cannot be resumed.
- **It says nothing.** The token is AES-256-GCM sealed under a key derived from
  the component's `STRAD_INTERNAL_TOKEN`, the slug and the Apple ID. No item id or
  filename is in the URL, which an access log would keep.
- **Apple's signed URL never leaves the process.** When the link is presented, the
  server looks the item up again, gets a fresh signed URL, and streams the bytes
  through without storing them. An item hidden or deleted since the link was made
  is refused.

A video has 60 seconds to start, lookups included, and an hour to finish.

## Configuration

| Variable                             | Secret | What                                                                              |
| ------------------------------------ | ------ | --------------------------------------------------------------------------------- |
| `ICLOUD_PHOTOS_APPLE_ID`             | yes    | the Apple ID's email address                                                      |
| `ICLOUD_PHOTOS_PASSWORD`             | yes    | the Apple ID's own password; an app-specific password cannot sign in to iCloud.com |
| `ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY` | yes    | 32 random bytes (`openssl rand -base64 32`); seals the session                    |
| `ICLOUD_PHOTOS_STATE_PREFIX`         | no     | the folder in the state bucket, under `icloud-photos/`; default `icloud-photos`   |
| `ICLOUD_PHOTOS_PUBLIC_SLUG`          | no     | the gateway slug video download links are addressed to; unset, there are no links |
| `STRAD_STATE_GCS_*`                  | —      | the deployment's shared state store                                               |

With a secret or the state store missing, the mount still lists its eight tools,
degraded, and every call names what is missing. `ICLOUD_PHOTOS_PUBLIC_SLUG` has to
be configured because several slugs share `path: /icloud-photos`, so the mount
cannot tell which one the gateway calls it by; any of them works. Without it only
`get_video_download_url` fails, and says why. One account per deployment: the conventional
mount is one Apple ID. The `/icloud-notes` mount reads these same variables, on
purpose — the same Apple ID, key and prefix are what make it the same session.

A deployment that serves it gives agents a reader slug whose `tools:` allow list
is the five readonly names, and humans an admin slug with no policy:

```yaml
servers:
  - slug: icloud-photos-tadas
    kind: supplementary-image
    title: iCloud Photos (read-only)
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /icloud-photos
    entitlements: [admin]
    env: &icloud-photos-env
      ICLOUD_PHOTOS_APPLE_ID: "${ICLOUD_PHOTOS_APPLE_ID}"
      ICLOUD_PHOTOS_PASSWORD: "${ICLOUD_PHOTOS_PASSWORD}"
      ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY: "${ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY}"
      ICLOUD_PHOTOS_STATE_PREFIX: icloud-photos/prod
      ICLOUD_PHOTOS_PUBLIC_SLUG: icloud-photos-tadas
      STRAD_STATE_GCS_BUCKET: "${STRAD_STATE_GCS_BUCKET}"
      STRAD_STATE_GCS_CLIENT_EMAIL: "${STRAD_STATE_GCS_CLIENT_EMAIL}"
      STRAD_STATE_GCS_PRIVATE_KEY: "${STRAD_STATE_GCS_PRIVATE_KEY}"
    tools:
      allow: [get_status, list_photos, get_photo, get_video_download_url, list_albums]
  - slug: icloud-photos-tadas-admin
    kind: supplementary-image
    title: iCloud Photos (sign-in)
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /icloud-photos
    entitlements: [admin]
    env: *icloud-photos-env
```

## What has and has not been proven

Proven, against a fake Apple in `servers/icloud-photos/shared/test/`: the SRP
arithmetic (against vectors computed independently from pysrp's formulas, and
against a fake identity service that holds only a verifier), the code answered on
a different instance than the one that asked, a revoked trust stopping every
instance without a text, the silent re-sign-in, the ADP key request, newest-first
paging and `since`, rendition fallback, the video link (single use, expiry, a
foreign token, an item hidden after minting, a second instance), and that CloudKit receives only queries,
lookups and counts. The fake ranks the library the way the live one does —
newest at rank 0 — and honours the query's direction, so a server that walks it
the wrong way lists the oldest photos first and fails.

Proven against Apple: the SMS two-factor, the trusted-phone and code-check
answers, `2sv/trust`, `accountLogin` and `validate`, all on the first real
sign-in. The first real read surfaced CloudKit's `Origin` check (above); the
three answers the fake gives for it were read off a live `ckdatabasews` host.
The first real list then surfaced three more: the index ranks newest first (a
list walked from the last rank started years back, and `since` found nothing),
`duration` is milliseconds, and a PNG screenshot has no medium rendition. All
three are fixed, and the first two were read off the live library.

Not proven yet: how long the trust lasts in practice, and the CloudKit fields
the first reads have not exercised (an edited photo's renditions, `large`). Two
more rest on other clients' source and have met only the fake: the video fields
(`resVidSmall`, `resVidMed`, `resVidFull`, `resOriginalVidCompl`), including
which sizes Apple really keeps for a given video and that an edit's sit on the
asset; and the `CPLAssetAndMasterByAddedDate` index behind `sort: "added"` (from pyicloud),
including that it ranks the newest first. See [limitation #183](/limitations/#183-icloud-photos-signs-in-the-way-a-browser-does-and-its-reads-have-barely-met-apple).
