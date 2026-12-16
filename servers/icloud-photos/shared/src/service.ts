/**
 * The Photos reads, on the shared iCloud session (`session.ts`): the newest
 * items in the library, the albums, one photo as Apple's own JPEG, and one
 * video as a stream of bytes (`download-link.ts` is how it reaches a caller).
 */
import { PHOTOS_CONTAINER } from "./cloudkit.js";
import { ArgError, MediaError, MediaTransferError, NotFoundError } from "./errors.js";
import { REQUEST_TIMEOUT_MS, type FetchLike } from "./http.js";
import {
  ADDED_COUNT_ID,
  ADDED_INDEX,
  ALBUM_INDEX,
  albumCountId,
  LIBRARY_COUNT_ID,
  LIBRARY_INDEX,
  PhotosClient,
  isEdited,
  type AlbumItem,
  type FileRef,
  type PhotoItem,
  type Rendition,
  type Served,
  type VideoSize,
} from "./photos.js";
import type { ICloudSession } from "./session.js";

/**
 * An image content block above this is not one a model will take: clients cap
 * images at 5 MB measured on the BASE64 text, which is 4/3 of the bytes.
 */
export const MAX_IMAGE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4) - 1024;
/** A download above this is refused outright. */
export const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

/**
 * What each size tries, in order. The original sits between the asked-for size
 * and anything smaller, and is taken only when it is a PNG or a JPEG under the
 * image limit: a screenshot whose medium Apple never made is served at its own
 * resolution rather than as a thumb.
 */
const RENDITION_ORDER: Record<Rendition, Served[]> = {
  large: ["large", "original", "medium", "thumb"],
  medium: ["medium", "original", "thumb"],
  thumb: ["thumb", "medium"],
};

/**
 * The same for a video. A missing transcode is replaced by the next one UP
 * before a smaller one: too many bytes costs a longer download, too few costs
 * the detail that was asked for. `original` is never substituted, and it never
 * stands in for another size of an EDITED video: it is the pre-edit file, and
 * what the owner cut out is not what was asked for.
 */
const VIDEO_ORDER: Record<VideoSize, VideoSize[]> = {
  small: ["small", "medium", "large", "original"],
  medium: ["medium", "large", "original", "small"],
  large: ["large", "original", "medium", "small"],
  original: ["original"],
};

/**
 * How long a video may take to start: session, lookups and Apple's media host
 * together. Shorter than core's 120 s idle limit, so this server gives up first
 * and can hand the link back.
 */
export const VIDEO_OPEN_TIMEOUT_MS = 60_000;
/** How long one whole video transfer may take. Nothing is buffered, so this bounds time, not memory. */
export const VIDEO_TOTAL_TIMEOUT_MS = 60 * 60_000;

/** Apple's signed download hosts. Nothing else is fetched. */
export function isAppleMediaUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return url.protocol === "https:" && (host.endsWith(".icloud-content.com") || host.endsWith(".icloud-content.com.cn"));
}

/** What a list is ranked by: when an item was taken, or when it reached the library. */
export type SortBy = "taken" | "added";

/** The file that answers a request for a video: `size` is what was found, not what was asked. */
export interface VideoChoice {
  photo: PhotoItem;
  size: VideoSize;
  ref: FileRef;
}

export type OpenVideo = VideoChoice & { contentLength?: number; body: ReadableStream<Uint8Array> };

/** How many CloudKit reads one list page may take to fill past items it must not show. */
const MAX_PAGE_READS = 10;

export interface PhotosServiceOptions {
  /** Tests only. */
  fetch?: FetchLike;
  videoOpenTimeoutMs?: number;
  isMediaUrlAllowed?: (url: string) => boolean;
}

export class ICloudPhotosService {
  private readonly fetchImpl: FetchLike;
  private readonly isMediaUrlAllowed: (url: string) => boolean;
  private readonly videoOpenTimeoutMs: number;

  constructor(
    readonly session: ICloudSession,
    options: PhotosServiceOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.isMediaUrlAllowed = options.isMediaUrlAllowed ?? isAppleMediaUrl;
    this.videoOpenTimeoutMs = options.videoOpenTimeoutMs ?? VIDEO_OPEN_TIMEOUT_MS;
  }

  private withPhotos<T>(run: (photos: PhotosClient) => Promise<T>): Promise<T> {
    return this.session.withDatabase(PHOTOS_CONTAINER, (db) => run(new PhotosClient(db)));
  }

  // ---- reads --------------------------------------------------------------

