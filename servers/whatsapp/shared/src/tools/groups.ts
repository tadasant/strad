/**
 * The tools that run a WhatsApp group. The rules behind them (what is
 * rationed, what a retry does, what is read back) are in `../groups.ts`.
 */
import { BridgeError } from "../errors.js";
import {
  MAX_ADDS_PER_CALL,
  MAX_DESCRIPTION_LENGTH,
  MAX_NAME_LENGTH,
  MAX_REVIEWS_PER_CALL,
  PIN_SECONDS,
  type Audience,
  type GroupChanges,
  type PinDuration,
} from "../groups.js";
import {
  args,
  boundedInt,
  guard,
  ok,
  optionalString,
  requiredString,
  UNOFFICIAL,
  type BridgeFactory,
  type ToolDefinition,
} from "./shared.js";

const DEFAULT_MEMBERS = 300;
const MAX_MEMBERS = 1024;

const GROUP_ID = {
  type: "string",
  description:
    'The group\'s chat id, ending in "@g.us", from whatsapp_list_chats or whatsapp_create_group.',
};

const audience = (what: string) => ({
  type: "string",
  enum: ["admins", "everyone"],
  description: `Who can ${what}: "admins" (group admins only) or "everyone" (any member).`,
});

const SETTINGS_SCHEMA = {
  who_can_send: audience("post messages"),
  who_can_edit_info: audience("change the group's name, picture and description"),
  who_can_add_members: audience("add people directly"),
  approve_new_members: {
    type: "boolean",
    description:
      "true: anyone who opens the invite link waits until an admin approves them " +
      "(whatsapp_review_join_requests). false: they join at once.",
  },
};

const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

function optionalBoolean(raw: Record<string, unknown>, key: string): boolean | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new BridgeError(`\`${key}\` must be true or false.`);
  return value;
}

function oneOf<T extends string>(
  raw: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = optionalString(raw, key);
  if (value === undefined) return undefined;
  if (!allowed.includes(value as T)) {
    throw new BridgeError(
      `\`${key}\` must be ${allowed.map((a) => `"${a}"`).join(" or ")}; got "${value}".`,
    );
  }
  return value as T;
}

function stringList(raw: Record<string, unknown>, key: string): string[] {
  const value = raw[key];
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== "string")) {
    throw new BridgeError(`\`${key}\` is required and must be a non-empty array of strings.`);
  }
  return value as string[];
}

const AUDIENCES: readonly Audience[] = ["admins", "everyone"];

function changesOf(raw: Record<string, unknown>): Omit<GroupChanges, "name"> {
  const description = raw.description;
  if (description !== undefined && description !== null && typeof description !== "string") {
    throw new BridgeError("`description` must be a string.");
  }
  const changes: Omit<GroupChanges, "name"> = {
    // "" is a value here: it clears the description.
    description: description ?? undefined,
    who_can_send: oneOf(raw, "who_can_send", AUDIENCES),
    who_can_edit_info: oneOf(raw, "who_can_edit_info", AUDIENCES),
    who_can_add_members: oneOf(raw, "who_can_add_members", AUDIENCES),
    approve_new_members: optionalBoolean(raw, "approve_new_members"),
  };
  return Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
}

