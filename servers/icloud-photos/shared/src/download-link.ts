/**
 * The one-time link a video leaves through, and what answers when it is
 * presented.
 *
 * WHY A LINK. A phone video is tens to hundreds of megabytes, so it cannot be a
 * tool result. The caller is on another machine and holds no strad key, so the
 * URL is its own credential, served through core's `/mcp-download/:slug/:token`
 * and this mount's `/download/:token` — the shape the Drive, Slack, WhatsApp
 * and LiveOak servers hand files out in. The bytes stream through; nothing is
 * stored, and Apple's own signed URL never leaves this process.
 *
 * SEALED, NOT MERELY SIGNED. The token rides in a URL path that reaches the
 * edge access log, so its payload — a library item's id and a size — is
 * AES-256-GCM sealed. The filename travels in `Content-Disposition` only.
 *
 * THE KEY IS DERIVED, NOT SEEDED: an HMAC of the component's
 * `STRAD_INTERNAL_TOKEN` over the gateway slug and a fingerprint of the Apple
 * ID. Any instance of this component can serve a link another one made; no
 * other deployment, slug or account can.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";

import type { DownloadLinkConfig } from "./config.js";
import { AdpError, BusyError, MediaError, MediaTransferError, NotFoundError, NotSignedInError, ReauthRequiredError } from "./errors.js";
import { AppleUnreachableError } from "./http.js";
import { logWarning } from "./logging.js";
import type { VideoSize } from "./photos.js";
import type { ICloudPhotosService, VideoChoice } from "./service.js";
import { TransientStoreError } from "./state-store.js";

export const DOWNLOAD_TTL_SECONDS = 15 * 60;

/** What the bundle host serves for `GET /icloud-photos/download/:token`. */
export type DownloadOutcome =
  | { ok: true; filename: string; contentType: string; contentLength?: number; body: ReadableStream<Uint8Array> }
  | { ok: false; status: number; error: string };

interface Payload {
  /** The asset's record name. */
  p: string;
  /** Which of its files, as the tool resolved it. */
  s: VideoSize;
  exp: number;
  n: string;
}

const KEY_DOMAIN = "strad-icloud-photos-download-v1";
/** A new payload shape gets a new one, which voids every outstanding link. */
const AAD = Buffer.from("icloud-photos-download-v1");
const IV_BYTES = 12;
const TAG_BYTES = 16;
const AGAIN = "Call get_video_download_url again for a fresh one.";

/** File types Apple names by UTI. Anything else keeps the original's extension. */
const FILE_TYPES: Array<[RegExp, string, string]> = [
  [/quicktime/i, ".mov", "video/quicktime"],
  [/mpeg-4|mp4/i, ".mp4", "video/mp4"],
  [/m4v/i, ".m4v", "video/x-m4v"],
  [/3gpp2/i, ".3g2", "video/3gpp2"],
  [/3gpp/i, ".3gp", "video/3gpp"],
];

/** A name that is one safe path segment on the caller's disk, and the type it is served as. */
export function videoFile(choice: VideoChoice): { filename: string; contentType: string } {
  const name = choice.photo.filename ?? "video";
  const ownExt = /\.[A-Za-z0-9]{1,5}$/.exec(name)?.[0] ?? "";
  const known = FILE_TYPES.find(([uti]) => uti.test(choice.ref.fileType ?? ""));
  // A Live Photo's own extension is its still's (.HEIC), and a transcode is not
  // in the original's container.
  const ext = known?.[1] ?? (choice.size === "original" && choice.photo.kind === "video" && ownExt ? ownExt : ".mov");
  const safe = name
    .slice(0, name.length - ownExt.length)
    .replace(/[^\p{L}\p{M}\p{N} ._()-]/gu, "_")
    .replace(/^[\s.-]+/, "");
  // By code point: half a surrogate pair cannot go in a header.
  const stem = [...safe].slice(0, 60).join("").trim();
  return {
    filename: `${stem || "video"}${choice.size === "original" ? "" : `-${choice.size}`}${ext}`,
    contentType: known?.[2] ?? "application/octet-stream",
  };
}

