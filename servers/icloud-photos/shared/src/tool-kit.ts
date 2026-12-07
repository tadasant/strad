/**
 * What the Photos tools and the Notes tools share: the groups, the argument
 * parsing, the one error guard, and the four tools that are about the SIGN-IN
 * rather than either app — `get_status` and the three admin tools. Both
 * mounts register the same sign-in tools over the same sealed session, so a
 * human may sign in from either admin slug.
 *
 * IN STRAD, THE GROUPS ARE NOT THE ENFORCEMENT: the bundle runs every server
 * at full capability and the gateway's per-slug `tools:` policy decides what a
 * slug may call (a reader slug allows the readonly names; a Notes writer slug
 * allows readonly + write + destructive). A slug with NO policy is served every
 * tool, Notes' writes and permanent delete included, so a Notes admin slug
 * meant only for signing in lists the four sign-in tools. They exist for running these servers outside strad, and so
 * the policy's allow-list can be derived from something.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { AppleAuthError, AppleProtocolError } from "./apple.js";
import { CloudKitError } from "./cloudkit.js";
import { ConfigError } from "./config.js";
import { ArgError, UserFacingError } from "./errors.js";
import { AppleUnreachableError } from "./http.js";
import { redact } from "./logging.js";
import type { ICloudSession } from "./session.js";
import { GcsHttpError, SealError, TokenFetchFailed, TransientStoreError } from "./state-store.js";

/**
 * `readonly` reads; `write` creates, edits, moves and deletes to Recently
 * Deleted (Notes only); `destructive` deletes for good (Notes only); `admin`
 * signs in and out. Photos has no tool in the two write groups.
 */
export type ToolGroup = "readonly" | "write" | "destructive" | "admin";
export const ALL_GROUPS: ToolGroup[] = ["readonly", "write", "destructive", "admin"];

/** Unset means everything; a value that names no group fails closed to readonly. */
export function parseToolGroups(raw?: string): ToolGroup[] {
  if (!raw) return ALL_GROUPS;
  const valid = raw
    .split(",")
    .map((g) => g.trim().toLowerCase())
    .filter((g): g is ToolGroup => ALL_GROUPS.includes(g as ToolGroup));
  return valid.length > 0 ? valid : ["readonly"];
}

export type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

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

export type SessionFactory = () => ICloudSession;

/** Which app a tool list is for, as its descriptions name it. */
export interface Product {
  /** "iCloud Photos" */
  label: string;
  /** "list_photos or get_photo": the reads that fail when the session does. */
  reads: string;
  /** "a personal photo library" */
  what: string;
}

export const unofficial = (product: Product): string =>
  `UNOFFICIAL: Apple offers no API to ${product.what}, so this server signs in the way iCloud.com does in a ` +
  "browser. Apple can change that at any time.";

const SHARED_SIGN_IN = "iCloud Photos and iCloud Notes share one sign-in: a session started on either serves both. ";

export function ok(payload: object, extra: Content[] = []): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }, ...extra],
    structuredContent: payload as Record<string, unknown>,
  };
}

export function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: redact(message) }], isError: true };
}

export async function guard(run: () => Promise<ToolResult>): Promise<ToolResult> {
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

export function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new ArgError(`\`${key}\` must be a string.`);
  return v.trim();
}

export function boundedInt(args: Record<string, unknown>, key: string, fallback: number, max: number): number {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max) {
    throw new ArgError(`\`${key}\` must be a whole number from 1 to ${max}.`);
  }
  return v;
}

export function optionalBool(args: Record<string, unknown>, key: string): boolean {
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

export function statusTool(session: SessionFactory, product: Product): ToolDefinition {
  return {
    name: "get_status",
    group: "readonly",
    description:
      `Is ${product.label} signed in, and until when?` + " Returns `state` (`signed_in` is the only one that reads; " +
      "`not_signed_in`, `code_sent`, `reauth_required` and `signed_in_as_other_apple_id` mean a human must run " +
      "start_login / submit_login_code on the admin slug — `next_step` says which), the Apple ID masked, when the session was trusted and roughly when Apple's ~60-day trust runs " +
      "out, and any sign-in waiting for its code. With `check: true` it also asks Apple whether the session still works " +
      "and whether Advanced Data Protection is on — reviving the session if it lapsed, which can mean a silent sign-in.\n\n" +
      'Example: {"state":"signed_in","apple_id":"t•••@example.com","trusted_at":"2026-12-04T09:00:00.000Z",' +
      '"trust_expires_around":"2027-02-02T09:00:00.000Z"}\n\n' +
      `Call this first when ${product.reads} fails with a sign-in error. ` +
      SHARED_SIGN_IN +
      unofficial(product),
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
    handler: (args) => guard(async () => ok(await session().status(optionalBool(args, "check")))),
  };
}

// ---- admin ------------------------------------------------------------------

const HUMAN_ONLY =
  "WHO RUNS THIS: a human, from strad's console playground on the admin slug. The Apple ID and password are read from " +
  "strad's secret store and never pass through this tool; the six-digit code Apple texts is typed by the person who " +
  "received it. An agent must never ask anyone to paste a password into a chat.";

export function startLoginTool(session: SessionFactory): ToolDefinition {
  return {
    name: "start_login",
    group: "admin",
    description:
      "Step 1 of signing iCloud in (one sign-in serves iCloud Photos and iCloud Notes): sign in to Apple with the stored Apple ID and password, and — when Apple " +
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
    handler: (args) => guard(async () => ok(await session().startLogin(optionalBool(args, "force")))),
  };
}

export function submitCodeTool(session: SessionFactory): ToolDefinition {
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
        return ok(await session().submitCode(code));
      }),
  };
}

export function logoutTool(session: SessionFactory): ToolDefinition {
  return {
    name: "logout",
    group: "admin",
    description:
      "Forget the iCloud session: delete the sealed session and any pending sign-in from strad's state store. Reads " +
      "stop — for iCloud Photos AND iCloud Notes, which share it — until a human signs in again. Nothing in the library or the notes is touched. To also revoke it on Apple's side, " +
      "remove the browser from the Apple ID's device list (appleid.apple.com → Devices).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    handler: () => guard(async () => ok(await session().logout())),
  };
}

export function registerToolList(server: Server, tools: ToolDefinition[]): void {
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
