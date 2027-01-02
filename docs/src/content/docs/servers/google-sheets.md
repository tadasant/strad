---
title: Google Sheets
description: strad's own read-and-write Google Sheets MCP server — why it authenticates as a person rather than a service account, how one implementation serves several Google accounts, and what a slug has to supply.
---

Read and edit Google Sheets from an agent, as a specific Google account.

`google-sheets` is strad's own MCP server — source in
`images/bundle-google/vendor/google-sheets-shared/`, mounted at `/google-sheets`
inside the bundle image. It serves eleven tools: four that read, six that
write — one of which creates a new spreadsheet, and one of which styles cells —
and one that shares a spreadsheet with someone else.

## One server, one account per slug

Every other Google server in the bundle (gmail, google-calendar, google-docs)
authenticates as a **service account with domain-wide delegation**: one
credential that can impersonate any user in a Workspace domain. This one does
not. It authenticates as a **person**, with an OAuth refresh token that person
minted for their own account.

That choice has consequences worth stating, because they run in both directions:

- A refresh token reaches exactly one account, including a consumer `gmail.com`
  account, which domain-wide delegation cannot touch at all.
- A refresh token is a human-minted artifact. It does not rotate on its own, and
  when it is revoked — password change, consent withdrawn, or the seven-day
  expiry Google applies to tokens from an app still in "testing" — every call
  fails with `invalid_grant` until a human re-consents and re-seeds it. The
  server says exactly that when it happens rather than reporting a generic auth
  error.
- One token is one account, so **several accounts need several mounts**. That is
  the shape below.

