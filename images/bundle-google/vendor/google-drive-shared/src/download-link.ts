/**
 * The one-time download link `create_download_url` hands out, and what answers
 * when it is presented.
 *
 * WHY STRAD MINTS IT. Drive issues a key-in-the-URL session for an UPLOAD and
 * has nothing like it for a download: `files.get?alt=media` and `files.export`
 * take the account's bearer token, and `webContentLink` takes a signed-in
 * browser. So this server mints its own link, the way the Slack, WhatsApp and
 * LiveOak servers do: the URL is served through core's `/mcp-download/:slug/:token`
 * to this mount's `/download/:token`, the mount fetches the file with its own
 * credential, and the bytes stream through. Google's token never leaves here.
 *
 * SEALED, NOT MERELY SIGNED. The token rides in a URL path, which reaches the
 * edge access log, and the id of a link-shared Drive file is itself enough to
 * open it. The payload is AES-256-GCM sealed, so the token says nothing. The
 * file's name is not in it either; it travels in `Content-Disposition`.
 *
 * THE KEY IS DERIVED, NOT SEEDED: an HMAC of the component's own
 * `STRAD_INTERNAL_TOKEN` over the gateway slug and a fingerprint of the
 * account's refresh token. A bundle runs one mount per slug in one process, and
 * this is what keeps them apart: a link presented to another slug's mount, or
 * after the account was reconnected, does not open.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { DriveApiError } from './drive-client/api-errors.js';
import { DriveFileTooLargeError, DriveTimeoutError } from './drive-client/files.js';
import type { DownloadStream } from './drive-client/files.js';
import type { IGoogleDriveClient } from './server.js';
import { logError } from './logging.js';
import { downloadPlan, NotDownloadableError, type DownloadPlan, type ExportFormat } from './utils/download.js';

export const DOWNLOAD_TTL_SECONDS = 15 * 60;

/** Bounds on one transfer. Nothing is buffered, so these bound time and traffic, not memory. */
export const DOWNLOAD_LIMITS = {
  /** The largest stored file a link is made for. Google caps an export at 10MB itself. */
  maxBytes: 5 * 1024 * 1024 * 1024,
  /**
   * How long Drive may take to start sending, token refresh and metadata included.
   * Shorter than core's 120s default idle limit, so it is this server that gives up
   * first, and it can hand the link back.
   */
  openTimeoutMs: 60_000,
  /** How long the whole transfer may take. */
  totalTimeoutMs: 60 * 60_000,
} as const;

/** What the host that fronts this server tells it. Absent when nothing does. */
export interface DownloadLinkConfig {
  /** The GATEWAY slug this mount is served as. */
  publicSlug: string;
  /** Origin of the public gateway. */
  publicBaseUrl: string;
  internalToken: string;
}

/** What the host serves for `GET /<mount>/download/:token`. */
export type DownloadOutcome =
  | { ok: true; filename: string; contentType: string; contentLength?: number; body: ReadableStream<Uint8Array> }
  | { ok: false; status: number; error: string };

interface Payload {
  /** Drive file id. */
  f: string;
  /** Export format, for a Google-native file. */
  e?: ExportFormat;
  exp: number;
  n: string;
}

const KEY_DOMAIN = 'strad-google-drive-download-v1';
/** A new payload shape gets a new one, which voids every outstanding link. */
const AAD = Buffer.from('google-drive-download-v1');
const IV_BYTES = 12;
const TAG_BYTES = 16;

function deriveKey(config: DownloadLinkConfig, refreshToken: string): Buffer {
  const account = createHash('sha256').update(refreshToken).digest('base64url');
  return createHmac('sha256', config.internalToken).update(`${KEY_DOMAIN}:${config.publicSlug}:${account}`).digest();
}

