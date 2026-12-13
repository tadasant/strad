/**
 * Claim attachments a REMOTE caller can actually supply.
 *
 * Fetch's upload field takes a file on THIS process's disk, and the tool's
 * original `*_path` parameters asked the caller for exactly that. Behind strad
 * the caller is never on this disk: an agent that downloaded an invoice has it
 * on its own machine, and `prepare_claim_to_submit` answered
 * `ENOENT: no such file or directory, stat '<the agent's path>'`.
 *
 * So an attachment arrives one of three ways, and this module turns each into
 * a file in a private temp directory that the upload code can use unchanged:
 *
 *  - `base64` + `name` — the bytes inline. Bounded by core's request-body limit
 *    (`express.json({ limit: "4mb" })` in strad's `src/http/app.ts`), so a
 *    decoded file is capped at `MAX_INLINE_BYTES`, comfortably inside it once
 *    base64 and the JSON envelope are paid for.
 *  - `url` — an https URL this server downloads, capped at `MAX_URL_BYTES`.
 *    That fetch runs from the bundle container that hosts every other mount,
 *    so it is guarded: https only, every hop; no address in a private,
 *    loopback, link-local (cloud metadata), CGNAT, multicast or reserved
 *    block — checked on the literal host AND on every DNS answer, at connect
 *    time, so a name that resolves inward is refused rather than raced; at
 *    most `MAX_REDIRECTS` redirects, each re-checked. No host allowlist: the
 *    address rules are what stop a request reaching inward, and a signed
 *    artifact-store link, a vet portal's download link and a public bucket are
 *    all legitimate sources.
 *  - `path` — a file already on this disk. Kept for the standalone image and
 *    local runs, where it is true.
 *
 * The address tables are DERIVED FROM strad's image-tools guard
 * (servers/image-tools/shared/src/url-guard.ts), which derives them from
 * strad-fetch's and carries the full reasoning. No message here echoes a URL's
 * query string: the inputs are often signed links, and the signature is the
 * credential.
 */

import { isIP, type LookupFunction } from 'node:net';
import dns from 'node:dns';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';

/** Inline bytes, decoded. Core refuses a body over 4 MB; base64 costs 4/3. */
export const MAX_INLINE_BYTES = 2.5 * 1024 * 1024;
/** A downloaded attachment. Well above any vet invoice or record set. */
export const MAX_URL_BYTES = 15 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
export const URL_TIMEOUT_MS = 30_000;

/** One attachment as the tool receives it. Exactly one source may be set. */
export interface AttachmentInput {
  path?: string;
  base64?: string;
  name?: string;
  url?: string;
}

/** A refused attachment. The message is safe to show the caller. */
export class AttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentError';
  }
}

// ---------------------------------------------------------------------------
// Address rules
// ---------------------------------------------------------------------------

const IPV4_BLOCKS: Array<[string, string]> = [
  ['0.0.0.0/8', 'in the "this network" block'],
  ['10.0.0.0/8', 'a private address'],
  ['100.64.0.0/10', 'a carrier-grade NAT address'],
  ['127.0.0.0/8', 'a loopback address'],
  ['169.254.0.0/16', 'a link-local address (the cloud metadata range)'],
  ['172.16.0.0/12', 'a private address'],
  ['192.0.0.0/24', 'an IETF protocol-assignment address'],
  ['192.168.0.0/16', 'a private address'],
  ['198.18.0.0/15', 'a benchmarking address'],
  ['224.0.0.0/4', 'a multicast address'],
  ['240.0.0.0/4', 'a reserved address'],
];

const IPV6_BLOCKS: Array<[string, string]> = [
  ['::/128', 'the unspecified address'],
  ['::1/128', 'the loopback address'],
  ['64:ff9b:1::/48', 'a local-use NAT64 address'],
  ['100::/64', 'a discard-only address'],
  ['2001:db8::/32', 'a documentation address'],
  ['2001::/32', 'a Teredo tunnel address'],
  ['fc00::/7', 'a unique-local address'],
  ['fec0::/10', 'a deprecated site-local address'],
  ['fe80::/10', 'a link-local address'],
  ['ff00::/8', 'a multicast address'],
];

/** IPv6 forms that carry an IPv4 address: checked by the IPv4 rules. */
const IPV6_EMBEDDED_IPV4: Array<[string, number, string]> = [
  ['::ffff:0:0/96', 12, 'IPv4-mapped'],
  ['::ffff:0:0:0/96', 12, 'IPv4-translated'],
  ['::/96', 12, 'IPv4-compatible'],
  ['64:ff9b::/96', 12, 'NAT64'],
  ['2002::/16', 2, '6to4'],
];

