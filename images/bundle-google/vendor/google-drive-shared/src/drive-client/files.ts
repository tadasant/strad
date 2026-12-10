/**
 * Every Drive API call this server makes.
 *
 * SCOPE DISCIPLINE, by tier. Five reads (list, describe, export,
 * download, and opening a download to stream) need `drive.readonly`. Three CREATES need only `drive.file`: a create always mints a
 * new file id, so neither can overwrite, lose or share a file that already
 * exists. The `full` tier's calls change a file that already exists but never
 * its content: a metadata PATCH (rename, describe, move, trash, restore), and
 * a copy; on a file someone else made they need the full `drive` scope, and
 * under `drive.file` they reach only files this OAuth app created. Nothing here
 * uploads over an existing file: both upload paths, the one-request multipart
 * and the resumable session, only ever POST a new file. There is no delete and no permission call: a trashed file stays
 * recoverable for 30 days, and nothing here can share a file.
 *
 * `supportsAllDrives` on every call that takes it: without it a file in a shared
 * drive 404s for an account that can plainly see it.
 */
import { throwForDriveApiError } from './api-errors.js';
import type { DriveFile, DriveFileList } from '../types.js';

export const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
export const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
export const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';

/** What `search_files` asks for per file: enough to choose one, no more. */
export const LIST_FIELDS =
  'nextPageToken,incompleteSearch,' +
  'files(id,name,mimeType,size,modifiedTime,owners(displayName,emailAddress),webViewLink,driveId,shortcutDetails)';

/** What `get_file` asks for. */
export const FILE_FIELDS =
  'id,name,mimeType,description,size,sha256Checksum,createdTime,modifiedTime,' +
  'owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),' +
  'parents,webViewLink,shared,starred,trashed,driveId,shortcutDetails,' +
  'permissions(type,role,emailAddress,domain,displayName),' +
  'capabilities(canEdit,canComment,canDownload)';

/** What a create returns: the new file's id and where to open it. */
const CREATED_FIELDS = 'id,name,mimeType,parents,webViewLink,driveId';

/** What a change to an existing file returns: enough to say what it is now. */
export const UPDATED_FIELDS = 'id,name,mimeType,description,parents,webViewLink,driveId,modifiedTime,trashed';

/** The longest a 429 is waited out before the one retry. */
const MAX_RETRY_WAIT_MS = 10_000;

export class DriveFileTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveFileTooLargeError';
  }
}

/** Drive did not start answering in time. */
export class DriveTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveTimeoutError';
  }
}

/**
 * One request, retried ONCE on a 429 after its `Retry-After` (capped at 10s).
 * Once, because the calling model can retry a tool call itself and a second
 * silent wait is a tool call that hangs for no visible reason.
 */
async function send(url: string, init: RequestInit, operation: string): Promise<Response> {
  let response = await fetch(url, init);
  if (response.status === 429) {
    const seconds = Number(response.headers.get('retry-after'));
    const waitMs = Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, MAX_RETRY_WAIT_MS) : 1000;
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    response = await fetch(url, init);
  }
  if (!response.ok) await throwForDriveApiError(response, operation);
  return response;
}

function filesUrl(path: string, query: Record<string, string>): string {
  return `${DRIVE_FILES_URL}${path}?${new URLSearchParams(query).toString()}`;
}

export interface ListFilesParams {
  /** A complete Drive `q` expression, built by `utils/query.ts`. */
  q: string;
  pageSize: number;
  pageToken?: string;
  /** Omitted for a full-text search, which Drive orders by relevance and refuses to sort. */
  orderBy?: string;
}

export async function listFiles(
  headers: Record<string, string>,
  params: ListFilesParams
): Promise<DriveFileList> {
  const query: Record<string, string> = {
    q: params.q,
    pageSize: String(params.pageSize),
    fields: LIST_FIELDS,
    // Every drive the account can see, not only My Drive. The price is that
    // Drive may search a subset and say so with `incompleteSearch`.
    corpora: 'allDrives',
    includeItemsFromAllDrives: 'true',
    supportsAllDrives: 'true',
  };
  if (params.pageToken) query.pageToken = params.pageToken;
  if (params.orderBy) query.orderBy = params.orderBy;
  const response = await send(filesUrl('', query), { method: 'GET', headers }, 'List Drive files');
  return (await response.json()) as DriveFileList;
}

export async function getFile(headers: Record<string, string>, fileId: string): Promise<DriveFile> {
  const response = await send(
    filesUrl(`/${encodeURIComponent(fileId)}`, { fields: FILE_FIELDS, supportsAllDrives: 'true' }),
    { method: 'GET', headers },
    `Describe Drive file ${fileId}`
  );
  return (await response.json()) as DriveFile;
}

