/** Whether a Drive file can be downloaded, as what, and under which local name. */
import { DriveFileTooLargeError, FOLDER_MIME_TYPE } from '../drive-client/files.js';
import type { DriveFile } from '../types.js';
import { describeMimeType, DOCX, GOOGLE_DOC, GOOGLE_DRAWING, GOOGLE_SHEET, GOOGLE_SHORTCUT, GOOGLE_SLIDES, PDF, PPTX, XLSX } from './mime.js';
import { formatBytes } from './render.js';

/** The file formats a Google-native file exports as, by extension. */
export const EXPORT_FILE_TYPES = {
  docx: DOCX,
  xlsx: XLSX,
  pptx: PPTX,
  pdf: PDF,
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf',
  epub: 'application/epub+zip',
  md: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  png: 'image/png',
  svg: 'image/svg+xml',
} as const;

export type ExportFormat = keyof typeof EXPORT_FILE_TYPES;
export const EXPORT_FORMAT_NAMES = Object.keys(EXPORT_FILE_TYPES) as ExportFormat[];

/** Per Google-native type, the formats `create_download_url` takes, default first. */
export const DOWNLOAD_FORMATS: Record<string, readonly ExportFormat[]> = {
  [GOOGLE_DOC]: ['docx', 'pdf', 'odt', 'rtf', 'epub', 'md', 'txt'],
  [GOOGLE_SHEET]: ['xlsx', 'pdf', 'ods', 'csv'],
  [GOOGLE_SLIDES]: ['pptx', 'pdf', 'odp', 'txt'],
  [GOOGLE_DRAWING]: ['png', 'pdf', 'svg'],
};

/** The file itself cannot be downloaded, whatever the link or the account. */
export class NotDownloadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotDownloadableError';
  }
}

export interface DownloadPlan {
  /** Set for a Google-native file: what Drive is asked to export it as. */
  exportFormat?: ExportFormat;
  exportMimeType?: string;
  contentType: string;
  /** Drive's own name for the file, with the export's extension. Untrusted. */
  filename: string;
}

/**
 * How this file downloads, or why it does not. A shortcut has to be resolved
 * first. Checked when a link is made and again when it is used.
 */
export function downloadPlan(file: DriveFile, format: ExportFormat | undefined, maxBytes: number): DownloadPlan {
  const mime = file.mimeType ?? '';
  // A lone surrogate cannot be percent-encoded into Content-Disposition.
  const name = (file.name || file.id).replace(/\p{Cs}/gu, '\uFFFD');
  const open = `Open it in the browser: ${file.webViewLink ?? file.id}`;
  if (mime === FOLDER_MIME_TYPE) {
    throw new NotDownloadableError(
      `"${name}" is a folder, and Drive does not download a folder. List its files with ` +
        `search_files folder_id="${file.id}" and make a link for each.`
    );
  }
  const formats = DOWNLOAD_FORMATS[mime];
  if (!formats && (mime === GOOGLE_SHORTCUT || mime.startsWith('application/vnd.google-apps.'))) {
    throw new NotDownloadableError(`"${name}" is a ${describeMimeType(mime)}, which has no file to download and no export. ${open}`);
  }
  if (file.capabilities?.canDownload === false) {
    throw new NotDownloadableError(
      `The owner of "${name}" has turned off downloading, printing and copying for this account. ${open}`
    );
  }
  if (formats) {
    const chosen = format ?? formats[0];
    if (!formats.includes(chosen)) {
      throw new NotDownloadableError(`A ${describeMimeType(mime)} exports as ${formats.join(', ')}, not ${chosen}.`);
    }
    const exportMimeType = EXPORT_FILE_TYPES[chosen];
    const filename = name.toLowerCase().endsWith(`.${chosen}`) ? name : `${name}.${chosen}`;
    return { exportFormat: chosen, exportMimeType, contentType: exportMimeType, filename };
  }
  if (format) {
    throw new NotDownloadableError(
      `"${name}" is a stored file (${describeMimeType(mime)}), which downloads only as it is. Leave export_format out; it ` +
        'is for Google Docs, Sheets, Slides and Drawings.'
    );
  }
  if (Number(file.size ?? 0) > maxBytes) {
    throw new DriveFileTooLargeError(
      `"${name}" is ${formatBytes(file.size)}, past the ${formatBytes(String(maxBytes))} a download link serves. ${open}`
    );
  }
  return {
    // Whoever uploaded the file chose this string, and it becomes a header.
    contentType: /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : 'application/octet-stream',
    filename: name,
  };
}

/** The longest local name, in bytes. Filesystems stop at 255. */
const MAX_NAME_BYTES = 200;

/**
 * Drive's name for the file, made safe to write in the current directory.
 *
 * The name is untrusted and is pasted into a shell. Only letters, digits,
 * spaces and `._()-` survive, so there is no quote, slash, control or
 * direction-override character left in it, and no leading dot or dash: not a
 * hidden file, not `..`, not an option.
 */
export function localFileName(name: string, fallback: string): string {
  const safe = name
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N} ._()-]/gu, '_')
    .replace(/^[\s.-]+/, '')
    .trim();
  if (!safe) return fallback;
  if (Buffer.byteLength(safe) <= MAX_NAME_BYTES) return safe;
  const ext = /\.[A-Za-z0-9]{1,10}$/.exec(safe)?.[0] ?? '';
  let stem = '';
  for (const char of safe.slice(0, safe.length - ext.length)) {
    if (Buffer.byteLength(stem + char + ext) > MAX_NAME_BYTES) break;
    stem += char;
  }
  return `${stem}${ext}`;
}

/** What create_download_url can do with this file, in one phrase, for get_file. */
export function downloadability(file: DriveFile, maxBytes: number): string {
  const mime = file.mimeType ?? '';
  if (mime === GOOGLE_SHORTCUT) return `follows the shortcut to ${file.shortcutDetails?.targetId ?? 'its target'}`;
  try {
    const plan = downloadPlan(file, undefined, maxBytes);
    return plan.exportFormat ? DOWNLOAD_FORMATS[mime].join(', ') : 'the original file';
  } catch (error) {
    if (error instanceof DriveFileTooLargeError) return `no: over the ${formatBytes(String(maxBytes))} a link serves`;
    if (mime === FOLDER_MIME_TYPE) return 'no: a folder; make a link for each file in it';
    return file.capabilities?.canDownload === false ? 'no: the owner has turned off downloading' : 'no: this kind has no file to download';
  }
}