export function getGroupTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "whatsapp_get_group",
    description:
      "One WhatsApp group as it is right now: name, description, settings, members with " +
      "their roles, and who is waiting to be let in. Read it before changing a group, and " +
      "to see who from a guest list is already in.\n\n" +
      "- `role`: creator, admin or member. `self_role` is the paired account's own.\n" +
      "- `phone_number` is null when WhatsApp hides it from this account.\n" +
      "- `pending_requests` is null when this account is not an admin, or WhatsApp did not " +
      "answer: null is not \"nobody\".\n" +
      "- `adds_left_today`: what whatsapp_add_group_members will still do today; 0 while WhatsApp's " +
      "rate limit has it stopped.\n" +
      "- `group_admin_enabled` false: the tools that change groups refuse here.\n\n" +
      `${UNOFFICIAL}\n\n` +
      'Example: {"chat_id":"120363012345678901@g.us","name":"Book club","description":null,' +
      '"settings":{"who_can_send":"everyone","who_can_edit_info":"admins",' +
      '"who_can_add_members":"admins","approve_new_members":true},"self_role":"creator",' +
      '"member_count":1,"members":[{"jid":"15551234567@s.whatsapp.net","phone_number":' +
      '"+15551234567","name":"Ada","role":"creator","is_self":true}],"members_truncated":false,' +
      '"pending_requests":[],"group_admin_enabled":true,"adds_left_today":20}',
    inputSchema: {
      type: "object",
      properties: {
        chat_id: GROUP_ID,
        limit: {
          type: "integer",
          description: `How many members to list (1-${MAX_MEMBERS}). Default: ${DEFAULT_MEMBERS}.`,
        },
      },
      required: ["chat_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (raw) =>
      guard(async () => {
        const input = args(raw);
        const chatId = requiredString(input, "chat_id");
        const limit = boundedInt(input, "limit", DEFAULT_MEMBERS, MAX_MEMBERS);
        return ok(await (await (await bridge()).groups()).get(chatId, limit));
      }),
  };
}

export function createGroupTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "whatsapp_create_group",
    description:
      "Create a WhatsApp group owned by the paired account, with its description and " +
      "settings. It starts with nobody else in it: add people with " +
      "whatsapp_add_group_members, or share whatsapp_get_group_invite.\n\n" +
      "Safe to retry with the same name. If this account is already in a group of that " +
      "name, no second one is made: `created` is false and `chat_id` is the existing one. If " +
      "this bridge made it, any setting still missing is applied; otherwise it is left " +
      "alone and `note` says why. `group` is null if it could not be read back.\n\n" +
      "`settings` reports each setting: changed, unchanged, failed, unconfirmed (sent, but " +
      "the group does not show it) or not_attempted. Fix one with whatsapp_update_group. " +
      "One create per half hour and at most 5 tries a day, refused ones included; a create " +
      "asked for sooner is refused with the seconds to wait. Do not plan several at once.\n\n" +
      `${UNOFFICIAL}\n\n` +
      'Example: {"created":true,"chat_id":"120363012345678901@g.us","group":{"chat_id":"120363012345678901@g.us","name":"Book club",' +
      '"description":"First Monday of the month","settings":{"who_can_send":"admins",' +
      '"who_can_edit_info":"admins","who_can_add_members":"admins","approve_new_members":true},' +
      '"self_role":"creator","member_count":1},"settings":[{"setting":"description","status":"changed"}]}',
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: `The group's name, up to ${MAX_NAME_LENGTH} characters.` },
        description: {
          type: "string",
          description: `Shown in the group's info, up to ${MAX_DESCRIPTION_LENGTH} characters.`,
        },
        ...SETTINGS_SCHEMA,
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { ...WRITE, idempotentHint: true },
    handler: (raw) =>
      guard(async () => {
        const input = args(raw);
        const request = { name: requiredString(input, "name"), ...changesOf(input) };
        return ok(await (await (await bridge()).groups()).create(request));
      }),
  };
}

