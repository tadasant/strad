/**
 * The Photos reads, on the shared iCloud session (`session.ts`): the newest
 * items in the library, the albums, and one photo as Apple's own JPEG.
 */
import { PHOTOS_CONTAINER } from "./cloudkit.js";
import { ArgError, MediaError, NotFoundError } from "./errors.js";
import { REQUEST_TIMEOUT_MS, type FetchLike } from "./http.js";
import {
  ALBUM_INDEX,
  albumCountId,
  LIBRARY_COUNT_ID,
  LIBRARY_INDEX,
  PhotosClient,
  type AlbumItem,
  type PhotoItem,
  type Rendition,
  type Served,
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

export interface PhotosServiceOptions {
  /** Tests only. */
  fetch?: FetchLike;
  isMediaUrlAllowed?: (url: string) => boolean;
}

export class ICloudPhotosService {
  private readonly fetchImpl: FetchLike;
  private readonly isMediaUrlAllowed: (url: string) => boolean;

  constructor(
    readonly session: ICloudSession,
    options: PhotosServiceOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.isMediaUrlAllowed = options.isMediaUrlAllowed ?? isAppleMediaUrl;
  }

  private withPhotos<T>(run: (photos: PhotosClient) => Promise<T>): Promise<T> {
    return this.session.withDatabase(PHOTOS_CONTAINER, (db) => run(new PhotosClient(db)));
  }

  // ---- reads --------------------------------------------------------------

  async listPhotos(input: { limit: number; cursor?: number; albumId?: string; since?: number }): Promise<{
    photos: PhotoItem[];
    total: number;
    /** `since` was given, and nothing in the library was taken inside it. */
    windowEmpty: boolean;
    nextCursor?: number;
  }> {
    return this.withPhotos(async (photos) => {
      const total = await photos.count(input.albumId ? albumCountId(input.albumId) : LIBRARY_COUNT_ID);
      // Rank 0 is the newest item (`pageNewestFirst`); a cursor is the next rank.
      const start = input.cursor ?? 0;
      if (total === 0) return { photos: [], total, windowEmpty: input.since !== undefined && input.cursor === undefined };
      if (start >= total) throw new ArgError("`cursor` is past the end of this list. Start again without one.");
      const page = await photos.pageNewestFirst({
        index: input.albumId ? ALBUM_INDEX : LIBRARY_INDEX,
        startRank: start,
        limit: input.limit,
        ...(input.albumId ? { parentId: input.albumId } : {}),
      });
      const items = page.items.slice(0, input.limit);
      // An album's index excludes only deleted items; Hidden is never listed either.
      let kept = items.filter((p) => !p.hidden && !p.deleted);
      let exhausted = false;
      if (input.since !== undefined) {
        exhausted = items.some((p) => (p.takenAt ?? 0) < input.since!);
        kept = kept.filter((p) => (p.takenAt ?? 0) >= input.since!);
      }
      const next = start + page.ranksRead;
      return {
        photos: kept,
        total,
        // True only when the list really reached an item older than `since`
        // without finding one inside it — not when a page held only hidden items.
        windowEmpty: input.since !== undefined && input.cursor === undefined && exhausted && kept.length === 0,
        ...(!exhausted && page.ranksRead > 0 && next < total ? { nextCursor: next } : {}),
      };
    });
  }

  async listAlbums(): Promise<AlbumItem[]> {
    return this.withPhotos((photos) => photos.albums());
  }

  async getPhoto(
    id: string,
    size: Rendition,
  ): Promise<{ photo: PhotoItem; rendition: Served; bytes: Buffer; mimeType: string; source: string; fellBack?: string }> {
    return this.withPhotos(async (photos) => {
      const photo = await photos.photo(id);
      if (!photo) throw new NotFoundError(`No photo with id "${id}". Ids come from list_photos.`);
      if (photo.deleted) throw new NotFoundError("That photo is in Recently Deleted; this server does not read it.");
      if (photo.hidden) throw new NotFoundError("That photo is in the Hidden album; this server does not read it.");
      const skipped: string[] = [];
      // The original is the pre-edit file: an edited photo never falls back to it.
      const edited = Object.values(photo.renditions).some((ref) => ref?.source === "edited");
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

  private async download(rawUrl: string, filename: string | undefined): Promise<Buffer> {
    const url = rawUrl.replace("${f}", encodeURIComponent(filename ?? "photo.jpg"));
    if (!this.isMediaUrlAllowed(url)) {
      throw new MediaError("iCloud offered a download link on a host this server does not fetch from; refused.");
    }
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