function seal(key: Buffer, payload: Payload): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** Undefined for anything this key did not seal. */
function open(key: Buffer, token: string): Payload | undefined {
  try {
    const raw = Buffer.from(token, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(AAD);
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const body = Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
    return JSON.parse(body.toString('utf8')) as Payload;
  } catch {
    return undefined;
  }
}

/**
 * Spent nonces, in memory, until each one's link would have expired anyway. A
 * restart forgets them, and a bundle run at more than one instance keeps one
 * ledger per instance, so the hard outer bound on a link is its 15 minutes.
 */
class NonceLedger {
  private readonly spent = new Map<string, number>();

  constructor(private readonly max = 10_000) {}

  /** `full` refuses rather than evicting a live entry, which would make that link usable twice. */
  claim(nonce: string, expiresAtMs: number, now: number): 'ok' | 'spent' | 'full' {
    for (const [n, exp] of this.spent) if (exp <= now) this.spent.delete(n);
    if (this.spent.has(nonce)) return 'spent';
    if (this.spent.size >= this.max) return 'full';
    this.spent.set(nonce, expiresAtMs);
    return 'ok';
  }

  /** Hand a claim back: the work it was taken for produced no bytes. */
  release(nonce: string): void {
    this.spent.delete(nonce);
  }
}

const AGAIN = 'Call create_download_url again for a fresh one.';

/**
 * One mount's links: mints them, and honours each one once.
 *
 * ONE PER MOUNT, for the life of the process. Single use is a property of the
 * mount, so an instance built per request would remember nothing.
 */
export class DownloadLinks {
  private readonly key: Buffer;
  private readonly ledger = new NonceLedger();
  private readonly baseUrl: string;

  constructor(
    config: DownloadLinkConfig,
    refreshToken: string,
    private readonly now: () => number = Date.now,
    private readonly openTimeoutMs: number = DOWNLOAD_LIMITS.openTimeoutMs
  ) {
    this.key = deriveKey(config, refreshToken);
    this.baseUrl = `${config.publicBaseUrl.replace(/\/+$/, '')}/mcp-download/${encodeURIComponent(config.publicSlug)}`;
  }

  mint(fileId: string, format?: ExportFormat): { url: string; expiresAt: string } {
    const exp = this.now() + DOWNLOAD_TTL_SECONDS * 1000;
    const token = seal(this.key, { f: fileId, ...(format ? { e: format } : {}), exp, n: randomBytes(12).toString('base64url') });
    return { url: `${this.baseUrl}/${token}`, expiresAt: new Date(exp).toISOString() };
  }

  /**
   * Honour one link: open it, spend it, and hand back Drive's open response.
   *
   * The link is spent BEFORE Drive is asked, so two simultaneous requests
   * resolve to one winner. It is handed back when Drive produced no bytes; once
   * the body has begun it stays spent, whatever becomes of the transfer.
   *
   * The file is described again rather than trusted from mint time, so one that
   * has been deleted, restricted or replaced by something too large since is
   * refused here.
   */
  async serve(token: string, client: () => IGoogleDriveClient): Promise<DownloadOutcome> {
    const payload = open(this.key, token);
    if (!payload) return { ok: false, status: 403, error: `This download link is not valid. ${AGAIN}` };
    const now = this.now();
    if (payload.exp <= now) return { ok: false, status: 410, error: `This download link has expired. ${AGAIN}` };
    const claim = this.ledger.claim(payload.n, payload.exp, now);
    if (claim === 'spent') return { ok: false, status: 410, error: `This download link has already been used. ${AGAIN}` };
    if (claim === 'full') return { ok: false, status: 503, error: 'Too many downloads in the last few minutes. Try this link again shortly.' };

    try {
      const { plan, stream } = await this.openInTime(client(), payload);
      return {
        ok: true,
        filename: plan.filename,
        contentType: plan.contentType,
        contentLength: stream.contentLength,
        body: stream.body,
      };
    } catch (error) {
      this.ledger.release(payload.n);
      logError('download-link', error);
      return refusal(error);
    }
  }

  /** Describe and open the file under ONE deadline, dropping a body that arrives after it. */
  private async openInTime(drive: IGoogleDriveClient, payload: Payload): Promise<{ plan: DownloadPlan; stream: DownloadStream }> {
    const opening = (async () => {
      const plan = downloadPlan(await drive.getFile(payload.f), payload.e, DOWNLOAD_LIMITS.maxBytes);
      return { plan, stream: await drive.openDownload(payload.f, plan.exportMimeType, DOWNLOAD_LIMITS) };
    })();
    let timer: NodeJS.Timeout | undefined;
    let late = false;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        late = true;
        reject(new DriveTimeoutError(`Drive did not start sending within ${this.openTimeoutMs / 1000}s.`));
      }, this.openTimeoutMs);
    });
    opening.then(
      ({ stream }) => (late ? stream.body.cancel() : undefined),
      () => {}
    );
    try {
      return await Promise.race([opening, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** A status the caller's `curl -f` reports, and a sentence with no file id or account detail in it. */
function refusal(error: unknown): DownloadOutcome {
  const no = (status: number, text: string): DownloadOutcome => ({ ok: false, status, error: text });
  if (error instanceof DriveFileTooLargeError) return no(413, 'The file is larger than a download link serves.');
  if (error instanceof DriveTimeoutError) return no(504, 'Drive did not start sending the file in time. Try this link again.');
  if (error instanceof DriveApiError) {
    if (error.reason === 'exportSizeLimitExceeded') return no(413, 'Google exports a Docs, Sheets or Slides file of at most 10MB, and this one is larger.');
    if (error.category === 'not_found') return no(404, 'The file is no longer in Drive for this account.');
    if (error.category === 'forbidden') return no(403, 'Drive will not let this account download the file.');
    if (error.category === 'rate_limit') return no(503, 'Drive is throttling this account. Try this link again in a minute.');
    return no(502, 'Drive failed to send the file. Try this link again.');
  }
  if (error instanceof NotDownloadableError) return no(409, 'The file can no longer be downloaded.');
  return no(502, 'The file could not be fetched from Drive.');
}
