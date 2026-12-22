import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { ClientFactory } from '../server.js';
import type { ToolContext } from '../tools.js';
import { UPLOAD_LIMITS } from '../attachment-uploads.js';
import { MAX_ATTACHMENTS, MIME_TYPE_PATTERN } from '../utils/attachments.js';

const PARAM_DESCRIPTIONS = {
  filename:
    'The name the recipient sees, with its extension, e.g. "statement-2026-09.pdf". ' +
    'A name, not a path. An attachment item can override it.',
  mime_type:
    'The file\'s type, e.g. "application/pdf". Default: a guess from the filename\'s extension, ' +
    'else application/octet-stream.',
} as const;

export const CreateUploadUrlSchema = z.object({
  filename: z.string().trim().min(1).max(255).describe(PARAM_DESCRIPTIONS.filename),
  mime_type: z
    .string()
    .regex(MIME_TYPE_PATTERN, 'mime_type must look like "type/subtype"')
    .optional()
    .describe(PARAM_DESCRIPTIONS.mime_type),
});

const LINK_MINUTES = UPLOAD_LIMITS.linkTtlMs / 60_000;
const HOLD_MINUTES = UPLOAD_LIMITS.holdTtlMs / 60_000;
const MAX_MB = UPLOAD_LIMITS.maxFileBytes / (1024 * 1024);

const TOOL_DESCRIPTION = `Get a one-time URL to upload a local file to, so it can be attached to an email.

This is the way to attach a file that is on your disk. The bytes go straight
from your machine to this server with curl and never pass through this
conversation, so a 10 MB PDF costs the same context as a 3 KB note. No other
server or file store is needed.

Three steps, per file:
1. Call this tool with the file's name.
2. Run the curl command it returns, with the path to your file. It answers with
   JSON: upload_id, filename, bytes, sha256, attach_before.
3. Pass the upload_id in \`attachments\` of upsert_draft_email (or send_email,
   where this server has it): \`{"upload_id": "upl_..."}\`.

**Returns** the upload_id and the URL inside a ready-to-run command:

Upload for "q3-report.pdf" (application/pdf)

**Upload ID:** upl_9f2kQ0x7bT1mZs4c

curl -sS --fail-with-body -X POST -g --upload-file '<path-to-file>' '<upload url>'

The URL works once, expires after ${LINK_MINUTES} minutes, and needs no token or header, so
treat it as a secret. It can only deliver this one file: it reads nothing and
does not touch the mailbox.

The file is held in memory only, for ${HOLD_MINUTES} minutes after it arrives, and is
deleted as soon as it is attached. A server restart loses it. Attaching a file
that is gone is an error that says to upload it again, never a draft without it.
If the draft or send fails, the upload is kept and the same upload_id can be
retried. Each upload attaches once, through the same Gmail server that made it.

**Limits:** ${MAX_MB} MB per file, which is also the total for one email, and ${MAX_ATTACHMENTS} files
per email. If curl fails, its output says why: on 503, or a transfer that broke
off, run the same command again; on 409 or 410, call this tool again; on 413 the
file is too big. A 502 means a file far over the limit, or a transfer too slow.

**Use cases:**
- Attach a PDF, image or spreadsheet you generated or were given on disk
- Attach a file downloaded from somewhere this server cannot reach
- Replace the attachments of an existing draft with local files`;

export function createUploadUrlTool(
  _server: Server,
  _clientFactory: ClientFactory,
  context: ToolContext = {}
) {
  return {
    name: 'create_upload_url',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object' as const,
      properties: {
        filename: { type: 'string', maxLength: 255, description: PARAM_DESCRIPTIONS.filename },
        mime_type: {
          type: 'string',
          pattern: MIME_TYPE_PATTERN.source,
          description: PARAM_DESCRIPTIONS.mime_type,
        },
      },
      required: ['filename'],
    },
    handler: async (args: unknown) => {
      try {
        const parsed = CreateUploadUrlSchema.parse(args ?? {});
        // With nothing in front of this process to serve a link, every URL
        // minted here would be dead.
        if (!context.uploads) {
          throw new Error(
            'this server cannot take uploads, because no strad gateway with a public URL is in ' +
              'front of it to serve them. Attach the file by `url` (an HTTPS link) or as ' +
              '`content_base64` instead.'
          );
        }
        const link = context.uploads.create(parsed.filename, parsed.mime_type);
        const text =
          `Upload for ${JSON.stringify(link.filename)} (${link.mimeType})\n\n` +
          `**Upload ID:** ${link.uploadId}\n\n` +
          'Send the file with this command, replacing <path-to-file> with its path and keeping the quotes:\n\n' +
          `curl -sS --fail-with-body -X POST -g --upload-file '<path-to-file>' '${link.url}'\n\n` +
          `Then attach it with \`attachments: [{"upload_id": "${link.uploadId}"}]\`.\n\n` +
          `The URL works once and expires at ${link.expiresAt}. It is a secret: do not share or ` +
          `log it. The file is held for ${HOLD_MINUTES} minutes after it arrives.`;
        return { content: [{ type: 'text', text }] };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error making an upload URL: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    },
  };
}