export function updateGroupTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "whatsapp_update_group",
    description:
      "Change a WhatsApp group's name, description or settings. The paired account must be " +
      "an admin. Pass only what should change; what is already so is skipped, so repeating " +
      "a call does nothing. Members see a notice in the chat for most changes.\n\n" +
      "`settings` reports each one: changed (read back from the group), unchanged, failed, " +
      "unconfirmed (sent, but the group does not show it) or not_attempted. One failing " +
      "does not undo the others.\n\n" +
      "Use it to make a group announcement-only (who_can_send: admins), to stop members " +
      "adding people, or to require approval before sharing an invite link.\n\n" +
      `${UNOFFICIAL}\n\n` +
      'Example: {"chat_id":"120363012345678901@g.us","group":{"chat_id":"120363012345678901@g.us","name":"Book club",' +
      '"description":null,"settings":{"who_can_send":"admins","who_can_edit_info":"admins",' +
      '"who_can_add_members":"admins","approve_new_members":true},"self_role":"creator",' +
      '"member_count":12},"settings":[{"setting":"who_can_send","status":"changed"}]}',
    inputSchema: {
      type: "object",
      properties: {
        chat_id: GROUP_ID,
        name: { type: "string", description: `A new name, up to ${MAX_NAME_LENGTH} characters.` },
        description: {
          type: "string",
          description: `A new description, up to ${MAX_DESCRIPTION_LENGTH} characters. "" removes it.`,
        },
        ...SETTINGS_SCHEMA,
      },
      required: ["chat_id"],
      additionalProperties: false,
    },
    annotations: { ...WRITE, idempotentHint: true },
    handler: (raw) =>
      guard(async () => {
        const input = args(raw);
        const name = optionalString(input, "name");
        const changes = { ...(name !== undefined ? { name } : {}), ...changesOf(input) };
        const chatId = requiredString(input, "chat_id");
        return ok(await (await (await bridge()).groups()).update(chatId, changes));
      }),
  };
}

export function addGroupMembersTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "whatsapp_add_group_members",
    description:
      "Add REAL PEOPLE to a WhatsApp group by phone number. Each is notified at once. Add " +
      "only people who agreed to it.\n\n" +
      "THE RISKIEST TOOL HERE FOR THE ACCOUNT: adding people who have not saved its number " +
      "is a likely trigger for reports and a ban. For more than a few, prefer the invite link " +
      "(whatsapp_get_group_invite) with approve_new_members on. Capped at 5 in ten minutes, " +
      "10 an hour, 20 a day, failures included. A call can take a minute or more.\n\n" +
      "Everyone gets a `status`:\n" +
      "- added; already_member\n" +
      "- invite_needed: privacy settings block it; send the invite link privately\n" +
      "- recently_left, left_after_add: they left; never re-added\n" +
      "- blocked, not_on_whatsapp, failed: see `detail`\n" +
      "- unknown: not confirmed; retrying is safe\n" +
      "- not_attempted: a cap or stop came first; see `stopped_reason`, " +
      "`retry_after_seconds`\n\n" +
      "Safe to retry: members and settled refusals are skipped.\n\n" +
      `${UNOFFICIAL}\n\n` +
      'Example: {"chat_id":"120363012345678901@g.us","group_name":"Book club","results":' +
      '[{"phone_number":"+15551234567","status":"added"}],"stopped_reason":null,' +
      '"retry_after_seconds":null,"adds_left_today":19}',
    inputSchema: {
      type: "object",
      properties: {
        chat_id: GROUP_ID,
        phone_numbers: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: MAX_ADDS_PER_CALL,
          description:
            `1 to ${MAX_ADDS_PER_CALL} numbers, each with "+" and the country code, e.g. ` +
            `["+15551234567"]. A number without "+" is refused: guessing its country would ` +
            `add a stranger.`,
        },
      },
      required: ["chat_id", "phone_numbers"],
      additionalProperties: false,
    },
    annotations: { ...WRITE, idempotentHint: true },
    handler: (raw) =>
      guard(async () => {
        const input = args(raw);
        const chatId = requiredString(input, "chat_id");
        const numbers = stringList(input, "phone_numbers");
        return ok(await (await (await bridge()).groups()).add(chatId, numbers));
      }),
  };
}

