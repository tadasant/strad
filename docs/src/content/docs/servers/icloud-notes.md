---
title: iCloud Notes
description: How strad reads one Apple account's Notes through iCloud — folders, notes newest-modified first, a full-text search and one note as Markdown — on the same sign-in as iCloud Photos.
---

Ask an agent what is in the grocery note, or where the wifi password was written
down, and it can look, whether or not the Mac is on.

`icloud-notes` is strad's own MCP server. It lives in the same tree as
[iCloud Photos](/servers/icloud-photos/) (`servers/icloud-photos/`), is mounted
at `/icloud-notes` inside the bundle image, and reads with the **same sign-in**:
a human signs the Apple ID in once, and both mounts read with that session. It is
read-only: nothing in it creates, edits, moves or deletes a note.

:::caution
Apple publishes no API for Notes. This server reads it the way iCloud.com's Notes
app does, through CloudKit with the browser's sign-in, and Apple can change that
at any time. The reads have not met Apple's real servers yet. See
[What has and has not been proven](#what-has-and-has-not-been-proven).
:::

## Tools

| Tool                | Group    | What it does                                                                                                  |
| ------------------- | -------- | ------------------------------------------------------------------------------------------------------------- |
| `get_status`        | readonly | signed in or not, when the trust runs out, any code pending; `check: true` also asks Apple                    |
| `list_folders`      | readonly | the folders, with note counts and parents                                                                     |
| `list_notes`        | readonly | newest-modified first, with `modified_at` and `created_at`; `folder_id`, `modified_since`, a cursor           |
| `search_notes`      | readonly | every word in the title, snippet, folder name or (by default) body; newest first, with an excerpt             |
| `get_note`          | readonly | one note's text as Markdown (default) or plain, with its attachments named                                    |
| `start_login`       | admin    | the same sign-in as iCloud Photos: the stored Apple ID and password, then a texted code                       |
| `submit_login_code` | admin    | answer the code; the session is trusted for about two months                                                  |
| `logout`            | admin    | delete the sealed session — for iCloud Photos too                                                             |

A note in a list carries `note_id`, `title`, `folder` and `folder_id`,
`modified_at`, `created_at`, Apple's own `snippet`, `pinned` when pinned, and
`locked: true` for a password-protected note.

`get_note` renders the note's structure: the title and headings as `#`, `##`,
`###`, bulleted, dashed and numbered lists, checklists as `- [ ]` and `- [x]`,
monospaced paragraphs as a code block, and bold, italic, strikethrough and links
inline. `format: "plain"` is the bare text with checklist items as `[ ]` and
`[x]`. Long notes are cut at `max_chars` (default 50,000) and say so.

`list_notes` pages with a keyset cursor, the last note of the page, not a
position. A note edited while an agent pages moves to the top of the list
instead of shifting every later page by one.

### Never read

- **Locked notes.** A password-protected note is listed, with `locked: true` and
  its title, so an agent knows it exists. Its snippet and body are never read, and
  `get_note` answers `skipped`.
- **Recently Deleted.** Not listed, not searched, refused by `get_note`.
- **Notes shared with the account by someone else.** They live in CloudKit's
  shared database, not the account's own zone, and this server reads only the
  zone.

### Attachments are named, not read

An attachment sits in a note's text as one placeholder character. `get_note`
writes it as `[attachment N: kind "title"]` and lists it in `attachments` with its
id, a `kind` (`image`, `scan`, `pdf`, `drawing`, `table`, `link`, `audio`,
`video`, `file`), its UTI and a title or URL when Apple has one. A hashtag or a
mention is written as its own text (`#weekend`) when the attachment's record
carries it. An image's pixels, a scan's pages and a table's cells are not
returned.

## Why cloud, and not the Mac

The brief was: over the cloud if possible, the way iCloud Photos works, and only
otherwise on the MacBook through strad-hostd, the way `imessage-tadas-mbp` reads
Messages. The cloud route was possible, and cheaper than it first looked:

- **The sign-in already existed.** iCloud.com's sign-in sets cookies on
  `.icloud.com` that are the web session itself, not a grant to one app, and
  `ckdatabasews` is one host for every CloudKit container. So the Notes reads run
  on the iCloud Photos session unchanged: no second Apple sign-in, no second code
  texted, no second trust to expire.
- **The format is readable.** On an account without Advanced Data Protection,
  CloudKit hands the web app a note's title and snippet as base64 text and its body
  as gzipped protobuf, which strad decodes itself (below).
- **The Mac costs what it always costs.** Full Disk Access for strad-hostd to read
  `NoteStore.sqlite`, and nothing at all while the laptop is asleep or closed.

The Mac route stays the fallback if Apple closes the web route, or if the account
turns on Advanced Data Protection and leaves web access off.

## How it reads

Everything is in `com.apple.notes`'s private database, zone `Notes`.

**The list is a zone walk, kept current by sync token.** `Folder` is not a
queryable record type, and the web app's own query indexes are undocumented, so
the server builds an index of every note's and folder's metadata from
`changes/zone`: CloudKit's documented "what changed since this token". The first
walk reads the whole zone in pages of 200 records, asking only for titles,
snippets, folders, dates and the lock fields — no bodies. Every later one sends
the token and reads only what changed, at most every 15 seconds. The index lives
in memory in each container and is never written anywhere.

**Bodies are read on demand.** `get_note` looks up one note's
`TextDataEncrypted`. A full-text search looks up the bodies of the newest notes
the title did not match, 50 per request and at most 1,000, and keeps each decoded
text against the note's modification time, within a fixed memory budget (about
40 MB), so a repeat search reads nothing again. A body that inflates past 16 MB
is refused rather than decoded. `scanned` and `not_scanned` say how far it
looked.

