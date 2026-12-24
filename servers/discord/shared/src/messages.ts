/**
 * A Discord message as a tool returns it, and the two ways Discord answers an
 * empty page without saying why.
 *
 * WHAT A MESSAGE CARRIES IN is what was posted in the channel. A forward's text
 * is a copy its sender posted here, so it is returned, without saying which
 * server or channel it came from: that place may be outside the allowlist.
 *
 * @see https://docs.discord.com/developers/resources/message#message-object
 * @see https://docs.discord.com/developers/events/gateway#message-content-intent
 */
import type { DiscordClient } from "./client.js";
import { isThread, type AllowedChannel, type Channel } from "./fence.js";
import { botPermissions, canReadHistory } from "./permissions.js";
import { DiscordApiError } from "./errors.js";

interface User {
  id: string;
  username?: string;
  global_name?: string | null;
  bot?: boolean;
}

interface Embed {
  title?: string;
  url?: string;
  description?: string;
}

interface Attachment {
  filename?: string;
  title?: string;
  content_type?: string;
  size?: number;
}

interface Body {
  content?: string;
  embeds?: Embed[];
  attachments?: Attachment[];
  components?: unknown[];
  sticker_items?: Array<{ name?: string }>;
}

export interface Message extends Body {
  id: string;
  channel_id: string;
  type: number;
  author: User;
  timestamp: string;
  edited_timestamp?: string | null;
  webhook_id?: string;
  mentions?: Array<{ id: string }>;
  reactions?: Array<{ count: number; emoji: { id: string | null; name: string | null } }>;
  poll?: { question?: { text?: string } };
  message_reference?: { type?: number; message_id?: string; channel_id?: string; guild_id?: string };
  message_snapshots?: Array<{ message: Body & { timestamp?: string } }>;
  referenced_message?: Message | null;
  thread?: Channel;
}

const DEFAULT = 0;
const REPLY = 19;
const FORWARD_REFERENCE = 1;
const EMBED_TEXT_MAX = 300;

export const permalink = (guildId: string, channelId: string, messageId?: string): string =>
  `https://discord.com/channels/${guildId}/${channelId}${messageId === undefined ? "" : `/${messageId}`}`;

const short = (text: string): string => (text.length <= EMBED_TEXT_MAX ? text : `${text.slice(0, EMBED_TEXT_MAX)}…`);

/** Files and embeds by name. Their contents and their signed URLs stay behind. */
function body(m: Body) {
  return {
    content: m.content ?? "",
    ...(m.attachments?.length
      ? {
          attachments: m.attachments.map((a) => ({
            name: a.title ?? a.filename ?? null,
            type: a.content_type ?? null,
            bytes: a.size ?? null,
          })),
        }
      : {}),
    ...(m.embeds?.length
      ? {
          embeds: m.embeds.map((e) => ({
            title: e.title ?? null,
            url: e.url ?? null,
            ...(e.description ? { text: short(e.description) } : {}),
          })),
        }
      : {}),
    ...(m.sticker_items?.length ? { stickers: m.sticker_items.map((s) => s.name ?? null) } : {}),
  };
}

function author(m: Message) {
  return {
    id: m.author.id,
    name: m.author.global_name ?? m.author.username ?? null,
    username: m.author.username ?? null,
    is_bot: m.author.bot === true || m.webhook_id !== undefined,
  };
}

/**
 * `where` is the channel or thread the message is in. `reactions` is null, and
 * not empty, when Discord did not send them: search never does.
 */
