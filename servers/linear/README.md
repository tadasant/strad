# Linear MCP server

strad's own Linear server. It acts as a Linear OAuth app through the
`client_credentials` grant, so what it writes is the app's and nobody's in
particular. Setup and every tool are on the docs site at `docs/servers/linear`,
the events at `docs/servers/events`. This file is what someone working in the
tree needs.

```sh
npm ci && npm test
```

| File | What it owns |
| ---- | ------------ |
| `shared/src/token.ts` | minting, renewal, one token source per app per process, and the scrubber |
| `shared/src/client.ts` | one GraphQL request, and one retry when Linear refuses the token |
| `shared/src/guard.ts` | what `query_graphql` and `mutate_graphql` will send |
| `shared/src/tools/` | the tools and every GraphQL document they use |
| `shared/src/events/ingest.ts` | the read that makes events, the lease, the buffer, delivery |
| `shared/src/events/normalize.ts` | who did it, what an event says, and what is never one |
| `shared/src/events/inbound.ts` | Linear's own webhook: signature, then timestamp, then nothing but a wake-up |

`shared/src/events/state-store.ts` and `shared/src/events/webhook/` are vendored:
edit the source and run `npm run statestore:sync` or `npm run eventswebhook:sync`
at the repository root.

## Three rules a change must keep

- **`query_graphql` sends nothing but queries.** A read-only slug allows it. A
  new read tool must send only queries too, and
  `shared/test/tools.test.ts` runs every one and looks.
- **The app's own writes are never events.** Missing one is a loop.
- **No secret in a result, an error or a log line.** Everything a tool returns
  goes through the scrubber in `server.ts`.

## The fake

`shared/test/fake-linear.ts` is an HTTP server that executes GraphQL with
graphql-js against `shared/test/linear-schema.graphql`, the part of Linear's
published schema this server uses. A new field in a document has to be added to
that file from
[Linear's own](https://github.com/linear/linear/blob/master/packages/sdk/src/schema.graphql),
never from memory. No test here has met a live workspace.
