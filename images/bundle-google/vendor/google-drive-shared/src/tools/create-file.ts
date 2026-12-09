import { z } from 'zod';
import type { ClientFactory } from '../server.js';
import { errorResult, type Tool } from '../tools.js';
import { parseFileId } from '../utils/file-id.js';
import { type ConvertTarget, CONVERT_TARGETS, conversionTarget, describeMimeType, inferMimeType } from '../utils/mime.js';
import { decodeContent, MAX_UPLOAD_BYTES } from '../utils/content.js';
import { logError } from '../logging.js';

/** Shared with create_upload_url, which takes the same conversions. */
export const CONVERT_TO_DESCRIPTION =
  'Convert the upload into a Google-native file on the way in. document: a Google Doc, from ' +
  'text/plain, text/markdown, text/html or .docx. spreadsheet: a Google Sheet, from text/csv, ' +
  'text/tab-separated-values or .xlsx. presentation: Google Slides, from .pptx. ' +
  'Default: none, the file is stored as uploaded.';

const PARAM_DESCRIPTIONS = {
  name: 'The new file\'s name, with its extension, e.g. "meeting-notes.md" or "q3.csv".',
  content: 'The file\'s text, UTF-8. Pass this OR content_base64.',
  content_base64:
    'The file\'s bytes, standard base64 (not base64url). Pass this OR content. Base64 is the most ' +
    'context-heavy way to move a file; for a binary, create_upload_url is almost always the better tool.',
  mime_type:
    'The type of the content, e.g. "text/markdown" or "image/png". Default: inferred from the name\'s ' +
    'extension (.txt, .md, .csv, .tsv, .json, .html, .pdf, .png, .jpg, .gif, .webp, .svg, .docx, .xlsx, ' +
    '.pptx), else ' +
    'text/plain for content and application/octet-stream for content_base64.',
  parent_folder_id:
    'The folder to create it in: an id or folder URL. Default: the top of My Drive. Under the ' +
    'least-privileged credential this has to be a folder this server created.',
  convert_to: CONVERT_TO_DESCRIPTION,
} as const;

export const CreateFileSchema = z
  .object({
    name: z.string().trim().min(1).max(255),
    content: z.string().optional(),
    content_base64: z.string().optional(),
    mime_type: z.string().min(1).optional(),
    parent_folder_id: z.string().min(1).optional(),
    convert_to: z.enum(CONVERT_TARGETS as [string, ...string[]]).optional(),
  })
  .refine((v) => (v.content === undefined) !== (v.content_base64 === undefined), {
    message: 'pass exactly one of content or content_base64',
    path: ['content'],
  });

const TOOL_DESCRIPTION = `Create a new file in Google Drive from content passed INLINE in this call, as text or base64.

**This is context-heavy.** Every byte of the content travels through the
conversation and the tool call: a 1MB file costs about a million characters of
context, and base64 adds a third again. For any file on disk, any binary, or
anything longer than a short note, use create_upload_url instead: it returns a
URL you send the file to with curl, and the bytes never enter the conversation.
Use this tool for short text you have already written out, such as meeting
notes or a small CSV.

Always creates a NEW file with a new id. It never overwrites, edits or replaces
an existing file, even one with the same name in the same folder — Drive allows
duplicate names, so a retried call leaves two files. This server has no tool
that rewrites an existing file's content.

**Returns** the new file's id and link:

Created "meeting-notes.md" (Google Doc, converted from text/markdown)
**ID:** 1Ze4...Rt
**Link:** https://docs.google.com/document/d/1Ze4...Rt/edit

**convert_to** turns the upload into a Google-native file: text, Markdown, HTML
or .docx into a formatted Google Doc, CSV, TSV or .xlsx into a Google Sheet,
.pptx into Google Slides. Without it the file is stored exactly as given. The
name is kept as given, extension included.

**Limits:** ${MAX_UPLOAD_BYTES / (1024 * 1024)}MB decoded. Which parent folders work: with the
least-privileged credential (scope drive.file) only folders this server created,
or the top of My Drive.

**Use cases:**
- Save meeting notes you just wrote as a Google Doc (convert_to="document")
- Save a short table you just produced as a Google Sheet (CSV content, convert_to="spreadsheet")`;

export function createFileTool(clientFactory: ClientFactory): Tool {
  return {
    name: 'create_file',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: PARAM_DESCRIPTIONS.name },
        content: { type: 'string', description: PARAM_DESCRIPTIONS.content },
        content_base64: { type: 'string', description: PARAM_DESCRIPTIONS.content_base64 },
        mime_type: { type: 'string', description: PARAM_DESCRIPTIONS.mime_type },
        parent_folder_id: { type: 'string', description: PARAM_DESCRIPTIONS.parent_folder_id },
        convert_to: {
          type: 'string',
          enum: CONVERT_TARGETS,
          description: PARAM_DESCRIPTIONS.convert_to,
        },
      },
      required: ['name'],
    },
    annotations: {
      title: 'Create a Drive file',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (args) => {
      try {
        const parsed = CreateFileSchema.parse(args ?? {});
        const content = decodeContent(parsed.content, parsed.content_base64, 'create_file');

        const mimeType = parsed.mime_type ?? inferMimeType(parsed.name, parsed.content_base64 !== undefined);
        const convertTo = parsed.convert_to
          ? conversionTarget(parsed.convert_to as ConvertTarget, mimeType)
          : undefined;
        const file = await clientFactory().createFile({
          name: parsed.name,
          mimeType,
          content,
          parentId: parsed.parent_folder_id ? parseFileId(parsed.parent_folder_id) : undefined,
          convertTo,
        });

        let output = `Created "${file.name ?? parsed.name}" (${describeMimeType(file.mimeType ?? convertTo ?? mimeType)}`;
        output += convertTo ? `, converted from ${mimeType})\n` : ')\n';
        output += `**ID:** ${file.id}\n`;
        if (file.webViewLink) output += `**Link:** ${file.webViewLink}\n`;
        return { content: [{ type: 'text', text: output }] };
      } catch (error) {
        logError('create-file-tool', error);
        return errorResult('Error creating Drive file', error);
      }
    },
  };
}
