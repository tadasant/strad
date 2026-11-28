import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { ClientFactory } from '../server.js';
import type { FileShare, SlackFile } from '../types.js';
import { TIME_BOUND_FORMS, parseTimeBound, toWholeSeconds, tsToIso } from './time-bounds.js';

export const FILE_TYPES = ['all', 'spaces', 'snippets', 'images', 'gdocs', 'zips', 'pdfs'] as const;

/** files.info lookups per call when `files.list` omits `shares`. Bounded so one call stays cheap. */
export const MAX_SHARE_LOOKUPS = 25;
/** The default page is the lookup cap, so a default call can locate every file on it. */
const DEFAULT_COUNT = MAX_SHARE_LOOKUPS;

const PARAM_DESCRIPTIONS = {
  channel_id:
    'Only files shared into this conversation (e.g., "C1234567890", or a "D…" DM id). ' +
    'Omit to list every file the bot can see.',
  user: 'Only files uploaded by this user ID (e.g., "U1234567890"). Use slack_find_user to get one.',
  ts_from: 'Only files uploaded at or after this time. ' + TIME_BOUND_FORMS,
  ts_to: 'Only files uploaded at or before this time. ' + TIME_BOUND_FORMS,
  types:
    'Only these kinds of file. "all" (default), "spaces" (posts), "snippets", "images", "gdocs", ' +
    '"zips", "pdfs". A document such as a .docx or .xlsx is only matched by "all".',
  count: 'Files per page. Default: 25. Maximum: 100. Above 25, some files may come back without the message they are on.',
  page: 'Page number, starting at 1. The result says how many pages there are.',
} as const;

export const ListFilesSchema = z.object({
  channel_id: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.channel_id),
  user: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.user),
  ts_from: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.ts_from),
  ts_to: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.ts_to),
  types: z.array(z.enum(FILE_TYPES)).min(1).optional().describe(PARAM_DESCRIPTIONS.types),
  count: z.number().int().min(1).max(100).default(DEFAULT_COUNT).describe(PARAM_DESCRIPTIONS.count),
  page: z.number().int().min(1).default(1).describe(PARAM_DESCRIPTIONS.page),
});

const TOOL_DESCRIPTION = `List the files shared in a Slack channel (or workspace-wide), newest first — INCLUDING files posted inside thread replies.

Reading a channel with slack_get_channel only shows top-level messages, so a file somebody attached to a thread reply never appears there. This tool asks Slack for the files themselves, wherever they were posted, and says which message each one is attached to so you can open its thread.

**Returns, per file:**
- name, title, file type, size, file id (for slack_download_file)
- who uploaded it, and when
- where it was shared: the channel, the message ts, and — for a thread reply — the thread_ts to pass to slack_get_thread
- a permalink a human can click

**Example:**
\`\`\`
📄 report.pdf — "Q3 report" (pdf, 2.4 MB) — id: F0123ABCD
   uploaded by U0123 at 2026-10-28T15:10:24.000Z
   in C0123: thread reply ts 1793200000.000200 in thread 1793100000.000100 → slack_get_thread
   permalink: https://example.slack.com/files/U0123/F0123ABCD/report.pdf
\`\`\`

**Use cases:**
- "Was X ever shared here?" — check this before saying a document was never posted (a document shared as a LINK is not a file; use slack_scan_channel for those)
- Find an attachment from a given week (ts_from / ts_to) or a given person (user)
- Get a file id to download, or the thread a file was discussed in

**Note:** only files in conversations the bot is a member of are visible.`;

/** Every share of a file, flattened, with which conversation it is in. */
export function fileShares(file: SlackFile): Array<FileShare & { channel: string }> {
  const out: Array<FileShare & { channel: string }> = [];
  for (const bucket of [file.shares?.public, file.shares?.private]) {
    for (const [channel, shares] of Object.entries(bucket ?? {})) {
      for (const share of shares) out.push({ ...share, channel });
    }
  }
  return out;
}

export function describeShare(share: FileShare & { channel: string }): string {
  if (share.thread_ts && share.thread_ts !== share.ts) {
    return (
      `in ${share.channel}: thread reply ts ${share.ts} in thread ${share.thread_ts} ` +
      `→ slack_get_thread (channel_id: ${share.channel}, thread_ts: ${share.thread_ts})`
    );
  }
  if ((share.reply_count ?? 0) > 0) {
    return `in ${share.channel}: top-level message ts ${share.ts}, a thread parent with ${share.reply_count} replies`;
  }
  return `in ${share.channel}: top-level message ts ${share.ts}`;
}