`gmail` takes the same shape, with one extra hazard sheets does not have: it
carries a **second** auth mode (a Workspace service account) on the same
container, so a per-slug gmail mount drops the bare service-account names as well
as the bare token. `google-docs` is the same again. See [Connectors](/operate/connectors/#name-the-three-variables-the-servers-own-tree-reads).

## Six slugs, three accounts, one implementation

A slug's credential is baked onto the container under
[the slug's own variable names](/operate/secrets/#what-a-servers-variables-are-called-on-the-box)
(`GOOGLE_SHEETS_PERSONAL_RO__GOOGLE_SHEETS_OAUTH_REFRESH_TOKEN`), and the bundle
host mounts one instance of this server per slug it finds the OAuth client id and
secret for — the token is what the mount is _for_, not what summons it.
Nothing forks: the account is a parameter, and so is the tier.

```
                       ┌── /google-sheets-personal-ro     ← token: account A
  one implementation ──┼── /google-sheets-personal-rw     ← token: account A
  (vendored once)      ├── /google-sheets-tadas-tadasant-ro  ← token: account B
                       ├── ...
                       └── /google-sheets                 ← conventional mount
```

Each slug supplies three variables, for exactly one Google account:

| Variable | What it is |
| --- | --- |
| `GOOGLE_SHEETS_OAUTH_CLIENT_ID` | The GCP OAuth client the consent flow ran against |
| `GOOGLE_SHEETS_OAUTH_CLIENT_SECRET` | That client's secret |
| `GOOGLE_SHEETS_OAUTH_REFRESH_TOKEN` | The token for **this slug's** Google account |

The client id and secret are usually the same across slugs — one OAuth app — and
the refresh token is what differs. A slug missing its refresh token still mounts
and still lists its tools; it is marked `degraded` in `/healthz` and every tool
call fails naming what is absent. That is deliberate: a slug that vanishes when
its credential is late is a slug nobody can diagnose — and the token is always
late, because the console page that mints it is the mount.

The **client id and secret are what the bundle host looks for**, not the token: a
slug the container carries both of under
[its own per-slug names](/operate/secrets/#what-a-servers-variables-are-called-on-the-box)
gets an instance of its own, whether or not it has ever been connected. Seed only
one of the two and there is no mount — the host has no config to read, so a
complete marker set is the only evidence a deployment asked for one.

## The read tier is the gateway's, and can also be Google's

The mount serves all eleven tools. A `-ro` slug is that same mount with the six
write tools and `share_spreadsheet` withheld by strad's
[tool policy](/intro/architecture/), enforced on `tools/list` **and** on
`tools/call`:

```yaml
- slug: google-sheets-personal-ro
  kind: supplementary-image
  image: ghcr.io/tadasant/strad-bundle:latest
  bundle: bundle
  path: /google-sheets-personal-ro
  entitlements: [zimmer]
  oauth:
    provider: google
    account: personal@example.com
    scopes:
      - https://www.googleapis.com/auth/spreadsheets.readonly
  tools:
    allow:
      - get_spreadsheet
      - get_sheet_values
      - batch_get_sheet_values
      - find_in_spreadsheet
```

There is no `env:` block, and that is deliberate. The
[`oauth:` connector](/operate/connectors/) owns all three variables: strad reads
them from this slug's own namespace and injects them, each one only if the store
holds it. Writing them as `${NAME}` references is refused by the config gate,
because the refresh token does not exist until a human has consented in the
console — and `render-spec` fails the **whole** app spec on one unresolvable
reference, so a single unconnected slug would take every other server's deploy
with it.

The `-rw` slug is the same entry with its own `path`,
`scopes: [https://www.googleapis.com/auth/spreadsheets]` — so it holds its own
credential consented for the wider scope — and a `tools: allow:` naming the ten
read and write tools, which is everything but `share_spreadsheet`. An allow list
is exhaustive, so a write tool added to the server reaches a `-rw` slug only once
its list names it. That is the price of keeping sharing off it: a `-rw` slug with
no `tools:` block is the external tier in all but its scopes, and its share calls
fail on Google's side for want of `drive`.

The `-rw-external` slug is the one with no `tools:` block — the full eleven are
that tier — and `https://www.googleapis.com/auth/drive` beside `spreadsheets`.
See [sharing](#sharing-is-its-own-tier).

Unlike [1Password](/limitations/#22-onepassword-ro-is-read-only-because-strad-says-so),
where read-only had to become policy when the containers collapsed, this server
can have it be physics as well: because the credential is per slug, a deployment
can seed the `-ro` slug a refresh token consented only for
`https://www.googleapis.com/auth/spreadsheets.readonly`. Google then refuses a
write even if strad somehow did not. The `-rw` slug's token needs the wider
`https://www.googleapis.com/auth/spreadsheets`.

## The tools

Four read:

| Tool | What it does |
| --- | --- |
| `get_spreadsheet` | The map: tabs, their gids and sizes, named ranges. No cell values, so it is cheap on a large file — and it is where A1 tab names come from |
| `get_sheet_values` | One A1 range, rendered as a table addressed with real column letters and row numbers. Takes a tab by gid, so a pasted browser URL is enough. `include_notes` also lists the cells' [notes](#notes-on-cells) |
| `batch_get_sheet_values` | Several ranges in one round trip. `include_notes` adds their notes, in one request more |
| `find_in_spreadsheet` | Which cells contain a piece of text, as A1 addresses. The Sheets API has no server-side search, so this reads tabs and scans them — name the tabs when you can |

Six write:

| Tool | What it does |
| --- | --- |
| `update_sheet_values` | Overwrite an A1 range. Replaces what is there; nothing shifts |
| `append_sheet_rows` | Insert rows after the end of a table. The safe way to log something |
| `clear_sheet_values` | Empty a range, keeping its formatting |
| `add_sheet` | Add a tab |
| `create_spreadsheet` | Make a new spreadsheet file, optionally with named tabs and a frozen header row on each. Returns its id and URL |
| `format_cells` | Style a list of ranges: fill and font colour, bold/italic/size/font, number format (currency, percent, a custom pattern like `$#,##0,,"M"`), alignment, wrapping, borders. Also sets or removes a cell's [note](#notes-on-cells). Never touches a value |

One external, on the `-rw-external` tier only:

| Tool | What it does |
| --- | --- |
| `share_spreadsheet` | Grant a user, a group, a Workspace domain or anyone with the link `reader`, `commenter` or `writer` on a spreadsheet. Returns the permission id and the URL |

`create_spreadsheet` needs nothing wider than
`https://www.googleapis.com/auth/spreadsheets`, the scope a `-rw` slug already
holds: Google lists `drive`, `drive.file` and `spreadsheets` as each sufficient
for `spreadsheets.create`. The file lands in the **root** of that account's My
Drive, shared with no one. The tabs and header rows go in the same one request as
the file, so a failure leaves nothing half-built — but a timed-out call that is
retried can leave two files, so look before retrying. See
[limitations](/limitations/#104-a-new-spreadsheet-lands-in-the-drive-root-shared-with-no-one).

`format_cells` takes a list of `{ range, format?, note? }` and sends them all in one
`spreadsheets.batchUpdate`, so a sheet is styled whole or not at all, and a range
that names no tab is refused rather than landed on the first one. Only the keys a
format gives are written — the request's `fields` mask names exactly them — so a
colour set by hand, or by an earlier call, survives a call that only sets bold.
What it builds is `repeatCell` and `updateBorders` and nothing else: there is no
tool that takes a raw `batchUpdate` request, because the same endpoint deletes
tabs, rows and protected ranges, and the gateway's tool policy can allow or deny
a tool but cannot inspect what is inside one. Column widths, merged cells and
conditional formatting are not reachable. It needs the same
`https://www.googleapis.com/auth/spreadsheets` scope as every other write.

### Notes on cells

A note is the text Sheets shows when you hover over a cell, marked by a small
triangle in its corner. An agent that edits a sheet can leave one on each cell it
changed, saying where the number came from.

Writing one is a `note` on a `format_cells` entry, with or without a `format`:

```json
{
  "spreadsheet_id": "1Bxi…",
  "formats": [
    { "range": "'Offer A'!B7", "note": "Sum of B2:B6" },
    { "range": "'Offer A'!C7", "note": "Typed in from the signed offer" }
  ]
}
```

- **The value and the format are left alone.** Each note is its own `repeatCell`
  whose `fields` mask is `note` and nothing else.
- **A note replaces the one already there**, and `""` removes it. Read first when
  someone else may have written one: `include_notes: true` on `get_sheet_values` or
  `batch_get_sheet_values` lists every note in the range by cell address. It is also
  how to confirm a write.
- **A note goes on every cell of its range**, so different text per cell is one
  entry per cell, all in one call. A range with no end (`C:C`, `3:3`, a whole tab)
  or of more than 1,000 cells is refused, because a slip there would replace every
  note in the column.

It is a parameter on a tool that exists rather than a tool of its own, so a `-rw`
slug whose `tools:` list names `format_cells` can write notes with no config change.
It needs no wider scope in either direction.

**A note is not a comment.** A comment is a thread: it has an author, people can
reply to it, and posting one can email them. No tool here reads or writes comments,
and `include_notes` does not list them.

There is no tool that deletes a tab: adding is recoverable and deleting is not,
so it is left out on purpose. Nor is there one that deletes or moves a
spreadsheet **file**. The Drive scopes it can use are `drive.readonly`, only to
[read an Office file](#office-files-in-drive-are-read-too), and `drive`, only to
[share one](#sharing-is-its-own-tier).

### Sharing is its own tier

`share_spreadsheet` is a Drive `permissions.create` on the file, made as the
slug's account — the same grant google-docs' `share_document` makes, with the
same arguments. It is the one tool here that hands a spreadsheet to someone
outside the account, so it is withheld from `-rw` the way `share_document` is:
by the slug's `tools:` list, not by Google.

Google cannot draw that line for you. Sharing a file this app did not create
needs the full `https://www.googleapis.com/auth/drive` scope — `drive.file`
reaches only app-created files — and `drive` is read and write over **every
file in the account's Drive**. So the scope belongs on the `-rw-external` slug
alone; a `-rw` slug that held it would be kept off sharing by policy and nothing
else.

```yaml
- slug: google-sheets-someone-rw-external
  kind: supplementary-image
  image: ghcr.io/tadasant/strad-bundle:latest
  bundle: bundle
  path: /google-sheets-someone-rw-external
  entitlements: [admin]
  oauth:
    provider: google
    account: someone@example.com
    scopes:
      - https://www.googleapis.com/auth/spreadsheets
      - https://www.googleapis.com/auth/drive
  # No `tools:` — the full eleven, including share_spreadsheet.
```

`send_notification_email` defaults to Google's own default, which emails a user
or group a link; `domain` and `anyone` grants never email. Nothing here removes a
grant — that is a human's, in the Share dialog. A token consented without `drive`
fails the call naming the scope and the Reconnect step, and as with any scope
added to a config, an existing slug needs **Reconnect Google** before its token
holds it.

Reads are capped and say when they truncate — a retirement model is tens of
thousands of cells, and a whole-tab read that silently returned a prefix would be
worse than one that says it stopped.

## What a human has to do before any of this works

None of it can be done by an agent. The first two steps are in the Google Cloud
console; the rest happen in strad's own.

1. **Enable the Google Sheets API** on the GCP project behind the OAuth client.
2. **Configure the OAuth consent screen** with the Sheets scope — and with
   `drive.readonly` if any slug is to
   [read Office files](#office-files-in-drive-are-read-too), and `drive` if any
   slug is to [share](#sharing-is-its-own-tier) — add each Google
   account as a **test user** while the app is unverified, and register strad's
   exact redirect URI — `https://<your gateway>/ui/oauth/callback`. Staging and
   production are different URIs; both need registering.
3. **Seed the client id and secret** for each slug, under that slug's own
   namespace:

   ```text
   /strad/{env}/mcp/<slug>/static/GOOGLE_SHEETS_OAUTH_CLIENT_ID
   /strad/{env}/mcp/<slug>/static/GOOGLE_SHEETS_OAUTH_CLIENT_SECRET
   ```

   **The console needs read on those two secrets, and only those two — and it
   grants that itself.** The Connect flow reads the client through the console's
   own credential, and production's withholds `secretmanager.versions.access`, so
   a client value seeded as a secret parameter needs
   `roles/secretmanager.secretAccessor` for the console's service account, bound
   on that secret alone. Creating either value from the console makes that
   binding as part of the create, so seeding a slug here needs no extra step. A
   client seeded before the config declaring the slug merged has no binding,
   and **Connect** makes it itself the first time it is pressed. A refusal that
   survives that shows **Grant read on this client** on its own page, and one
   press does the same thing. Either way strad reads the
   value back and tells you whether it worked, because a project deny policy
   overrides the binding: see
   [Secrets IAM](/operate/secrets-iam/#an-oauth-connector-reads-its-own-oauth-client),
   which also carries the hand-run `gcloud` as the fallback. Never grant it on
   the project — that hands the console every secret value in it, which is the
   thing production's console is set up not to have.

4. **Click Connect Google** on `/ui/<slug>` in strad's console, once per slug, and
   consent as the account that slug is pinned to. strad writes the refresh token
   into the third parameter itself — see [Connectors](/operate/connectors/).

The refresh token never passes through a human's hands, a shell, or an agent.

Until a slug is connected the mount lists its tools and every call fails naming
what is absent. That is the designed state, not a broken one — and it is what
makes step 4 possible, because the slug has to be deployed before its console page
exists. Step 3 is therefore load-bearing twice over: the two variables it seeds
are the credential's OAuth half **and** the only thing that tells the bundle to
mount the slug at all.

### When it stops working

Google expires a refresh token from an app still in "testing" after seven days,
and revokes on a password change or a withdrawn consent. The server reports
`invalid_grant` and tells you to re-consent; **Reconnect Google** on that slug's
console page is where you do it. It rotates the stored credential, and a failed
attempt leaves the previous one in place.

## Office files in Drive are read too

A native Google Sheet's file id is 44 characters. A **binary uploaded to Drive** —
an `.xlsx`, `.xlsm`, `.csv` or `.tsv` — gets a shorter id (around 33) and opens
perfectly well in the Sheets UI, but the Sheets API cannot read it at all: every
call returns `400 FAILED_PRECONDITION`, with a message that says nothing about
file types and reads exactly like a broken mount.

The four read tools handle it. When the Sheets API gives that answer — which it
gives for exactly one reason — the server downloads the file from Drive
(`files.get?alt=media`) and parses the workbook itself. A native spreadsheet is
unaffected: the Sheets call is made first and unchanged, so nothing pays for this
except a caller who needs it.

### It needs a Drive scope, and it is a broad one

```yaml
oauth:
  provider: google
  account: someone@example.com
  scopes:
    - https://www.googleapis.com/auth/spreadsheets.readonly
    - https://www.googleapis.com/auth/drive.readonly # only for Office files
```

`drive.readonly` reaches **every file in that account's Drive**, not only
spreadsheets, which is wider than the Sheets scopes beside it. Google offers
nothing narrower that can download a file the app did not create — `drive.file`
covers app-created files only, and `drive.metadata.readonly` cannot read content.
Adding it does not change a slug's tier: the tier is derived from the `.readonly`
suffix, so a `-ro` slug carrying it is still read-only.

A slug **without** the scope loses nothing it had. Native spreadsheets work
exactly as before, and an Office file fails with a message that names the scope,
the config field, the Reconnect button and the alternative — not with a bare 403.

**A scope added to a config does not reach a token already minted.** After
deploying the scope, press **Reconnect Google** on that slug's console page and
consent again as that account, once per slug.

### What the read is, and what it is not

Every Office-backed result ends with a line saying where it came from, because
the two reads are not equivalent:

| | Native Google Sheet | Office file in Drive |
| --- | --- | --- |
| Values | Live | As the file was last **saved** |
| Formulas | Live result, or the formula under `FORMULA` | Stored result, or the formula text under `FORMULA` |
| `FORMATTED_VALUE` | `$1,234.00` | `1234` — no number formatting. Dates and durations are the exceptions, rendered `2025-01-21` and `36:00:00` |
| `UNFORMATTED_VALUE` | The stored number | The stored number, the same way |
| Named ranges | Reported | Empty; an `.xlsx`'s defined names are formulas, not grid ranges |
| `gid` | The Sheets gid | The workbook's own sheet id — stable in the file, and what `sheet_gid` resolves |
| Notes | Listed under `include_notes` | Not read, and the result says so |
| Writes | All the write tools | **None.** The five that edit a file refuse and name the conversion |
| Size | Read a range at a time | Read whole: 20MB and 500,000 cells, refused past that |

Legacy `.xls`, `.xlsb` and `.ods` are refused by name rather than attempted, and
so is a UTF-16 `.csv` — decoding one as UTF-8 produces a workbook full of
plausible-looking nonsense rather than an error.

**The better fix, where a human can make it**, is still the conversion: open the
file in Sheets and use **File → Save as Google Sheets**, which mints a new,
native, 44-character id. That file is live, formatted and writable. This path is
for the files nobody has converted.