  async listPhotos(input: { limit: number; cursor?: number; albumId?: string; since?: number; sort?: SortBy }): Promise<{
    photos: PhotoItem[];
    total: number;
    /** `since` was given, and nothing in the library falls inside it. */
    windowEmpty: boolean;
    nextCursor?: number;
  }> {
    const byAdded = input.sort === "added";
    if (byAdded && input.albumId) throw new ArgError('`sort: "added"` lists the whole library; it cannot be combined with `album_id`.');
    const dateOf = (p: PhotoItem) => (byAdded ? p.addedAt : p.takenAt) ?? 0;
    return this.withPhotos(async (photos) => {
      const total = await photos.count(input.albumId ? albumCountId(input.albumId) : byAdded ? ADDED_COUNT_ID : LIBRARY_COUNT_ID);
      // The added index may count hidden and deleted items: its count bounds
      // the paging, and the visible library's is the one reported.
      const reported = byAdded ? await photos.count(LIBRARY_COUNT_ID) : total;
      // Rank 0 is the newest item (`pageNewestFirst`); a cursor is the next rank.
      const start = input.cursor ?? 0;
      if (total === 0) return { photos: [], total: reported, windowEmpty: input.since !== undefined && input.cursor === undefined };
      if (start >= total) throw new ArgError("`cursor` is past the end of this list. Start again without one.");
      const kept: PhotoItem[] = [];
      let next = start;
      let exhausted = false;
      // Neither an album's index nor the added one promises to exclude Hidden, so
      // a page can lose items here: read on until it is full, within a budget.
      for (let reads = 0; reads < MAX_PAGE_READS && kept.length < input.limit && next < total && !exhausted; reads++) {
        const want = input.limit - kept.length;
        const page = await photos.pageNewestFirst({
          index: input.albumId ? ALBUM_INDEX : byAdded ? ADDED_INDEX : LIBRARY_INDEX,
          startRank: next,
          limit: want,
          ...(input.albumId ? { parentId: input.albumId } : {}),
        });
        if (page.ranksRead === 0) {
          next = total;
          break;
        }
        next += page.ranksRead;
        for (const p of page.items.slice(0, want)) {
          if (input.since !== undefined && dateOf(p) < input.since) exhausted = true;
          else if (!p.hidden && !p.deleted) kept.push(p);
        }
      }
      return {
        photos: kept,
        total: reported,
        // True only when the list really reached an item older than `since`
        // without finding one inside it — not when a page held only hidden items.
        windowEmpty: input.since !== undefined && input.cursor === undefined && exhausted && kept.length === 0,
        ...(!exhausted && next < total ? { nextCursor: next } : {}),
      };
    });
  }

  /** One item, or the refusal: Hidden and Recently Deleted are never read. */
  private async visiblePhoto(photos: PhotosClient, id: string): Promise<PhotoItem> {
    const photo = await photos.photo(id);
    if (!photo) throw new NotFoundError(`No photo with id "${id}". Ids come from list_photos.`);
    if (photo.deleted) throw new NotFoundError("That photo is in Recently Deleted; this server does not read it.");
    if (photo.hidden) throw new NotFoundError("That photo is in the Hidden album; this server does not read it.");
    return photo;
  }

  async listAlbums(): Promise<AlbumItem[]> {
    return this.withPhotos((photos) => photos.albums());
  }

  async getPhoto(
    id: string,
    size: Rendition,
  ): Promise<{ photo: PhotoItem; rendition: Served; bytes: Buffer; mimeType: string; source: string; fellBack?: string }> {
    return this.withPhotos(async (photos) => {
      const photo = await this.visiblePhoto(photos, id);
      const skipped: string[] = [];
      // The original is the pre-edit file: an edited photo never falls back to it.
      const edited = isEdited(photo);
      for (const r of RENDITION_ORDER[size]) {
        if (r === "original" && edited) continue;
        const ref = photo.renditions[r];
        if (!ref) {
          // The original is a candidate only when it is a PNG or a JPEG; saying
          // "has no original" of a HEIC would be false.
          if (r !== "original") skipped.push(`Apple has no ${r} rendition of it`);
          continue;
        }
        // An original of unknown size is never fetched: it can be tens of megabytes.
        if (r === "original" && ref.size === undefined) continue;
        if (ref.size !== undefined && ref.size > MAX_IMAGE_BYTES) {
          skipped.push(`the ${r} is ${ref.size} bytes, over the ${MAX_IMAGE_BYTES}-byte image limit`);
          continue;
        }
        let bytes: Buffer;
        try {
          bytes = await this.download(ref.url, photo.filename);
        } catch (err) {
          // The original is a stand-in; its failure moves on to a smaller rendition.
          if (r !== "original" || !(err instanceof MediaError)) throw err;
          skipped.push(`the original did not download (${err.message})`);
          continue;
        }
        const mimeType = imageMimeType(bytes);
        if (!mimeType) {
          skipped.push(`the ${r} is not a JPEG or a PNG`);
          continue;
        }
        if (bytes.length > MAX_IMAGE_BYTES) {
          skipped.push(`the ${r} is ${bytes.length} bytes, over the ${MAX_IMAGE_BYTES}-byte image limit`);
          continue;
        }
        return {
          photo,
          rendition: r,
          bytes,
          mimeType,
          source: ref.source,
          ...(r !== size ? { fellBack: `${skipped.join("; ") || `the ${size} could not be used`}.` } : {}),
        };
      }
      throw new MediaError(`Could not return that photo as an image: ${skipped.join("; ")}.`);
    });
  }

