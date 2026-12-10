/**
 * Drive's mime types, the friendly names a tool takes instead, and what
 * `read_file` can turn each kind of file into.
 */
import { FOLDER_MIME_TYPE } from '../drive-client/files.js';

export const GOOGLE_DOC = 'application/vnd.google-apps.document';
export const GOOGLE_SHEET = 'application/vnd.google-apps.spreadsheet';
export const GOOGLE_SLIDES = 'application/vnd.google-apps.presentation';
export const GOOGLE_DRAWING = 'application/vnd.google-apps.drawing';
export const GOOGLE_SHORTCUT = 'application/vnd.google-apps.shortcut';
export const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

export const PDF = 'application/pdf';

/** The `type` filter `search_files` takes, and the Drive `q` term each one becomes. */
export const FILE_TYPES = {
  folder: `mimeType = '${FOLDER_MIME_TYPE}'`,
  document: `mimeType = '${GOOGLE_DOC}'`,
  spreadsheet: `mimeType = '${GOOGLE_SHEET}'`,
  presentation: `mimeType = '${GOOGLE_SLIDES}'`,
  pdf: "mimeType = 'application/pdf'",
  image: "mimeType contains 'image/'",
  video: "mimeType contains 'video/'",
} as const;

export type FileType = keyof typeof FILE_TYPES;

const FRIENDLY: Record<string, string> = {
  [FOLDER_MIME_TYPE]: 'folder',
  [GOOGLE_DOC]: 'Google Doc',
  [GOOGLE_SHEET]: 'Google Sheet',
  [GOOGLE_SLIDES]: 'Google Slides',
  [GOOGLE_SHORTCUT]: 'shortcut',
  'application/vnd.google-apps.form': 'Google Form',
  [GOOGLE_DRAWING]: 'Google Drawing',
  [PDF]: 'PDF',
  [DOCX]: 'Word document',
  [XLSX]: 'Excel workbook',
  [PPTX]: 'PowerPoint deck',
};

/** A short human name for a mime type, falling back to the type itself. */
export function describeMimeType(mimeType: string | undefined): string {
  if (!mimeType) return 'unknown type';
  return FRIENDLY[mimeType] ?? mimeType;
}

/** The text formats `read_file` can export a Google-native file as. */
export type ReadFormat = 'markdown' | 'text' | 'html' | 'csv';

const FORMAT_MIME: Record<ReadFormat, string> = {
  markdown: 'text/markdown',
  text: 'text/plain',
  html: 'text/html',
  csv: 'text/csv',
};

/**
 * Per Google-native type, the formats it exports as, default first. A Sheet's
 * CSV export is its FIRST TAB only; that is Drive's behaviour, and `read_file`
 * says so in its output.
 */
export const EXPORT_FORMATS: Record<string, ReadFormat[]> = {
  [GOOGLE_DOC]: ['markdown', 'text', 'html'],
  [GOOGLE_SHEET]: ['csv'],
  [GOOGLE_SLIDES]: ['text'],
};

export function exportMimeType(format: ReadFormat): string {
  return FORMAT_MIME[format];
}

/** A stored (non-native) file whose bytes can be returned as text. */
export function isTextMimeType(mimeType: string): boolean {
  if (mimeType.startsWith('text/')) return true;
  return (
    /^application\/(json|xml|javascript|x-javascript|ecmascript|x-yaml|yaml|x-sh|sql|csv|x-ndjson|ld\+json|geo\+json)$/.test(
      mimeType
    ) || /\+(json|xml)$/.test(mimeType)
  );
}

/**
 * A PDF by its type, or by its name when whatever uploaded it left the type
 * generic.
 */
export function isPdf(file: { name?: string; mimeType?: string }): boolean {
  if (file.mimeType === PDF || file.mimeType === 'application/x-pdf') return true;
  return (file.mimeType ?? '') === 'application/octet-stream' && /\.pdf$/i.test(file.name ?? '');
}

/** Images a model can see, returned as MCP image content. */
export const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The type a name's extension says, or undefined for an extension this server does not know. */
function mimeTypeForName(name: string): string | undefined {
  const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
  switch (ext) {
    case 'md':
    case 'markdown':
      return 'text/markdown';
    case 'csv':
      return 'text/csv';
    case 'json':
      return 'application/json';
    case 'html':
    case 'htm':
      return 'text/html';
    case 'pdf':
      return 'application/pdf';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'svg':
      return 'image/svg+xml';
    case 'tsv':
      return 'text/tab-separated-values';
    case 'txt':
      return 'text/plain';
    case 'docx':
      return DOCX;
    case 'xlsx':
      return XLSX;
    case 'pptx':
      return PPTX;
    default:
      return undefined;
  }
}

/**
 * The upload type `create_file` infers from a name's extension when none is
 * given. An unknown extension is text for `content` and opaque bytes for
 * `content_base64`, so a binary is never stored, and later read back, as text.
 */
export function inferMimeType(name: string, binary = false): string {
  return mimeTypeForName(name) ?? (binary ? 'application/octet-stream' : 'text/plain');
}

/**
 * The Google-native types `create_file` and `create_upload_url` convert an
 * upload into, and the upload types each one is built from. Drive answers any
 * other pairing with a bare 400, so it is refused before the call. The Office
 * formats are what an agent most often has on disk: an uploaded Word, Excel or
 * PowerPoint file becomes an editable Doc, Sheet or Slides deck.
 */
export const CONVERT_TO = {
  document: { mimeType: GOOGLE_DOC, from: ['text/plain', 'text/markdown', 'text/html', DOCX] },
  spreadsheet: { mimeType: GOOGLE_SHEET, from: ['text/csv', 'text/tab-separated-values', XLSX] },
  presentation: { mimeType: GOOGLE_SLIDES, from: [PPTX] },
} as const;

export type ConvertTarget = keyof typeof CONVERT_TO;
export const CONVERT_TARGETS = Object.keys(CONVERT_TO) as ConvertTarget[];

/**
 * The Google-native type to put in the metadata, or a refusal naming the
 * types that conversion builds from.
 */
export function conversionTarget(target: ConvertTarget, mimeType: string): string {
  const entry = CONVERT_TO[target];
  if (!(entry.from as readonly string[]).includes(mimeType)) {
    throw new Error(
      `convert_to="${target}" builds from ${entry.from.join(', ')}, not ${mimeType}. ` +
        'Set mime_type, or name the file with a matching extension.'
    );
  }
  return entry.mimeType;
}
