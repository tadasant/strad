/**
 * The Photos tools, and the two groups they fall in.
 *
 * - `readonly`  is it signed in, the newest photos, one photo as an image, the albums
 * - `admin`     + sign in (start, answer the SMS code), sign out — shared with
 *                 the Notes mount, in `tool-kit.ts`
 *
 * There is NO write tool and no group that has one: nothing here deletes,
 * uploads, edits, favourites or moves a photo, and nothing in `photos.ts` can.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { ArgError } from "./errors.js";
import type { PhotoItem, Rendition } from "./photos.js";
import type { ICloudPhotosService } from "./service.js";
import {
  ALL_GROUPS,
  boundedInt,
  guard,
  logoutTool,
  ok,
  optionalString,
  parseSince,
  registerToolList,
  startLoginTool,
  statusTool,
  submitCodeTool,
  unofficial,
  type Product,
  type ToolDefinition,
  type ToolGroup,
} from "./tool-kit.js";

export { parseSince, parseToolGroups, type ToolGroup } from "./tool-kit.js";

export type ServiceFactory = () => ICloudPhotosService;

const PHOTOS: Product = { label: "iCloud Photos", reads: "list_photos or get_photo", what: "a personal photo library" };
const UNOFFICIAL = unofficial(PHOTOS);

function parseCursor(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new ArgError("`cursor` must be the next_cursor an earlier list_photos call returned.");
  return Number(raw);
}

// ---- presentation -------------------------------------------------------------

const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

/** "2026-12-04T09:15:02+01:00" — the wall-clock time where the photo was taken. */
export function localTime(ms: number, offsetSeconds: number): string {
  const shifted = new Date(ms + offsetSeconds * 1000).toISOString().slice(0, 19);
  const sign = offsetSeconds < 0 ? "-" : "+";
  const abs = Math.abs(offsetSeconds);
  const hh = String(Math.floor(abs / 3600)).padStart(2, "0");
  const mm = String(Math.floor((abs % 3600) / 60)).padStart(2, "0");
  return `${shifted}${sign}${hh}:${mm}`;
}

function presentPhoto(p: PhotoItem, now: number): Record<string, unknown> {
  return {
    photo_id: p.id,
    ...(p.takenAt !== undefined ? { taken_at: iso(p.takenAt) } : {}),
    ...(p.takenAt !== undefined && p.timeZoneOffset !== undefined ? { taken_at_local: localTime(p.takenAt, p.timeZoneOffset) } : {}),
    ...(p.takenAt !== undefined ? { minutes_ago: Math.max(0, Math.round((now - p.takenAt) / 60_000)) } : {}),
    ...(p.addedAt !== undefined ? { added_at: iso(p.addedAt) } : {}),
    ...(p.filename !== undefined ? { filename: p.filename } : {}),
    kind: p.kind,
    ...(p.width !== undefined && p.height !== undefined ? { width: p.width, height: p.height } : {}),
    ...(p.durationSeconds !== undefined && p.kind === "video" ? { duration_seconds: p.durationSeconds } : {}),
    favorite: p.favorite,
    edited: Object.values(p.renditions).some((r) => r?.source === "edited"),
  };
}

// ---- readonly -----------------------------------------------------------------

function listPhotosTool(service: ServiceFactory, now: () => number): ToolDefinition {
  return {
    name: "list_photos",
    group: "readonly",
    description:
      "List photos and videos in the iCloud Photos library, NEWEST FIRST by when they were taken. Use it to find " +
      '"the picture I just took": a photo taken on the phone is here once the phone has uploaded it to iCloud — ' +
      "usually within a minute or two on Wi-Fi or cellular, longer in Low Power Mode or with cellular uploads off. " +
      "Hidden and Recently Deleted items are never listed.\n\n" +
      "Each item has `photo_id` (pass it to get_photo), `taken_at` (UTC) and `taken_at_local` (where it was taken), " +
      "`minutes_ago`, `added_at` (when it reached the library — a saved or AirDropped image is old by `taken_at` but new " +
      "here), `filename`, `kind` (`photo`, `live_photo` or `video`), `width`/`height` of the original, `favorite`, `edited`, " +
      "and a video's `duration_seconds`.\n\n" +
      'Example: {"total":18234,"photos":[{"photo_id":"AXyz…","taken_at":"2026-12-04T17:02:11.000Z",' +
      '"taken_at_local":"2026-12-04T09:02:11-08:00","minutes_ago":3,"filename":"IMG_4821.HEIC","kind":"photo",' +
      '"width":4032,"height":3024,"favorite":false,"edited":false}],"next_cursor":"1"}\n\n' +
      "Narrow with `since` (\"30m\", \"2h\", an ISO time) or `album_id` (from list_albums). Page with `next_cursor`. " +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "How many items. Default 10, at most 100." },
        since: {
          type: "string",
          description:
            'Only items taken at or after this: an ISO 8601 time ("2026-12-04T09:00:00Z") or a duration back from now ' +
            '("30m", "2h", "3d"). The list stops at the first older item.',
        },
        album_id: { type: "string", description: "Only this album's items. Ids come from list_albums. Default: the whole library." },
        cursor: { type: "string", description: "The `next_cursor` of an earlier call with the same `album_id`, for the next (older) page." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const at = now();
        const sinceRaw = optionalString(args, "since");
        const albumId = optionalString(args, "album_id");
        const cursor = parseCursor(optionalString(args, "cursor"));
        const result = await service().listPhotos({
          limit: boundedInt(args, "limit", 10, 100),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(albumId ? { albumId } : {}),
          ...(sinceRaw ? { since: parseSince(sinceRaw, at) } : {}),
        });
        return ok({
          total: result.total,
          photos: result.photos.map((p) => presentPhoto(p, at)),
          ...(result.nextCursor !== undefined ? { next_cursor: String(result.nextCursor) } : {}),
          ...(result.windowEmpty
            ? {
                note:
                  "Nothing taken in that window has reached iCloud yet. A photo appears once the phone uploads it " +
                  "(open Photos on the phone to nudge it; Low Power Mode and Low Data Mode pause uploads).",
              }
            : {}),
        });
      }),
  };
}

