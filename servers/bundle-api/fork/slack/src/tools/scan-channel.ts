import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { ClientFactory, ISlackClient } from '../server.js';
import type { Message } from '../types.js';
import { TIME_BOUND_FORMS, isThreadParent, parseTimeBound, tsToIso } from './time-bounds.js';

/** Slack's recommended ceiling for one `conversations.history` / `.replies` page. */
const PAGE = 200;
/** Replies read per thread. A thread longer than this is reported as partly read. */
export const MAX_REPLIES_PER_THREAD = 1000;

const PARAM_DESCRIPTIONS = {
  channel_id: 'The conversation to scan (e.g., "C1234567890", or a "D…" DM id).',
  query:
    'Text to look for, matched case-insensitively as a plain substring (no wildcards, no operators) ' +
    'against message text, attached file names and titles, and link-preview titles and text. ' +
    'A mention is stored as <@U…>, so a person\'s name does not match their mentions — search their user ID.',
  oldest:
    'Only scan top-level messages posted at or after this time. A thread whose parent is in range ' +
    'has all its replies scanned, whenever they were posted. ' +
    TIME_BOUND_FORMS,
  latest: 'Only scan top-level messages posted at or before this time. ' + TIME_BOUND_FORMS,
  cursor:
    'Continue an earlier scan further back: pass the next_cursor it printed, with the same ' +
    'channel_id, oldest and latest.',
  max_messages: 'Top-level messages to read. Default: 500. Maximum: 2000.',
  include_thread_replies:
    'Also open every thread in the scanned range and scan its replies. Default: true.',
  max_threads:
    'Threads to open, newest first. Default: 50. Maximum: 200. Threads past this are listed, not read.',
} as const;

export const ScanChannelSchema = z.object({
  channel_id: z.string().min(1).describe(PARAM_DESCRIPTIONS.channel_id),
  query: z.string().trim().min(1).describe(PARAM_DESCRIPTIONS.query),
  oldest: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.oldest),
  latest: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.latest),
  cursor: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.cursor),
  max_messages: z.number().int().min(1).max(2000).default(500).describe(PARAM_DESCRIPTIONS.max_messages),
  include_thread_replies: z.boolean().default(true).describe(PARAM_DESCRIPTIONS.include_thread_replies),
  max_threads: z.number().int().min(0).max(200).default(50).describe(PARAM_DESCRIPTIONS.max_threads),
});

const TOOL_DESCRIPTION = `Scan one channel's history AND its thread replies for a piece of text. A bounded scan, not Slack search.

Slack's real search (search.messages) needs a user token, and this server holds a bot token, so there is no search index behind this tool. It reads messages page by page — top-level messages newest first, then the replies of each thread it passed — and reports every message whose text, attached file names, or link previews contain the query.

**Because it is a scan, the result always says how much it read:** the time span covered, whether it reached the start of the history, how many threads it opened, and which threads it did not open. A query that does not match is only "not found in what was scanned". If the coverage says it stopped early, continue with next_cursor or narrow oldest/latest before concluding something was never said.

**Returns:** each match with its ts, its thread_ts when it is a reply, the sender, the matching excerpt and the id of any file whose name matched; then the coverage report.

**Use cases:**
- "Did anyone mention X in this channel?" when the answer may be inside a thread
- Find the thread a topic was discussed in, then open it with slack_get_thread
- For files specifically, slack_list_files is faster and covers the whole history at once

**Cost:** one Slack call per 200 top-level messages and one or more per thread opened. Slack rate-limits these calls; when it pushes back, the scan stops opening threads and says which ones it skipped. A failed history page ends the scan early but keeps every match found so far.`;

interface Match {
  msg: Message;
  inThread?: string;
  where: string[];
}