  /** Which of a video's files answers `size`. Nothing is downloaded. */
  async findVideo(id: string, size: VideoSize): Promise<VideoChoice> {
    const photo = await this.withPhotos((photos) => this.visiblePhoto(photos, id));
    if (photo.kind === "photo") throw new MediaError("That item is a still photo, not a video. Use get_photo to see it.");
    const hasEdit = Object.values(photo.videos).some((ref) => ref?.source === "edited");
    for (const candidate of VIDEO_ORDER[size]) {
      const ref = photo.videos[candidate];
      if (candidate === "original" && size !== "original" && hasEdit) continue;
      if (ref) return { photo, size: candidate, ref };
    }
    throw new MediaError(
      size === "original"
        ? "iCloud has no original file for that video yet. Ask for small, medium or large."
        : "iCloud has no video file for that item yet; the phone may still be uploading it. Try again later.",
    );
  }

  /**
   * Open one of a video's files as a live stream. The item is looked up again,
   * so Apple's signed link is always fresh and an item hidden or deleted since
   * the download link was made is refused.
   */
  async openVideo(id: string, size: VideoSize): Promise<OpenVideo> {
    const opening = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Also stops the work that lost: a fetch it has yet to make fails at once.
        opening.abort();
        reject(new MediaTransferError("iCloud did not start sending the video in time."));
      }, this.videoOpenTimeoutMs);
    });
    try {
      return await Promise.race([this.startVideo(id, size, opening.signal), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async startVideo(id: string, size: VideoSize, opening: AbortSignal): Promise<OpenVideo> {
    const choice = await this.findVideo(id, size);
    const url = this.mediaUrl(choice.ref.url, choice.photo.filename ?? "video.mov");
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.any([opening, AbortSignal.timeout(VIDEO_TOTAL_TIMEOUT_MS)]),
      });
    } catch {
      throw new MediaTransferError("Apple did not start sending the video (a network error or a timeout).");
    }
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel().catch(() => undefined);
      throw new MediaTransferError(`Apple's media host answered ${res.status} for the video.`);
    }
    // `fetch` decodes an encoded body, so its length header would describe other bytes.
    const declared = res.headers.has("content-encoding") ? NaN : Number(res.headers.get("content-length") ?? NaN);
    return { ...choice, ...(Number.isSafeInteger(declared) ? { contentLength: declared } : {}), body: res.body };
  }

  /** Apple's signed link with its filename slot filled, only when it is on Apple's media host. */
  private mediaUrl(rawUrl: string, filename: string): string {
    const url = rawUrl.replace("${f}", () => encodeURIComponent(filename));
    if (!this.isMediaUrlAllowed(url)) {
      throw new MediaError("iCloud offered a download link on a host this server does not fetch from; refused.");
    }
    return url;
  }

  private async download(rawUrl: string, filename: string | undefined): Promise<Buffer> {
    const url = this.mediaUrl(rawUrl, filename ?? "photo.jpg");
    let res: Response;
    try {
      // No cookies, no Apple headers: the signed URL is its own credential.
      res = await this.fetchImpl(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch {
      throw new MediaError("The photo download did not complete (a network error or a 30-second timeout). Retry the call.");
    }
    if (res.status !== 200) throw new MediaError(`The photo download answered ${res.status}. Retry the call.`);
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > MAX_DOWNLOAD_BYTES) throw new MediaError(`The photo download is ${declared} bytes; refused.`);
    const chunks: Buffer[] = [];
    let total = 0;
    if (res.body) {
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > MAX_DOWNLOAD_BYTES) throw new MediaError(`The photo download is over ${MAX_DOWNLOAD_BYTES} bytes; refused.`);
        chunks.push(Buffer.from(chunk));
      }
    }
    return Buffer.concat(chunks);
  }
}

export function isJpeg(bytes: Buffer): boolean {
  return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The image type a model can be handed, by magic bytes; undefined for anything else (HEIC, a movie). */
export function imageMimeType(bytes: Buffer): "image/jpeg" | "image/png" | undefined {
  if (isJpeg(bytes)) return "image/jpeg";
  if (bytes.length > PNG_SIGNATURE.length && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return "image/png";
  return undefined;
}
