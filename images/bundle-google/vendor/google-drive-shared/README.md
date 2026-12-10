# google-drive, without strad

This is strad's Google Drive MCP server. It finds, describes and reads the files
in one Google account's Drive. It can create new folders and files there, and
hand a caller a one-time URL to upload a file of any size straight to Google.
Inside strad it can hand out a one-time URL to download one too. In
its `full` tier it renames, moves, copies, trashes and restores files that
already exist. It never rewrites an existing file's content. You can run it on
its own, with no strad gateway: over **stdio** for a local MCP client, or over
**Streamable HTTP** on a localhost port.

The server is strad's own. It was written here, not vendored, and has the same
shape as `../google-sheets-shared`. The standalone entrypoint is
`../../src/standalone/google-drive.ts`. Inside strad, the bundle mounts it once
per slug with an `oauth:` connector, one Google account each; this page is how
to run it without strad.

## Tools

Twelve, in three tiers. Each tier holds the one before it:

| Group       | Tools                                                                                                              | Scope it needs                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| `readonly`  | `search_files`, `get_file`, `read_file`, `create_download_url`                                                     | `drive.readonly`                  |
| `readwrite` | the four above, plus `create_folder`, `create_upload_url` and `create_file`                                        | `drive.readonly` and `drive.file` |
| `full`      | the seven above, plus `update_file_metadata`, `move_file`, `copy_file`, `trash_file`, `restore_file`               | `drive`                           |

- `search_files` searches My Drive, "Shared with me" and shared drives, by text,
  name, kind, folder or date. With a folder id and no other filter, it lists the
  folder. `include_trashed=true` finds trashed files too.
- `get_file` returns metadata: owner, parents, link, who the file is shared
  with, and what `read_file` can do with it (and `create_download_url`, inside
  strad).
- `read_file` exports a Google Doc as Markdown (or text or HTML), a Google Sheet as
  CSV (first tab only), and Google Slides as text. It returns a stored text file as
  is and an image as an image, and a PDF page by page (below). Long files are
  paged with `start_char`. Office files and other binaries are refused, with
  the file's link and, inside strad, `create_download_url`.
