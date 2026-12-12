/**
 * Fetch the bytes `slack_upload_file` was pointed at by `source_url`.
 *
 * The URL is the caller's choice, and this process runs inside strad, next to
 * core and the other mounts, so every request is a request to an address an
 * outsider picked. The rules are the webhook transport's (it is where
 * `guardedLookup` and `isGloballyRoutable` come from):
 *
 *   - `https://` only, and no credentials in the URL;
 *   - the hostname resolved at request time and refused if ANY address it
 *     resolves to is not globally routable, and the socket connected to the
 *     address that was checked (no rebinding between check and connect);
 *   - an IP-literal host checked directly, since a literal skips the lookup;
 *   - at most {@link MAX_REDIRECTS} redirects, each one re-checked as if it
 *     were the first URL — a public host must not bounce us onto a private one;
 *   - a byte cap read as the body arrives, so an endless body costs at most
 *     {@link MAX_FILE_BYTES} of memory, and a timeout over the whole fetch.
 */
import { request as httpsRequest } from 'node:https';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { guardedLookup, isGloballyRoutable } from './events/webhook/transport.js';

/** Slack accepts far larger files; this bounds what one call holds in memory. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
export const FETCH_TIMEOUT_MS = 30_000;

export interface FetchedSource {
  bytes: Buffer;
  /** The `content-type` the server sent, if any. */
  contentType?: string;
  /** The last path segment of the final URL, if it looks like a filename. */
  filename?: string;
}

export type SourceFetcher = (url: string) => Promise<FetchedSource>;

export class SourceFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceFetchError';
  }
}

export interface FetchSourceOptions {
  maxBytes?: number;
  timeoutMs?: number;
  /** Tests only: allow `http:` and private addresses. Never set in production. */
  insecureForTests?: boolean;
}

function checkUrl(raw: string, insecure: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SourceFetchError('source_url is not a URL');
  }
  if (url.protocol !== 'https:' && !(insecure && url.protocol === 'http:')) {
    throw new SourceFetchError('source_url must be https');
  }
  if (url.username || url.password) {
    throw new SourceFetchError('source_url must not carry credentials');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !insecure && !isGloballyRoutable(host)) {
    throw new SourceFetchError('source_url points at an address that is not globally routable');
  }
  return url;
}

function filenameOf(url: URL): string | undefined {
  const last = url.pathname.split('/').filter(Boolean).pop();
  if (!last) return undefined;
  let name: string;
  try {
    name = decodeURIComponent(last);
  } catch {
    return undefined;
  }
  if (CONTROL.test(name)) return undefined;
  return /^[^/\\]{1,200}\.[A-Za-z0-9]{1,10}$/.test(name) ? name : undefined;
}

const TLS_CODES = /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_OSSL)/;

/**
 * A category, never Node's own text, like the webhook transport: the far end
 * is a host the caller chose, and its failure detail is not ours to relay.
 */
function categorize(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  if (typeof code !== 'string') return 'connection failed';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'host not found';
  if (code === 'ECONNREFUSED') return 'connection refused';
  if (code === 'ETIMEDOUT') return 'timed out';
  if (TLS_CODES.test(code)) return 'TLS error';
  return 'connection failed';
}

/** Control characters never reach a Slack filename or a tool result. */
const CONTROL = /[\x00-\x1f\x7f]/;

function getOnce(url: URL, insecure: boolean, signal: AbortSignal): Promise<IncomingMessage> {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(
      url,
      {
        method: 'GET',
        lookup: guardedLookup(insecure),
        // A fresh connection per request: a pooled socket would skip the
        // lookup, and with it the address check.
        agent: false,
        signal,
      },
      resolve
    );
    req.on('error', (err) => {
      const code = (err as { code?: unknown }).code;
      if (code === 'ESTRADBLOCKED') {
        reject(
          new SourceFetchError('source_url resolves to an address that is not globally routable')
        );
      } else if (signal.aborted) {
        reject(new SourceFetchError('timed out fetching source_url'));
      } else {
        reject(new SourceFetchError(`could not fetch source_url: ${categorize(err)}`));
      }
    });
    req.end();
  });
}

async function readCapped(
  res: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal
): Promise<Buffer> {
  const declared = Number(res.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    res.destroy();
    throw new SourceFetchError(`source_url is ${declared} bytes; the limit is ${maxBytes}`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of res) {
      size += (chunk as Buffer).length;
      if (size > maxBytes) {
        res.destroy();
        throw new SourceFetchError(`source_url is larger than the ${maxBytes}-byte limit`);
      }
      chunks.push(chunk as Buffer);
    }
  } catch (err) {
    if (err instanceof SourceFetchError) throw err;
    if (signal.aborted) throw new SourceFetchError('timed out fetching source_url');
    throw new SourceFetchError('the connection failed while reading source_url');
  }
  return Buffer.concat(chunks);
}

/** The production fetcher. */
export async function fetchSource(
  raw: string,
  opts: FetchSourceOptions = {}
): Promise<FetchedSource> {
  const insecure = opts.insecureForTests === true;
  const maxBytes = opts.maxBytes ?? MAX_FILE_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? FETCH_TIMEOUT_MS);
  timer.unref?.();
  try {
    let url = checkUrl(raw, insecure);
    for (let hop = 0; ; hop++) {
      const res = await getOnce(url, insecure, controller.signal);
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        // Destroy, not drain: nothing reads this body, and draining an endless
        // one would outlive the timeout, which the `finally` below clears.
        res.destroy();
        if (hop >= MAX_REDIRECTS) {
          throw new SourceFetchError(`source_url redirected more than ${MAX_REDIRECTS} times`);
        }
        url = checkUrl(new URL(res.headers.location, url).toString(), insecure);
        continue;
      }
      if (status < 200 || status >= 300) {
        // Destroy, not drain: nothing reads this body, and draining an endless
        // one would outlive the timeout, which the `finally` below clears.
        res.destroy();
        throw new SourceFetchError(
          `source_url answered HTTP ${status}` +
            (status === 403 ? ' — a signed URL that has expired or been altered answers this' : '')
        );
      }
      const bytes = await readCapped(res, maxBytes, controller.signal);
      const contentType = res.headers['content-type']?.split(';')[0]?.trim() || undefined;
      return { bytes, contentType, filename: filenameOf(url) };
    }
  } finally {
    clearTimeout(timer);
  }
}
