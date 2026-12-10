import { z } from 'zod';
import type { ClientFactory, IGoogleDriveClient } from '../server.js';
import { errorResult, type Tool, type ToolContext, type ToolResult } from '../tools.js';
import { parseFileId } from '../utils/file-id.js';
import {
  describeMimeType,
  EXPORT_FORMATS,
  exportMimeType,
  GOOGLE_SHEET,
  IMAGE_MIME_TYPES,
  isPdf,
  isTextMimeType,
  type ReadFormat,
} from '../utils/mime.js';
import { FOLDER_MIME_TYPE } from '../drive-client/files.js';
import type { DriveFile } from '../types.js';
import { logError } from '../logging.js';
import { formatBytes } from '../utils/render.js';
import { resolveShortcut } from '../utils/shortcut.js';
import { DOWNLOAD_FORMATS } from '../utils/download.js';
import { PDF_LIMITS, type PdfLimits } from '../pdf/limits.js';
import { formatPages } from '../pdf/pages.js';
import type { PdfPage } from '../pdf/render.js';
import { createProcessRunner, Gate, type PdfReadResult, type RunPdf } from '../pdf/runner.js';

/** Google's own ceiling on an export, and the same bound for a stored text file. */
export const MAX_TEXT_BYTES = 10 * 1024 * 1024;
/** An image is returned whole, base64 in the result, so it gets a tighter bound. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_CHARS = 25_000;
export const MAX_MAX_CHARS = 100_000;

const PARAM_DESCRIPTIONS = {
  file_id: 'The file: its id (search_files returns it) or any Drive or Docs URL for it.',
  format:
    'For a Google-native file, the text format to export it as. A Google Doc: markdown (default), ' +
    'text or html. A Google Sheet: csv (the first tab only). Google Slides: text. Ignored for any ' +
    'other file, which is returned as stored.',
  pages:
    'PDF only. Which pages to return: "3", "1-4", "2,5,7-9" or "all". ' +
    `At most ${PDF_LIMITS.maxPagesPerCall} come back per call. Default: the first ${PDF_LIMITS.defaultPages}.`,
  images:
    'PDF only. "auto" (default): a picture of each page whose text layer does not carry it (a scan, a page with almost ' +
    'no text, one with filled-in fields or annotations). "always": a picture of every returned page, for charts, tables and layout. ' +
    '"never": text only. A picture costs far more context than text.',
  start_char:
    'The character to start at, for reading a long file in pages. Default: 0. In a PDF it counts from the start of ' +
    'the first page in `pages`, for a single page longer than max_chars.',
  max_chars: `The most characters to return in one call, across all pages of a PDF. Default: ${DEFAULT_MAX_CHARS}. Max: ${MAX_MAX_CHARS}.`,
} as const;

export const ReadFileSchema = z.object({
  file_id: z.string().min(1),
  format: z.enum(['markdown', 'text', 'html', 'csv']).optional(),
  pages: z.string().trim().min(1).optional(),
  images: z.enum(['auto', 'always', 'never']).default('auto'),
  start_char: z.number().int().min(0).default(0),
  max_chars: z.number().int().min(1).max(MAX_MAX_CHARS).default(DEFAULT_MAX_CHARS),
});

const TOOL_DESCRIPTION = `Read the content of a Drive file as text, or see an image.

- **Google Docs** export as Markdown by default (headings, lists, tables and links
  survive), or as plain text or HTML.
- **Google Sheets** export as CSV — Drive exports the FIRST TAB only. For other
  tabs, ranges or formulas use the google-sheets server.
- **Google Slides** export as plain text, slide by slide.
- **Stored text files** (.txt, .md, .csv, .json, .xml, .html, source code) come back
  as stored.
- **Images** (PNG, JPEG, GIF, WebP, up to 5MB) come back as an image you can see.
- **PDFs** (up to ${PDF_LIMITS.maxBytes / 1024 / 1024}MB) come back page by page: each page's text layer, plus a picture of every
  page the text does not carry. A scan has NO text layer, and its page says so;
  read it from the picture. Choose with pages and images.
- Anything else — .docx, .xlsx, video, zip — is refused. create_download_url saves
  any of these to disk, without its bytes entering the conversation.
  get_file says in advance which of these a file is.

A shortcut is followed to the file it points to.

**Long files are paged.** The result starts with a line such as

  Google Doc "Q3 plan", exported as markdown — characters 0 to 25000 of 81234. More: start_char=25000

and you read on by calling again with that start_char. A PDF is paged by page:
after "More:" comes exactly what to pass next.

  PDF "Lease.pdf", 2.1 MB — pages 1-5 of 12. More: pages="6-12"
  ## Page 1 — text layer
  This lease is made on…
  ## Page 2 — no text layer; picture follows
  (image)

**Use cases:**
- Summarise or quote a document someone linked
- Read a meeting-notes doc found with search_files
- Pull a CSV or JSON file's data into the conversation
- Look at a diagram or screenshot stored in Drive
- Read a contract, statement or scanned form stored as a PDF
- See a chart or table in a PDF (pages="4", images="always")`;

/** Where a file read_file refuses goes instead: to disk, when this server can make a link, or the browser. */
function elsewhere(file: DriveFile, canDownload: boolean): string {
  const link = file.webViewLink ?? file.id;
  return canDownload
    ? `Save it to disk with create_download_url file_id="${file.id}", or open it in the browser: ${link}`
    : `Open it in the browser: ${link}`;
}

