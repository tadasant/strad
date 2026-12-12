import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { ClientFactory } from '../server.js';
import type { ToolContext } from '../tools.js';
import { MRKDWN_TEXT_GUIDANCE, withMrkdwnAdvisory } from '../mrkdwn.js';
import { fetchSource, MAX_FILE_BYTES, type SourceFetcher } from '../fetch-source.js';

const PARAM_DESCRIPTIONS = {
  channel_id:
    'The conversation to post the file in: a channel ID ("C1234567890") or a DM ID ' +
    '("D1234567890"). Get channel IDs with slack_get_channels, DM IDs with slack_get_dms.',
  source_url:
    'An https URL to fetch the file from, e.g. a signed artifact-store link. Preferred ' +
    'for anything larger than a few KB: the server fetches the bytes, so they never pass ' +
    'through the tool call. Public addresses only; up to 3 redirects are followed. ' +
    'Give exactly one of source_url and content_base64.',
  content_base64:
    'The file bytes, base64-encoded (standard or URL-safe alphabet; a ' +
    '"data:image/png;base64," prefix is accepted and stripped). For small files, or when ' +
    'the bytes are not reachable by URL: at most 3 MB of file, because the request that ' +
    'carries it is size-limited. Give exactly one of source_url and content_base64.',
  filename:
    'The filename Slack shows, with an extension — Slack picks the preview from it ' +
    '(e.g. "progress.png" renders inline as an image). Default: the last path segment of ' +
    'source_url, or a name derived from the bytes ("image.png", "image.jpg", "document.pdf", …).',
  title: 'Title displayed in Slack above the file. Default: the filename.',
  initial_comment: `A message posted together with the file, as its caption. ${MRKDWN_TEXT_GUIDANCE}`,
  alt_text: 'Alt text for an image, read by screen readers (e.g. "Weight trend, last 14 days").',
  thread_ts:
    'Post the file as a reply in this thread (the parent message timestamp, e.g. ' +
    '"1234567890.123456"). If omitted, the file is posted as a new message.',
} as const;

const BASE64 = /^[A-Za-z0-9+/_-]*={0,2}$/;

/**
 * Base64 arrives inside the `/mcp` request body, and core parses that body with
 * a 4 MB limit (`express.json`), so roughly 3 MB of file is all that can arrive
 * this way. Bounded here too, so a larger file fails with this tool's words.
 */
export const MAX_BASE64_FILE_BYTES = 3 * 1024 * 1024;

export const UploadFileSchema = z
  .object({
    channel_id: z.string().min(1).describe(PARAM_DESCRIPTIONS.channel_id),
    source_url: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.source_url),
    content_base64: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.content_base64),
    filename: z.string().min(1).max(255).optional().describe(PARAM_DESCRIPTIONS.filename),
    title: z.string().optional().describe(PARAM_DESCRIPTIONS.title),
    initial_comment: z.string().optional().describe(PARAM_DESCRIPTIONS.initial_comment),
    alt_text: z.string().max(1000).optional().describe(PARAM_DESCRIPTIONS.alt_text),
    thread_ts: z.string().optional().describe(PARAM_DESCRIPTIONS.thread_ts),
  })
  .refine((a) => (a.source_url === undefined) !== (a.content_base64 === undefined), {
    message: 'Give exactly one of source_url and content_base64',
  });

const TOOL_DESCRIPTION = `Upload a file — typically an image such as a PNG chart — into a Slack channel or DM, optionally as a thread reply with a caption. An image renders inline in the conversation.

Give the bytes ONE of two ways:
- source_url: an https URL the server fetches (e.g. a signed artifact-store link). Prefer this: large base64 in a tool call is slow and costly.
- content_base64: the bytes, base64-encoded, for small files or bytes not reachable by URL.

Files up to ${MAX_FILE_BYTES / 1024 / 1024} MB through source_url; at most ${MAX_BASE64_FILE_BYTES / 1024 / 1024} MB through content_base64, because the tool call that carries it is size-limited.

The caption (initial_comment) is a Slack message, so it IS mrkdwn: "~" is strikethrough, bold is *one asterisk*, links are <https://example.com|text>. The file itself is uploaded verbatim.

**Returns:** the file ID, filename, size, and the file's permalink, e.g.
  File uploaded successfully!
  Channel: D0123456789
  Thread: 1797088549.649749
  File ID: F0ABC123DEF
  Filename: progress.png
  Size: 48213 bytes
  Permalink: https://example.slack.com/files/U0123/F0ABC123DEF/progress.png

**Use cases:**
- Attach a rendered chart or screenshot inline in a report or DM
- Share a PDF or other binary file in a thread

**Note:** for text (logs, code, long URLs) use slack_upload_snippet, which takes a string. Needs the bot token's files:write scope.`;

