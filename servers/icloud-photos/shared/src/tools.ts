/**
 * The Photos tools, and the two groups they fall in.
 *
 * - `readonly`  is it signed in, the newest photos, one photo as an image, a
 *                 one-time link to one video's file, the albums
 * - `admin`     + sign in (start, answer the SMS code), sign out — shared with
 *                 the Notes mount, in `tool-kit.ts`
 *
 * There is NO write tool and no group that has one: nothing here deletes,
 * uploads, edits, favourites or moves a photo, and nothing in `photos.ts` can.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { DOWNLOAD_TTL_SECONDS, videoFile, type DownloadLinks } from "./download-link.js";
import { ArgError } from "./errors.js";
import { isEdited, type PhotoItem, type Rendition, type VideoSize } from "./photos.js";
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
/** Throws a ConfigError when this deployment cannot serve download links. */
export type LinksFactory = () => DownloadLinks;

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
    edited: isEdited(p),
  };
}

// ---- readonly -----------------------------------------------------------------

function listPhotosTool(service: ServiceFactory, now: () => number): ToolDefinition {
  return {
    name: "list_photos",
    group: "readonly",
    description:
      "List photos and videos in the iCloud Photos library, NEWEST FIRST — by when they were taken, or with " +
      '`sort: "added"` by when they reached the library. Use it to find ' +
      '"the picture I just took": a photo taken on the phone is here once the phone has uploaded it to iCloud — ' +
      "usually within a minute or two on Wi-Fi or cellular, longer in Low Power Mode or with cellular uploads off. " +
      "Hidden and Recently Deleted items are never listed, nor is anything in an iCloud Shared Photo Library or a Shared Album.\n\n" +
      "LOOKING FOR SOMETHING RECENT THAT IS NOT THERE? An AirDropped, saved or imported video keeps its old `taken_at`, so it " +
      'sits far down the default order and outside `since`. Use `sort: "added"`.\n\n' +
      "Each item has `photo_id` (pass it to get_photo for an image, or to get_video_download_url for a video's file), `taken_at` (UTC) and `taken_at_local` (where it was taken), " +
      "`minutes_ago` (since it was taken), `added_at` (when it reached the library — a saved or AirDropped image is old by `taken_at` but new " +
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
        sort: {
          type: "string",
          enum: ["taken", "added"],
          description:
            "What newest means: `taken` (default), when the camera took it, or `added`, when it reached the library. " +
            "`added` also makes `since` about when it was added. Not combinable with `album_id`.",
        },
        since: {
          type: "string",
          description:
            'Only items taken (or, with `sort: "added"`, added) at or after this: an ISO 8601 time ("2026-12-04T09:00:00Z") or a duration back from now ' +
            '("30m", "2h", "3d"). The list stops at the first older item.',
        },
        album_id: { type: "string", description: "Only this album's items. Ids come from list_albums. Default: the whole library." },
        cursor: { type: "string", description: "The `next_cursor` of an earlier call with the same `album_id` and `sort`, for the next (older) page." },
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
        const sort = optionalString(args, "sort") ?? "taken";
        if (sort !== "taken" && sort !== "added") throw new ArgError("`sort` must be taken or added.");
        const limit = boundedInt(args, "limit", 10, 100);
        const result = await service().listPhotos({
          limit,
          sort,
          ...(cursor !== undefined ? { cursor } : {}),
          ...(albumId ? { albumId } : {}),
          ...(sinceRaw ? { since: parseSince(sinceRaw, at) } : {}),
        });
        return ok({
          total: result.total,
          photos: result.photos.map((p) => presentPhoto(p, at)),
          ...(result.nextCursor !== undefined ? { next_cursor: String(result.nextCursor) } : {}),
          ...(result.nextCursor !== undefined && result.photos.length < limit
            ? { note: "This page is short: it skipped items this server does not show. Call again with next_cursor for the rest." }
            : {}),
          ...(result.windowEmpty
            ? {
                note:
                  `Nothing ${sort} in that window has reached iCloud yet. A photo or video appears once the phone uploads it ` +
                  "(open Photos on the phone to nudge it; Low Power Mode and Low Data Mode pause uploads, and a long video takes longer)." +
                  (sort === "taken" && !albumId
                    ? ' An AirDropped, saved or imported item keeps its older taken date: look for it with sort: "added".'
                    : ""),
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
      "For a video or Live Photo it is the still frame; get_video_download_url has the motion and the sound.\n\n" +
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
            ...(got.photo.kind !== "photo" ? { note: `This is a ${got.photo.kind.replace("_", " ")}; the image is its still frame. get_video_download_url has the video.` } : {}),
          },
          [{ type: "image", data: got.bytes.toString("base64"), mimeType: got.mimeType }],
        );
      }),
  };
}

