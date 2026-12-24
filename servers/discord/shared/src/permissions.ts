/**
 * Two questions, answered with Discord's published permission algorithm: can
 * `@everyone` see a channel, and can the bot read its history.
 *
 * Bitsets are strings of any length, so they are BigInt throughout.
 *
 * @see https://docs.discord.com/developers/topics/permissions#permission-overwrites
 */
import type { DiscordClient } from "./client.js";
import { isThread, TYPE, type AllowedChannel, type Channel, type Overwrite } from "./fence.js";

export const ADMINISTRATOR = 1n << 3n;
export const VIEW_CHANNEL = 1n << 10n;
export const READ_MESSAGE_HISTORY = 1n << 16n;
export const CONNECT = 1n << 20n;
const ALL = ~0n;

export interface Role {
  id: string;
  permissions: string;
}

const has = (bits: bigint, flag: bigint): boolean => (bits & flag) === flag;

function apply(bits: bigint, overwrites: readonly Overwrite[]): bigint {
  let allow = 0n;
  let deny = 0n;
  for (const o of overwrites) {
    allow |= BigInt(o.allow);
    deny |= BigInt(o.deny);
  }
  return (bits & ~deny) | allow;
}

/** What `@everyone`, a role whose id is the guild's, holds in one channel. */
export function everyonePermissions(
  guildId: string,
  roles: readonly Role[],
  overwrites: readonly Overwrite[] = [],
): bigint {
  const everyone = roles.find((r) => r.id === guildId);
  // Unknown is no: the answer is used to decide what may be quoted.
  if (!everyone) return 0n;
  const base = BigInt(everyone.permissions);
  if (has(base, ADMINISTRATOR)) return ALL;
  return apply(
    base,
    overwrites.filter((o) => o.type === 0 && o.id === guildId),
  );
}

/**
 * Whether every member of the guild can see what is in this channel or thread.
 * The chat of a voice or stage channel needs Connect as well as View. A thread
 * takes its parent's permissions, except that a private one is for whoever was
 * added to it.
 */
export function everyoneCanView(
  channel: Channel,
  guildId: string,
  roles: readonly Role[],
  parentOf: (id: string) => Channel | undefined,
): boolean {
  if (channel.type === TYPE.privateThread) return false;
  const source = isThread(channel) ? parentOf(channel.parent_id ?? "") : channel;
  if (!source?.permission_overwrites) return false;
  const needed = source.type === TYPE.voice || source.type === TYPE.stage ? VIEW_CHANNEL | CONNECT : VIEW_CHANNEL;
  return has(everyonePermissions(guildId, roles, source.permission_overwrites), needed);
}

/** The bot's own permissions in a channel or thread. Up to four requests. */
export async function botPermissions(client: DiscordClient, channel: AllowedChannel): Promise<bigint> {
  const guildId = channel.guild_id;
  const me = await client.get<{ id: string }>("/users/@me");
  const [member, roles, source] = await Promise.all([
    client.get<{ roles: string[] }>(`/guilds/${guildId}/members/${me.id}`),
    client.get<Role[]>(`/guilds/${guildId}/roles`),
    isThread(channel) ? client.get<Channel>(`/channels/${channel.parent_id}`) : Promise.resolve<Channel>(channel),
  ]);
  const mine = new Set(member.roles);
  let bits = 0n;
  for (const role of roles) if (role.id === guildId || mine.has(role.id)) bits |= BigInt(role.permissions);
  if (has(bits, ADMINISTRATOR)) return ALL;
  const overwrites = source.permission_overwrites ?? [];
  bits = apply(bits, overwrites.filter((o) => o.type === 0 && o.id === guildId));
  bits = apply(bits, overwrites.filter((o) => o.type === 0 && o.id !== guildId && mine.has(o.id)));
  return apply(bits, overwrites.filter((o) => o.type === 1 && o.id === me.id));
}

export const canReadHistory = (bits: bigint): boolean => has(bits, VIEW_CHANNEL) && has(bits, READ_MESSAGE_HISTORY);
