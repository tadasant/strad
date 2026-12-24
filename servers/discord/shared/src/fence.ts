/**
 * The guild and channel allowlists, and the one way to a channel.
 *
 * Every tool gets a channel from {@link Fence.channel} and a guild from
 * {@link Fence.guild}; nothing else in this server turns an id a caller gave
 * into something to read.
 *
 * A bare channel id says nothing about where it is, so it takes one lookup,
 * `GET /channels/{id}`, and the answer is judged and not the question: its guild
 * must be allowed, and its own id, or its parent's when it is a thread, must be
 * on the channel list if there is one. A DM has no guild and is always refused.
 * What was refused is not described, not even why, since the caller may not see it.
 *
 * @see https://docs.discord.com/developers/resources/channel#channel-object
 */
import type { DiscordClient } from "./client.js";
import { ENV, type DiscordConfig } from "./config.js";
import { InputError, RefusedError } from "./errors.js";

export interface Overwrite {
  id: string;
  /** 0 is a role, 1 a member. */
  type: number;
  allow: string;
  deny: string;
}

export interface Channel {
  id: string;
  type: number;
  guild_id?: string;
  name?: string | null;
  topic?: string | null;
  nsfw?: boolean;
  position?: number;
  /** The category of a channel; the channel of a thread. */
  parent_id?: string | null;
  permission_overwrites?: Overwrite[];
  owner_id?: string;
  last_message_id?: string | null;
  message_count?: number;
  thread_metadata?: { archived?: boolean; locked?: boolean; archive_timestamp?: string };
}

/** A channel that passed the fence, with the guild Discord says it is in. */
export interface AllowedChannel extends Channel {
  guild_id: string;
}

export const TYPE = {
  text: 0,
  dm: 1,
  voice: 2,
  groupDm: 3,
  category: 4,
  announcement: 5,
  announcementThread: 10,
  publicThread: 11,
  privateThread: 12,
  stage: 13,
  directory: 14,
  forum: 15,
  media: 16,
} as const;

const TYPE_NAMES: Record<number, string> = {
  0: "text",
  2: "voice",
  4: "category",
  5: "announcement",
  10: "announcement_thread",
  11: "public_thread",
  12: "private_thread",
  13: "stage",
  14: "directory",
  15: "forum",
  16: "media",
};

export const typeName = (type: number): string => TYPE_NAMES[type] ?? `type_${type}`;

export const isThread = (channel: Pick<Channel, "type">): boolean =>
  channel.type === TYPE.announcementThread ||
  channel.type === TYPE.publicThread ||
  channel.type === TYPE.privateThread;

export class Fence {
  constructor(
    private readonly config: DiscordConfig,
    private readonly client: DiscordClient,
  ) {}

  /** The channel list, or undefined when every channel of an allowed guild is. */
  get channelIds(): ReadonlySet<string> | undefined {
    return this.config.channelIds;
  }

  get guildIds(): ReadonlySet<string> {
    return this.config.guildIds;
  }

  /** The guild asked for, or the only one there is. Makes no request. */
  guild(id: string | undefined): string {
    if (id === undefined) {
      const [only, ...others] = this.config.guildIds;
      if (only !== undefined && others.length === 0) return only;
      throw new InputError("`guild_id` is required: this slug may read more than one server. list_guilds names them.");
    }
    if (!this.config.guildIds.has(id)) {
      throw new RefusedError(`Server ${id} is not one this slug may read (${ENV.guildIds}).`);
    }
    return id;
  }

  /** Whether a channel or thread of an ALLOWED guild is on the channel list. */
  permits(channel: Pick<Channel, "id" | "type" | "parent_id">): boolean {
    const list = this.config.channelIds;
    if (!list) return true;
    // A thread is its parent, and only its parent. A channel's own `parent_id`
    // is its category, which lists nothing.
    if (isThread(channel)) return typeof channel.parent_id === "string" && list.has(channel.parent_id);
    return list.has(channel.id);
  }

  /**
   * Look a channel or thread up and refuse it if it is outside the fence.
   * `inGuild` is the guild the caller said it was in, which must be the truth.
   */
  async channel(id: string, inGuild?: string): Promise<AllowedChannel> {
    const channel = await this.client.get<Channel>(`/channels/${id}`);
    if (
      channel.id !== id ||
      channel.type === TYPE.dm ||
      channel.type === TYPE.groupDm ||
      !channel.guild_id ||
      !this.config.guildIds.has(channel.guild_id) ||
      !this.permits(channel)
    ) {
      throw new RefusedError(
        `Channel ${id} is not one this slug may read: it is outside ${ENV.guildIds} or ${ENV.channelIds}, or is a ` +
          "direct message, which this server never reads. A thread counts as the channel it is in.",
      );
    }
    if (inGuild !== undefined && channel.guild_id !== inGuild) {
      throw new RefusedError(`Channel ${id} is not in server ${inGuild}.`);
    }
    return channel as AllowedChannel;
  }
}