export function setGroupAdminTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "whatsapp_set_group_admin",
    description:
      "Make a member of a WhatsApp group an admin, or take it away. An admin can do " +
      "anything in the group: post, add and remove people, change it, and remove other " +
      "admins. The person must already be a member, and the paired account an admin.\n\n" +
      "Repeating a call is safe: `changed` is false when they already have that role. The " +
      "creator, and the paired account itself, cannot be demoted here.\n\n" +
      `${UNOFFICIAL}\n\n` +
      'Example: {"chat_id":"120363012345678901@g.us","member":{"jid":"15551234567@s.whatsapp.net",' +
      '"phone_number":"+15551234567","name":"Ada","role":"admin","is_self":false},"changed":true}',
    inputSchema: {
      type: "object",
      properties: {
        chat_id: GROUP_ID,
        member: {
          type: "string",
          description: 'Their phone number ("+15551234567"), or their `jid` from whatsapp_get_group.',
        },
        admin: {
          type: "boolean",
          description: "true (default) makes them an admin; false makes them an ordinary member.",
        },
      },
      required: ["chat_id", "member"],
      additionalProperties: false,
    },
    annotations: { ...WRITE, idempotentHint: true },
    handler: (raw) =>
      guard(async () => {
        const input = args(raw);
        const chatId = requiredString(input, "chat_id");
        const member = requiredString(input, "member");
        const admin = optionalBoolean(input, "admin") ?? true;
        return ok(await (await (await bridge()).groups()).setAdmin(chatId, member, admin));
      }),
  };
}

export function reviewJoinRequestsTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "whatsapp_review_join_requests",
    description:
      "Let people into a WhatsApp group, or turn them away, after they opened its invite " +
      "link. The people waiting are `pending_requests` in whatsapp_get_group; they exist " +
      "only while approve_new_members is on. Check each one against the list of people who " +
      "should be there: a link can be forwarded to anyone.\n\n" +
      "Each requester gets a `status`: approved, rejected, already_member, " +
      "no_pending_request (nothing is waiting under that number or jid), failed, or unknown " +
      "(not confirmed; repeating is safe). `still_pending` counts who is left.\n\n" +
      `${UNOFFICIAL}\n\n` +
      'Example: {"chat_id":"120363012345678901@g.us","decision":"approve","results":' +
      '[{"requester":"+15551234567","status":"approved"}],"still_pending":0}',
    inputSchema: {
      type: "object",
      properties: {
        chat_id: GROUP_ID,
        requesters: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: MAX_REVIEWS_PER_CALL,
          description:
            `1 to ${MAX_REVIEWS_PER_CALL} of the people waiting, each by \`jid\` or ` +
            '`phone_number` from pending_requests, e.g. ["+15551234567"].',
        },
        decision: {
          type: "string",
          enum: ["approve", "reject"],
          description: '"approve" adds them to the group; "reject" drops the request.',
        },
      },
      required: ["chat_id", "requesters", "decision"],
      additionalProperties: false,
    },
    annotations: { ...WRITE, idempotentHint: true },
    handler: (raw) =>
      guard(async () => {
        const input = args(raw);
        const chatId = requiredString(input, "chat_id");
        const requesters = stringList(input, "requesters");
        requiredString(input, "decision");
        const decision = oneOf(input, "decision", ["approve", "reject"] as const)!;
        return ok(await (await (await bridge()).groups()).review(chatId, requesters, decision));
      }),
  };
}

export function getGroupInviteTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "whatsapp_get_group_invite",
    description:
      "A WhatsApp group's invite link. The paired account must be an admin. ANYONE WITH " +
      "THE LINK CAN JOIN, or ask to, so treat it like a password: send it privately, and " +
      "keep it off public pages. While `approve_new_members` is false they join with no " +
      "check; turn it on with whatsapp_update_group before sharing the link.\n\n" +
      "It is the way in for people whose privacy settings block being added, and the safer " +
      "way to bring in many people, because each one chooses to join. The link stays the " +
      "same until revoked with whatsapp_revoke_group_invite.\n\n" +
      `${UNOFFICIAL}\n\n` +
      'Example: {"chat_id":"120363012345678901@g.us","group_name":"Book club","invite_link":' +
      '"https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv","approve_new_members":true}',
    inputSchema: {
      type: "object",
      properties: { chat_id: GROUP_ID },
      required: ["chat_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (raw) =>
      guard(async () => {
        const chatId = requiredString(args(raw), "chat_id");
        return ok(await (await (await bridge()).groups()).invite(chatId));
      }),
  };
}

