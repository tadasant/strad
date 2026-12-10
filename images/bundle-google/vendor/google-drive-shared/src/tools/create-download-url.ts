import { z } from 'zod';
import type { ClientFactory } from '../server.js';
import { errorResult, type Tool, type ToolContext } from '../tools.js';
import { DOWNLOAD_LIMITS, DOWNLOAD_TTL_SECONDS } from '../download-link.js';
import { downloadPlan, EXPORT_FORMAT_NAMES, localFileName, type ExportFormat } from '../utils/download.js';
import { parseFileId } from '../utils/file-id.js';
import { describeMimeType } from '../utils/mime.js';
import { formatBytes } from '../utils/render.js';
import { shellQuote } from '../utils/shell.js';
import { resolveShortcut } from '../utils/shortcut.js';
import { logError } from '../logging.js';

const PARAM_DESCRIPTIONS = {
  file_id: 'The file: its id (search_files returns it) or any Drive or Docs URL for it.',
  export_format:
    'Only for a Google-native file, which has no stored bytes: the format to export it as. A Google Doc: docx ' +
    '(default), pdf, odt, rtf, epub, md, txt. A Google Sheet: xlsx (default), pdf, ods, csv (first tab only). ' +
    'Google Slides: pptx (default), pdf, odp, txt. A Google Drawing: png (default), pdf, svg. Leave it out for any other file.',
} as const;

export const CreateDownloadUrlSchema = z.object({
  file_id: z.string().min(1),
  export_format: z.enum(EXPORT_FORMAT_NAMES as [ExportFormat, ...ExportFormat[]]).optional(),
});

const TTL_MINUTES = DOWNLOAD_TTL_SECONDS / 60;
const MAX_SIZE = `${DOWNLOAD_LIMITS.maxBytes / 1024 ** 3}GB`;

const TOOL_DESCRIPTION = `Get a one-time URL to download a Drive file to disk, then fetch it with curl.

This is the way to get a file out of Drive: the original bytes land on your
disk and never pass through this conversation, so a 300MB video costs the same
context as a 3KB note. It works for every stored file, including the ones
read_file refuses (Word, Excel, zip, video), and for a PDF or image when you
want the file itself. To read a document's words here, use read_file instead.

Two steps:
1. Call this tool with the file's id. Nothing is downloaded yet.
2. Run the curl command it returns, once. It saves the file in the current
   directory, replacing any file of the same name; change the path after -o to
   put it elsewhere.

**Returns** the URL inside a ready-to-run command:

Download link for "Q3 model.xlsx" (Excel workbook, 2.1 MB):

curl -fsS -o 'Q3 model.xlsx' '<download url>'

SHA-256 of the file: 9f86d0...

The URL works ONCE, expires after ${TTL_MINUTES} minutes, and needs no token or header, so
treat it as a secret: whoever holds it first can download this one file, and
nothing else. Any request spends it, so do not open it to test it.
If curl fails with an HTTP error it saved nothing: 503 or 504 means run the same
command again in a minute; for anything else call this tool again for a fresh
URL. If it breaks off part-way, what it saved is not the whole file: delete that
and call this tool again.

**Google Docs, Sheets, Slides and Drawings** have no stored file. They are
exported on the way out: docx, xlsx, pptx and png unless export_format says
otherwise. Google exports at most 10MB; a larger one fails with 413.

A shortcut is followed to the file it points to. A folder is refused (make a
link per file), and so is a file whose owner turned off downloading.

**Limits:** files up to ${MAX_SIZE}, and ${DOWNLOAD_LIMITS.totalTimeoutMs / 60_000} minutes for a transfer. A cut-off transfer
cannot be resumed.

**Use cases:**
- Open a .docx, .xlsx or .zip from Drive with local tools
- Get the original of a PDF or photo to attach, convert or upload elsewhere
- Save a Google Doc as a PDF, or a Sheet as .xlsx with every tab
- Copy a dataset or video out of Drive, whatever its size`;

export function createDownloadUrlTool(clientFactory: ClientFactory, context: ToolContext = {}): Tool {
  return {
    name: 'create_download_url',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        file_id: { type: 'string', description: PARAM_DESCRIPTIONS.file_id },
        export_format: { type: 'string', enum: EXPORT_FORMAT_NAMES, description: PARAM_DESCRIPTIONS.export_format },
      },
      required: ['file_id'],
    },
    annotations: {
      title: 'Get a Drive download URL',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (args) => {
      try {
        const parsed = CreateDownloadUrlSchema.parse(args ?? {});
        const links = context.downloads;
        // Before any Drive call: with nothing in front of this process to serve
        // a link, every URL minted here would be dead.
        if (!links) {
          throw new Error(
            'this server cannot make download links, because no strad gateway with a public URL is in front of it to serve them. ' +
              'read_file returns the content of a document, text file, image or PDF, and get_file returns the ' +
              "file's link to open in a browser."
          );
        }
        const client = clientFactory();
        const file = await resolveShortcut(client, await client.getFile(parseFileId(parsed.file_id)));
        const plan = downloadPlan(file, parsed.export_format, DOWNLOAD_LIMITS.maxBytes);
        const { url, expiresAt } = links.mint(file.id, plan.exportFormat);

        const size = plan.exportFormat ? undefined : formatBytes(file.size);
        const kind = plan.exportFormat
          ? `${describeMimeType(file.mimeType)}, exported as ${plan.exportFormat}`
          : `${describeMimeType(file.mimeType)}${size ? `, ${size}` : ''}`;
        let output = `Download link for ${JSON.stringify(file.name ?? file.id)} (${kind}):\n\n`;
        output += `curl -fsS -o ${shellQuote(localFileName(plan.filename, file.id))} ${shellQuote(url)}\n\n`;
        if (!plan.exportFormat && file.sha256Checksum) output += `SHA-256 of the file: ${file.sha256Checksum}\n\n`;
        output +=
          `The URL works once and expires at ${expiresAt}. It is a secret key to this one file: do not share or log it. ` +
          'If curl fails on an HTTP 503 or 504, run the same command again in a minute. ' +
          (plan.exportFormat ? 'A 413 means the export is over the 10MB Google allows. ' : '') +
          'On any other failure, call create_download_url again; a transfer that broke off part-way leaves an incomplete file.\n';
        return { content: [{ type: 'text', text: output }] };
      } catch (error) {
        logError('create-download-url-tool', error);
        return errorResult('Error making a Drive download link', error);
      }
    },
  };
}
