/**
 * Files waiting to be attached: the one-time URL `create_upload_url` hands out,
 * the memory a file sent to it waits in, and the claim a draft or a send takes
 * on it.
 *
 * WHY IT EXISTS. An attachment was a URL this server could fetch or base64 in a
 * tool argument. A caller with a file on its own disk has neither: the file is
 * too big for its context, and it would need a second server to host it. Gmail
 * has no upload session to hand out either (a draft is one request carrying the
 * account's bearer token), so strad takes the bytes itself.
 *
 * IN MEMORY, AND ONLY THERE. Nothing is written to a disk or a bucket. A
 * restart, or a second instance of the container, does not have the file, and
 * everything below answers that case with "upload it again". An attachment that
 * cannot be found is always an error, never a message without it.
 *
 * WHAT BOUNDS THE MEMORY. One {@link AttachmentUploads} serves every Gmail mount
 * in the process, so {@link UPLOAD_LIMITS.maxHeldBytes} is a bound on the
 * process and not on a mailbox. Bytes are counted from the moment they are
 * expected (a declared length is reserved before the first one is read) until
 * the file is attached or its time runs out, and a timer lets go of them
 * whether or not anybody calls again.
 *
 * WHO MAY USE ONE. An upload belongs to a scope: the mount, which is one
 * mailbox, and the gateway slug the caller came through. The link is refused at
 * any other slug's route and the id is unknown to any other slug's tools. The
 * token in the URL and the id a tool takes are two different values, so a URL
 * in an access log does not name anything a tool will attach.
 */
import { createHash, randomBytes } from 'node:crypto';
import { guessMimeType, MAX_TOTAL_ATTACHMENT_BYTES, sanitizeFilename } from './utils/attachments.js';

export const UPLOAD_LIMITS = {
  /** How long a link waits for its file. */
  linkTtlMs: 15 * 60_000,
  /** How long an uploaded file waits to be attached. */
  holdTtlMs: 15 * 60_000,
  /** One file: what one message can carry. */
  maxFileBytes: MAX_TOTAL_ATTACHMENT_BYTES,
  /** Every file held or arriving, for every mailbox in the process. */
  maxHeldBytes: 64 * 1024 * 1024,
  /** Links and files outstanding at once, for every mailbox in the process. */
  maxOpen: 500,
} as const;

export type UploadLimits = { -readonly [K in keyof typeof UPLOAD_LIMITS]: number };

export interface UploadLink {
  uploadId: string;
  url: string;
  filename: string;
  mimeType: string;
  expiresAt: string;
}

/** The one HTTP request a link takes, as the host hands it over. */
export interface UploadRequest {
  /** The declared `Content-Length`, when there is one. */
  contentLength?: number;
  body: AsyncIterable<Uint8Array>;
}

/** What the host answers it with. */
export interface UploadOutcome {
  status: number;
  body: Record<string, unknown>;
}

/** A file claimed for one message. */
export interface ClaimedUpload {
  filename: string;
  mimeType: string;
  content: Buffer;
}

interface Upload {
  id: string;
  token: string;
  scope: string;
  filename: string;
  mimeType: string;
  /** waiting for its file → receiving it → ready → claimed by a message being written. */
  state: 'waiting' | 'receiving' | 'ready' | 'claimed';
  expiresAt: number;
  timer?: NodeJS.Timeout;
  /** Bytes counted against `maxHeldBytes` on this upload's behalf. */
  reserved: number;
  content?: Buffer;
}

const MB = 1024 * 1024;
const megabytes = (bytes: number): string => `${Number((bytes / MB).toFixed(1))} MB`;

class UploadRefused extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** One process's pending uploads. Build ONE and share it, or the memory bound is per copy. */
export class AttachmentUploads {
  private readonly byId = new Map<string, Upload>();
  private readonly byToken = new Map<string, Upload>();
  private readonly baseUrl: string;
  private readonly limits: UploadLimits;
  private held = 0;

  constructor(options: { publicBaseUrl: string; limits?: Partial<UploadLimits> }) {
    this.baseUrl = options.publicBaseUrl.replace(/\/+$/, '');
    this.limits = { ...UPLOAD_LIMITS, ...options.limits };
  }

  /**
   * One slug's view. `mount` names the mailbox (a mount serves exactly one);
   * `publicSlug` is the gateway slug the caller came through, which is both the
   * route the link is served on and the only one that may use what it holds.
   */
  scoped(mount: string, publicSlug: string): ScopedUploads {
    return new ScopedUploads(this, JSON.stringify([mount, publicSlug]), publicSlug);
  }

