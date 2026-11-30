/**
 * The tools, and the two groups they fall in.
 *
 * - `readonly`  is it healthy, which threads, who is in one, what was said, what was attached
 * - `admin`     + log in, cancel a login, log out
 *
 * There is NO send tool, and no group that has one: this server reads.
 *
 * IN STRAD, THESE GROUPS ARE NOT THE ENFORCEMENT: the bundle runs every server
 * at full capability and the gateway's per-slug `tools:` policy decides what a
 * slug may call (`messenger-tadas` allows the readonly names;
 * `messenger-tadas-admin` has no policy). They exist for running this server
 * outside strad, and so the policy's allow-list can be derived from something.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { SupersededError, type MessengerBridge } from "./bridge.js";
import { ConfigError } from "./config.js";
import { redact } from "./logging.js";
import { BridgeError } from "./sidecar.js";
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

type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

export interface ToolResult {
  [key: string]: unknown;
  content: Content[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface ToolDefinition {
  name: string;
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

export type BridgeFactory = () => Promise<MessengerBridge>;

const UNOFFICIAL =
  "This is an UNOFFICIAL Messenger client: Meta offers no API to a personal " +
  "inbox, so it runs mautrix-meta's implementation of the Messenger apps' own " +
  "protocol. Automated access is against Facebook's Terms, and Meta can " +
  "checkpoint or disable the account for it.";

const BOUNDED_IMAGE_BYTES = 5 * 1024 * 1024;

function ok(payload: object, extra: Content[] = []): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }, ...extra],
    structuredContent: payload as Record<string, unknown>,
  };
}

function fail(err: unknown): ToolResult {
  const message = redact(err instanceof Error ? err.message : String(err));
  return { content: [{ type: "text", text: message }], isError: true };
}

async function guard(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    if (
      err instanceof ConfigError ||
      err instanceof BridgeError ||
      err instanceof SealError ||
      err instanceof SupersededError ||
      err instanceof TransientStoreError ||
      err instanceof GcsHttpError ||
      err instanceof TokenFetchFailed
    ) {
      return fail(err);
    }
    return fail(new Error(`Unexpected failure: ${err instanceof Error ? err.message : String(err)}`));
  }
}

class ArgError extends BridgeError {}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new ArgError(`\`${key}\` must be a string.`);
  return v;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const v = optionalString(args, key);
  if (v === undefined) throw new ArgError(`\`${key}\` is required.`);
  return v;
}

function boundedInt(args: Record<string, unknown>, key: string, fallback: number, max: number): number {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max) {
    throw new ArgError(`\`${key}\` must be a whole number from 1 to ${max}.`);
  }
  return v;
}

function optionalCursor(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
    throw new ArgError(`\`${key}\` must be a cursor returned by an earlier call (a whole number).`);
  }
  return n;
}

/** ISO 8601 → epoch ms. */
function optionalTime(args: Record<string, unknown>, key: string): number | undefined {
  const v = optionalString(args, key);
  if (v === undefined) return undefined;
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw new ArgError(`\`${key}\` must be an ISO 8601 time, e.g. "2026-11-17T00:00:00Z".`);
  return ms;
}

const iso = (ms: unknown): string | undefined =>
  typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : undefined;

// ---- readonly ---------------------------------------------------------------

interface StatusPayload {
  accounts: Array<{
    id: string;
    name: string;
    state: string;
    state_error?: string;
    state_message?: string;
    action?: string;
  }> | null;
  login_in_progress: { flow: string; type?: string; step_id: string; working?: boolean } | null;
  cursor: number;
  uptime_seconds: number;
  device_identity?: Array<{ flow: string; origin: string; machine_id: boolean; since: string }> | null;
}

function statusTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "messenger_status",
    description:
      "Is the Messenger bridge logged in and connected? Returns the account (id, name), its " +
      "connection state (`CONNECTED` is the only healthy one; `BAD_CREDENTIALS` means Meta ended " +
      "the session — a checkpoint, a password change — and a human must log in again with " +
      "messenger_login_start; the bridge does not retry it, and `action` says what to do), any " +
      "login in progress (`working: true` while Meta is still processing an answer), the newest " +
      "message cursor, when state last reached durable storage, and `device_identity`: the one " +
      "phone each phone-app flow presents on every login (`origin` `live_login` = adopted from a " +
      "login Meta already accepted, `generated` = minted here; `machine_id` = Meta has issued it " +
      "one, which every login sends). It never carries the identifiers themselves.\n\n" +
      UNOFFICIAL,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: () =>
      guard(async () => {
        const b = await bridge();
        const status = await (await b.client()).request<StatusPayload>("GET", "/status");
        const accounts = status.accounts ?? [];
        const progress = status.login_in_progress;
        const stopped = accounts.find((a) => a.action);
        const next_step = progress?.working
          ? progress.type !== "working"
            ? "Waiting on the login step. Do what it asks, then call messenger_login_submit with no input until it moves."
            : "Meta is still processing the last login answer. Call messenger_login_submit with no input for the result; do not type the value again."
          : progress
            ? "A login is in progress: continue it with messenger_login_submit, or abandon it with messenger_login_cancel."
            : accounts.length === 0
              ? "Not logged in. A human logs in with messenger_login_start (admin slug)."
              : stopped && !accounts.some((a) => a.state === "CONNECTED")
                ? stopped.action
                : undefined;
        return ok({
          logged_in: accounts.length > 0,
          connected: accounts.some((a) => a.state === "CONNECTED"),
          accounts,
          login_in_progress: progress
            ? { flow: progress.flow, step_id: progress.step_id, ...(progress.working ? { working: true } : {}) }
            : null,
          cursor: status.cursor,
          device_identity: status.device_identity ?? [],
          last_saved_at: iso(b.lastSavedAt) ?? null,
          ...(next_step ? { next_step } : {}),
        });
      }),
  };
}

function listThreadsTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "messenger_list_threads",
    description:
      "List the Messenger chats (\"threads\") the bridge knows, most recently active first: " +
      "id (pass to messenger_get_thread for who is in it, or messenger_get_messages for what was " +
      "said), name, type (`dm` or `group`), whether it is end-to-end encrypted, the newest " +
      "buffered message's time, how many messages are buffered, and `member_count` — absent " +
      "until the bridge has seen the chat's member list from Meta. A thread appears once the " +
      "bridge has seen it — at login (the most recent chats) or when a message arrives.\n\n" +
      "`query` finds chats by name or by who is in them: a thread matches when its name, or one " +
      "member's name other than the account's own, contains every word of the query (any case). " +
      "It searches members, not message senders, so it finds a group someone is in even if they " +
      "never wrote there.\n\n" +
      'Examples: {"updated_after":"2026-11-16T00:00:00Z"} → the threads with a message since then. ' +
      '{"query":"jordan lee"} → the DM with Jordan Lee and every group they are in.\n\n' +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        updated_after: {
          type: "string",
          description: "ISO 8601. Only threads whose newest buffered message is at or after this time.",
        },
        query: {
          type: "string",
          description: "Words to find in the thread's name or a member's name, e.g. \"jordan\". Case-insensitive.",
        },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Default 100." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const params = new URLSearchParams({ limit: String(boundedInt(args, "limit", 100, 500)) });
        const after = optionalTime(args, "updated_after");
        if (after !== undefined) params.set("updated_after_ms", String(after));
        const query = optionalString(args, "query")?.trim();
        if (query) params.set("q", query);
        const res = await (await (await bridge()).client()).request<{
          threads: Array<Record<string, unknown>> | null;
          has_more: boolean;
        }>("GET", `/threads?${params}`);
        return ok({ threads: (res.threads ?? []).map(threadOut), has_more: res.has_more });
      }),
  };
}

function threadOut(t: Record<string, unknown>): Record<string, unknown> {
  const { last_message_at_ms, last_cursor: _drop, ...rest } = t;
  return { ...rest, last_message_at: iso(last_message_at_ms) ?? null };
}

function getThreadTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "messenger_get_thread",
    description:
      "One Messenger chat and everyone in it — every member of a DM or group, whether or not " +
      "they have ever written there. Returns the thread (as messenger_list_threads does) and " +
      "`members`: each member's `id` (the same id messenger_get_messages puts in `sender_id`), " +
      "display `name` (empty if Meta has not told the bridge one), and `is_me: true` on the " +
      "account's own entry, which is listed last. Covers end-to-end encrypted chats too.\n\n" +
      "`members_known: false` means the bridge has not yet seen this chat's member list from " +
      "Meta (it arrives when Meta next syncs the chat: at connect for the most recent chats, or " +
      "when the chat has activity); `members` is then empty or only the account itself, not a " +
      "claim that nobody else is there.\n\n" +
      'Example: {"thread_id":"7001"} → {"thread":{"id":"7001","name":"Weekend Plans","type":"group",' +
      '"member_count":3,…},"members":[{"id":"201","name":"Jordan Lee"},{"id":"202","name":"Sam Rivera"},' +
      '{"id":"100","name":"Your Name","is_me":true}],"members_known":true}\n\n' +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "The thread's `id`, from messenger_list_threads." },
      },
      required: ["thread_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const id = requiredString(args, "thread_id");
        const res = await (await (await bridge()).client()).request<{
          thread: Record<string, unknown>;
          members: Array<Record<string, unknown>> | null;
          members_known: boolean;
        }>("GET", `/thread?${new URLSearchParams({ id })}`);
        return ok({ thread: threadOut(res.thread), members: res.members ?? [], members_known: res.members_known === true });
      }),
  };
}

function getMessagesTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "messenger_get_messages",
    description:
      "Read buffered Messenger messages, across every thread or one, oldest-first in the order " +
      "the bridge received them. For a periodic sweep: keep `next_cursor` and pass it back as " +
      "`cursor` next time to get only what is new — including an earlier message that was " +
      "edited or unsent since (it comes back with `edited_at` or `deleted: true`), and history " +
      "the bridge backfilled late, whose `timestamp` is older than the sweep. Loop while " +
      "`has_more` is true. A cursor from a call filtered by `thread_id` or `since` is only " +
      "valid for the same filter: an every-thread sweep keeps its own. The buffer keeps the last MESSENGER_BUFFER_MAX_AGE_DAYS days (30 by " +
      "default). `from_me` marks the account's own messages; `sender_name` (a reaction's too) " +
      "is the display name. Who is in a chat — members who never wrote included — is " +
      "messenger_get_thread, not the senders here. A message with an `attachment` can be " +
      "fetched with messenger_get_attachment.\n\n" +
      'Example: {"cursor":1234,"limit":200}\n\n' +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "One thread's id, from messenger_list_threads. Omit for every thread." },
        cursor: {
          type: "integer",
          minimum: 0,
          description: "Exclusive: `next_cursor` from the previous call. Omit or 0 for the oldest buffered message.",
        },
        since: { type: "string", description: "ISO 8601. Only messages sent at or after this time." },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Default 100." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const params = new URLSearchParams({ limit: String(boundedInt(args, "limit", 100, 500)) });
        const thread = optionalString(args, "thread_id");
        if (thread) params.set("thread_id", thread);
        const cursor = optionalCursor(args, "cursor");
        if (cursor !== undefined) params.set("cursor", String(cursor));
        const since = optionalTime(args, "since");
        if (since !== undefined) params.set("since_ms", String(since));
        const res = await (await (await bridge()).client()).request<{
          messages: Array<Record<string, unknown>>;
          next_cursor: number;
          has_more: boolean;
        }>("GET", `/messages?${params}`);
        const messages = res.messages.map((m) => {
          const { timestamp_ms, edited_at_ms, seq: _seq, ...rest } = m;
          return {
            ...rest,
            timestamp: iso(timestamp_ms),
            ...(iso(edited_at_ms) ? { edited_at: iso(edited_at_ms) } : {}),
          };
        });
        return ok({ messages, next_cursor: res.next_cursor, has_more: res.has_more });
      }),
  };
}

function getAttachmentTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "messenger_get_attachment",
    description:
      "Fetch one message's attachment from Meta, by the message `id` messenger_get_messages " +
      "returned. An image comes back as an image (up to 5 MB); text as text; anything else as " +
      "an embedded file (up to 25 MB). Media is fetched from Meta on demand (only the rare " +
      "file Meta cannot hand over that way is kept, up to 2 MB), so an old attachment Meta " +
      "has expired can fail.\n\n" +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: { message_id: { type: "string", description: "The message's `id`." } },
      required: ["message_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const id = requiredString(args, "message_id");
        const file = await (await (await bridge()).client()).fetchBytes(
          `/attachment?${new URLSearchParams({ id })}`,
        );
        const mimeType = file.mimeType.split(";")[0]!.trim();
        const meta = { message_id: id, name: file.fileName, mime_type: mimeType, size_bytes: file.data.length };
        if (mimeType.startsWith("image/") && file.data.length <= BOUNDED_IMAGE_BYTES) {
          return ok(meta, [{ type: "image", data: file.data.toString("base64"), mimeType }]);
        }
        if (mimeType.startsWith("text/")) {
          return ok(meta, [{ type: "text", text: file.data.toString("utf8") }]);
        }
        return ok(meta, [
          {
            type: "resource",
            resource: {
              uri: `messenger://attachment/${encodeURIComponent(id)}`,
              mimeType,
              blob: file.data.toString("base64"),
            },
          },
        ]);
      }),
  };
}

// ---- admin ------------------------------------------------------------------

interface StepPayload {
  flow: string;
  type: string;
  step_id: string;
  instructions: string;
  fields?: unknown[];
  cookies?: string[];
  cookies_url?: string;
  display?: { type: string; data?: string };
  images?: Array<{ mime_type: string; base64: string }>;
  account?: { id: string; name: string };
  unsupported?: string;
  working?: boolean;
}

const NEXT: Record<string, string> = {
  user_input:
    "Call messenger_login_submit with `input` holding each field's value by its `id`. To leave an " +
    'optional field empty (skipping the PIN), name it with an empty value: {"input":{"pin":""}}. ' +
    "A call with no input sends nothing; it shows this step again.",
  cookies:
    "Sign in at `cookies_url` in a browser, copy each named cookie's value, and call " +
    "messenger_login_submit with `input` mapping cookie name to value.",
  display_and_wait:
    "Do what `instructions` says (usually: approve the login on a phone already signed in to " +
    "Facebook), then call messenger_login_submit with no input; each call waits a little and " +
    "returns, so call it again until the step moves.",
  working:
    "Meta is still processing the answer, which was sent once and will not be resent. Call " +
    "messenger_login_submit with NO input to get the result; do not type the value again.",
  complete: "Logged in. The bridge is connecting and backfilling recent chats.",
};

async function stepResult(b: MessengerBridge, step: StepPayload): Promise<ToolResult> {
  const { images, ...rest } = step;
  let saved: boolean | undefined;
  if (step.type === "complete") {
    try {
      await b.snapshot();
      saved = true;
    } catch {
      saved = false;
    }
  }
  const payload = {
    ...rest,
    next: step.unsupported ?? NEXT[step.type] ?? "Unknown step type.",
    ...(saved === undefined ? {} : { saved }),
  };
  return ok(
    payload,
    (images ?? []).map((img) => ({ type: "image" as const, data: img.base64, mimeType: img.mime_type })),
  );
}

const CREDENTIAL_WARNING =
  "WHO RUNS THIS: a human, from strad's console playground on the admin slug. The " +
  "values typed into a step — a password, a code, a PIN, cookies — are the account; " +
  "an agent must never ask a person to paste them into a chat, and none is ever " +
  "logged or returned.";

function loginStartTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "messenger_login_start",
    description:
      "Begin logging this bridge in to a Facebook account, and return the first step. Flows: " +
      '"android" (default) and "ios" sign in the way the Messenger phone apps do — email or ' +
      "phone and password, then whatever Meta asks (a code, an approval on another device) — " +
      "and register as a device of their own; \"cookies\" adopts a browser's facebook.com " +
      "session instead. After the account step, Meta may ask for the 6-digit secure-storage " +
      'PIN that restores end-to-end encrypted history; submit {"input":{"pin":""}} to skip. ' +
      "Continue each step with messenger_login_submit. Refused while an account is connected " +
      "(messenger_logout first); an account Meta has ended (`BAD_CREDENTIALS` in " +
      "messenger_status) does not block it — logging in to the same account replaces it. " +
      "Starting again abandons a login in progress.\n\n" +
      CREDENTIAL_WARNING +
      "\n\n" +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        flow: { type: "string", enum: ["android", "ios", "cookies"], description: 'Default "android".' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const flow = optionalString(args, "flow") ?? "android";
        const b = await bridge();
        const step = await (await b.client()).request<StepPayload>("POST", "/login/start", { flow });
        return stepResult(b, step);
      }),
  };
}

function loginSubmitTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "messenger_login_submit",
    description:
      "Answer the current login step and return the next one. `input` maps each field's `id` " +
      "(or, for a cookies step, each cookie's name) to its value; omit it for a step of type " +
      '`display_and_wait`. A step of type "complete" means logged in, and `saved: true` that ' +
      "the login is already in durable storage. A failed step ends the login: start again.\n\n" +
      "Some steps take Meta longer than a call may wait (restoring encrypted history can take a " +
      'minute). Then this returns type "working": the answer was sent ONCE and is still being ' +
      "processed. Call this again with NO input to get the result. A call with no input never " +
      "sends anything to Meta, and an answer sent while one is still working is refused rather " +
      "than forwarded, so a PIN is never submitted twice by a retry. To submit an empty value " +
      '(skipping the PIN), name the field: {"input":{"pin":""}}.\n\n' +
      CREDENTIAL_WARNING,
    inputSchema: {
      type: "object",
      properties: {
        input: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Field id → value.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const raw = args.input;
        if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) {
          throw new ArgError("`input` must be an object of field id → string value.");
        }
        const input: Record<string, string> = {};
        for (const [k, v] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
          if (typeof v !== "string") throw new ArgError(`\`input.${k}\` must be a string.`);
          input[k] = v;
        }
        const b = await bridge();
        const step = await (await b.client()).request<StepPayload>("POST", "/login/submit", { input });
        return stepResult(b, step);
      }),
  };
}

function loginCancelTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "messenger_login_cancel",
    description:
      "Abandon a login in progress. A connected account is unaffected. Refused while a typed " +
      "answer is still with Meta (a step that answered `working`): it cannot be called back, so " +
      "collect its result with messenger_login_submit and no input first.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: () =>
      guard(async () => ok(await (await (await bridge()).client()).request("POST", "/login/cancel"))),
  };
}

function logoutTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "messenger_logout",
    description:
      "Log the bridge out at Meta (this device disappears from the account's logged-in " +
      "devices) and delete everything it holds: the session, the encryption keys, every " +
      "buffered message, and the saved copy in strad's state bucket. Irreversible; the next " +
      'login starts from nothing. Requires {"confirm": true}.',
    inputSchema: {
      type: "object",
      properties: { confirm: { type: "boolean", description: "Must be true." } },
      required: ["confirm"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        if (args.confirm !== true) throw new ArgError('Logging out deletes everything: pass {"confirm": true}.');
        const result = await (await bridge()).logout();
        return ok({ ...result, deleted: true });
      }),
  };
}

const ENTRIES: Array<{ factory: (b: BridgeFactory) => ToolDefinition; groups: ToolGroup[] }> = [
  { factory: statusTool, groups: ["readonly", "admin"] },
  { factory: listThreadsTool, groups: ["readonly", "admin"] },
  { factory: getThreadTool, groups: ["readonly", "admin"] },
  { factory: getMessagesTool, groups: ["readonly", "admin"] },
  { factory: getAttachmentTool, groups: ["readonly", "admin"] },
  { factory: loginStartTool, groups: ["admin"] },
  { factory: loginSubmitTool, groups: ["admin"] },
  { factory: loginCancelTool, groups: ["admin"] },
  { factory: logoutTool, groups: ["admin"] },
];

export function toolDefinitions(bridge: BridgeFactory, groups: ToolGroup[] = ALL_GROUPS): ToolDefinition[] {
  return ENTRIES.filter((e) => e.groups.some((g) => groups.includes(g))).map((e) => e.factory(bridge));
}

export function toolNames(groups: ToolGroup[] = ALL_GROUPS): string[] {
  return toolDefinitions(async () => {
    throw new Error("not used");
  }, groups).map((t) => t.name);
}

export function registerTools(server: Server, bridge: BridgeFactory, groups: ToolGroup[] = ALL_GROUPS): void {
  const tools = toolDefinitions(bridge, groups);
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
    if (!tool) {
      throw new Error(`Unknown tool: ${request.params.name}. This server offers: ${tools.map((t) => t.name).join(", ")}.`);
    }
    const raw = request.params.arguments;
    return tool.handler(raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {});
  });
}