**The body is decoded here.** It is gzip (or zlib) of a protobuf document: the
text at field 2 → 3 → 2, and a list of attribute runs at 2 → 3 → 5, each saying
how many characters it covers and how they look (paragraph kind, indent,
checklist state, weight, strikethrough, link, attachment). No schema is
published. The field numbers are the ones forensic write-ups and open-source
parsers agree on; strad links none of them, and its decoder reads only the fields
it names and skips the rest, so a field Apple adds is ignored rather than fatal.

**Two folders have fixed names.** `DefaultFolder-CloudKit` is the folder called
"Notes", and `TrashFolder-CloudKit` is Recently Deleted. A note in Recently
Deleted is filed in the trash folder, and that, not the `Deleted` field, is how it
is told apart.

## The sign-in

It is iCloud Photos' sign-in, sealed in the same object. See
[How it signs in](/servers/icloud-photos/#how-it-signs-in) there: SRP, a texted
code a human types on an admin slug, `2sv/trust`, and silent re-sign-ins with the
trust token for about two months. Both mounts register the same three admin
tools, so the human may sign in from either admin slug. In one container the two
mounts share one session in memory as well as in the store, so `logout` on either
stops both at once. Other containers stop within the minute they keep a session
warm, as for iCloud Photos alone.

## Advanced Data Protection

Notes is end-to-end encrypted under Advanced Data Protection, like Photos. The
account needs **Settings → [name] → iCloud → Access iCloud Data on the Web**, and
a trusted device approves the session once at sign-in. When the Notes zone
refuses a read, the server asks Apple for this session's **Notes** keys
(`requestPCS` with `appName: "notes"`), at most once a minute, and never prompts
the account's devices from a read.

## Configuration

None of its own. The Notes mount reads the iCloud Photos mount's environment —
`ICLOUD_PHOTOS_APPLE_ID`, `ICLOUD_PHOTOS_PASSWORD`,
`ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY`, `ICLOUD_PHOTOS_STATE_PREFIX` and the
`STRAD_STATE_GCS_*` state store — on purpose: the same Apple ID, key and prefix
are what make it the same sealed session. See
[iCloud Photos' configuration](/servers/icloud-photos/#configuration). With any of
them missing the mount still lists its eight tools, degraded, and every call
names what is missing.

A deployment adds a reader slug and, if it wants a second place to sign in from,
an admin slug, on the same bundle as the iCloud Photos slugs. They carry no
credentials of their own: the iCloud Photos slug's are already on that container.

```yaml
servers:
  - slug: icloud-notes-tadas
    kind: supplementary-image
    title: iCloud Notes (read-only)
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /icloud-notes
    entitlements: [admin]
    env:
      ICLOUD_PHOTOS_STATE_PREFIX: icloud-photos/prod
      STRAD_STATE_GCS_BUCKET: "${STRAD_STATE_GCS_BUCKET}"
      STRAD_STATE_GCS_CLIENT_EMAIL: "${STRAD_STATE_GCS_CLIENT_EMAIL}"
      STRAD_STATE_GCS_PRIVATE_KEY: "${STRAD_STATE_GCS_PRIVATE_KEY}"
    tools:
      allow: [get_status, list_folders, list_notes, search_notes, get_note]
```

## What has and has not been proven

Proven, against the fake Apple in `servers/icloud-photos/shared/test/`: a session
signed in on the Photos mount reading notes and the other way round, one logout
ending both at once even after both mounts have read, the zone walk across pages and the incremental read after it
(edits and deletions), a refused sync token starting over, newest-modified
ordering and keyset paging across an edit, an ADP refusal on `get_note` answered
as ADP rather than "not found", an oversized body refused, Recently Deleted and locked notes kept out, the Notes key
request under ADP, and that CloudKit receives only change walks and lookups. Note
bodies are built by an encoder written separately from the decoder, so a wrong
field number in one is not mirrored by the other.

Proven against Apple: the sign-in, the session and CloudKit's `Origin` rule, by
iCloud Photos.

Not proven yet: every Notes read. The record and field names (`Note`, `Folder`,
`TitleEncrypted`, `SnippetEncrypted`, `TextDataEncrypted`, `Folder`,
`ModificationDate`, the lock fields) and the body's field numbers come from
public reverse-engineering, not from a live answer; so do the attachment record's
fields and the `ParentFolder` reference a nested folder is read from. See
[limitation #188](/limitations/#188-icloud-notes-reads-a-format-apple-does-not-publish-and-has-not-met-apple-yet).