function formatSize(bytes?: number): string | undefined {
  if (bytes === undefined) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatFile(file: SlackFile, onlyChannel?: string): string {
  const name = file.name || file.title || 'Untitled file';
  const title = file.title && file.title !== file.name ? ` — "${file.title}"` : '';
  const kind = [file.filetype, formatSize(file.size)].filter(Boolean).join(', ');
  let out = `📄 ${name}${title}${kind ? ` (${kind})` : ''} — id: ${file.id}\n`;

  const by = file.user ? `uploaded by ${file.user}` : 'uploaded';
  out += `   ${by}${file.created ? ` at ${tsToIso(file.created)}` : ''}\n`;

  const shares = fileShares(file);
  // When the caller asked about one conversation, lead with its shares; others still count.
  shares.sort((a, b) => Number(b.channel === onlyChannel) - Number(a.channel === onlyChannel));
  if (shares.length > 0) {
    for (const share of shares) out += `   ${describeShare(share)}\n`;
  } else {
    const where = [...(file.channels ?? []), ...(file.groups ?? []), ...(file.ims ?? [])];
    out += where.length
      ? `   shared in ${where.join(', ')} — Slack did not say which message; it may be in a thread\n`
      : `   Slack did not say where this file was shared\n`;
  }

  if (file.permalink) out += `   permalink: ${file.permalink}\n`;
  return out;
}

export function listFilesTool(server: Server, clientFactory: ClientFactory) {
  return {
    name: 'slack_list_files',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object' as const,
      properties: {
        channel_id: { type: 'string', description: PARAM_DESCRIPTIONS.channel_id },
        user: { type: 'string', description: PARAM_DESCRIPTIONS.user },
        ts_from: { type: 'string', description: PARAM_DESCRIPTIONS.ts_from },
        ts_to: { type: 'string', description: PARAM_DESCRIPTIONS.ts_to },
        types: {
          type: 'array',
          items: { type: 'string', enum: [...FILE_TYPES] },
          description: PARAM_DESCRIPTIONS.types,
        },
        count: {
          type: 'number',
          default: DEFAULT_COUNT,
          minimum: 1,
          maximum: 100,
          description: PARAM_DESCRIPTIONS.count,
        },
        page: { type: 'number', default: 1, minimum: 1, description: PARAM_DESCRIPTIONS.page },
      },
    },
    handler: async (args: unknown) => {
      try {
        const parsed = ListFilesSchema.parse(args);
        const client = clientFactory();

        const tsFrom = parsed.ts_from
          ? toWholeSeconds(parseTimeBound(parsed.ts_from, 'ts_from'))
          : undefined;
        const tsTo = parsed.ts_to ? toWholeSeconds(parseTimeBound(parsed.ts_to, 'ts_to')) : undefined;

        const list = await client.listFiles({
          channel: parsed.channel_id,
          user: parsed.user,
          tsFrom,
          tsTo,
          types: parsed.types?.join(','),
          count: parsed.count,
          page: parsed.page,
        });

        // files.list does not always carry `shares`; files.info does. Without it
        // a file says which channel it is in but not which message, and the
        // message is the whole point when it is a thread reply.
        let lookups = 0;
        const files = await Promise.all(
          list.files.map(async (file) => {
            if (fileShares(file).length > 0 || lookups >= MAX_SHARE_LOOKUPS) return file;
            lookups++;
            try {
              return { ...file, ...(await client.getFileInfo(file.id)) };
            } catch {
              return file;
            }
          })
        );

        const scope = parsed.channel_id ? `in ${parsed.channel_id}` : 'visible to the bot';
        if (files.length === 0) {
          const empty =
            list.total > 0
              ? `No files on page ${list.page}: there are ${list.pages} page(s), ${list.total} file(s) in all.`
              : `files.list returned no files ${scope} for these filters. That includes files on thread replies. ` +
                'It does NOT cover: a document shared as a link (Google Docs, Drive, Dropbox — not a Slack file; ' +
                'slack_scan_channel matches link previews), files hidden by a plan history limit, some ' +
                'externally shared files, and conversations the bot is not a member of.';
          return { content: [{ type: 'text', text: empty }] };
        }

        let output = `# Files ${scope} — ${list.total} in all, page ${list.page} of ${list.pages}, newest first\n\n`;
        output += files.map((f) => formatFile(f, parsed.channel_id)).join('\n');
        const unlocated = files.filter((f) => fileShares(f).length === 0).length;
        if (unlocated > 0) {
          output += `\n_${unlocated} file(s) above came without the message they are on; slack_download_file on the id still works._\n`;
        }
        if (list.page < list.pages) {
          output += `\n_More files: pass page: ${list.page + 1} for the next (older) page._\n`;
        }

        return { content: [{ type: 'text', text: output }] };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error listing files: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    },
  };
}
