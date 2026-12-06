/**
 * The tools, and the two groups they fall in.
 *
 * - `readonly`  is it signed in, the newest photos, one photo as an image, the albums
 * - `admin`     + sign in (start, answer the SMS code), sign out
 *
 * There is NO write tool and no group that has one: nothing here deletes,
 * uploads, edits, favourites or moves a photo, and nothing in `photos.ts` can.
 *
 * IN STRAD, THESE GROUPS ARE NOT THE ENFORCEMENT: the bundle runs every server
 * at full capability and the gateway's per-slug `tools:` policy decides what a
 * slug may call (an `-admin` slug has no policy; the reader slug allows the
 * readonly names). They exist for running this server outside strad, and so
 * the policy's allow-list can be derived from something.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { AppleAuthError, AppleProtocolError } from "./apple.js";
import { ConfigError } from "./config.js";
import { ArgError, UserFacingError } from "./errors.js";
import { AppleUnreachableError } from "./http.js";
import { redact } from "./logging.js";
import { CloudKitError, type PhotoItem, type Rendition } from "./photos.js";
import type { ICloudPhotosService } from "./service.js";
import { GcsHttpError, SealError, TokenFetchFailed, TransientStoreError } from "./state-store.js";

export type ToolGroup = "readonly" | "admin";
const ALL_GROUPS: ToolGroup[] = ["readonly", "admin"];

/** Unset means everything; a value that names no group fails closed to readonly. */
export function parseToolGroups(raw?: string): ToolGroup[] {
  if (!raw) return ALL_GROUPS;
  const valid = raw
    .split(",")
    .map((g) => g.trim().toLowerCase())
    .filter((g): g is ToolGroup => ALL_GROUPS.includes(g as ToolGroup));
  return valid.length > 0 ? valid : ["readonly"];
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  [key: string]: unknown;
  content: Content[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface ToolDefinition {
  name: string;
  group: ToolGroup;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  annotations?: Record<string, boolean>;
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

export type ServiceFactory = () => ICloudPhotosService;

const UNOFFICIAL =
  "UNOFFICIAL: Apple offers no API to a personal photo library, so this server signs in the way iCloud.com does in a " +
  "browser. Apple can change that at any time.";

function ok(payload: object, extra: Content[] = []): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }, ...extra],
    structuredContent: payload as Record<string, unknown>,
  };
}

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: redact(message) }], isError: true };
}

async function guard(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    if (
      err instanceof UserFacingError ||
      err instanceof ConfigError ||
      err instanceof AppleAuthError ||
      err instanceof AppleProtocolError ||
      err instanceof AppleUnreachableError ||
      err instanceof CloudKitError ||
      err instanceof SealError ||
      err instanceof TransientStoreError ||
      err instanceof GcsHttpError ||
      err instanceof TokenFetchFailed
    ) {
      return fail(err.message);
    }
    return fail(`Unexpected failure: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---- arguments --------------------------------------------------------------

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new ArgError(`\`${key}\` must be a string.`);
  return v.trim();
}

function boundedInt(args: Record<string, unknown>, key: string, fallback: number, max: number): number {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max) {
    throw new ArgError(`\`${key}\` must be a whole number from 1 to ${max}.`);
  }
  return v;
}

function optionalBool(args: Record<string, unknown>, key: string): boolean {
  const v = args[key];
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") throw new ArgError(`\`${key}\` must be true or false.`);
  return v;
}

