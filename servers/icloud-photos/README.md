# iCloud Photos MCP server

strad's iCloud Photos server: READ-ONLY access to one Apple account's photo
library, through iCloud.com's own web services. The full page, with the sign-in
and operations, is `docs/servers/icloud-photos` on the docs site. This file is
what someone working in the tree needs.

## Files

| File | What |
| --- | --- |
| `shared/src/srp.ts` | the client half of Apple's SRP-6a, native BigInt |
| `shared/src/http.ts` | a cookie jar and the Apple headers a sign-in carries forward |
| `shared/src/apple.ts` | `idmsa.apple.com` (sign-in, SMS code, trust) and `setup.icloud.com` (`accountLogin`, `validate`, ADP web access) |
| `shared/src/photos.ts` | CloudKit's `com.apple.photos.cloud` private database: count, newest-first page (rank 0 is the newest; walked `ASCENDING`), lookup, albums. Sends nothing that writes, and sends iCloud.com's `Origin` on every request: CloudKit refuses a cookie request without it (`421 Missing validate token`) |
| `shared/src/session-store.ts` | the two sealed objects in the shared state bucket |
| `shared/src/service.ts` | the session's life (sign in, revive, stop) and the reads |
| `shared/src/tools.ts` | the seven tools |
| `shared/src/state-store.ts` | GENERATED from `src/state/store.ts` by `npm run statestore:sync` |

## Tools

| Tool | Group |
| --- | --- |
| `get_status` | readonly |
| `list_photos` | readonly |
| `get_photo` | readonly |
| `list_albums` | readonly |
| `start_login` | admin |
| `submit_login_code` | admin |
| `logout` | admin |

No write tool, by design. `servers/bundle/scripts/smoke.mjs` pins the count.

## Environment

Required: `ICLOUD_PHOTOS_APPLE_ID`, `ICLOUD_PHOTOS_PASSWORD`,
`ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY`, and the shared state store's
`STRAD_STATE_GCS_BUCKET`, `STRAD_STATE_GCS_CLIENT_EMAIL`,
`STRAD_STATE_GCS_PRIVATE_KEY`. Optional: `ICLOUD_PHOTOS_STATE_PREFIX` (default
`icloud-photos`).

## Tests

`npm ci && npm test`. `shared/test/fake-apple.ts` is a fake Apple as a `fetch`:
the server half of SRP (it holds a verifier, never the password), SMS codes, the
setup service, CloudKit and the media host. `shared/test/units.test.ts` checks
the SRP client against vectors computed independently from pysrp's formulas.
Nothing in CI talks to Apple.