export function shapeMessage(m: Message, where: { guildId: string; channel?: Channel }, fromSearch = false) {
  const { guildId, channel } = where;
  const ref = m.message_reference;
  const forward = ref?.type === FORWARD_REFERENCE;
  // Named only when it is in this channel, or in the parent a thread started
  // from. A crosspost refers to a channel that may be off the list, in this guild
  // or another.
  const near = ref?.channel_id === m.channel_id || (channel && isThread(channel) && ref?.channel_id === channel.parent_id);
  const target = !forward && near && ref?.message_id && ref.channel_id ? ref : undefined;
  return {
    id: m.id,
    link: permalink(guildId, m.channel_id, m.id),
    channel_id: m.channel_id,
    ...(channel && isThread(channel)
      ? { thread: { id: channel.id, name: channel.name ?? null, parent_channel_id: channel.parent_id ?? null } }
      : {}),
    author: author(m),
    timestamp: m.timestamp,
    ...(m.edited_timestamp ? { edited: m.edited_timestamp } : {}),
    // Joins, boosts, pins and the like are messages with no text of their own.
    ...(m.type === DEFAULT || m.type === REPLY ? {} : { system_type: m.type }),
    ...body(m),
    ...(m.poll ? { poll: m.poll.question?.text ?? null } : {}),
    ...(target
      ? {
          reply_to: {
            id: target.message_id!,
            link: permalink(guildId, target.channel_id!, target.message_id!),
            ...(m.referenced_message ? { author: author(m.referenced_message) } : {}),
            ...(m.referenced_message === null ? { deleted: true } : {}),
          },
        }
      : {}),
    ...(forward && m.message_snapshots?.length
      ? { forwarded: m.message_snapshots.map((s) => ({ timestamp: s.message.timestamp ?? null, ...body(s.message) })) }
      : {}),
    ...(m.thread
      ? { started_thread: { id: m.thread.id, name: m.thread.name ?? null, message_count: m.thread.message_count ?? null } }
      : {}),
    reactions: fromSearch
      ? null
      : (m.reactions ?? []).map((r) => ({ emoji: r.emoji.name ?? r.emoji.id, count: r.count })),
  };
}

export type ShapedMessage = ReturnType<typeof shapeMessage>;

const hasText = (m: Body): boolean =>
  Boolean(m.content || m.embeds?.length || m.attachments?.length || m.components?.length);

/**
 * What a message says about the intent. `blank` has nothing where a person must
 * have put something. A sticker is sent with or without the intent, and what a
 * forward's copy looks like without it is not documented, so on their own those
 * say nothing.
 */
function evidence(m: Message): "readable" | "blank" | "none" {
  if (m.type !== DEFAULT && m.type !== REPLY) return "none";
  if (hasText(m) || m.poll || m.message_snapshots?.some((s) => hasText(s.message))) return "readable";
  return m.sticker_items?.length || m.message_snapshots?.length ? "none" : "blank";
}

const INTENT_WARNING =
  "Every ordinary message by another author here came back with no text, embeds or attachments. The bot's " +
  "Message Content intent is probably off: Discord blanks those fields and reports no error. A human turns it " +
  "on in the Developer Portal, on the app's Bot page, under Privileged Gateway Intents. Until then these " +
  "messages were posted but cannot be read.";

/**
 * Say so when a page looks like the Message Content intent is off.
 *
 * Without it Discord still sends the text of the bot's own messages and of those
 * that mention it, so they prove nothing and are set aside. The bot's id costs a
 * request, made only when something is blank.
 */
export async function intentWarning(messages: readonly Message[], client: DiscordClient): Promise<string | undefined> {
  const blank = messages.filter((m) => evidence(m) === "blank");
  if (blank.length === 0) return undefined;
  const readable = messages.filter((m) => evidence(m) === "readable");
  let me: string;
  try {
    me = (await client.get<{ id: string }>("/users/@me")).id;
  } catch (err) {
    if (!(err instanceof DiscordApiError)) throw err;
    return readable.length === 0 ? INTENT_WARNING : undefined;
  }
  const exempt = (m: Message) => m.author.id === me || m.mentions?.some((u) => u.id === me) === true;
  return blank.every(exempt) || !readable.every(exempt) ? undefined : INTENT_WARNING;
}

export const NONE_IN_RANGE = "The bot can read this channel's history, so there are no messages in this range.";

/**
 * Why Discord sent no messages at all. Without Read Message History it sends an
 * empty list and no error, which is the same answer a quiet channel gives, so
 * the bot's permissions are worked out. Throws when the permission is missing.
 */
export async function explainEmpty(client: DiscordClient, channel: AllowedChannel): Promise<string> {
  let bits: bigint;
  try {
    bits = await botPermissions(client, channel);
  } catch (err) {
    if (!(err instanceof DiscordApiError)) throw err;
    return (
      "Discord returned no messages, and the bot's permissions here could not be checked. Either there are none " +
      "in this range, or the bot lacks Read Message History, which Discord does not report."
    );
  }
  if (!canReadHistory(bits)) {
    throw new DiscordApiError(
      `The bot lacks Read Message History in channel ${channel.id}, so Discord returned an empty list. This is not ` +
        "a quiet channel. A human grants the bot's role that permission, for the server or in this channel's own " +
        "permissions.",
      200,
    );
  }
  return NONE_IN_RANGE;
}