const DURATION = /^(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/i;

/** ISO 8601, or a duration back from now: "30m", "2h", "3d". */
export function parseSince(raw: string, now: number): number {
  const d = DURATION.exec(raw);
  if (d) {
    const n = Number(d[1]);
    const unit = d[2]!.toLowerCase()[0];
    const ms = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return now - n * ms;
  }
  const t = Date.parse(raw);
  if (Number.isNaN(t)) {
    throw new ArgError('`since` must be an ISO 8601 time ("2026-12-04T09:00:00Z") or a duration back from now ("30m", "2h", "3d").');
  }
  return t;
}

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

function statusTool(service: ServiceFactory): ToolDefinition {
  return {
    name: "get_status",
    group: "readonly",
    description:
      "Is iCloud Photos signed in, and until when? Returns `state` (`signed_in` is the only one that reads; " +
      "`not_signed_in`, `code_sent`, `reauth_required` and `signed_in_as_other_apple_id` mean a human must run " +
      "start_login / submit_login_code on the admin slug — `next_step` says which), the Apple ID masked, when the session was trusted and roughly when Apple's ~60-day trust runs " +
      "out, and any sign-in waiting for its code. With `check: true` it also asks Apple whether the session still works " +
      "and whether Advanced Data Protection is on — reviving the session if it lapsed, which can mean a silent sign-in.\n\n" +
      'Example: {"state":"signed_in","apple_id":"t•••@example.com","trusted_at":"2026-12-04T09:00:00.000Z",' +
      '"trust_expires_around":"2027-02-02T09:00:00.000Z"}\n\n' +
      "Call this first when list_photos or get_photo fails with a sign-in error. " +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        check: {
          type: "boolean",
          description:
            "Also ask Apple whether the session works, reviving it if it lapsed (a few requests). Default false: report stored state only.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args) => guard(async () => ok(await service().status(optionalBool(args, "check")))),
  };
}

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

// ---- admin ------------------------------------------------------------------

const HUMAN_ONLY =
  "WHO RUNS THIS: a human, from strad's console playground on the admin slug. The Apple ID and password are read from " +
  "strad's secret store and never pass through this tool; the six-digit code Apple texts is typed by the person who " +
  "received it. An agent must never ask anyone to paste a password into a chat.";

function startLoginTool(service: ServiceFactory): ToolDefinition {
  return {
    name: "start_login",
    group: "admin",
    description:
      "Step 1 of signing iCloud Photos in: sign in to Apple with the stored Apple ID and password, and — when Apple " +
      "wants a second factor — have Apple TEXT a six-digit code to the account's trusted phone number. Then call " +
      "submit_login_code with it within 15 minutes. If Apple still trusts this server from an earlier sign-in, no " +
      "code is needed and this returns `signed_in`.\n\n" +
      'Example: {"state":"code_sent","phone":"(•••) •••-••12","expires_at":"2026-12-04T09:15:00.000Z"}\n\n' +
      "Apple trusts a completed sign-in for about two months; get_status says when. " +
      HUMAN_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        force: {
          type: "boolean",
          description: "Start over even though a code was texted in the last 15 minutes (Apple texts a new one). Default false.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: (args) => guard(async () => ok(await service().startLogin(optionalBool(args, "force")))),
  };
}

function submitCodeTool(service: ServiceFactory): ToolDefinition {
  return {
    name: "submit_login_code",
    group: "admin",
    description:
      "Step 2 of signing in: answer the six-digit code Apple texted after start_login. On success the session is " +
      "trusted (about two months) and sealed in strad's state store, and every reader can use it. Three wrong codes " +
      "end the attempt.\n\n" +
      'Example: {"state":"signed_in","trusted_at":"2026-12-04T09:03:00.000Z","trust_expires_around":"2027-02-02T09:03:00.000Z"}\n\n' +
      HUMAN_ONLY,
    inputSchema: {
      type: "object",
      properties: { code: { type: "string", description: 'The six digits Apple texted, e.g. "123456".' } },
      required: ["code"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const code = optionalString(args, "code");
        if (!code) throw new ArgError("`code` is required.");
        return ok(await service().submitCode(code));
      }),
  };
}

function logoutTool(service: ServiceFactory): ToolDefinition {
  return {
    name: "logout",
    group: "admin",
    description:
      "Forget the iCloud session: delete the sealed session and any pending sign-in from strad's state store. Reads " +
      "stop until a human signs in again. Nothing in the photo library is touched. To also revoke it on Apple's side, " +
      "remove the browser from the Apple ID's device list (appleid.apple.com → Devices).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    handler: () => guard(async () => ok(await service().logout())),
  };
}

export function toolDefinitions(service: ServiceFactory, groups: ToolGroup[] = ALL_GROUPS, now: () => number = Date.now): ToolDefinition[] {
  return [
    statusTool(service),
    listPhotosTool(service, now),
    getPhotoTool(service, now),
    listAlbumsTool(service),
    startLoginTool(service),
    submitCodeTool(service),
    logoutTool(service),
  ].filter((t) => groups.includes(t.group));
}

export const toolNames = (groups: ToolGroup[] = ALL_GROUPS): string[] =>
  toolDefinitions(() => {
    throw new Error("names only");
  }, groups).map((t) => t.name);

export function registerTools(server: Server, service: ServiceFactory, groups: ToolGroup[] = ALL_GROUPS, now: () => number = Date.now): void {
  const tools = toolDefinitions(service, groups, now);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      ...(t.annotations ? { annotations: t.annotations } : {}),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = tools.find((t) => t.name === request.params.name);
    if (!tool) return fail(`Unknown tool: ${request.params.name}`);
    return tool.handler((request.params.arguments ?? {}) as Record<string, unknown>);
  });
}
