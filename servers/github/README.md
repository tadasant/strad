# GitHub MCP server

strad's own GitHub server. It acts as a GitHub App, reads issues and pull
requests in a configured list of repositories, and publishes MCP Events for
them. Setup and every tool are on the docs site at `docs/servers/github`, the
events at `docs/servers/events`. This file is what someone working in the tree
needs.

```sh
npm ci && npm test
```

| File | What it owns |
| ---- | ------------ |
| `shared/src/config.ts` | the App, and the repository list: the only maker of a `Repo` |
| `shared/src/auth.ts` | the App's JWT, installations, one token per repository, and the scrubber |
| `shared/src/client.ts` | one GET about one configured repository |
| `shared/src/tools.ts` | the four tools |
| `shared/src/events/ingest.ts` | the read that makes events, the lease, the buffer, delivery |
| `shared/src/events/normalize.ts` | what an event says, and what GitHub's answers really look like |
| `shared/src/events/inbound.ts` | the App's own webhook: signature, then nothing but which repository to read |

`shared/src/events/state-store.ts` and `shared/src/events/webhook/` are vendored:
edit the source and run `npm run statestore:sync` or `npm run eventswebhook:sync`
at the repository root.

## Four rules a change must keep

- **Nothing outside the repository list is asked for.** Take a `Repo`, never a string.
- **Nothing writes.** `client.ts` has no verb but GET, and tokens are minted read-only.
- **The App's own comments are never events.** Missing one is a loop.
- **No secret in a result, an error or a log line.** Everything a tool returns
  goes through the scrubber in `server.ts`.

## The fake

`shared/test/fake-github.ts` is an HTTP server that verifies the App's JWT with
the public key, and holds each token to its hour, its repository and its
permissions. The shapes and the quirks in it were read off public repositories on
api.github.com. Nothing in it has been compared with a real App (`HACKS.md` #203).