const VIDEO_SIZES: VideoSize[] = ["small", "medium", "large", "original"];
const TTL_MINUTES = DOWNLOAD_TTL_SECONDS / 60;

function getVideoTool(service: ServiceFactory, links: LinksFactory): ToolDefinition {
  return {
    name: "get_video_download_url",
    group: "readonly",
    description:
      "Get a one-time URL for a video's file, sound included, then fetch it with curl. The bytes land on your disk and never " +
      "pass through this conversation, so a 300 MB video costs the same context as a short clip. It also serves the motion " +
      "half of a Live Photo. For a still image, use get_photo.\n\n" +
      "Two steps:\n" +
      "1. Call this with a `photo_id` from list_photos. Nothing is downloaded yet.\n" +
      "2. Run the returned `command` once. It saves `filename` in the current directory, replacing a file of that name.\n\n" +
      "`size`: `small` (default, about 360p — enough to transcribe speech or follow what happens), `medium` (about 720p — to " +
      "read text or see detail), `large` (Apple's full-size version, and the only full-size one that includes the owner's " +
      "edits) or `original` (the file as recorded, before any edit; can be hundreds of MB). Apple does not keep every size " +
      "of every video: when one is missing another is served and `requested` says what you asked for. `original` is never " +
      "substituted, and never stands in for another size of an edited video.\n\n" +
      'Example: {"photo_id":"AXyz…","kind":"video","duration_seconds":184.2,"size":"small","bytes":9120344,' +
      '"video_width":640,"video_height":360,"filename":"IMG_4821-small.mp4","command":"curl -fsS -o \'IMG_4821-small.mp4\' ' +
      '\'https://…\'","expires_at":"2026-12-04T17:20:00.000Z"}\n\n' +
      `The URL works ONCE, expires after ${TTL_MINUTES} minutes and needs no header, so treat it as a secret and do not open ` +
      "it to test it. If curl reports HTTP 502 or 503 it saved nothing: run the same command again in a minute. On any other " +
      "failure, or a transfer that broke off part-way (delete what it saved), call this again. To transcribe: " +
      "`ffmpeg -i FILE -vn -ac 1 -ar 16000 audio.wav`.\n\n" +
      "Hidden and Recently Deleted videos are refused. A video still uploading from the phone is not here yet. " +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        photo_id: { type: "string", description: "The `photo_id` of a `video` or `live_photo` item from list_photos." },
        size: { type: "string", enum: VIDEO_SIZES, description: "Which file. Default small, which is enough for transcription." },
      },
      required: ["photo_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const id = optionalString(args, "photo_id");
        if (!id) throw new ArgError("`photo_id` is required.");
        const size = (optionalString(args, "size") ?? "small") as VideoSize;
        if (!VIDEO_SIZES.includes(size)) throw new ArgError("`size` must be small, medium, large or original.");
        // Before Apple is asked: a link nothing serves would be a dead URL.
        const mint = links();
        const choice = await service().findVideo(id, size);
        const { photo, ref } = choice;
        const { filename } = videoFile(choice);
        const { url, expiresAt } = mint.mint(photo.id, choice.size);
        return ok({
          photo_id: photo.id,
          kind: photo.kind,
          ...(photo.durationSeconds !== undefined && photo.kind === "video" ? { duration_seconds: photo.durationSeconds } : {}),
          size: choice.size,
          ...(choice.size !== size ? { requested: size } : {}),
          ...(ref.size !== undefined ? { bytes: ref.size } : {}),
          ...(ref.width !== undefined && ref.height !== undefined ? { video_width: ref.width, video_height: ref.height } : {}),
          ...(isEdited(photo) && ref.source === "original"
            ? { note: "The owner edited this item; this file is the version from before the edit." }
            : {}),
          filename,
          // `filename` holds no quote (`videoFile`), and the URL is base64url.
          command: `curl -fsS -o '${filename}' '${url}'`,
          expires_at: expiresAt,
        });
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

const noLinks: LinksFactory = () => {
  throw new ArgError("This server has no gateway in front of it to serve a download link.");
};

export function toolDefinitions(service: ServiceFactory, groups: ToolGroup[] = ALL_GROUPS, now: () => number = Date.now, links: LinksFactory = noLinks): ToolDefinition[] {
  return [
    statusTool(() => service().session, PHOTOS),
    listPhotosTool(service, now),
    getPhotoTool(service, now),
    getVideoTool(service, links),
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

export function registerTools(server: Server, service: ServiceFactory, groups: ToolGroup[] = ALL_GROUPS, now: () => number = Date.now, links: LinksFactory = noLinks): void {
  registerToolList(server, toolDefinitions(service, groups, now, links));
}
