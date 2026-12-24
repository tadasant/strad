/**
 * What this server runs on: a bot token, and the fence around what it reads.
 *
 * READ AT CALL TIME, NEVER AT BOOT. `tools/list` works with nothing set, and a
 * token entered or rotated under `paramsRefresh:` is used by the next call.
 *
 * THE GUILD ALLOWLIST IS REQUIRED. A bot can be added to any guild by whoever
 * manages that guild, so "wherever the bot is" is not a boundary this
 * deployment controls. Unset, every call is refused.
 *
 * A LIST THAT CANNOT BE READ REFUSES EVERYTHING. A typo'd id, or a channel list
 * that is set and empty, is an error and never "no restriction": the failure
 * that matters here is the one that widens what is read.
 */
import { ConfigError } from "./errors.js";

export const ENV = {
  botToken: "DISCORD_BOT_TOKEN",
  guildIds: "DISCORD_GUILD_IDS",
  channelIds: "DISCORD_CHANNEL_IDS",
} as const;

/**
 * The variable that MAKES an instance. The allowlist rather than the token: it
 * is plain config that a deploy always carries, while the token may be entered
 * in the console afterwards.
 */
export const DISCORD_ENV_NAMES = [ENV.guildIds] as const;

/** Every name this server reads. The bundle host keeps each to its own slug. */
export const DISCORD_ALL_ENV_NAMES = [ENV.botToken, ENV.guildIds, ENV.channelIds] as const;

export type Env = Readonly<Record<string, string | undefined>>;

export interface DiscordConfig {
  /** Secret. */
  botToken: string;
  guildIds: ReadonlySet<string>;
  /** Absent when every channel of the allowed guilds may be read. */
  channelIds?: ReadonlySet<string>;
}

export const SNOWFLAKE = /^[0-9]{15,20}$/;

/**
 * A token's characters. Checked because anything else (a newline, say) makes
 * `fetch` throw an error that quotes the whole header.
 */
const TOKEN = /^[A-Za-z0-9._~+/=-]{20,}$/;

const HOW_TO_GET_IT =
  `${ENV.botToken} is a bot's token, from the Discord Developer Portal (the app's Bot page). ` +
  `${ENV.guildIds} is the comma-separated list of server ids it may read. Both belong in this ` +
  `deployment's config and secrets, under this slug's own name, never in a tool call.`;

export function missingCredentials(env: Env = process.env): string[] {
  return [ENV.botToken, ENV.guildIds].filter((name) => !env[name]?.trim());
}

function idList(name: string, raw: string): ReadonlySet<string> {
  const ids = raw.split(/[\s,]+/).filter((part) => part !== "");
  if (ids.length === 0) {
    throw new ConfigError(
      `${name} is set but names no id, so every call is refused. List the ids, or remove the variable.`,
    );
  }
  const bad = ids.filter((id) => !SNOWFLAKE.test(id));
  if (bad.length > 0) {
    throw new ConfigError(
      `${name} holds ${bad.length === 1 ? "an entry that is" : `${bad.length} entries that are`} not a ` +
        `Discord id (a number of 17 to 20 digits), so every call is refused. Copy ids from Discord with ` +
        `Developer Mode on.`,
    );
  }
  return new Set(ids);
}

export function loadConfig(env: Env = process.env): DiscordConfig {
  const missing = missingCredentials(env);
  if (missing.length > 0) {
    throw new ConfigError(
      `Discord is not configured: ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set. ` +
        HOW_TO_GET_IT,
    );
  }
  // The portal shows the bare token; examples write it with the scheme.
  const botToken = env[ENV.botToken]!.trim().replace(/^Bot\s+/i, "");
  if (!TOKEN.test(botToken)) {
    throw new ConfigError(`${ENV.botToken} does not look like a Discord bot token. ${HOW_TO_GET_IT}`);
  }
  const channels = env[ENV.channelIds];
  return {
    botToken,
    guildIds: idList(ENV.guildIds, env[ENV.guildIds]!),
    ...(channels === undefined ? {} : { channelIds: idList(ENV.channelIds, channels) }),
  };
}