function parseIpv4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function parseIpv6(text: string): number[] | null {
  const zone = text.indexOf('%');
  const address = zone === -1 ? text : text.slice(0, zone);
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const expand = (chunk: string): number[] | null => {
    if (chunk === '') return [];
    const groups = chunk.split(':');
    const bytes: number[] = [];
    for (let index = 0; index < groups.length; index++) {
      const group = groups[index];
      if (index === groups.length - 1 && group.includes('.')) {
        const embedded = parseIpv4(group);
        if (!embedded) return null;
        bytes.push(...embedded);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      const value = parseInt(group, 16);
      bytes.push(value >> 8, value & 0xff);
    }
    return bytes;
  };
  const head = expand(halves[0]);
  if (!head) return null;
  if (halves.length === 1) return head.length === 16 ? head : null;
  const tail = expand(halves[1]);
  if (!tail) return null;
  const gap = 16 - head.length - tail.length;
  if (gap < 0) return null;
  return [...head, ...new Array<number>(gap).fill(0), ...tail];
}

function parseCidr(cidr: string): { prefix: number[]; bits: number } {
  const [address, length] = cidr.split('/');
  const prefix = address.includes(':') ? parseIpv6(address) : parseIpv4(address);
  if (!prefix) throw new Error(`unparseable CIDR constant: ${cidr}`);
  return { prefix, bits: Number(length) };
}

function inBlock(address: number[], prefix: number[], bits: number): boolean {
  const whole = bits >> 3;
  for (let index = 0; index < whole; index++) {
    if (address[index] !== prefix[index]) return false;
  }
  const remainder = bits & 7;
  if (remainder === 0) return true;
  const mask = (0xff << (8 - remainder)) & 0xff;
  return (address[whole] & mask) === (prefix[whole] & mask);
}

const IPV4_RULES = IPV4_BLOCKS.map(([cidr, why]) => ({ ...parseCidr(cidr), why }));
const IPV6_RULES = IPV6_BLOCKS.map(([cidr, why]) => ({ ...parseCidr(cidr), why }));
const IPV6_EMBEDDED_RULES = IPV6_EMBEDDED_IPV4.map(([cidr, offset, form]) => ({
  ...parseCidr(cidr),
  offset,
  form,
}));

function blockedIpv4Reason(octets: number[]): string | null {
  return IPV4_RULES.find((r) => inBlock(octets, r.prefix, r.bits))?.why ?? null;
}

function blockedIpv6Reason(bytes: number[]): string | null {
  const direct = IPV6_RULES.find((r) => inBlock(bytes, r.prefix, r.bits));
  if (direct) return direct.why;
  let carriesIpv4 = false;
  for (const rule of IPV6_EMBEDDED_RULES) {
    if (!inBlock(bytes, rule.prefix, rule.bits)) continue;
    carriesIpv4 = true;
    const embedded = bytes.slice(rule.offset, rule.offset + 4);
    const reason = blockedIpv4Reason(embedded);
    if (reason) return `${rule.form} for ${embedded.join('.')}, which is ${reason}`;
  }
  if (bytes[0] === 0 && !carriesIpv4) return 'in the reserved ::/8 block';
  return null;
}

/** Why this address may not be reached, or null. Fails closed. */
export function blockedAddressReason(address: string): string | null {
  const family = isIP(address);
  if (family === 4) {
    const octets = parseIpv4(address);
    return octets ? blockedIpv4Reason(octets) : 'an address that could not be read';
  }
  if (family === 6) {
    const bytes = parseIpv6(address);
    return bytes ? blockedIpv6Reason(bytes) : 'an address that could not be read';
  }
  return 'not an IP address';
}

/** Scheme, credentials and literal-address rules, before anything is dispatched. */
export function assertFetchableUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AttachmentError('attachment url is not a valid URL');
  }
  if (url.protocol !== 'https:') {
    throw new AttachmentError(`attachment url must be https, not ${url.protocol.replace(':', '')}`);
  }
  if (url.username || url.password) {
    throw new AttachmentError('attachment url must not carry a username or password');
  }
  let host = url.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === 'localhost' || host.endsWith('.localhost') || (!host.includes('.') && !isIP(host))) {
    throw new AttachmentError(`attachment url host ${host} is not a public name`);
  }
  for (const suffix of ['.internal', '.local', '.localdomain', '.home.arpa', '.alt']) {
    if (host.endsWith(suffix)) {
      throw new AttachmentError(`attachment url host ${host} is a private name`);
    }
  }
  if (isIP(host)) {
    const reason = blockedAddressReason(host);
    if (reason) throw new AttachmentError(`attachment url host ${host} is ${reason}`);
  }
  return url;
}