/** Where `needle` occurs in a message, or an empty list. */
/** Slack escapes exactly these three in message text. */
export function decodeEntities(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

export function matchMessage(msg: Message, needle: string): string[] {
  const where: string[] = [];
  if (msg.text && decodeEntities(msg.text).toLowerCase().includes(needle)) where.push('text');
  for (const f of msg.files ?? []) {
    if (`${f.name ?? ''}\n${f.title ?? ''}`.toLowerCase().includes(needle)) {
      where.push(`file ${f.name || f.title} (id: ${f.id})`);
    }
  }
  for (const a of msg.attachments ?? []) {
    const hay = decodeEntities([a.title, a.text, a.pretext, a.fallback].filter(Boolean).join('\n')).toLowerCase();
    if (hay.includes(needle)) {
      where.push('link preview');
      break;
    }
  }
  return where;
}

export function excerpt(text: string, needle: string, radius = 80): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const at = flat.toLowerCase().indexOf(needle);
  if (at < 0) return flat.length > radius * 2 ? `${flat.slice(0, radius * 2)}…` : flat;
  const start = Math.max(0, at - radius);
  const end = Math.min(flat.length, at + needle.length + radius);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

export interface ScanResult {
  matches: Match[];
  scanned: number;
  newestTs?: string;
  oldestTs?: string;
  historyExhausted: boolean;
  nextCursor?: string;
  threadsFound: number;
  threadsOpened: number;
  repliesScanned: number;
  threadsPartlyRead: string[];
  /** Over max_threads, or include_thread_replies was false. */
  threadsNotOpened: string[];
  /** Left unread after Slack rate-limited a thread read. */
  threadsRateLimited: string[];
  threadError?: string;
  /** Threads whose read failed for a reason other than a rate limit. */
  threadsFailed: Array<{ ts: string; error: string }>;
  /** Set when a history page failed: everything before it is still reported. */
  historyError?: string;
}

/** Slack's 429 surfaces as an HTTP status in the error text, or as `ratelimited`. */
export function isRateLimit(message: string): boolean {
  return /\b429\b|ratelimited|rate.?limit/i.test(message);
}

/** Consecutive empty pages that still claim more, before the scan stops following them. */
const MAX_EMPTY_PAGES = 3;

export async function scanChannel(
  client: ISlackClient,
  args: z.infer<typeof ScanChannelSchema>
): Promise<ScanResult> {
  const needle = args.query.toLowerCase();
  const oldest = args.oldest ? parseTimeBound(args.oldest, 'oldest') : undefined;
  const latest = args.latest ? parseTimeBound(args.latest, 'latest') : undefined;

  const result: ScanResult = {
    matches: [],
    scanned: 0,
    historyExhausted: false,
    threadsFound: 0,
    threadsOpened: 0,
    repliesScanned: 0,
    threadsPartlyRead: [],
    threadsNotOpened: [],
    threadsRateLimited: [],
    threadsFailed: [],
  };
  const seen = new Set<string>();
  const threads: string[] = [];

  let cursor = args.cursor;
  let emptyPages = 0;
  while (result.scanned < args.max_messages) {
    let page;
    try {
      page = await client.getMessages(args.channel_id, {
        // Ask for exactly what is left, so the cursor never skips a half-read page.
        limit: Math.min(PAGE, args.max_messages - result.scanned),
        cursor,
        oldest,
        latest,
        // A bound is "at or after" / "at or before": the message AT a ts a
        // caller names is in range, not silently excluded.
        inclusive: oldest || latest ? true : undefined,
      });
    } catch (error) {
      // Keep what was read. The cursor of the page that failed is the resume point.
      result.historyError = error instanceof Error ? error.message : String(error);
      result.nextCursor = cursor;
      break;
    }
    for (const msg of page.messages) {
      result.scanned++;
      seen.add(msg.ts);
      result.newestTs ??= msg.ts;
      result.oldestTs = msg.ts;
      const where = matchMessage(msg, needle);
      if (where.length) {
        const inThread = msg.thread_ts && msg.thread_ts !== msg.ts ? msg.thread_ts : undefined;
        result.matches.push({ msg, inThread, where });
      }
      if (isThreadParent(msg)) threads.push(msg.ts);
    }
    if (!page.hasMore || !page.nextCursor) {
      result.historyExhausted = !page.hasMore;
      // Either the end, or "more" with no cursor — which `latest` reaches instead.
      result.nextCursor = undefined;
      break;
    }
    cursor = page.nextCursor;
    result.nextCursor = cursor;
    // Slack can answer an empty page that still has a cursor. Follow a few, then
    // stop and hand the cursor back rather than loop on it.
    emptyPages = page.messages.length === 0 ? emptyPages + 1 : 0;
    if (emptyPages >= MAX_EMPTY_PAGES) break;
  }

  result.threadsFound = threads.length;
  if (!args.include_thread_replies) {
    result.threadsNotOpened = threads;
    return result;
  }

  for (const [i, threadTs] of threads.entries()) {
    if (result.threadError) {
      result.threadsRateLimited.push(threadTs);
      continue;
    }
    if (i >= args.max_threads) {
      result.threadsNotOpened.push(threadTs);
      continue;
    }
    let read = 0;
    try {
      let threadCursor: string | undefined;
      for (;;) {
        const page = await client.getThread(args.channel_id, threadTs, {
          limit: PAGE,
          cursor: threadCursor,
        });
        for (const reply of page.messages) {
          // The parent heads every page; a broadcast reply was already read from history.
          if (reply.ts === threadTs || seen.has(reply.ts)) continue;
          seen.add(reply.ts);
          read++;
          result.repliesScanned++;
          const where = matchMessage(reply, needle);
          if (where.length) result.matches.push({ msg: reply, inThread: threadTs, where });
        }
        if (!page.hasMore || !page.nextCursor) break;
        if (read >= MAX_REPLIES_PER_THREAD) {
          result.threadsPartlyRead.push(threadTs);
          break;
        }
        threadCursor = page.nextCursor;
      }
      result.threadsOpened++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isRateLimit(message)) {
        // Stop opening threads rather than hammer Slack, and say which went unread.
        result.threadError = message;
        result.threadsRateLimited.push(threadTs);
      } else {
        // One bad thread (a deleted parent, say) is not a reason to skip the rest.
        result.threadsFailed.push({ ts: threadTs, error: message });
      }
      if (read > 0) result.threadsPartlyRead.push(threadTs);
    }
  }

  return result;
}

