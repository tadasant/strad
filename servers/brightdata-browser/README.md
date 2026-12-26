# brightdata-browser

strad's own interactive browser server: a remote browser at BrightData that stays
open across tool calls, served at `/brightdata-browser` in the strad bundle image.
The docs page is `docs/src/content/docs/servers/brightdata-browser.md`; what it
costs is `HACKS.md` #209.

| File          | What it owns                                                                       |
| ------------- | ---------------------------------------------------------------------------------- |
| `config.ts`   | the zone's login: as configured, or asked for with the account's API key           |
| `sessions.ts` | the open browsers, the id that finds one, and every way one ends                   |
| `tools.ts`    | the nine tools, and which words an error may use                                   |
| `masking.ts`  | what a page may say back: field values and card numbers, in text and in a picture  |

Rules to keep when changing it:

- **Nothing logs, and nothing quotes `text`.** Playwright's own errors quote what it
  typed and the value of the element it found, so only their first line is ever
  shown, and for an action on an element not even that.
- **The credential travels in a header.** Playwright quotes the endpoint's URL in
  its connection errors.
- **A session is in this process's memory.** `STATEFUL_SESSION_PATHS` in
  `src/deploy/appspec.ts` keeps the component at one instance.

`npm ci && npx playwright-core install --no-shell chromium && npm test` runs the
suite: a real Chromium behind `shared/test/fake-brightdata.ts`.
