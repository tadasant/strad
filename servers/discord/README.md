# Discord MCP server

strad's own read-only Discord server. It signs in as a bot and has six tools:
the servers it may read, their channels and threads, messages by channel, by
link and by search.

The full page is `docs/src/content/docs/servers/discord.md`.

## Environment

| Variable              | Required | What it is                                                                                     |
| --------------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `DISCORD_BOT_TOKEN`   | yes      | The bot's token. Secret                                                                        |
| `DISCORD_GUILD_IDS`   | yes      | The server ids it may read, separated by commas. Unset, every call is refused                  |
| `DISCORD_CHANNEL_IDS` | no       | Narrows that to these channels. A thread counts as its channel. Set and empty refuses everything |

All three are read on each call. In strad's bundle each is read under the slug's
own name only, so a slug is served on `path: /<its own slug>`.

## Where the guarantees are

- **Only `GET`**: `readOnlyFetch` in `shared/src/client.ts` refuses any other
  method and any body, and `READ_ROUTES` lists every path that can be asked for.
- **The allowlists**: `shared/src/fence.ts`. Every tool gets its server and
  channel from there, and every list and search result goes back through it.
- **The token**: scrubbed from every result and error. The server logs nothing.

## Tests

```
cd servers/discord && npm ci && npm test
```

They run against `shared/test/fake-discord.ts`, a fake written from Discord's
published reference. The server has not met the real API (`HACKS.md` #202).