export function formatScan(args: z.infer<typeof ScanChannelSchema>, r: ScanResult): string {
  const needle = args.query.toLowerCase();
  let out = `# Scan of ${args.channel_id} for "${args.query}" — ${r.matches.length} match(es)\n\n`;
  out += '_A bounded scan of what is listed under Coverage, not a Slack search._\n\n';

  if (r.matches.length > 0) {
    out += `## Matches\n\n`;
    for (const m of r.matches) {
      const sender = m.msg.user || m.msg.bot_id || 'unknown';
      const place = m.inThread ? `reply in thread ${m.inThread}` : 'top-level';
      out += `**${sender}** (${tsToIso(m.msg.ts)}) — ${place} — matched in ${m.where.join(', ')}\n`;
      if (m.msg.text) out += `> ${excerpt(decodeEntities(m.msg.text), needle)}\n`;
      out += `ts: ${m.msg.ts}`;
      if (m.inThread) out += ` · open with slack_get_thread (thread_ts: ${m.inThread})`;
      out += '\n\n';
    }
  }

  out += `## Coverage\n\n`;
  if (r.scanned === 0) {
    out += `- Top-level messages: none in this range.\n`;
  } else {
    out += `- Top-level messages: ${r.scanned}, from ${tsToIso(r.oldestTs!)} to ${tsToIso(r.newestTs!)}.\n`;
  }
  if (r.historyError) {
    out += `- History read FAILED partway (${r.historyError}); older messages were NOT scanned.`;
    out += r.nextCursor
      ? ` next_cursor: ${r.nextCursor} — pass it as cursor to retry from there.\n`
      : ' Re-run the scan to retry.\n';
  } else if (r.historyExhausted) {
    out += `- Reached the ${args.oldest ? 'start of the requested range' : 'start of the channel history'}.\n`;
  } else if (r.nextCursor) {
    out += `- Stopped before the start; older messages were NOT scanned. next_cursor: ${r.nextCursor} — pass it as cursor to continue.\n`;
  } else if (r.oldestTs) {
    out += `- Stopped before the start of the history; pass latest: "${r.oldestTs}" to continue further back (that message repeats).\n`;
  } else {
    out += `- Slack reported more history but returned no cursor; re-run with a narrower oldest/latest.\n`;
  }
  if (!args.include_thread_replies) {
    out += `- Threads: ${r.threadsFound} in range, NONE opened (include_thread_replies is false).\n`;
  } else {
    out += `- Threads: ${r.threadsOpened} of ${r.threadsFound} opened, ${r.repliesScanned} replies read.\n`;
  }
  if (r.threadsPartlyRead.length) {
    out += `- Partly read (over ${MAX_REPLIES_PER_THREAD} replies, or the read failed partway): ${r.threadsPartlyRead.join(', ')}.\n`;
  }
  const list = (ts: string[]) =>
    ts.slice(0, 20).join(', ') + (ts.length > 20 ? ` and ${ts.length - 20} more` : '');
  const reopen = 'Open them with slack_get_thread, or re-run with a narrower oldest/latest.';
  if (r.threadsNotOpened.length && args.include_thread_replies) {
    out += `- NOT opened (over max_threads): ${list(r.threadsNotOpened)}. ${reopen}\n`;
  }
  if (r.threadsRateLimited.length) {
    out += `- NOT read (Slack rate-limited a thread read: ${r.threadError}): ${list(r.threadsRateLimited)}. ${reopen}\n`;
  }
  for (const f of r.threadsFailed.slice(0, 20)) {
    out += `- Thread ${f.ts} could not be read: ${f.error}\n`;
  }
  if (r.threadsFailed.length > 20) {
    out += `- …and ${r.threadsFailed.length - 20} more threads could not be read.\n`;
  }
  return out;
}

export function scanChannelTool(server: Server, clientFactory: ClientFactory) {
  return {
    name: 'slack_scan_channel',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object' as const,
      properties: {
        channel_id: { type: 'string', description: PARAM_DESCRIPTIONS.channel_id },
        query: { type: 'string', description: PARAM_DESCRIPTIONS.query },
        oldest: { type: 'string', description: PARAM_DESCRIPTIONS.oldest },
        latest: { type: 'string', description: PARAM_DESCRIPTIONS.latest },
        cursor: { type: 'string', description: PARAM_DESCRIPTIONS.cursor },
        max_messages: {
          type: 'number',
          default: 500,
          minimum: 1,
          maximum: 2000,
          description: PARAM_DESCRIPTIONS.max_messages,
        },
        include_thread_replies: {
          type: 'boolean',
          default: true,
          description: PARAM_DESCRIPTIONS.include_thread_replies,
        },
        max_threads: {
          type: 'number',
          default: 50,
          minimum: 0,
          maximum: 200,
          description: PARAM_DESCRIPTIONS.max_threads,
        },
      },
      required: ['channel_id', 'query'],
    },
    handler: async (args: unknown) => {
      try {
        const parsed = ScanChannelSchema.parse(args);
        const result = await scanChannel(clientFactory(), parsed);
        return { content: [{ type: 'text', text: formatScan(parsed, result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error scanning channel: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    },
  };
}