export function revokeGroupInviteTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "whatsapp_revoke_group_invite",
    description:
      "Kill a WhatsApp group's invite link and get a new one. Everyone still holding the " +
      "old link can no longer use it, including people it was meant for; current members " +
      "stay. Irreversible. Use it when a link has leaked.\n\n" +
      "Name the link to revoke. If it is not THIS group's current link, nothing is revoked " +
      "and `revoked` is false, so a retry cannot kill the replacement. `revoked` false does " +
      "not mean the link is dead: it may belong to another group.\n\n" +
      `${UNOFFICIAL}\n\n` +
      'Example: {"chat_id":"120363012345678901@g.us","revoked":true,"invite_link":' +
      '"https://chat.whatsapp.com/ZyXwVuTsRqPoNmLkJiHgFe"}',
    inputSchema: {
      type: "object",
      properties: {
        chat_id: GROUP_ID,
        invite_link: {
          type: "string",
          description: "The link to revoke, as whatsapp_get_group_invite returned it.",
        },
      },
      required: ["chat_id", "invite_link"],
      additionalProperties: false,
    },
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    handler: (raw) =>
      guard(async () => {
        const input = args(raw);
        const chatId = requiredString(input, "chat_id");
        const link = requiredString(input, "invite_link");
        return ok(await (await (await bridge()).groups()).revokeInvite(chatId, link));
      }),
  };
}

export function pinMessageTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "whatsapp_pin_message",
    description:
      "Pin a message to the top of a WhatsApp group for everyone, or unpin it. The paired " +
      "account must be an admin. Send the message first with whatsapp_send_message and pass " +
      "the `id` it returns. WhatsApp shows a notice in the chat, and it counts toward the " +
      "sending limits (6 a minute, 60 an hour).\n\n" +
      "A pin EXPIRES after 24 hours, 7 days or 30 days: `pinned_until` says when, and " +
      "keeping it up means pinning again. Someone who joins later may not see a message " +
      "sent before they joined, pinned or not, so put what they must know in the group's " +
      "description too.\n\n" +
      "`pinned` reports what was sent; WhatsApp gives no way to read pins back. Repeating a " +
      "call is safe.\n\n" +
      `${UNOFFICIAL}\n\n` +
      'Example: {"chat_id":"120363012345678901@g.us","message_id":"3EB0A1B2C3D4E5F6",' +
      '"pinned":true,"pinned_until":1792592000}',
    inputSchema: {
      type: "object",
      properties: {
        chat_id: GROUP_ID,
        message_id: {
          type: "string",
          description: "An `id` from whatsapp_send_message or whatsapp_get_messages, in this group.",
        },
        duration: {
          type: "string",
          enum: Object.keys(PIN_SECONDS),
          description: 'How long it stays pinned: "24h", "7d" or "30d" (default).',
        },
        pinned: { type: "boolean", description: "true (default) pins it; false takes the pin off." },
      },
      required: ["chat_id", "message_id"],
      additionalProperties: false,
    },
    annotations: { ...WRITE, idempotentHint: true },
    handler: (raw) =>
      guard(async () => {
        const input = args(raw);
        return ok(
          await (
            await bridge()
          ).pinMessage({
            chat_id: requiredString(input, "chat_id"),
            message_id: requiredString(input, "message_id"),
            duration: oneOf(input, "duration", Object.keys(PIN_SECONDS) as PinDuration[]) ?? "30d",
            pinned: optionalBoolean(input, "pinned") ?? true,
          }),
        );
      }),
  };
}
