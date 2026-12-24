/** Arguments, checked by hand: an unknown one is an error and not a silent no-op. */
import { SNOWFLAKE } from "./config.js";
import { InputError } from "./errors.js";

export type Args = Record<string, unknown>;

export function onlyKnown(args: Args, known: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    throw new InputError(`Unknown argument: ${unknown.join(", ")}. This tool takes ${known.join(", ") || "none"}.`);
  }
}

const absent = (v: unknown): boolean => v === undefined || v === null || v === "";

export function text(args: Args, name: string, max = 1024): string | undefined {
  const v = args[name];
  if (absent(v)) return undefined;
  if (typeof v !== "string") throw new InputError(`\`${name}\` must be a string.`);
  if (v.length > max) throw new InputError(`\`${name}\` may be at most ${max} characters.`);
  return v;
}

export function id(args: Args, name: string): string | undefined {
  const v = args[name];
  if (absent(v)) return undefined;
  if (typeof v === "number") {
    throw new InputError(`\`${name}\` must be a string: a Discord id does not fit in a JSON number.`);
  }
  if (typeof v !== "string" || !SNOWFLAKE.test(v)) {
    throw new InputError(`\`${name}\` must be a Discord id, a string of 17 to 20 digits.`);
  }
  return v;
}

export function int(args: Args, name: string, fallback: number, min: number, max: number): number {
  const v = args[name];
  if (absent(v)) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new InputError(`\`${name}\` must be a whole number from ${min} to ${max}.`);
  }
  return v;
}

export function flag(args: Args, name: string): boolean {
  const v = args[name];
  if (absent(v)) return false;
  if (typeof v !== "boolean") throw new InputError(`\`${name}\` must be true or false.`);
  return v;
}

export function choice<T extends string>(args: Args, name: string, choices: readonly T[], fallback: T): T {
  const v = args[name];
  if (absent(v)) return fallback;
  if (!choices.includes(v as T)) throw new InputError(`\`${name}\` must be one of: ${choices.join(", ")}.`);
  return v as T;
}

export interface MessageLink {
  guildId: string;
  channelId: string;
  messageId: string;
}

/** `https://discord.com/channels/{guild}/{channel}/{message}`, from any Discord client. */
export function messageLink(link: string): MessageLink {
  const m =
    /^https:\/\/(?:(?:www|ptb|canary)\.)?discord(?:app)?\.com\/channels\/([0-9]{15,20}|@me)\/([0-9]{15,20})\/([0-9]{15,20})\/?(?:\?.*)?$/.exec(
      link.trim(),
    );
  if (!m) {
    throw new InputError(
      "`link` must be a Discord message link, like https://discord.com/channels/{server}/{channel}/{message}.",
    );
  }
  return { guildId: m[1]!, channelId: m[2]!, messageId: m[3]! };
}