/** A Google-native file (Doc, Sheet, Slides) converted to `mimeType`. Google caps an export at 10MB. */
export async function exportFile(
  headers: Record<string, string>,
  fileId: string,
  mimeType: string,
  maxBytes: number
): Promise<Uint8Array> {
  const response = await send(
    filesUrl(`/${encodeURIComponent(fileId)}/export`, { mimeType }),
    { method: 'GET', headers },
    `Export Drive file ${fileId} as ${mimeType}`
  );
  return readCapped(response, maxBytes);
}

/** A stored file's bytes, as uploaded. */
export async function downloadFile(
  headers: Record<string, string>,
  fileId: string,
  maxBytes: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const response = await send(
    filesUrl(`/${encodeURIComponent(fileId)}`, { alt: 'media', supportsAllDrives: 'true' }),
    { method: 'GET', headers, signal },
    `Download Drive file ${fileId}`
  );
  return readCapped(response, maxBytes);
}

export interface DownloadLimits {
  maxBytes: number;
  /** How long Drive may take to answer with headers. */
  openTimeoutMs: number;
  /** How long the whole body may take after that. */
  totalTimeoutMs: number;
}

export interface DownloadStream {
  /** Only what Drive's response declared; absent on an export. */
  contentLength?: number;
  body: ReadableStream<Uint8Array>;
}

/**
 * A file's bytes as Drive's OPEN response body: stored bytes, or an export when
 * `exportMimeType` is given. Nothing is read here, so a file of any size costs
 * the same memory, and cancelling the body ends the request to Google.
 *
 * Two deadlines: one to the headers, then one over the body, which errors the
 * stream, so the caller's transfer breaks off rather than ending short as if it
 * were whole.
 */
export async function openDownload(
  headers: Record<string, string>,
  fileId: string,
  exportMimeType: string | undefined,
  limits: DownloadLimits
): Promise<DownloadStream> {
  const path = `/${encodeURIComponent(fileId)}`;
  const url = exportMimeType
    ? filesUrl(`${path}/export`, { mimeType: exportMimeType })
    : filesUrl(path, { alt: 'media', supportsAllDrives: 'true' });
  const controller = new AbortController();
  const opening = setTimeout(
    () => controller.abort(new DriveTimeoutError(`Drive did not answer within ${limits.openTimeoutMs / 1000}s.`)),
    limits.openTimeoutMs
  );
  let response: Response;
  try {
    // `identity`: fetch would otherwise ask for gzip and decompress, and the
    // declared length would then be the wrong one.
    response = await send(
      url,
      { method: 'GET', headers: { ...headers, 'Accept-Encoding': 'identity' }, signal: controller.signal },
      exportMimeType ? `Export Drive file ${fileId} as ${exportMimeType}` : `Download Drive file ${fileId}`
    );
  } finally {
    clearTimeout(opening);
  }
  const declared = response.headers.get('content-length');
  const contentLength = declared !== null && !response.headers.get('content-encoding') ? Number(declared) : undefined;
  if (contentLength !== undefined && contentLength > limits.maxBytes) {
    await response.body?.cancel();
    throw new DriveFileTooLargeError(`Drive is sending ${contentLength} bytes, past the ${limits.maxBytes} a download link serves.`);
  }
  setTimeout(
    () => controller.abort(new DriveTimeoutError(`The transfer ran past ${limits.totalTimeoutMs / 60_000} minutes.`)),
    limits.totalTimeoutMs
  ).unref();
  return { contentLength, body: response.body ?? new Blob([]).stream() };
}

/**
 * Read a body in chunks and stop at the cap. `arrayBuffer()` would allocate the
 * whole body before anything could refuse it, and `content-length` is absent on
 * an export, so a bound applied after the read is not a bound.
 */