function getPhotoTool(service: ServiceFactory, now: () => number): ToolDefinition {
  return {
    name: "get_photo",
    group: "readonly",
    description:
      "Fetch one photo as an IMAGE you can look at: an image content block, plus its details as text. The image is " +
      "Apple's own JPEG rendition, so a HEIC original needs no conversion; an edited photo comes back as edited. " +
      "For a video or Live Photo it is the still frame, not the motion.\n\n" +
      "`size`: `medium` (default, roughly 1–2k pixels on the long edge — right for reading a sign, a receipt or a " +
      "whiteboard), `thumb` (~360 px, cheap, enough to tell photos apart) or `large` (full resolution when Apple has " +
      "a JPEG of it, usually only for edited photos). When Apple has no rendition of the asked-for size — a screenshot " +
      "often has only a thumb — a PNG or JPEG original is served instead (`rendition: \"original\"`), and only then a " +
      "smaller one. Over about 3.7 MB (5 MB once base64-encoded) a rendition is skipped too. Whenever the result is not " +
      "the size asked for, it says so: `requested` and `fell_back`, the reason.\n\n" +
      'Example text part: {"photo_id":"AXyz…","taken_at":"2026-12-04T17:02:11.000Z","kind":"photo","rendition":"medium",' +
      '"image_width":1536,"image_height":2048,"bytes":412233}\n\n' +
      "Get `photo_id` from list_photos. Hidden and Recently Deleted photos are refused. " +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        photo_id: { type: "string", description: "A `photo_id` from list_photos." },
        size: { type: "string", enum: ["thumb", "medium", "large"], description: "Which rendition. Default medium." },
      },
      required: ["photo_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const id = optionalString(args, "photo_id");
        if (!id) throw new ArgError("`photo_id` is required.");
        const sizeRaw = optionalString(args, "size") ?? "medium";
        if (sizeRaw !== "thumb" && sizeRaw !== "medium" && sizeRaw !== "large") {
          throw new ArgError("`size` must be thumb, medium or large.");
        }
        const got = await service().getPhoto(id, sizeRaw as Rendition);
        const ref = got.photo.renditions[got.rendition];
        return ok(
          {
            ...presentPhoto(got.photo, now()),
            rendition: got.rendition,
            ...(got.fellBack !== undefined ? { requested: sizeRaw, fell_back: got.fellBack } : {}),
            ...(ref?.width !== undefined && ref.height !== undefined ? { image_width: ref.width, image_height: ref.height } : {}),
            bytes: got.bytes.length,
            ...(got.photo.kind !== "photo" ? { note: `This is a ${got.photo.kind.replace("_", " ")}; the image is its still frame.` } : {}),
          },
          [{ type: "image", data: got.bytes.toString("base64"), mimeType: got.mimeType }],
        );
      }),
  };
}

function listAlbumsTool(service: ServiceFactory): ToolDefinition {
  return {
    name: "list_albums",
    group: "readonly",
    description:
      "List the library's own albums and folders (not smart albums like Favorites or Screenshots, and not Shared " +
      "Albums). Each has `album_id` (pass it to list_photos), `name`, `kind` (`album` or `folder`) and `parent_id` " +
      "when it sits in a folder.\n\n" +
      'Example: {"albums":[{"album_id":"5F2C…","name":"Receipts","kind":"album"}]}\n\n' +
      UNOFFICIAL,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: () =>
      guard(async () => {
        const albums = await service().listAlbums();
        return ok({
          albums: albums.map((a) => ({
            album_id: a.id,
            name: a.name,
            kind: a.kind,
            ...(a.parentId ? { parent_id: a.parentId } : {}),
          })),
        });
      }),
  };
}

export function toolDefinitions(service: ServiceFactory, groups: ToolGroup[] = ALL_GROUPS, now: () => number = Date.now): ToolDefinition[] {
  return [
    statusTool(() => service().session, PHOTOS),
    listPhotosTool(service, now),
    getPhotoTool(service, now),
    listAlbumsTool(service),
    startLoginTool(() => service().session),
    submitCodeTool(() => service().session),
    logoutTool(() => service().session),
  ].filter((t) => groups.includes(t.group));
}

export const toolNames = (groups: ToolGroup[] = ALL_GROUPS): string[] =>
  toolDefinitions(() => {
    throw new Error("names only");
  }, groups).map((t) => t.name);

export function registerTools(server: Server, service: ServiceFactory, groups: ToolGroup[] = ALL_GROUPS, now: () => number = Date.now): void {
  registerToolList(server, toolDefinitions(service, groups, now));
}