const MAGIC: Array<{ bytes: number[]; name: string }> = [
  { bytes: [0x89, 0x50, 0x4e, 0x47], name: 'image.png' },
  { bytes: [0xff, 0xd8, 0xff], name: 'image.jpg' },
  { bytes: [0x47, 0x49, 0x46, 0x38], name: 'image.gif' },
  { bytes: [0x25, 0x50, 0x44, 0x46], name: 'document.pdf' },
];

const BY_CONTENT_TYPE: Record<string, string> = {
  'image/png': 'image.png',
  'image/jpeg': 'image.jpg',
  'image/gif': 'image.gif',
  'image/webp': 'image.webp',
  'image/svg+xml': 'image.svg',
  'application/pdf': 'document.pdf',
};

/** A filename for bytes nobody named: by magic number, then by content type. */
export function defaultFilename(bytes: Buffer, contentType?: string): string {
  for (const m of MAGIC) {
    if (m.bytes.every((b, i) => bytes[i] === b)) return m.name;
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image.webp';
  }
  return (contentType && BY_CONTENT_TYPE[contentType]) || 'file.bin';
}

/** Decode `content_base64`, or say exactly why it is not base64. */
export function decodeBase64(raw: string): Buffer {
  const body = raw.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
  if (body.length === 0 || !BASE64.test(body) || body.length % 4 === 1) {
    throw new Error('content_base64 is not valid base64');
  }
  // Node decodes both alphabets; padding is optional.
  const bytes = Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (bytes.length > MAX_BASE64_FILE_BYTES) {
    throw new Error(
      `content_base64 decodes to ${bytes.length} bytes; the limit is ${MAX_BASE64_FILE_BYTES}. ` +
        'Upload the file somewhere reachable and pass source_url instead.'
    );
  }
  return bytes;
}

export function uploadFileTool(server: Server, clientFactory: ClientFactory, ctx: ToolContext = {}) {
  const fetcher: SourceFetcher = ctx.fetchSource ?? ((url) => fetchSource(url));
  return {
    name: 'slack_upload_file',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object' as const,
      properties: {
        channel_id: { type: 'string', description: PARAM_DESCRIPTIONS.channel_id },
        source_url: { type: 'string', description: PARAM_DESCRIPTIONS.source_url },
        content_base64: { type: 'string', description: PARAM_DESCRIPTIONS.content_base64 },
        filename: { type: 'string', maxLength: 255, description: PARAM_DESCRIPTIONS.filename },
        title: { type: 'string', description: PARAM_DESCRIPTIONS.title },
        initial_comment: { type: 'string', description: PARAM_DESCRIPTIONS.initial_comment },
        alt_text: { type: 'string', maxLength: 1000, description: PARAM_DESCRIPTIONS.alt_text },
        thread_ts: { type: 'string', description: PARAM_DESCRIPTIONS.thread_ts },
      },
      required: ['channel_id'],
    },
    handler: async (args: unknown) => {
      try {
        const parsed = UploadFileSchema.parse(args);

        let bytes: Buffer;
        let fallbackName: string;
        if (parsed.source_url !== undefined) {
          const fetched = await fetcher(parsed.source_url);
          bytes = fetched.bytes;
          fallbackName = fetched.filename ?? defaultFilename(bytes, fetched.contentType);
        } else {
          bytes = decodeBase64(parsed.content_base64!);
          fallbackName = defaultFilename(bytes);
        }
        if (bytes.length === 0) throw new Error('the file is empty');

        const filename = parsed.filename ?? fallbackName;
        const client = clientFactory();
        let file = await client.uploadFile(bytes, {
          channelId: parsed.channel_id,
          filename,
          title: parsed.title,
          threadTs: parsed.thread_ts,
          initialComment: parsed.initial_comment,
          altText: parsed.alt_text,
        });

        // completeUploadExternal usually answers {id, title} and no permalink.
        // files.info has it (files:read, already held); best effort — the
        // upload has happened either way.
        if (!file.permalink) {
          try {
            file = { ...file, ...(await client.getFileInfo(file.id)) };
          } catch {
            // Reported below as a missing permalink, never as a failed upload.
          }
        }

        const parts = [`File uploaded successfully!\n`, `Channel: ${parsed.channel_id}`];
        if (parsed.thread_ts) parts.push(`Thread: ${parsed.thread_ts}`);
        parts.push(`File ID: ${file.id}`, `Filename: ${file.name ?? filename}`);
        if (file.title) parts.push(`Title: ${file.title}`);
        parts.push(`Size: ${bytes.length} bytes`);
        if (file.permalink) parts.push(`Permalink: ${file.permalink}`);

        const text = parts.join('\n');
        return {
          content: [
            {
              type: 'text',
              text: parsed.initial_comment
                ? withMrkdwnAdvisory(text, parsed.initial_comment, {
                    channelId: parsed.channel_id,
                  })
                : text,
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof z.ZodError
            ? error.issues.map((i) => i.message).join('; ')
            : error instanceof Error
              ? error.message
              : 'Unknown error';
        return {
          content: [{ type: 'text', text: `Error uploading file: ${message}` }],
          isError: true,
        };
      }
    },
  };
}
