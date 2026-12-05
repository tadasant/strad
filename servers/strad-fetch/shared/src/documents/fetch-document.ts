/**
 * Fetch a document's BYTES — the binary-safe counterpart of the scrape
 * strategies, which hand everything on as a string.
 *
 * Two routes, tried in order, and a route counts only if what it returned IS a
 * document (a PDF, PNG or JPEG by its magic bytes). A firewall's block page
 * served as `200 text/html` is a failure of that route, not a result.
 *
 *   native      undici through the SSRF-guarded dispatcher, exactly as
 *               `scrape`'s native strategy dials (../scraping-client/url-guard.ts).
 *   brightdata  BrightData's Web Unlocker (`format: "raw"`), when the deployment
 *               holds `BRIGHTDATA_API_KEY` — the same key and zone `scrape`
 *               uses. It is here for the sites that refuse a datacenter IP:
 *               inHere's document API answers strad prod's egress with HTTP
 *               403. The body is read as BYTES; `scrape`'s BrightData client
 *               reads it with `response.text()`, which is why a PDF could never
 *               come back through it intact.
 */
import { fetch } from 'undici';

import {
  assertFetchableUrl,
  blockedUrlCause,
  guardedDispatcher,
} from '../scraping-client/url-guard.js';

export type DocumentKind = 'pdf' | 'png' | 'jpeg';

export interface FetchedDocument {
  bytes: Uint8Array;
  kind: DocumentKind;
  /** From `Content-Disposition`, when the server named the file. */
  filename: string | null;
  /** The route that returned it. */
  source: 'native' | 'brightdata';
}

/** One route: GET this URL, resolve to the response. Injected in tests. */
export type Route = (url: string, signal: AbortSignal) => Promise<Response>;

export interface DocumentRoutes {
  native: Route;
  brightData?: Route;
}

export class DocumentFetchError extends Error {
  constructor(
    message: string,
    readonly errors: Record<string, string>
  ) {
    super(message);
    this.name = 'DocumentFetchError';
  }
}

const NATIVE_HEADERS = {
  // The same honest identity as `scrape`'s native strategy.
  'User-Agent': 'Mozilla/5.0 (compatible; strad-fetch/1.0; +https://strad.tadasant.com)',
  Accept: 'application/pdf,image/png,image/jpeg,*/*;q=0.5',
};

/** The default routes: guarded native, and BrightData when a key is held. */
export function defaultRoutes(brightDataToken: string | undefined): DocumentRoutes {
  const native: Route = async (url, signal) => {
    const target = assertFetchableUrl(url);
    const res = await fetch(target, {
      headers: NATIVE_HEADERS,
      signal,
      dispatcher: guardedDispatcher(),
    });
    return res as unknown as Response;
  };
  if (!brightDataToken) return { native };
  const brightData: Route = (url, signal) =>
    globalThis.fetch('https://api.brightdata.com/request', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${brightDataToken}`,
      },
      body: JSON.stringify({ zone: 'mcp_server_unlocker', url, format: 'raw' }),
      signal,
    });
  return { native, brightData };
}

export function sniffKind(bytes: Uint8Array): DocumentKind | null {
  // `%PDF-` at the start, after at most a BOM and whitespace. Not anywhere in
  // the first kilobyte: a viewer or block page that MENTIONS a PDF would pass
  // that, be accepted, fail to parse, and keep the next route from being tried.
  const head = Buffer.from(bytes.subarray(0, 64)).toString('latin1');
  if (/^(?:\xEF\xBB\xBF)?\s*%PDF-/.test(head)) return 'pdf';
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'jpeg';
  return null;
}

/** RFC 6266: prefer `filename*` (UTF-8, percent-encoded), then `filename`. */
export function filenameFromDisposition(cd: string | null): string | null {
  if (!cd) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)?''([^;]+)/.exec(cd);
  if (star) {
    try {
      return decodeURIComponent(star[1]!.trim().replace(/^"|"$/g, ''));
    } catch {
      // fall through to the plain form
    }
  }
  const plain = /filename\s*=\s*"([^"]*)"|filename\s*=\s*([^;]+)/i.exec(cd);
  const name = plain?.[1] ?? plain?.[2]?.trim();
  return name ? name : null;
}

export interface FetchDocumentOptions {
  maxBytes: number;
  timeoutMs: number;
  routes: DocumentRoutes;
  /** The call's cancellation. Stops the route in flight and every route after it. */
  signal?: AbortSignal;
}

export async function fetchDocument(
  url: string,
  options: FetchDocumentOptions
): Promise<FetchedDocument> {
  const errors: Record<string, string> = {};
  const routes: Array<[FetchedDocument['source'], Route | undefined]> = [
    ['native', options.routes.native],
    ['brightdata', options.routes.brightData],
  ];
  for (const [source, route] of routes) {
    if (!route) {
      errors[source] = 'not configured (no BRIGHTDATA_API_KEY)';
      continue;
    }
    if (options.signal?.aborted) throw new DocumentFetchError('The call was cancelled.', errors);
    try {
      const timeout = AbortSignal.timeout(options.timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const res = await route(url, signal);
      if (!res.ok) {
        // BrightData's own refusal says why ("Token expired"), so its first 160
        // characters are repeated. When the unlocker passes the TARGET's error
        // status through, that text is the site's; it is cut short and
        // whitespace-collapsed, and the native route's body is never read.
        const detail = source === 'brightdata' ? await snippet(res) : '';
        if (source !== 'brightdata') await res.body?.cancel();
        errors[source] = `HTTP ${res.status}${detail ? ` - ${detail}` : ''}`;
        continue;
      }
      const declared = Number(res.headers.get('content-length') ?? NaN);
      if (Number.isFinite(declared) && declared > options.maxBytes) {
        await res.body?.cancel();
        errors[source] = tooLarge(options.maxBytes);
        continue;
      }
      const bytes = await readCapped(res, options.maxBytes);
      if (bytes === null) {
        errors[source] = tooLarge(options.maxBytes);
        continue;
      }
      const kind = sniffKind(bytes);
      if (!kind) {
        const type = (res.headers.get('content-type') ?? 'no content type').split(';')[0];
        errors[source] =
          `answered 200 with ${bytes.length} bytes of ${type}, which is not a PDF, PNG or JPEG` +
          ' (a viewer page or a block page, not the file)';
        continue;
      }
      return {
        bytes,
        kind,
        filename: filenameFromDisposition(res.headers.get('content-disposition')),
        source,
      };
    } catch (err) {
      if (options.signal?.aborted) throw new DocumentFetchError('The call was cancelled.', errors);
      const blocked = blockedUrlCause(err);
      if (blocked) {
        // The guard refused the URL itself; no other route may fetch it either.
        throw new DocumentFetchError(blocked.message, { [source]: blocked.message });
      }
      errors[source] =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
          ? `no answer within ${Math.round(options.timeoutMs / 1000)}s`
          : describe(err);
    }
  }
  throw new DocumentFetchError(
    `Could not fetch a document from ${url}. ` +
      Object.entries(errors)
        .map(([s, e]) => `${s}: ${e}`)
        .join('; '),
    errors
  );
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

async function snippet(res: Response): Promise<string> {
  try {
    return (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 160);
  } catch {
    return '';
  }
}

function tooLarge(maxBytes: number): string {
  return `the file is larger than ${Math.round(maxBytes / (1024 * 1024))} MB, which this tool does not read`;
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    return cause instanceof Error ? `${err.message} (${cause.message})` : err.message;
  }
  return String(err);
}
