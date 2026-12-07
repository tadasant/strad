# iCloud Photos and iCloud Notes MCP servers

strad's iCloud servers: READ-ONLY access to one Apple account's photo library
and its notes, through iCloud.com's own web services. TWO MOUNTS, ONE TREE, ONE
SIGN-IN: `createMCPServer({ app: "photos" | "notes" })` builds either, both read
the same sealed session, and the bundle host builds both from the same
environment. The full pages, with the sign-in and operations, are
`docs/servers/icloud-photos` and `docs/servers/icloud-notes` on the docs site.
This file is what someone working in the tree needs.

## Files

| File | What |
| --- | --- |
| `shared/src/srp.ts` | the client half of Apple's SRP-6a, native BigInt |
| `shared/src/http.ts` | a cookie jar and the Apple headers a sign-in carries forward |
| `shared/src/apple.ts` | `idmsa.apple.com` (sign-in, SMS code, trust) and `setup.icloud.com` (`accountLogin`, `validate`, ADP web access) |
| `shared/src/cloudkit.ts` | one container's private database, the CloudKit error, and the two containers this tree reads |
| `shared/src/session.ts` | the sign-in and the session's life, shared by both mounts; `withDatabase` runs a read with revive and the ADP key request |
| `shared/src/photos.ts` | CloudKit's `com.apple.photos.cloud` private database: count, newest-first page (rank 0 is the newest; walked `ASCENDING`), lookup, albums. Sends nothing that writes, and sends iCloud.com's `Origin` on every request: CloudKit refuses a cookie request without it (`421 Missing validate token`) |
| `shared/src/session-store.ts` | the two sealed objects in the shared state bucket |
| `shared/src/service.ts` | the Photos reads |
| `shared/src/notes.ts` | CloudKit's `com.apple.notes` private database, zone `Notes`: the `changes/zone` walk and lookups. Sends nothing that writes |
| `shared/src/note-body.ts` | a note body: gzipped protobuf → text and attribute runs → Markdown or plain |
| `shared/src/notes-service.ts` | the Notes reads: the in-memory index kept current by sync token, search, one note |
| `shared/src/tool-kit.ts` | what both tool lists share: argument parsing, the error guard, `get_status` and the three admin tools |
| `shared/src/tools.ts` | the seven Photos tools |
| `shared/src/notes-tools.ts` | the eight Notes tools |
| `shared/src/state-store.ts` | GENERATED from `src/state/store.ts` by `npm run statestore:sync` |

## Tools

Photos (`/icloud-photos`):

| Tool | Group |
| --- | --- |
| `get_status` | readonly |
| `list_photos` | readonly |
| `get_photo` | readonly |
| `list_albums` | readonly |
| `start_login` | admin |
| `submit_login_code` | admin |
| `logout` | admin |

Notes (`/icloud-notes`): `get_status`, `list_folders`, `list_notes`,
`search_notes`, `get_note` (readonly), and the same three admin tools.

No write tool on either, by design. `servers/bundle/scripts/smoke.mjs` pins both
counts.

## Environment

Required: `ICLOUD_PHOTOS_APPLE_ID`, `ICLOUD_PHOTOS_PASSWORD`,
`ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY`, and the shared state store's
`STRAD_STATE_GCS_BUCKET`, `STRAD_STATE_GCS_CLIENT_EMAIL`,
`STRAD_STATE_GCS_PRIVATE_KEY`. Optional: `ICLOUD_PHOTOS_STATE_PREFIX` (default
`icloud-photos`). The Notes mount reads the same names: they are the sign-in's,
named for the first server that used it.

## Tests

`npm ci && npm test`. `shared/test/fake-apple.ts` is a fake Apple as a `fetch`:
the server half of SRP (it holds a verifier, never the password), SMS codes, the
setup service, CloudKit (Photos, and Notes' `changes/zone` log with paging and
sync tokens) and the media host. `shared/test/note-proto.ts` ENCODES note
bodies, written apart from the decoder so a wrong field number in one is not
mirrored by the other. `shared/test/units.test.ts` checks
the SRP client against vectors computed independently from pysrp's formulas.
Nothing in CI talks to Apple.