/**
 * A DNS lookup that refuses any private answer. Handed to the https agent, so it
 * runs for the CONNECTION: the address checked is the address dialled.
 */
export function createGuardedLookup(
  resolve: typeof dns.lookup = dns.lookup
): LookupFunction {
  return ((hostname: string, options: dns.LookupOptions, callback: Function) => {
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error);
      const list = addresses as unknown as dns.LookupAddress[];
      if (list.length === 0) return callback(new AttachmentError(`${hostname} did not resolve`));
      for (const entry of list) {
        const reason = blockedAddressReason(entry.address);
        if (reason) {
          return callback(
            new AttachmentError(`attachment url host ${hostname} resolves to ${reason}`)
          );
        }
      }
      if (options.all) return callback(null, list);
      callback(null, list[0].address, list[0].family);
    });
  }) as unknown as LookupFunction;
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

/** The response shape the download needs. Injected in tests. */
export interface AttachmentResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Buffer>;
  destroy(): void;
}

export type AttachmentGet = (url: URL) => Promise<AttachmentResponse>;

const guardedAgent = new https.Agent({ lookup: createGuardedLookup(), keepAlive: false });

/** One guarded GET, with no redirect following of its own. */
export const httpsGet: AttachmentGet = (url) =>
  new Promise((resolve, reject) => {
    const request = https.get(
      url,
      { agent: guardedAgent, timeout: URL_TIMEOUT_MS, headers: { accept: '*/*' } },
      (response: IncomingMessage) =>
        resolve({
          statusCode: response.statusCode ?? 0,
          headers: response.headers,
          body: response,
          destroy: () => response.destroy(),
        })
    );
    request.on('timeout', () =>
      request.destroy(new AttachmentError('attachment url did not answer in time'))
    );
    request.on('error', reject);
  });