- `create_download_url` is how a file gets out of Drive: a one-time URL, in a
  ready-to-run `curl`, that saves the original to disk without its bytes passing
  through the conversation ([below](#downloads)). **It works only inside strad.**
- `create_folder`, `create_upload_url` and `create_file` **only create**. Each
  makes a new file with a new id.
- `create_upload_url` is how a file gets into Drive. It opens a Drive
  resumable upload session for one new file (name, type, folder, conversion)
  and returns its URL with a `curl -X PUT --upload-file` command. The caller
  sends the bytes straight to Google, so they never pass through the tool call
  or the conversation, and Google answers the PUT with the new file's id and
  link. The URL's `upload_id` is the only key the PUT needs: whoever holds the
  URL can create that one file and touch no other, and Google expires it after
  a week. Nothing exists in Drive until the bytes arrive.
- `create_file` is the inline mode: the content travels in the tool call, as
  text or base64, up to 5 MB. Its description says it is context-heavy and
  points at `create_upload_url` for anything but a short text.
- Both convert on the way in when asked: text, Markdown, HTML or .docx into a
  Google Doc, CSV, TSV or .xlsx into a Google Sheet, .pptx into Google Slides.
  Any other pairing is refused before Drive is called.
- `update_file_metadata` renames a file or folder, or sets its description.
- `move_file` moves a file or folder into another folder and says where it was,
  so the move can be undone.
- `copy_file` copies a file to a new id, optionally with a new name and folder.
  The copy does not take the original's own sharing, but it inherits the
  sharing of the folder it lands in. Folders cannot be copied.
- `trash_file` moves a file or folder to Drive's trash, and `restore_file` takes
  it back out. A trashed folder takes what the account owns inside it along.
  Drive deletes a trashed file for good after 30 days.

### Downloads

`create_download_url` returns a `curl -o '<name>' '<url>'` command. It takes any
stored file, and exports a Google-native one with `export_format`:

| File   | Formats, default first                            |
| ------ | ------------------------------------------------- |
| Doc    | `docx`, `pdf`, `odt`, `rtf`, `epub`, `md`, `txt`  |
| Sheet  | `xlsx`, `pdf`, `ods`, `csv` (the first tab only)  |
| Slides | `pptx`, `pdf`, `odp`, `txt`                       |
| Drawing | `png`, `pdf`, `svg`                              |

Drive has no equivalent of an upload session for a download: fetching a private
file takes the account's token. So the URL is strad's own. It goes through the
gateway's `/mcp-download/<slug>/<token>` to this server, which fetches the file
with its own credential and streams it on. Google's token stays here.

- **It works once.** It is spent when it is presented, so any request counts,
  and of two at the same moment one gets the file. If Drive refuses before it sends
  a byte, the link is handed back and can be tried again. Once the file has
  started, it stays spent: a transfer that breaks off cannot be resumed, `curl`
  exits non-zero, and the caller asks for a new link.
- **It lasts 15 minutes**, and opens one file, on one slug, for one account. The token
  is sealed, so a log that records the URL does not record the file's id.
- **It is a secret** until it is used: it needs no other credential.
- The file is checked when the link is made and again when it is used. A folder,
  a Form, and a file whose owner turned off downloading are refused. A shortcut
  is followed.
- The name in the command is Drive's, with everything but letters, digits,
  spaces and `._()-` replaced, so it cannot break out of the command. The
  result also gives the file's SHA-256 when Drive has one.
- The HTTP status says what went wrong: `410` used or expired, `403` not valid or not
  allowed, `404` gone, `409` no longer downloadable, `413` too large, `503`
  throttled, `504` Drive did not start in time. After a `503` or `504` the same
  command can be run again.

**On its own, this server has no gateway to serve a link**, and no
authentication of its own to put in front of one, so the tool is listed and
refuses with a message that points at `read_file` and the file's browser link.

### PDFs

`read_file` returns a PDF one page at a time: each page's text layer, and a
picture of any page the text does not carry.

- `pages` picks them: `3`, `1-4`, `2,5,7-9` or `all`. The default is the first 5,
  and a call returns at most 10.
- `images` is `auto`, `always` or `never`. `auto` draws a page that has no text
  layer or almost none, one that images mostly cover (a scan, with or without
  OCR or a stamp of text), and one with filled-in or signed fields, typed-on
  text, stamps or ink, because those are not in the text. `always`
  draws every returned page, which is how to see a chart or a table's layout.
- A page with no text layer says so, at the top of the result and on the page.
  A text page that also holds an image says that too.
- The first line names the next call: `More: pages="6-12"`. A page that does not
  fit in `max_chars` goes whole into the next call. Only a page longer than
  `max_chars` by itself is split, and then the line adds a `start_char`.

A picture is the whole page as a viewer draws it, at most 1,400 pixels wide and
2,000 tall, by PDF.js on `@napi-rs/canvas`. A PDF is untrusted input, so it is
read in a child process with a deadline and a memory limit, one PDF at a time
per server process. The child is handed an empty environment, but it runs as the
same user, so it is not a sandbox. The bounds are in `src/pdf/limits.ts`.

**Not here, on purpose:**

- **Permanent delete and emptying the trash.** Trash is recoverable for 30 days,
  and a delete is not. A model that wants a file gone gets `trash_file`.
- **Sharing and permissions.** Sharing is the one call here that sends a file to
  someone else, and Google emails them about it. strad's google-docs server
  keeps `share_document` in a tier of its own for that reason. If Drive needs
  it, it gets the same treatment, not a place in `full`.
- **Editing a file's content.** No tool overwrites an existing file. Drive can
  only replace a file's whole content, and a Google Doc rebuilt that way from
  Markdown, text or HTML loses its formatting, images and tabs, and can
  orphan comments. Editing a document in place needs the Docs API, which is a Google
  Docs server's job. To produce new content, `create_file` makes a new file.

All twelve are served unless you set `GOOGLE_DRIVE_ENABLED_TOOLGROUPS`. The
server refuses to start on a group it does not recognise (`read-only`, say) and
exits 2, instead of reading the typo as "every group".

## Build

You need Node 22 or later. The server is one npm workspace of the
`images/bundle-google` package, so install and build from there:

```bash
git clone https://github.com/tadasant/strad.git
cd strad/images/bundle-google
npm ci
npm run build
```

The entrypoint is then `dist/standalone/google-drive.js`. The examples below run
from `images/bundle-google`. From anywhere else, use the absolute path to that file.

## Credentials

The server signs in as **one Google account** with an OAuth refresh token. That
can be a personal `@gmail.com` account or a Workspace one. There is no
service-account mode.

| Variable                           | What it is                                                                 |
| ---------------------------------- | -------------------------------------------------------------------------- |
| `GOOGLE_DRIVE_OAUTH_CLIENT_ID`     | your OAuth client's id                                                     |
| `GOOGLE_DRIVE_OAUTH_CLIENT_SECRET` | its secret                                                                 |
| `GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN` | a refresh token for the account, consented for the scopes below            |
| `GOOGLE_DRIVE_ENABLED_TOOLGROUPS`  | optional: `readonly`, `readwrite` or `full`                                |

**Scopes.** Consent only what the tier you run needs. The token's scopes are
what Google enforces. The tool group only decides which tools a client sees.

| Tier        | Consent for                                                                                              | What the token can then do                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `readonly`  | `https://www.googleapis.com/auth/drive.readonly`                                                         | read every file the account can see, and change none of them                                                     |
| `readwrite` | `https://www.googleapis.com/auth/drive.readonly` and `https://www.googleapis.com/auth/drive.file`        | that, and create files and folders. It can write only to files and folders this OAuth client created            |
| `full`      | `https://www.googleapis.com/auth/drive`                                                                  | read, create, rename, move, copy and trash any file the account itself may. This scope also covers the other two |

- `drive.file` reaches only files this OAuth client created. So under
  `readwrite`, `create_file` and `create_folder` work at the top of My Drive and
  inside folders made with `create_folder`. A folder someone made by hand in
  Drive is expected to refuse them. That has not been checked against a live
  account (`HACKS.md` #124).
- The `full` tools also run on a `drive.file` token. There they **work** on
  every file and folder this client created, renaming, moving and trashing
  them, and on anything else Google answers 403 or 404, with an error that says
  to re-consent with `drive`.
- **Moving up a tier means re-consenting.** A refresh token keeps the scopes it
  was minted with. To go from `readwrite` to `full`, run the consent flow below
  again with `https://www.googleapis.com/auth/drive`, replace
  `GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN`, and set `GOOGLE_DRIVE_ENABLED_TOOLGROUPS=full`
  (or leave it unset).
- **Unset means every tool**, `full` included. A setup from before the `full`
  tier with no group set now lists its five tools, and on a `drive.file`
  token they succeed on the files the client created. Set the group to match
  the token, as every example below does.

For a read-only server, consent `drive.readonly` alone and set
`GOOGLE_DRIVE_ENABLED_TOOLGROUPS=readonly`. Google then refuses a write even if
one reached it.

**Getting a refresh token** with the OAuth Playground:

1. In a Google Cloud project, enable the **Google Drive API**, and create an
   OAuth client of type **Web application** with the authorized redirect URI
   `https://developers.google.com/oauthplayground`.
2. Open <https://developers.google.com/oauthplayground>, click the gear, tick
   **Use your own OAuth credentials** and paste the client id and secret.
3. In "Input your own scopes", enter the scopes for your tier from the table
   above, separated by a space.
   Click **Authorize APIs** and sign in as the account the server should use.
4. Click **Exchange authorization code for tokens** and copy the refresh token.

While the OAuth consent screen is in **Testing** mode, Google expires the
refresh token after 7 days. Every call then fails with `invalid_grant`, and the
error says to mint a new token. Publishing the consent screen keeps a token
longer, but `drive.readonly` and `drive` are **restricted** scopes: an
unverified published app shows Google's "unverified app" warning at consent and
is capped at 100 users. For a Workspace account, an **Internal** consent screen avoids both the
expiry and the warning.

None of the credentials is needed to start. The server reads them on the first
tool call, so with nothing set it still boots and answers `tools/list`, and every
tool call returns an error naming the missing variables. It says so on stderr at
startup.

## Run it locally (stdio)

stdio is the default transport:

```bash
GOOGLE_DRIVE_OAUTH_CLIENT_ID=1234-abc.apps.googleusercontent.com \
GOOGLE_DRIVE_OAUTH_CLIENT_SECRET=GOCSPX-... \
GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN=1//0g... \
GOOGLE_DRIVE_ENABLED_TOOLGROUPS=readonly \
node dist/standalone/google-drive.js
```

Set `GOOGLE_DRIVE_ENABLED_TOOLGROUPS` to the tier your token was consented for:
`readonly`, `readwrite` or `full`.

Start it with `node` directly, not through `npm run`. npm prints a banner to
stdout, and in stdio mode stdout carries only protocol messages. The server logs
to stderr. Run with `--help`, it prints the flags.

For Claude Desktop (`claude_desktop_config.json`), or any client that reads the
same `mcpServers` shape:

```json
{
  "mcpServers": {
    "google-drive": {
      "command": "node",
      "args": ["/absolute/path/to/strad/images/bundle-google/dist/standalone/google-drive.js"],
      "env": {
        "GOOGLE_DRIVE_OAUTH_CLIENT_ID": "1234-abc.apps.googleusercontent.com",
        "GOOGLE_DRIVE_OAUTH_CLIENT_SECRET": "GOCSPX-...",
        "GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN": "1//0g...",
        "GOOGLE_DRIVE_ENABLED_TOOLGROUPS": "readonly"
      }
    }
  }
}
```

For Claude Code:

```bash
claude mcp add google-drive \
  -e GOOGLE_DRIVE_OAUTH_CLIENT_ID=1234-abc.apps.googleusercontent.com \
  -e GOOGLE_DRIVE_OAUTH_CLIENT_SECRET=GOCSPX-... \
  -e GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN=1//0g... \
  -e GOOGLE_DRIVE_ENABLED_TOOLGROUPS=readonly \
  -- node /absolute/path/to/strad/images/bundle-google/dist/standalone/google-drive.js
```

This adds the server to the current project only. Add `-s user` to make it
available in every project.

## Run it as an HTTP service on localhost

```bash
node dist/standalone/google-drive.js --transport http --port 3200
# [google-drive] serving MCP on http://127.0.0.1:3200/mcp
```

| Setting   | How                                       | Default     |
| --------- | ----------------------------------------- | ----------- |
| transport | `--transport stdio` or `--transport http` | `stdio`     |
| port      | `--port N`, else the `PORT` env var       | `3000`      |
| host      | `--host H`                                | `127.0.0.1` |

The MCP endpoint is `/mcp` (Streamable HTTP). `GET /healthz` returns
`{"ok":true,"server":"google-drive"}` and never contacts Google. The credentials
are the same environment variables as in stdio mode.

The server is stateless. It builds a fresh server for every POST and issues no
session id, so any number of clients can share it. `GET /mcp` and `DELETE /mcp`
answer `405`. Request bodies are limited to 8 MB.

To check it, list the tools with curl:

```bash
curl -s http://127.0.0.1:3200/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The reply is a server-sent event. The JSON is on the `data:` line, after
`event: message`. You can also open it in the MCP Inspector
(`npx @modelcontextprotocol/inspector`), with transport **Streamable HTTP** and
URL `http://127.0.0.1:3200/mcp`, or add it to Claude Code by URL:

```bash
claude mcp add --transport http google-drive http://127.0.0.1:3200/mcp
```

**The HTTP endpoint has no authentication.** Anyone who can reach the port can
read the account's Drive, add files to it, and in the `full` tier rename, move
and trash its files. On the default loopback host it refuses any request whose
`Host` header is not loopback, so a web page in your browser cannot reach
it through DNS rebinding. Any other `--host`, such as `0.0.0.0` or a LAN address,
turns that check off and exposes the server to your network. Do that only behind
something that authenticates. Authenticating callers is what strad adds in front
of this server.

## Limits

- `read_file` reads at most 10 MB of text (Google's own export ceiling) and 5 MB
  of image, and returns at most 100,000 characters per call (25,000 by default).
- A PDF may be up to 40 MB. A call has 20 seconds to wait its turn, 40 to
  download the file and 45 to read it. If the 45 run out, the pages that were
  finished come back and the result says so. With four calls already waiting, the
  next is refused as busy. A password-protected PDF is refused, and so is one that
  claims more than 10,000 pages.
- Reading a PDF may use 800 MB of memory. A page that needs more, or that crashes
  the reader, is named in the result, with the call that goes on without it.
- A PDF page's text is its text layer in the file's own order, so columns and
  tables can come out jumbled. `images="always"` shows the page. An embedded
  image over 40 million pixels is not decoded, and the page says its picture is
  incomplete.
- `create_file` uploads at most 5 MB. Through strad, core's 4 MB `/mcp` body
  cap is the tighter bound on base64 content.
- `create_upload_url` sets no size limit of its own; Drive stores up to 5 TB
  from one PUT, and with `convert_to` Google's far lower import limits for
  Docs, Sheets and Slides apply. The printed command uploads from a file path;
  piping into `--upload-file -` sends no length, and whether Drive completes a
  session from that is not established. A PUT that dies part-way can be resumed against the same URL with
  Drive's documented `Content-Range` protocol; the command the tool prints
  sends the whole file at once.
- `create_download_url` takes files up to 5 GB. Drive has 60 seconds in all to
  start sending and the transfer 60 minutes to finish. Google exports at most 10 MB,
  and that only shows when the link is used, as a `413`. Nothing is held in
  memory or on disk on the way.
- Used links are remembered in memory. A restart forgets them, and a bundle run
  at more than one instance keeps one list per instance, so in those cases a link
  could be used again until its 15 minutes are up.
- `read_file` exports a Google Sheet's first tab only. For the other tabs, ranges or
  formulas, use the google-sheets server.
- A search across many shared drives can be partial. Drive says so, and so does
  `search_files`.
- `name_contains` is Drive's prefix match on the words of a name, not a
  substring match. `query` matches anywhere, in content too.
- Each `read_file` call exports or downloads the whole file again, so paging
  through a large Doc or PDF costs one whole transfer per call.
- Stored text is decoded as UTF-8. A file in another encoding, such as a
  Latin-1 CSV, comes back with replacement characters.
- A link-shared file that needs a resource key (`resourcekey=` in its URL) is
  not supported. The key is dropped, and Drive answers 404.

## Tests

From `images/bundle-google`, `npm test` runs:

- `vendor/google-drive-shared/test/` — the wire: every Drive request's URL,
  query and body, the multipart upload, the upload session's open request, the
  metadata PATCHes and copy the `full` tools send, the download cap, the 429
  retry, and the 403 reasons. The OAuth client: one token exchange per burst,
  the `invalid_grant` hint, and a 401 that refreshes. Also the search query and
  id parsing, each tool against a fake client (including every refusal the
  `full` tools make before they write, and the command `create_upload_url`
  prints), and the tiers and tool groups. `test/download-link.test.ts` covers
  download links: once, the expiry, the slug and account they are bound to, what is
  refused, and the printed command under a real shell. `test/read-pdf.test.ts` reads synthetic
  PDFs through the real child process: text pages, scans, OCR, forms, paging
  and every limit.
- `test/standalone.test.ts` — both transports against the built entrypoint, with
  no credentials set, and the `readonly` and `readwrite` groups. One test reads a
  PDF through the built entrypoint over both, with Drive's HTTP API faked.

Nothing in CI calls Google, and no real account has been read or written through this server (`HACKS.md` #124).