/**
 * Mints links and honours each one once.
 *
 * ONE PER MOUNT, for the life of the process: the spent nonces are in memory. A
 * restart forgets them and two instances each keep their own, so the hard bound
 * on a link is its fifteen minutes.
 */
export class DownloadLinks {
  private readonly key: Buffer;
  private readonly baseUrl: string;
  private readonly spent = new Map<string, number>();

  constructor(
    config: DownloadLinkConfig,
    appleId: string,
    private readonly now: () => number = Date.now,
  ) {
    const account = createHash("sha256").update(appleId.toLowerCase().trim()).digest("base64url");
    this.key = createHmac("sha256", config.internalToken).update(`${KEY_DOMAIN}:${config.publicSlug}:${account}`).digest();
    this.baseUrl = `${config.publicBaseUrl}/mcp-download/${encodeURIComponent(config.publicSlug)}`;
  }

  mint(photoId: string, size: VideoSize): { url: string; expiresAt: string } {
    const exp = this.now() + DOWNLOAD_TTL_SECONDS * 1000;
    const payload: Payload = { p: photoId, s: size, exp, n: randomBytes(12).toString("base64url") };
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(AAD);
    const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
    const token = Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
    return { url: `${this.baseUrl}/${token}`, expiresAt: new Date(exp).toISOString() };
  }

  private open(token: string): Payload | undefined {
    try {
      const raw = Buffer.from(token, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
      decipher.setAAD(AAD);
      decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      const text = Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
      return JSON.parse(text.toString("utf8")) as Payload;
    } catch {
      return undefined;
    }
  }

  /**
   * Honour one link. It is spent BEFORE Apple is asked, so two simultaneous
   * requests have one winner, and handed back when no byte could be produced.
   * Once the body has begun it stays spent, whatever becomes of the transfer.
   */
  async serve(token: string, service: () => ICloudPhotosService): Promise<DownloadOutcome> {
    const payload = this.open(token);
    if (!payload) return { ok: false, status: 403, error: `This download link is not valid. ${AGAIN}` };
    const now = this.now();
    if (payload.exp <= now) return { ok: false, status: 410, error: `This download link has expired. ${AGAIN}` };
    for (const [nonce, exp] of this.spent) if (exp <= now) this.spent.delete(nonce);
    if (this.spent.has(payload.n)) return { ok: false, status: 410, error: `This download link has already been used. ${AGAIN}` };
    this.spent.set(payload.n, payload.exp);
    try {
      const video = await service().openVideo(payload.p, payload.s);
      return {
        ok: true,
        ...videoFile(video),
        ...(video.contentLength !== undefined ? { contentLength: video.contentLength } : {}),
        body: video.body,
      };
    } catch (err) {
      this.spent.delete(payload.n);
      // The error's NAME only: a message can quote an item's id.
      logWarning(`video download failed: ${err instanceof Error ? err.name : "unknown error"}`);
      return refusal(err);
    }
  }
}

/** A status the caller's `curl -f` reports, and a sentence that names nothing in the library. */
function refusal(err: unknown): DownloadOutcome {
  const no = (status: number, error: string): DownloadOutcome => ({ ok: false, status, error });
  if (err instanceof NotFoundError) return no(404, "That video is no longer in the library, or has been hidden or deleted.");
  if (err instanceof NotSignedInError || err instanceof ReauthRequiredError || err instanceof AdpError) {
    return no(409, "iCloud cannot be read until a human signs in again. Call get_status for the details.");
  }
  if (err instanceof BusyError || err instanceof AppleUnreachableError || err instanceof TransientStoreError) {
    return no(503, "iCloud did not answer. Try this link again in a minute.");
  }
  if (err instanceof MediaTransferError) return no(503, "iCloud did not send the video. Try this link again in a minute.");
  if (err instanceof MediaError) return no(409, `iCloud no longer offers that file. ${AGAIN}`);
  return no(502, "The video could not be fetched. Try this link again in a minute.");
}