  /** Bytes held or reserved, for tests and logs. */
  get heldBytes(): number {
    return this.held;
  }

  /** @internal */
  create(scope: string, publicSlug: string, rawName: string, mimeType?: string): UploadLink {
    if (this.byId.size >= this.limits.maxOpen) {
      throw new Error('too many uploads are pending on this server. Try again in a few minutes.');
    }
    const filename = sanitizeFilename(rawName);
    const upload: Upload = {
      id: `upl_${randomBytes(12).toString('base64url')}`,
      token: randomBytes(32).toString('base64url'),
      scope,
      filename,
      mimeType: mimeType ?? guessMimeType(filename),
      state: 'waiting',
      expiresAt: 0,
      reserved: 0,
    };
    this.byId.set(upload.id, upload);
    this.byToken.set(upload.token, upload);
    this.expireIn(upload, this.limits.linkTtlMs);
    return {
      uploadId: upload.id,
      url: `${this.baseUrl}/mcp-upload/${encodeURIComponent(publicSlug)}/${upload.token}`,
      filename,
      mimeType: upload.mimeType,
      expiresAt: new Date(upload.expiresAt).toISOString(),
    };
  }

  /**
   * Take the one file a link is for. Never rejects.
   *
   * Everything that can be refused from the headers is, before a byte is kept.
   * A transfer that fails hands the link back, so the same command can be run
   * again; one that succeeds spends it.
   *
   * @internal
   */
  async receive(scope: string, token: string, request: UploadRequest): Promise<UploadOutcome> {
    const upload = this.byToken.get(token);
    if (!upload || upload.scope !== scope) {
      return refusal(
        410,
        'This upload link is not valid: it expired, its file was already attached, or the server ' +
          'restarted since it was made. Call create_upload_url again for a fresh one.'
      );
    }
    if (upload.state === 'receiving') {
      return refusal(409, 'A file is already being uploaded to this link.');
    }
    if (upload.state !== 'waiting') {
      return refusal(
        409,
        'This upload link has already been used: it takes one file. Attach that file, or call ' +
          'create_upload_url again to upload another.'
      );
    }

    upload.state = 'receiving';
    try {
      const content = await this.read(upload, request);
      upload.content = content;
      upload.state = 'ready';
      this.expireIn(upload, this.limits.holdTtlMs);
      return {
        status: 200,
        body: {
          upload_id: upload.id,
          filename: upload.filename,
          bytes: content.length,
          sha256: createHash('sha256').update(content).digest('hex'),
          attach_before: new Date(upload.expiresAt).toISOString(),
        },
      };
    } catch (error) {
      this.unreserve(upload);
      upload.state = 'waiting';
      this.dropIfExpired(upload);
      if (error instanceof UploadRefused) return refusal(error.status, error.message);
      return refusal(400, 'The upload broke off before the whole file arrived. Run the same command again.');
    }
  }

  private async read(upload: Upload, request: UploadRequest): Promise<Buffer> {
    const declared = request.contentLength;
    if (declared !== undefined) this.reserve(upload, declared);
    // One buffer, copied into, rather than a list of chunks: a Buffer costs far
    // more than the byte it may hold, so a body sent in tiny pieces would take
    // many times the memory it was counted for.
    let buffer = Buffer.allocUnsafeSlow(declared ?? 0);
    let total = 0;
    for await (const chunk of request.body) {
      const needed = total + chunk.byteLength;
      if (needed > buffer.length) {
        if (needed > this.limits.maxFileBytes) this.reserve(upload, needed);
        const size = Math.min(Math.max(needed, buffer.length * 2, 64 * 1024), this.limits.maxFileBytes);
        this.reserve(upload, size);
        const grown = Buffer.allocUnsafeSlow(size);
        buffer.copy(grown, 0, 0, total);
        buffer = grown;
      }
      buffer.set(chunk, total);
      total = needed;
    }
    if (total === 0) {
      throw new UploadRefused(400, 'The upload was empty. Check the path to the file and run the command again.');
    }
    if (declared !== undefined && total !== declared) throw new Error('short body');
    if (total === buffer.length) return buffer;
    // Grown past what arrived: keep, and count, only the file.
    const exact = Buffer.allocUnsafeSlow(total);
    buffer.copy(exact, 0, 0, total);
    this.reserve(upload, total);
    return exact;
  }