/** Where a URL points, without its query string. */
function describe(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/** Download an attachment URL: guarded, redirect-checked and size-bounded. */
export async function downloadAttachment(
  raw: string,
  get: AttachmentGet = httpsGet
): Promise<{ bytes: Buffer; name?: string }> {
  let url = assertFetchableUrl(raw);
  for (let hop = 0; ; hop++) {
    let response: AttachmentResponse;
    try {
      response = await get(url);
    } catch (error) {
      if (error instanceof AttachmentError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new AttachmentError(`could not fetch ${describe(url)}: ${message}`);
    }
    const { statusCode, headers } = response;
    if (statusCode >= 300 && statusCode < 400 && headers.location) {
      response.destroy();
      if (hop >= MAX_REDIRECTS) {
        throw new AttachmentError(`attachment url redirected more than ${MAX_REDIRECTS} times`);
      }
      url = assertFetchableUrl(new URL(String(headers.location), url).toString());
      continue;
    }
    if (statusCode !== 200) {
      response.destroy();
      throw new AttachmentError(`${describe(url)} answered HTTP ${statusCode}`);
    }
    const declared = Number(headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_URL_BYTES) {
      response.destroy();
      throw new AttachmentError(
        `attachment is ${declared} bytes; the limit is ${MAX_URL_BYTES} bytes`
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > MAX_URL_BYTES) {
        response.destroy();
        throw new AttachmentError(`attachment is over the ${MAX_URL_BYTES}-byte limit`);
      }
      chunks.push(chunk);
    }
    if (total === 0) throw new AttachmentError(`${describe(url)} returned an empty body`);
    return {
      bytes: Buffer.concat(chunks),
      name: nameFromDisposition(headers['content-disposition']) ?? nameFromPath(url),
    };
  }
}

function nameFromDisposition(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return undefined;
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(value);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      // fall through to the plain form
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(value);
  return plain ? plain[1].trim() : undefined;
}

function nameFromPath(url: URL): string | undefined {
  const last = basename(decodeURIComponent(url.pathname));
  return last && last !== '/' ? last : undefined;
}

// ---------------------------------------------------------------------------
// Inline bytes
// ---------------------------------------------------------------------------

/** Decode inline base64 (standard or url-safe; a `data:` prefix is tolerated). */
export function decodeInline(base64: string): Buffer {
  const body = base64.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
  if (body.length === 0) throw new AttachmentError('attachment base64 is empty');
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(body)) {
    throw new AttachmentError('attachment base64 is not valid base64');
  }
  // A cheap upper bound before decoding anything.
  if (Math.floor((body.length * 3) / 4) > MAX_INLINE_BYTES + 2) {
    throw new AttachmentError(
      `inline attachment is over the ${MAX_INLINE_BYTES}-byte limit; pass an https url instead`
    );
  }
  const bytes = Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (bytes.length === 0) throw new AttachmentError('attachment base64 decoded to nothing');
  if (bytes.length > MAX_INLINE_BYTES) {
    throw new AttachmentError(
      `inline attachment is over the ${MAX_INLINE_BYTES}-byte limit; pass an https url instead`
    );
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------

/** The extension the bytes say they are, when they say. */
function sniffExtension(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return '.pdf';
  if (bytes[0] === 0x89 && bytes.subarray(1, 4).toString('latin1') === 'PNG') return '.png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg';
  return undefined;
}

/**
 * A safe file name: no directories, no control characters, and an extension
 * Fetch's upload field can read — the caller's, else the one the bytes carry.
 */
export function safeFileName(requested: string | undefined, bytes: Buffer, fallback: string): string {
  let name = basename((requested ?? '').replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f/]/g, '')
    .trim()
    .slice(0, 120);
  if (!name || name === '.' || name === '..') name = fallback;
  if (!extname(name)) name += sniffExtension(bytes) ?? '';
  return name;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/** The tool's own parameter names for one attachment, for error messages. */
export interface AttachmentParamNames {
  path: string;
  base64: string;
  url: string;
  name: string;
}

export const INVOICE_PARAMS: AttachmentParamNames = {
  path: 'invoice_file_path',
  base64: 'invoice_file_base64',
  url: 'invoice_file_url',
  name: 'invoice_file_name',
};

export const MEDICAL_RECORDS_PARAMS: AttachmentParamNames = {
  path: 'medical_records_path',
  base64: 'medical_records_base64',
  url: 'medical_records_url',
  name: 'medical_records_name',
};

/** Files written for one call, removed together when it is done. */
export interface ResolvedAttachments {
  invoicePath?: string;
  medicalRecordsPath?: string;
  /** Display names, so a summary never shows a temp path. */
  invoiceName?: string;
  medicalRecordsName?: string;
  cleanup(): void;
}

/**
 * Turn each attachment into a file on this disk. Throws `AttachmentError` for a
 * conflict, a refused URL, a bad encoding or an over-size file — before the
 * browser is touched.
 */
export async function resolveAttachments(
  invoice: AttachmentInput,
  medicalRecords: AttachmentInput,
  get: AttachmentGet = httpsGet
): Promise<ResolvedAttachments> {
  let dir: string | null = null;
  const cleanup = () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  };
  const resolveOne = async (
    input: AttachmentInput,
    params: AttachmentParamNames,
    fallback: string
  ): Promise<{ path?: string; name?: string }> => {
    const sources = [input.path, input.base64, input.url].filter(
      (v) => v !== undefined && v !== ''
    );
    if (sources.length === 0) {
      if (input.name) {
        throw new AttachmentError(
          `${params.name} was given without ${params.base64} or ${params.url}`
        );
      }
      return {};
    }
    if (sources.length > 1) {
      throw new AttachmentError(
        `give exactly one of ${params.path}, ${params.base64} or ${params.url}`
      );
    }
    if (input.path) return { path: input.path, name: basename(input.path) };

    let bytes: Buffer;
    let suggested = input.name;
    if (input.base64 !== undefined && input.base64 !== '') {
      bytes = decodeInline(input.base64);
    } else {
      const downloaded = await downloadAttachment(input.url as string, get);
      bytes = downloaded.bytes;
      suggested = input.name ?? downloaded.name;
    }
    const name = safeFileName(suggested, bytes, fallback);
    if (!dir) dir = mkdtempSync(join(tmpdir(), 'fetchpet-attach-'));
    // One subdirectory per attachment, so two with the same name cannot collide
    // and the upload still carries the name the caller chose.
    const own = mkdtempSync(join(dir, `${fallback}-`));
    const path = join(own, name);
    writeFileSync(path, bytes, { mode: 0o600 });
    return { path, name };
  };

  try {
    const inv = await resolveOne(invoice, INVOICE_PARAMS, 'invoice');
    const med = await resolveOne(medicalRecords, MEDICAL_RECORDS_PARAMS, 'medical-records');
    return {
      invoicePath: inv.path,
      invoiceName: inv.name,
      medicalRecordsPath: med.path,
      medicalRecordsName: med.name,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
