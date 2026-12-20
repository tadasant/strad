---
title: iCloud Notes
description: How strad reads and writes one Apple account's Notes through iCloud — folders, notes newest-modified first, a full-text search, one note as Markdown, and create, append, replace, move and delete — on the same sign-in as iCloud Photos.
---

Ask an agent what is in the grocery note, or where the wifi password was written
down, and it can look, whether or not the Mac is on. Ask it to put butter on the
grocery list, and it can do that too.

`icloud-notes` is strad's own MCP server. It lives in the same tree as
[iCloud Photos](/servers/icloud-photos/) (`servers/icloud-photos/`), is mounted
at `/icloud-notes` inside the bundle image, and reads with the **same sign-in**:
a human signs the Apple ID in once, and both mounts use that session. It reads,
and it writes: it creates notes, appends to them, replaces their text, moves them
between folders, and deletes them to Recently Deleted or, as a separate tool, for
good. A deployment splits reading from writing by slug (see
[Two tiers](#two-tiers-reading-and-writing)).

:::caution
Apple publishes no API for Notes. This server reads it the way iCloud.com's Notes
app does, through CloudKit with the browser's sign-in, and Apple can change that
at any time. A write is in a body format Apple does not publish either, written
the way iCloud.com was observed to write it. Neither the reads nor the writes
have met Apple's real servers yet. See
[What has and has not been proven](#what-has-and-has-not-been-proven).
:::

## Tools

| Tool                      | Group       | What it does                                                                                        |
| ------------------------- | ----------- | --------------------------------------------------------------------------------------------------- |
| `get_status`              | readonly    | signed in or not, when the trust runs out, any code pending; `check: true` also asks Apple          |
| `list_folders`            | readonly    | the folders, with note counts and parents                                                           |
| `list_notes`              | readonly    | newest-modified first, with `modified_at` and `created_at`; `folder_id`, `modified_since`, a cursor |
| `search_notes`            | readonly    | every word in the title, snippet, folder name or (by default) body; newest first, with an excerpt   |
| `get_note`                | readonly    | one note's text as Markdown (default) or plain, with its attachments named                          |
| `create_note`             | write       | a new note: a title, a Markdown body, a folder (default "Notes")                                    |
| `append_to_note`          | write       | add Markdown to the end of a note; plain lines become checklist items on a checklist                |
| `replace_note_body`       | write       | replace a note's whole text, title first; refused on a note with attachments                        |
| `move_note`               | write       | file a note in another folder; recovers a note from Recently Deleted                                |
| `delete_note`             | write       | move a note to Recently Deleted, as Notes does                                                      |
| `delete_note_permanently` | destructive | delete a note in Recently Deleted for good                                                          |
| `start_login`             | admin       | the same sign-in as iCloud Photos: the stored Apple ID and password, then a texted code             |
| `submit_login_code`       | admin       | answer the code; the session is trusted for about two months                                        |
| `logout`                  | admin       | delete the sealed session — for iCloud Photos too                                                   |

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

What follows is about reading. What is never written is in
[Never written](#never-written).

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

## Writing

Every write takes **Markdown**, the same subset `get_note` returns, so a note can
be read, changed and written back: the title as the first line, `##` and `###`
headings, `- [ ]` and `- [x]` checklist items, `-`, `*` or `+` bullets, `1.`
numbered items, two spaces of indent per list level, fenced code as monospaced
paragraphs, and `**bold**`, `*italic*`, `~~strikethrough~~` and `[links](https://…)`.
A link is written only for `http`, `https` and `mailto`; any other scheme stays
text. Images, tables and drawings cannot be written.

- **`create_note`** takes a one-line `title`, an optional `body` and an optional
  `folder_id`. Called twice, it makes two notes.
- **`append_to_note`** adds text at the end and leaves everything already in the
  note as it is: text, formatting, checklist state and attachments. With
  `as: "auto"` (the default), when the note's last paragraph is a checklist item,
  each plain line is added as an unchecked checklist item, so "eggs" and "oat
  milk" appended to a grocery list are two new boxes. `as: "checklist"` does
  that on any note and `as: "text"` never does. A line with its own list marker
  keeps it.
- **`replace_note_body`** replaces the whole text. The first line is the title.
  It is **refused on a note with attachments**: a replace would leave the
  attachment records orphaned. The old text is kept in the note's history only
  as Apple keeps any deleted text, which this server cannot read.
- **`move_note`** files a note in another folder, and is how a note in Recently
  Deleted is recovered.
- **`delete_note`** moves a note to Recently Deleted, as the Notes app does,
  where Apple keeps it for up to 30 days. Recently Deleted is not listed or
  searched, so keep the `note_id` to recover it.
- **`delete_note_permanently`** deletes the record for good, and **only** a note
  already in Recently Deleted: a permanent delete is always two calls. It is the
  one tool in the `destructive` group, so an allow-list can leave it out.

Every write answers with the note as it reads back afterwards: `note_id`,
`title`, `folder`, the times and, for a text write, `text_chars`.

### How a write is made safe

A note's body is not a document but a **CRDT**: a replicated string every device
merges. Each character ever typed has a permanent id (a replica and a clock),
deleted characters stay as tombstones, and the Mac merges an incoming body
against its own copy by those ids. A write that ignores them, such as a fresh
body for an existing note, is merged as a stranger's edit: the Mac duplicates
the text, or moves the note to Recently Deleted.

So strad writes the CRDT (`servers/icloud-photos/shared/src/note-crdt.ts`). It
parses the whole body, keeps every field it does not model byte for byte, and
makes each edit the way iCloud.com was observed to make it:

- **One fixed replica.** strad writes as one replica per Apple ID, the same on
  every container. It is an RFC 4122 version 4 UUID, because the Mac was observed
  to trash notes written by a replica that is not one.
- **Slot 1.** Every edit moves strad's replica to the first slot of the note's
  clock list and renumbers every character through that move, as iCloud.com does.
  The Mac treats the rotation as its cue to re-read the note.
- **Fresh ids.** New characters take clocks past every one in the note. Each new
  node, and each NEW tombstone, gets a fresh timestamp from strad's replica. A
  tombstone that keeps its old timestamp is not news to the Mac, which ignores it.
- **At the end only.** An append inserts one node in the end sentinel's place,
  and a replace tombstones every live node and then does the same. No existing
  node moves and no existing link changes.
- **Forks that join.** Nodes link to what comes after them. One device's typing
  is a chain. When two devices edit the same place before syncing, such as strad
  replacing a note while a phone still holds new lines, the merged body forks
  into two branches that join again at a later node, often the end sentinel.
  strad writes to that shape like any other: a new node in the sentinel's place
  follows every branch.
- **Apple's bookkeeping passed back.** The record's
  `ReplicaIDToNotesVersionDataEncrypted` is sent back unchanged with every body
  edit; a client observed dropping it had the Mac duplicate the body. The title
  and snippet are recomputed from the new text, and `ModificationDate` is set.

Each write is computed from the note as it was just read and sent with that
version's change tag. If the note changed in between, CloudKit answers
`CONFLICT` and strad computes the write again, once, from the newer version.
Because every edit is an insert at the end, replaying it never overwrites the
other device's change. After every write the note is **read back** and its
text, or its folder, checked against what was written.

The send and the read-back are two separate calls to CloudKit, so a session that
lapses and is revived in between re-reads the note and never sends the write a
second time. A write Apple did not answer at all may or may not have landed; the
error says so and asks for a `get_note` before any retry, rather than calling
the failure transient. A read-back that fails after the write was accepted says
the write was made.

A body strad cannot account for is **refused before anything is sent**: more than
one version, no end sentinel or one that is not last, links that loop or repeat,
a node nothing links to or that does not lead to the sentinel, live nodes whose
lengths do not add up to the text, or a slot with no clock. That includes any body in a newer shape than this one.

A move edits only the note's `Folder` reference (and its `Folders` list and
`FoldersModificationDate`, when the note carries them), copying the shape of the
reference the note already has. A new note copies the shape of an existing
note's fields.

### Never written

- **Locked notes.** Not edited, moved, deleted or purged. Unlock it in Notes
  first.
- **Notes shared with other people.** A note with a CloudKit `share`, or in a
  folder that has one (CloudKit sets `share` only on the root of a share, so the
  folders above a note are read fresh before every write), is refused for every
  write. A note is not created in, or moved into, a shared folder or a folder in
  Recently Deleted. Notes other people shared with the account are not in this
  zone at all.
- **A body strad cannot account for**, as above.
- **A replace of a note with attachments.** `append_to_note` still works on it.

## Two tiers, reading and writing

In strad the boundary is a slug's `tools:` allow-list. The bundle runs every tool
at full capability, and the gateway decides which ones a slug may call. A
deployment that wants agents to write gives them a second slug:

| Tier                       | `tools: allow`                                                                                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| read only                  | `get_status`, `list_folders`, `list_notes`, `search_notes`, `get_note`                                                                                         |
| read and write             | the five above, and `create_note`, `append_to_note`, `replace_note_body`, `move_note`, `delete_note`                                                            |
| read, write and purge      | the ten above, and `delete_note_permanently`                                                                                                                    |

Outside strad, `ENABLED_TOOLGROUPS` does the same with the groups: `readonly`,
`write`, `destructive` and `admin`.

:::caution
A slug with **no** `tools:` policy is served every tool, and that now includes
every write and the permanent delete. An admin slug kept only for signing in
should say so: `allow: [get_status, start_login, submit_login_code, logout]`.
:::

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
- **Writes are possible too.** iCloud.com's Notes app edits notes over the same
  CloudKit calls, and an independent client has written notes that round-trip
  with the Mac that way. The rules it recorded are the ones strad follows
  ([How a write is made safe](#how-a-write-is-made-safe)). Driving Notes.app with
  AppleScript through strad-hostd would let Apple write its own format, but only
  while the laptop is awake, so it stays the fallback.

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
them missing the mount still lists its fourteen tools, degraded, and every call
names what is missing.

A deployment adds a reader slug, a writer slug if agents should write, and, if it
wants a second place to sign in from, an admin slug, all on the same bundle as the
iCloud Photos slugs. They carry no credentials of their own: the iCloud Photos
slug's are already on that container, and writing needs no new secret and no new
sign-in.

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

  - slug: icloud-notes-tadas-rw
    kind: supplementary-image
    title: iCloud Notes (read, write, delete)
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
      allow:
        - get_status
        - list_folders
        - list_notes
        - search_notes
        - get_note
        - create_note
        - append_to_note
        - replace_note_body
        - move_note
        - delete_note
        - delete_note_permanently
```

## What has and has not been proven

Proven, against the fake Apple in `servers/icloud-photos/shared/test/`: a session
signed in on the Photos mount reading notes and the other way round, one logout
ending both at once even after both mounts have read, the zone walk across pages and the incremental read after it
(edits and deletions), a refused sync token starting over, newest-modified
ordering and keyset paging across an edit, an ADP refusal on `get_note` answered
as ADP rather than "not found", an oversized body refused, Recently Deleted and locked notes kept out, the Notes key
request under ADP, and that the reads send CloudKit only change walks and
lookups. Note bodies are built by an encoder written separately from the
decoder, so a wrong field number in one is not mirrored by the other.

Proven for writes, against the same fake: every tool through a real MCP client;
the body a write stores checked by an independent topotext reader and by a model
of the Mac's replica (every character it knew still there under the same id and
in the same place, new ids never reused, the sentinel last), on chains and on
forks that join, through repeated edits by strad and by another device; slot
promotion and its renumbering; fresh tombstone stamps; the checklist append;
an attachment left alone by an append; a `CONFLICT` replayed onto the other
device's newer body with neither edit lost; a write that reads back wrong
reported as such; every refusal (locked, shared, unknown shapes, a replace with
attachments, a purge outside Recently Deleted) sending nothing.

Proven against Apple: the sign-in, the session and CloudKit's `Origin` rule, by
iCloud Photos; and creating, replacing, appending to and deleting a note, each
accepted and read back as written.

Not proven yet: how the Mac merges each write, and a write to a forked body (its
shape is inferred, [limitation #190](/limitations/#190-icloud-notes-writes-apples-crdt-body-format-from-observation-and-has-not-met-apple-yet)). The record and field names (`Note`, `Folder`,
`TitleEncrypted`, `SnippetEncrypted`, `TextDataEncrypted`, `Folder`,
`ModificationDate`, the lock fields) and the body's field numbers come from
public reverse-engineering, not from a live answer; so do the attachment record's
fields and the `ParentFolder` reference a nested folder is read from. See
[limitation #188](/limitations/#188-icloud-notes-reads-a-format-apple-does-not-publish-and-has-not-met-apple-yet).

The write rules are a second-hand record of what iCloud.com does, and the Mac's
merge is what judges them, possibly minutes after a write, on its next sync. The
first live writes should be to a scratch note made with `create_note`, checked in
the Notes app on the Mac and on iCloud.com, then appended to, replaced, deleted
and purged, before any write touches a note that matters. See
[limitation #190](/limitations/#190-icloud-notes-writes-apples-crdt-body-format-from-observation-and-has-not-met-apple-yet).