async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const advertised = Number(response.headers.get('content-length'));
  if (Number.isFinite(advertised) && advertised > maxBytes) {
    await response.body?.cancel();
    throw new DriveFileTooLargeError(tooLarge(advertised, maxBytes));
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new DriveFileTooLargeError(tooLarge(total, maxBytes));
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function tooLarge(bytes: number, maxBytes: number): string {
  const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
  return (
    `This file is at least ${mb(bytes)}MB, past the ${mb(maxBytes)}MB this server reads in one ` +
    'call. Save it to disk with create_download_url instead, or open it in the browser; get_file returns its link.'
  );
}

export async function createFolder(
  headers: Record<string, string>,
  name: string,
  parentId?: string
): Promise<DriveFile> {
  const body: Record<string, unknown> = { name, mimeType: FOLDER_MIME_TYPE };
  if (parentId) body.parents = [parentId];
  const response = await send(
    filesUrl('', { fields: CREATED_FIELDS, supportsAllDrives: 'true' }),
    { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    `Create Drive folder "${name}"`
  );
  return (await response.json()) as DriveFile;
}

export interface CreateFileRequest {
  name: string;
  /** The type of the bytes being uploaded. */
  mimeType: string;
  content: Uint8Array;
  parentId?: string;
  /**
   * A Google-native type to convert the upload into (a Doc, Sheet or Slides
   * deck). Drive converts when the metadata's type differs from the media's.
   */
  convertTo?: string;
}

/**
 * One multipart upload: the metadata part, then the media part. A single
 * request, so a failure never leaves a metadata-only empty file behind.
 */
export async function createFile(
  headers: Record<string, string>,
  request: CreateFileRequest
): Promise<DriveFile> {
  const metadata: Record<string, unknown> = {
    name: request.name,
    mimeType: request.convertTo ?? request.mimeType,
  };
  if (request.parentId) metadata.parents = [request.parentId];

  const boundary = `strad-drive-${crypto.randomUUID()}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: ${request.mimeType}\r\n\r\n`,
    'utf8'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([head, Buffer.from(request.content), tail]);

  const query = new URLSearchParams({
    uploadType: 'multipart',
    fields: CREATED_FIELDS,
    supportsAllDrives: 'true',
  });
  const response = await send(
    `${DRIVE_UPLOAD_URL}?${query.toString()}`,
    {
      method: 'POST',
      headers: { ...headers, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    },
    `Create Drive file "${request.name}"`
  );
  return (await response.json()) as DriveFile;
}

export interface UploadSessionRequest {
  name: string;
  /** The type of the bytes that will be PUT. */
  mimeType: string;
  parentId?: string;
  /** A Google-native type to convert the upload into. */
  convertTo?: string;
}

/**
 * Opens a resumable upload session and returns its URL, without sending a byte.
 *
 * The URL is Drive's own, and its `upload_id` is the session's key: a PUT of the
 * file's bytes to it needs no Authorization header, so this server can hand it
 * to a caller that then sends the file straight to Google. The session can
 * create exactly ONE new file (the metadata is fixed here, at open), it never
 * reads anything, and Google expires it after a week. No file exists until the
 * bytes arrive, so a session nobody uses leaves nothing behind.
 *
 * `fields` is fixed at open, so the PUT's answer is the new file's id, name
 * and link.
 */
export async function openUploadSession(
  headers: Record<string, string>,
  request: UploadSessionRequest
): Promise<string> {
  const metadata: Record<string, unknown> = {
    name: request.name,
    mimeType: request.convertTo ?? request.mimeType,
  };
  if (request.parentId) metadata.parents = [request.parentId];
  const operation = `Open a Drive upload for "${request.name}"`;
  const query = new URLSearchParams({ uploadType: 'resumable', fields: CREATED_FIELDS, supportsAllDrives: 'true' });
  const response = await send(
    `${DRIVE_UPLOAD_URL}?${query.toString()}`,
    {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': request.mimeType,
      },
      body: JSON.stringify(metadata),
    },
    operation
  );
  const session = response.headers.get('location');
  await response.body?.cancel();
  if (!session) throw new Error(`${operation}: Drive opened no upload session (no Location header).`);
  if (!session.startsWith(`${DRIVE_UPLOAD_URL}?`)) {
    throw new Error(`${operation}: Drive answered with an upload URL on an unexpected host.`);
  }
  return session;
}

/** The metadata a PATCH may change. Anything else stays as it is. */
export interface FileMetadataPatch {
  name?: string;
  description?: string;
  trashed?: boolean;
}

/** A move: the folder to add, and the folders to leave. */
export interface ParentChange {
  addParents: string;
  removeParents: string[];
}

/** One metadata PATCH: rename, describe, trash, restore, or move between folders. */
export async function updateFile(
  headers: Record<string, string>,
  fileId: string,
  patch: FileMetadataPatch,
  parents?: ParentChange
): Promise<DriveFile> {
  const query: Record<string, string> = { fields: UPDATED_FIELDS, supportsAllDrives: 'true' };
  if (parents) {
    query.addParents = parents.addParents;
    if (parents.removeParents.length > 0) query.removeParents = parents.removeParents.join(',');
  }
  const response = await send(
    filesUrl(`/${encodeURIComponent(fileId)}`, query),
    { method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(patch) },
    `Update Drive file ${fileId}`
  );
  return (await response.json()) as DriveFile;
}

export interface CopyFileRequest {
  fileId: string;
  /** Default: Drive's own "Copy of <name>". */
  name?: string;
  /** Default: the source's folder. */
  parentId?: string;
}

/** A new file with the source's content, under a new id. The source is not touched. */
export async function copyFile(headers: Record<string, string>, request: CopyFileRequest): Promise<DriveFile> {
  const body: Record<string, unknown> = {};
  if (request.name) body.name = request.name;
  if (request.parentId) body.parents = [request.parentId];
  const response = await send(
    filesUrl(`/${encodeURIComponent(request.fileId)}/copy`, { fields: CREATED_FIELDS, supportsAllDrives: 'true' }),
    { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    `Copy Drive file ${request.fileId}`
  );
  return (await response.json()) as DriveFile;
}
