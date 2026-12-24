---
title: Discord
description: strad's own read-only Discord server — servers, channels, threads and messages as a bot, every request a GET, inside an allowlist of servers and channels.
---

Read a Discord server from an agent: its channels, its threads, the last week of
a channel, one linked message, or a search. The server is strad's own,
`servers/discord`, served at `/discord` in strad's bundle image. It signs in as a
bot and only reads.

## Tools

| Tool              | What it reads                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| `list_guilds`     | The servers this slug may read (Discord's API calls a server a guild)                             |
| `list_channels`   | A server's channels: name, topic, type, category, and whether `@everyone` can view each           |
| `list_threads`    | A server's active threads, or one channel's archived public ones. A forum's posts are all threads |
| `get_messages`    | A channel's or thread's messages, by time or by message id. `since: "7d"` is the last week        |
| `get_message`     | One message, by its link or by channel and message id                                             |
| `search_messages` | A server's messages by text or author, with channel and time filters                              |

A message comes with its permalink, author (id, display name, whether a bot),
times, text, reply target, thread, reaction counts, and the names of its files and
embeds. Files themselves are not returned. A forwarded message carries the
forwarded text and does not say where it came from.

**`everyone_can_view`** is worked out from the `@everyone` role and the channel's
overwrites, by Discord's published rules. True means any member of the server can
see the channel. For a voice or stage channel it also needs Connect, as their chat
does. It does not mean the server is open to the public. A private thread is
always false.

**The text is written by strangers.** The tool descriptions tell an agent to treat
it as data. That is a hint to the model and not a control, so think about what
else a session that reads Discord can do.

## What it cannot do

It cannot post, edit, delete, react, open a DM, join a thread, or change a role or
channel. There is no tool for any of it, and the HTTP client under the tools
refuses every method but `GET` and every path but the eleven it needs. A
per-slug `tools:` policy is a second fence on top.

It never reads a DM.

## Making the bot

In the [Developer Portal](https://discord.com/developers/applications):

1. Create an application, and copy the token from its **Bot** page.
2. On the same page, turn on the **Message Content** intent. Without it Discord
   blanks the text of nearly every message. A verified app has to apply to Discord
   for it.
3. Invite the bot with the `bot` scope and permission integer `66560`: View
   Channels (1024) and Read Message History (65536). A manager of the Discord
   server opens this link, with the application's id in it:

   ```
   https://discord.com/oauth2/authorize?client_id=<application id>&scope=bot&permissions=66560
   ```

That is the least that works. A channel's own permissions can still hide it from
the bot. The text chat of a voice or stage channel needs Connect as well, which
66560 does not include. No Gateway connection is made.

## Configuring a slug

| Variable              | Required | What it is                                                                          |
| --------------------- | -------- | ----------------------------------------------------------------------------------- |
| `DISCORD_BOT_TOKEN`   | yes      | The bot's token                                                                     |
| `DISCORD_GUILD_IDS`   | yes      | The server ids this slug may read, separated by commas                              |
| `DISCORD_CHANNEL_IDS` | no       | Only these channels. A thread counts as the channel it is in. A category lists nothing |

```yaml
- slug: discord-example
  kind: supplementary-image
  image: ghcr.io/tadasant/strad-bundle:<version>
  bundle: bundle
  path: /discord-example
  entitlements: [admin]
  params: true
  paramsRefresh: [DISCORD_BOT_TOKEN]
  env:
    DISCORD_GUILD_IDS: "197038439483310086"
    DISCORD_CHANNEL_IDS: "290926798999357250,290926798999357251"
```

With that config the token is entered on the console's secrets page, and
[`paramsRefresh:`](/operate/secrets/#paramsrefresh--a-rotation-that-lands-without-a-deploy)
puts it to use within five minutes, with no deploy. Until then the six tools are
listed, the mount is `degraded`, and every call says what is missing.

**The path must be the slug's own.** Each variable is read as
`<SLUG>__<VARIABLE>`, and a bare one, which may be a sibling's, is never read. The
renderer writes that name for every variable in `env:` and `params:`, so the
config above needs nothing extra.

**Two Discord slugs on one bundle** have to write the slug's own names
themselves, because strad refuses two servers that give one variable different
values:

```yaml
- slug: discord-other
  path: /discord-other
  params: true
  paramsRefresh: [DISCORD_OTHER__DISCORD_BOT_TOKEN]
  env:
    DISCORD_OTHER__DISCORD_GUILD_IDS: "197038439483310087"
```

## The allowlists

A bot can be added to any server by whoever manages it, so where the bot is does
not decide what a slug reads. `DISCORD_GUILD_IDS` does, and without it every call
is refused. So is every call when either list holds something that is not an id,
or when the channel list is set and empty: a list that cannot be read is never
taken as "no limit".

- **A server id**, given or in a link, is checked before Discord is called.
- **A channel id** says nothing about where it is, so it takes one lookup. The
  channel's real server must be allowed, and its own id, or its parent's when it
  is a thread, must be on the channel list if there is one. A DM, another server's
  channel and an unlisted one are refused in the same words.
- **A list or a search** asks Discord only for what is allowed, and each result is
  then checked again. A result outside the lists is dropped. With a channel list,
  a search does not give a total.
- **A category's name** is shown on the channels in it, listed or not.

What was posted in an allowed channel is returned, whoever wrote it and wherever
they copied it from. That includes forwards and crossposts, without saying which
channel they came from.

## When Discord says nothing

Three of Discord's answers look like an empty channel and are not:

- **The Message Content intent is off.** Messages arrive with blank text and no
  error. When every ordinary message by another author on a page is blank, the
  result has a `warning` that says so.
- **Read Message History is missing.** The list is empty, with no error. On an
  empty page the server works out the bot's permissions in that channel, and
  either fails naming the permission or says the channel is quiet.
- **A search index is not ready.** Discord answers 202 the first time a server is
  searched. The call waits up to 20 seconds in all, over at most six tries, then
  fails and says it is not "no results". A rate limit (429) gets the same bound,
  and a longer wait is reported with its length.

Search has its own gaps. It never returns reactions, so they are null there. It
skips age-restricted channels unless `include_age_restricted` is set. Discord
does not document whether searching a channel covers its threads, so the active
ones are named in the request and a result says that archived ones may be missing.
Discord takes 500 channels and threads at once, and a result says when that left
some out.

:::caution
Its tests run against a fake written from Discord's reference. It has not met the
real Discord. See [Limitations #202](/limitations/#202-the-discord-server-has-met-a-fake-discord-only).
:::