  /** Set this upload's reservation to `bytes`, or refuse. */
  private reserve(upload: Upload, bytes: number): void {
    if (bytes > this.limits.maxFileBytes) {
      throw new UploadRefused(
        413,
        `The file is over ${megabytes(this.limits.maxFileBytes)}, the most one email can carry. ` +
          'Send a link to it instead, or make it smaller.'
      );
    }
    const extra = bytes - upload.reserved;
    if (this.held + extra > this.limits.maxHeldBytes) {
      throw new UploadRefused(
        503,
        'The server is holding as many pending uploads as it can. Attach the files already ' +
          'uploaded, or run the same command again in a few minutes.'
      );
    }
    this.held += extra;
    upload.reserved = bytes;
  }

  private unreserve(upload: Upload): void {
    this.held -= upload.reserved;
    upload.reserved = 0;
    upload.content = undefined;
  }

  /** @internal */
  claim(scope: string, id: string): Upload & { content: Buffer } {
    const upload = this.byId.get(id);
    if (!upload || upload.scope !== scope) {
      throw new Error(
        `Upload "${id}" is not here. Uploaded files are held in memory for ` +
          `${this.limits.holdTtlMs / 60_000} minutes and used once, so it expired, was already ` +
          'attached, was lost when the server restarted, or was made through a different Gmail ' +
          'server. Nothing was drafted or sent. Call create_upload_url, upload the file again, and ' +
          'retry with the new upload_id.'
      );
    }
    if (upload.state === 'claimed') {
      throw new Error(
        `Upload "${id}" is already being attached. Each upload is attached once: upload the file ` +
          'again to attach it a second time.'
      );
    }
    if (upload.state !== 'ready' || !upload.content) {
      throw new Error(
        `Upload "${id}" has no file yet. Run the curl command create_upload_url returned, check ` +
          'that it succeeded, and retry. Nothing was drafted or sent.'
      );
    }
    upload.state = 'claimed';
    return upload as Upload & { content: Buffer };
  }

  /** The message was not written: the file goes back to waiting. @internal */
  unclaim(upload: Upload): void {
    if (upload.state !== 'claimed') return;
    upload.state = 'ready';
    this.dropIfExpired(upload);
  }

  /** @internal */
  drop(upload: Upload): void {
    if (upload.timer) clearTimeout(upload.timer);
    this.unreserve(upload);
    this.byId.delete(upload.id);
    this.byToken.delete(upload.token);
  }

  private expireIn(upload: Upload, ms: number): void {
    if (upload.timer) clearTimeout(upload.timer);
    upload.expiresAt = Date.now() + ms;
    upload.timer = setTimeout(() => {
      upload.timer = undefined;
      // One in use is let go of by whatever is using it, when it finishes.
      if (upload.state === 'waiting' || upload.state === 'ready') this.drop(upload);
    }, ms);
    upload.timer.unref();
  }

  /** For an upload coming back from use: its timer may have fired meanwhile. */
  private dropIfExpired(upload: Upload): void {
    if (!upload.timer) this.drop(upload);
  }
}

const refusal = (status: number, error: string): UploadOutcome => ({ status, body: { error } });

/** What one slug's tools and one slug's upload route see. */
export class ScopedUploads {
  constructor(
    private readonly uploads: AttachmentUploads,
    private readonly scope: string,
    private readonly publicSlug: string
  ) {}

  create(filename: string, mimeType?: string): UploadLink {
    return this.uploads.create(this.scope, this.publicSlug, filename, mimeType);
  }

  receive(token: string, request: UploadRequest): Promise<UploadOutcome> {
    return this.uploads.receive(this.scope, token, request);
  }

  claims(): UploadClaims {
    return new UploadClaims(this.uploads, this.scope);
  }
}

/**
 * The uploads one tool call is attaching. `commit()` once Gmail has the
 * message, which frees them; `release()` in a `finally`, which hands back
 * whatever was not committed so a failed or declined call can be retried
 * without uploading again.
 */
export class UploadClaims {
  private taken: Upload[] = [];

  constructor(
    private readonly uploads: AttachmentUploads,
    private readonly scope: string
  ) {}

  take(id: string): ClaimedUpload {
    const upload = this.uploads.claim(this.scope, id);
    this.taken.push(upload);
    return { filename: upload.filename, mimeType: upload.mimeType, content: upload.content };
  }

  commit(): void {
    for (const upload of this.taken) this.uploads.drop(upload);
    this.taken = [];
  }

  release(): void {
    for (const upload of this.taken) this.uploads.unclaim(upload);
    this.taken = [];
  }
}
