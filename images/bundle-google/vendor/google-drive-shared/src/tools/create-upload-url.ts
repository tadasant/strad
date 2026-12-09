import { z } from 'zod';
import type { ClientFactory } from '../server.js';
import { errorResult, type Tool } from '../tools.js';
import { parseFileId } from '../utils/file-id.js';
import { CONVERT_TARGETS, conversionTarget, describeMimeType, inferMimeType, type ConvertTarget } from '../utils/mime.js';
import { CONVERT_TO_DESCRIPTION } from './create-file.js';
import { logError } from '../logging.js';

const PARAM_DESCRIPTIONS = {
  name: 'The new file\'s name in Drive, with its extension, e.g. "q3-report.pdf" or "site-photos.zip".',
  mime_type:
    'The type of the bytes you will upload, e.g. "application/pdf". Default: inferred from the name\'s ' +
    'extension (.pdf, .png, .jpg, .csv, .md, .docx, .xlsx, .pptx and the like), else application/octet-stream. ' +
    'The PUT must send this same Content-Type; the command in the result does.',
  parent_folder_id:
    'The folder to create it in: an id or folder URL. Default: the top of My Drive. Under the ' +
    'least-privileged credential this has to be a folder this server created.',
  convert_to: CONVERT_TO_DESCRIPTION,
} as const;

export const CreateUploadUrlSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((v) => !/[\r\n]/.test(v), 'name must be one line'),
  mime_type: z.string().trim().min(1).max(255).optional(),
  parent_folder_id: z.string().min(1).optional(),
  convert_to: z.enum(CONVERT_TARGETS as [string, ...string[]]).optional(),
});

const TOOL_DESCRIPTION = `Get a one-time URL to upload a file into Google Drive, then send the file to it with curl.

This is the way to put a file into Drive. The bytes go straight from your
machine to Google in one HTTP PUT and never pass through this conversation, so
a 300MB video costs the same context as a 3KB note. Use create_file only for a
short text you have already written out in the conversation.

Two steps:
1. Call this tool with the file's name (and folder). Nothing is created yet.
2. Run the curl command it returns, with the path to your file. Google answers
   with the new file's JSON: id, name, mimeType, webViewLink.

**Returns** the URL inside a ready-to-run command:

Upload URL for "q3-report.pdf" (PDF), into folder 1AbC...

Send the file with one PUT, replacing <path-to-file> with its path:

curl -sS --fail-with-body -H 'Content-Type: application/pdf' --upload-file <path-to-file> '<upload url>'

Google answers 200 with the new file as JSON (id, name, mimeType, webViewLink). ...

The URL is the only key this upload needs: no token, no header. Treat it as a
secret. It can create this ONE new file and nothing else: it cannot read,
change or overwrite any other file in Drive. It expires after a week, and a
URL nobody uses leaves nothing behind.

Always creates a NEW file with a new id, even if a file with the same name is
already in the folder.

**convert_to** turns the upload into a Google-native file: a .docx, text,
Markdown or HTML into a Google Doc, an .xlsx, CSV or TSV into a Google Sheet, a
.pptx into Google Slides. Without it the file is stored exactly as uploaded.

**Limits:** none from this server. Drive takes a stored file of up to 5TB in one
PUT; with convert_to, Google's much lower import limits for Docs, Sheets and
Slides apply.
Which parent folders work: with the least-privileged credential (scope
drive.file) only folders this server created, or the top of My Drive.

**Use cases:**
- Save a generated PDF, image, video, archive or dataset into a folder
- Import a local .docx or .xlsx as an editable Google Doc or Sheet (convert_to)
- Put a file from the web into Drive: download it to a file first, then upload that file`;

/** Single-quoted for a POSIX shell; a `'` inside becomes `'\''`. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function createUploadUrlTool(clientFactory: ClientFactory): Tool {
  return {
    name: 'create_upload_url',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: PARAM_DESCRIPTIONS.name },
        mime_type: { type: 'string', description: PARAM_DESCRIPTIONS.mime_type },
        parent_folder_id: { type: 'string', description: PARAM_DESCRIPTIONS.parent_folder_id },
        convert_to: { type: 'string', enum: CONVERT_TARGETS, description: PARAM_DESCRIPTIONS.convert_to },
      },
      required: ['name'],
    },
    annotations: {
      title: 'Get a Drive upload URL',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (args) => {
      try {
        const parsed = CreateUploadUrlSchema.parse(args ?? {});
        const mimeType = parsed.mime_type ?? inferMimeType(parsed.name, true);
        if (/[\r\n]/.test(mimeType)) throw new Error('mime_type must be one line.');
        const convertTo = parsed.convert_to
          ? conversionTarget(parsed.convert_to as ConvertTarget, mimeType)
          : undefined;
        const parentId = parsed.parent_folder_id ? parseFileId(parsed.parent_folder_id) : undefined;

        const url = await clientFactory().openUploadSession({ name: parsed.name, mimeType, parentId, convertTo });

        let output = `Upload URL for ${JSON.stringify(parsed.name)} (${describeMimeType(mimeType)}`;
        output += convertTo ? `, converted to a ${describeMimeType(convertTo)} on arrival)` : ')';
        output += parentId ? `, into folder ${parentId}\n\n` : ', into the top of My Drive\n\n';
        output += 'Send the file with one PUT, replacing <path-to-file> with its path:\n\n';
        output += `curl -sS --fail-with-body -H ${shellQuote(`Content-Type: ${mimeType}`)} --upload-file <path-to-file> ${shellQuote(url)}\n\n`;
        output +=
          'Google answers 200 with the new file as JSON (id, name, mimeType, webViewLink). Nothing exists in ' +
          'Drive until that PUT completes. The URL is a secret key for this one upload: do not share or log it. ' +
          'It expires after a week.\n';
        return { content: [{ type: 'text', text: output }] };
      } catch (error) {
        logError('create-upload-url-tool', error);
        return errorResult('Error opening Drive upload', error);
      }
    },
  };
}
