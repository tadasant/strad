import type { Message } from '../types.js';

/**
 * The one description of a time bound, shared by every tool that takes one, so
 * `oldest` on one tool and `ts_from` on another accept the same forms.
 */
export const TIME_BOUND_FORMS =
  'A Slack message ts ("1700000000.123456"), Unix seconds ("1700000000"), ' +
  'or an ISO 8601 date or date-time ("2026-10-07", "2026-10-07T15:00:00Z"; a bare date is midnight UTC, and a time with no offset is UTC).';

const SLACK_TS = /^\d{9,11}(\.\d{1,6})?$/;

/**
 * Turn a caller's time bound into the Unix-seconds string Slack takes.
 *
 * Slack's own `ts` form passes through untouched — its fractional part is what
 * makes `oldest`/`latest` exact at a single message — and an ISO date is
 * converted. Anything else is refused by name rather than forwarded, because
 * Slack answers a malformed bound with a silently empty page, which reads
 * exactly like "nothing was posted then".
 */
export function parseTimeBound(value: string, param: string): string {
  const v = value.trim();
  if (SLACK_TS.test(v)) return v;
  const date = /^(\d{4})-(\d{2})-(\d{2})(T.*)?$/.exec(v);
  if (date) {
    // No offset means UTC, not whatever zone this server happens to run in.
    const iso = date[4] && !/(Z|[+-]\d{2}:?\d{2})$/i.test(date[4]) ? `${v}Z` : v;
    const ms = Date.parse(iso);
    // Date.parse rolls 2026-02-30 over to March; a date that does not round-trip is refused.
    const [y, m, d] = [Number(date[1]), Number(date[2]), Number(date[3])];
    const day = new Date(Date.UTC(y, m - 1, d));
    const real = day.getUTCFullYear() === y && day.getUTCMonth() === m - 1 && day.getUTCDate() === d;
    if (!Number.isNaN(ms) && real) return String(Math.floor(ms / 1000));
  }
  throw new Error(`${param} "${value}" is not a time Slack can use. ${TIME_BOUND_FORMS}`);
}

/** `files.list` takes whole seconds only. */
export function toWholeSeconds(bound: string): string {
  return bound.split('.')[0];
}

export function tsToIso(ts: string | number): string {
  const n = typeof ts === 'number' ? ts : parseFloat(ts);
  return new Date(n * 1000).toISOString();
}

/** True for a top-level message that has replies under it. */
export function isThreadParent(msg: Message): boolean {
  return (msg.reply_count ?? 0) > 0 && (!msg.thread_ts || msg.thread_ts === msg.ts);
}

/**
 * The one-line pointer a channel read prints under a thread parent.
 *
 * `conversations.history` returns top-level messages only: a reply, and any
 * file attached to one, is not in the page at all. This line is the only place
 * a reader learns the thread is there, so it says what it holds and how to open
 * it rather than just a count.
 */
export function threadPointer(msg: Message): string {
  if (!isThreadParent(msg)) return '';
  const latest = msg.latest_reply ? `, latest ${tsToIso(msg.latest_reply)}` : '';
  return (
    `  🧵 Thread: ${msg.reply_count} ${msg.reply_count === 1 ? 'reply' : 'replies'}${latest}. ` +
    `Replies and any files in them are NOT shown here — open with slack_get_thread (thread_ts: ${msg.ts})\n`
  );
}