function page(file: DriveFile, how: string, text: string, start: number, max: number, note?: string): ToolResult {
  const total = text.length;
  if (start > 0 && start >= total) {
    return {
      content: [{ type: 'text', text: `start_char=${start} is past the end of "${file.name}", which has ${total} characters.` }],
      isError: true,
    };
  }
  let end = Math.min(start + max, total);
  // Never split a surrogate pair across two pages.
  if (end < total && end > start && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
  let header = `${describeMimeType(file.mimeType)} "${file.name ?? file.id}", ${how}`;
  header +=
    start === 0 && end === total
      ? ` — all ${total} characters.`
      : ` — characters ${start} to ${end} of ${total}.${end < total ? ` More: start_char=${end}` : ''}`;
  if (note) header += `\n${note}`;
  return { content: [{ type: 'text', text: `${header}\n\n${text.slice(start, end)}` }] };
}

/** One PDF at a time per PROCESS: every slug's Drive mount in a bundle shares this gate. */
const sharedGate = new Gate(PDF_LIMITS.maxQueued);
const runInProcess = createProcessRunner();

export interface PdfDeps {
  limits: PdfLimits;
  run: RunPdf;
  gate: Gate;
}

async function readPdfFile(
  client: IGoogleDriveClient,
  file: DriveFile,
  args: z.infer<typeof ReadFileSchema>,
  { limits, run, gate }: PdfDeps,
  canDownload: boolean,
  signal?: AbortSignal
): Promise<ToolResult> {
  const size = Number(file.size ?? 0);
  if (size > limits.maxBytes) {
    throw new Error(
      `"${file.name}" is a PDF of ${formatBytes(file.size)}, past the ${formatBytes(String(limits.maxBytes))} read_file reads. ` +
        elsewhere(file, canDownload)
    );
  }
  const release = await gate.acquire(limits.queueTimeoutMs, signal);
  try {
    const clock = AbortSignal.timeout(limits.downloadTimeoutMs);
    let bytes: Uint8Array;
    try {
      bytes = await client.downloadFile(file.id, limits.maxBytes, signal ? AbortSignal.any([signal, clock]) : clock);
    } catch (error) {
      if (clock.aborted && !signal?.aborted) {
        throw new Error(`Drive did not finish sending "${file.name}" within ${limits.downloadTimeoutMs / 1000}s. Try again.`);
      }
      throw error;
    }
    const result = await run(
      {
        bytes,
        pages: args.pages ?? null,
        images: args.images,
        startChar: args.start_char,
        maxChars: args.max_chars,
        defaultPages: limits.defaultPages,
        maxPagesPerCall: limits.maxPagesPerCall,
        maxPages: limits.maxPages,
        maxImageWidth: limits.maxImageWidth,
        maxImageHeight: limits.maxImageHeight,
        maxImageBytes: limits.maxImageBytes,
      },
      signal
    );
    return renderPdfResult(file, bytes.byteLength, result);
  } finally {
    release();
  }
}

/** The header names the next call in full, so reading on is copying it. */
function renderPdfResult(file: DriveFile, byteLength: number, result: PdfReadResult): ToolResult {
  const { pages, selected, pageCount } = result;
  const last = pages[pages.length - 1];
  const cut = last !== undefined && last.end < last.textLength;
  const rest = selected.slice(pages.length - (cut ? 1 : 0));
  const returned = pages.map((p) => p.page);

  let header =
    `PDF "${file.name ?? file.id}", ${formatBytes(String(byteLength))} — ` +
    `page${returned.length === 1 ? '' : 's'} ${formatPages(returned)} of ${pageCount}.`;
  if (rest.length > 0) header += ` More: pages="${formatPages(rest)}"${cut ? ` start_char=${last.end}` : ''}`;
  if (result.stopped) header += `\nNot every page asked for is here: ${result.stopped}.`;
  const bare = pages.filter((p) => p.textSource === 'none' && p.image).map((p) => p.page);
  if (bare.length > 0) {
    header += `\nNo text layer on page${bare.length === 1 ? '' : 's'} ${formatPages(bare)}: any words there are in the picture, not in text.`;
  }

  const content: ToolResult['content'] = [{ type: 'text', text: header }];
  for (const page of pages) {
    content.push({ type: 'text', text: pageText(page) });
    if (page.image) {
      content.push({ type: 'image', data: Buffer.from(page.image.data).toString('base64'), mimeType: page.image.mimeType });
    }
  }
  return { content };
}

function pageText(page: PdfPage): string {
  const layer = {
    text: 'text layer',
    ocr: 'OCR text layer over a scan (only as accurate as the OCR)',
    none: 'no text layer',
  }[page.textSource];
  const slice =
    page.text && (page.start > 0 || page.end < page.textLength) ? `, characters ${page.start} to ${page.end} of ${page.textLength}` : '';
  const failed = page.failed ? [`this page could not be read in full: ${page.failed}`] : [];
  const notes = [...failed, ...(page.image ? ['picture follows'] : []), ...page.notes].map((n) => `; ${n}`).join('');
  return `## Page ${page.page} — ${page.failed && !page.text ? 'unread' : layer}${slice}${notes}${page.text ? `\n\n${page.text}` : ''}`;
}

const decoder = new TextDecoder('utf-8');

export function readFileTool(clientFactory: ClientFactory, pdf: Partial<PdfDeps> = {}, context: ToolContext = {}): Tool {
  const canDownload = context.downloads !== undefined;
  const pdfDeps: PdfDeps = { limits: PDF_LIMITS, run: runInProcess, gate: sharedGate, ...pdf };
  return {
    name: 'read_file',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        file_id: { type: 'string', description: PARAM_DESCRIPTIONS.file_id },
        format: { type: 'string', enum: ['markdown', 'text', 'html', 'csv'], description: PARAM_DESCRIPTIONS.format },
        pages: { type: 'string', description: PARAM_DESCRIPTIONS.pages },
        images: { type: 'string', enum: ['auto', 'always', 'never'], default: 'auto', description: PARAM_DESCRIPTIONS.images },
        start_char: { type: 'number', minimum: 0, description: PARAM_DESCRIPTIONS.start_char },
        max_chars: { type: 'number', minimum: 1, maximum: MAX_MAX_CHARS, description: PARAM_DESCRIPTIONS.max_chars },
      },
      required: ['file_id'],
    },
    annotations: {
      title: 'Read a Drive file',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (args, signal) => {
      try {
        const parsed = ReadFileSchema.parse(args ?? {});
        const client = clientFactory();
        const file = await resolveShortcut(client, await client.getFile(parseFileId(parsed.file_id)));
        const mime = file.mimeType ?? '';

        if (mime === FOLDER_MIME_TYPE) {
          throw new Error(`"${file.name}" is a folder. List what is in it with search_files folder_id="${file.id}".`);
        }

        const formats = EXPORT_FORMATS[mime];
        if (formats) {
          const format: ReadFormat = parsed.format ?? formats[0];
          if (!formats.includes(format)) {
            throw new Error(`A ${describeMimeType(mime)} exports as ${formats.join(' or ')}, not ${format}.`);
          }
          const bytes = await client.exportFile(file.id, exportMimeType(format), MAX_TEXT_BYTES);
          const note =
            mime === GOOGLE_SHEET
              ? 'Drive exports only the FIRST TAB of a spreadsheet. For other tabs, use the google-sheets server.'
              : undefined;
          return page(file, `exported as ${format}`, decoder.decode(bytes), parsed.start_char, parsed.max_chars, note);
        }

        if (mime.startsWith('application/vnd.google-apps.')) {
          throw new Error(
            `A ${describeMimeType(mime)} cannot be exported as text. ` +
              elsewhere(file, canDownload && DOWNLOAD_FORMATS[mime] !== undefined)
          );
        }

        if (isTextMimeType(mime)) {
          const bytes = await client.downloadFile(file.id, MAX_TEXT_BYTES);
          return page(file, 'as stored', decoder.decode(bytes), parsed.start_char, parsed.max_chars);
        }

        if (IMAGE_MIME_TYPES.has(mime)) {
          const bytes = await client.downloadFile(file.id, MAX_IMAGE_BYTES);
          return {
            content: [
              { type: 'text', text: `Image "${file.name ?? file.id}" (${mime}, ${bytes.byteLength} bytes).` },
              { type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: mime },
            ],
          };
        }

        if (isPdf(file)) return await readPdfFile(client, file, parsed, pdfDeps, canDownload, signal);

        throw new Error(
          `"${file.name}" is a ${describeMimeType(mime)}, which read_file does not convert to text. ` +
            elsewhere(file, canDownload)
        );
      } catch (error) {
        logError('read-file-tool', error);
        return errorResult('Error reading Drive file', error);
      }
    },
  };
}
