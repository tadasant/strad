/**
 * Discord ids, and the times inside them.
 *
 * An id is a 64-bit number whose top 42 bits are milliseconds since 2015, so a
 * time turns into an id that sorts at that moment. That is how "since" works.
 *
 * @see https://docs.discord.com/developers/reference#snowflakes
 */
import { InputError } from "./errors.js";

const EPOCH_MS = 1_420_070_400_000n;

export function snowflakeAt(ms: number): bigint {
  const since = BigInt(Math.floor(ms)) - EPOCH_MS;
  return since <= 0n ? 0n : since << 22n;
}

export function timeOf(id: string): string {
  return new Date(Number((BigInt(id) >> 22n) + EPOCH_MS)).toISOString();
}

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** `7d`, `24h`, `30m`, `2w`, a date, or an ISO 8601 time with a zone. */
export function parseTime(value: string, name: string, now: number): number {
  const ago = /^([0-9]{1,5})([mhdw])$/.exec(value.trim());
  if (ago) return now - Number(ago[1]) * UNIT_MS[ago[2]!]!;
  const iso = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/.test(value.trim());
  const at = iso ? Date.parse(value.trim()) : NaN;
  if (Number.isNaN(at)) {
    throw new InputError(
      `\`${name}\` must be a time ago ("7d", "24h", "30m", "2w"), a UTC date ("2026-12-01"), or an ISO 8601 ` +
        `time with a zone ("2026-12-01T09:00:00Z").`,
    );
  }
  return at;
}
