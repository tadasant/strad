/**
 * Group administration: create a group, set it up, add people, let people in,
 * hand out and revoke its invite link, pin a message.
 *
 * Every write here lands on real people and is made by an unofficial client,
 * so five rules shape the whole file:
 *
 *   OFF BY DEFAULT. Nothing is written unless WHATSAPP_GROUP_ADMIN_ENABLED is
 *   `true` in this container. The gateway's `tools:` policy decides what a slug
 *   may call, but a slug with no allow list gets every tool the server has, so
 *   an account nobody meant to run groups on would otherwise get these the day
 *   the image is deployed.
 *
 *   READ BEFORE, READ AFTER. Baileys answers a query that timed out with
 *   `undefined` and most of its group calls ignore that, so "it returned" is
 *   not "it happened". Each write compares against the group as WhatsApp has
 *   it, skips what is already so, and reads the group back.
 *
 *   CREATES ARE SPACED. A run of new groups is what bulk automation looks like.
 *   Creates are half an hour apart and capped per day, in the same ledger.
 *
 *   ONE AT A TIME. All group writes share one chain, so two calls cannot both
 *   find no group of that name, or both find a person missing.
 *
 *   ADDS ARE RATIONED. Adding people who do not have the number saved is what
 *   gets a number reported and banned. Adds are spaced, capped per ten minutes,
 *   hour and day in a ledger that survives a restart, never repeated at someone
 *   who left or whose settings refused it, and stopped by WhatsApp's own rate
 *   limit.
 */
import { BridgeError } from "./errors.js";
import { errMessage, logWarning } from "./logging.js";
import {
  isGroupJid,
  isLidJid,
  isPhoneJid,
  normalizeJid,
  type SelfIdentity,
} from "./normalize.js";
import type { GroupMetadata, GroupParticipant, JoinRequest, WaSocket } from "./socket.js";

// --- limits -------------------------------------------------------------------------

export interface GroupLimits {
  /** Gap between two group writes. */
  writeGapMs: number;
  /** Gap between two adds, plus up to `addJitterMs`. */
  addGapMs: number;
  addJitterMs: number;
  addsPerTenMinutes: number;
  addsPerHour: number;
  addsPerDay: number;
  /** Gap between two creates, refused ones included. */
  createGapMs: number;
  createsPerDay: number;
  /** No new add is started this long after the call arrived. */
  addCallBudgetMs: number;
  /** How long one query is waited for. Baileys itself waits a minute. */
  askTimeoutMs: number;
  /** A write that queued behind others for longer than this is dropped, unsent. */
  queueWaitMs: number;
  /** How long every group write stops after WhatsApp says "rate limit". */
  cooldownMs: number;
  /** How long an unconfirmed create blocks another of the same name, at least: `createGapMs` if that is longer. */
  pendingCreateMs: number;
}

export const DEFAULT_GROUP_LIMITS: GroupLimits = {
  writeGapMs: 1_500,
  addGapMs: 8_000,
  addJitterMs: 4_000,
  addsPerTenMinutes: 5,
  addsPerHour: 10,
  addsPerDay: 20,
  createGapMs: 30 * 60_000,
  createsPerDay: 5,
  // With one slow add after it, still inside the gateway's 120 s.
  addCallBudgetMs: 45_000,
  askTimeoutMs: 15_000,
  queueWaitMs: 30_000,
  cooldownMs: 6 * 3_600_000,
  pendingCreateMs: 5 * 60_000,
};

export const MAX_ADDS_PER_CALL = 5;
export const MAX_REVIEWS_PER_CALL = 20;
export const MAX_NAME_LENGTH = 100;
export const MAX_DESCRIPTION_LENGTH = 2048;
/** WhatsApp's own ceiling on a group. */
const MAX_GROUP_SIZE = 1024;
const PEOPLE_KEEP = 5_000;
const CREATES_KEEP = 50;
const DAY_MS = 86_400_000;
/** WhatsApp stamps a group's creation in seconds, on its own clock. */
const CLOCK_SLACK_MS = 60_000;
const NOT_READ_BACK =
  "The group could not be read back just now, so `group` is null. Check it with whatsapp_get_group.";

export const PIN_SECONDS = { "24h": 86_400, "7d": 604_800, "30d": 2_592_000 } as const;
export type PinDuration = keyof typeof PIN_SECONDS;

// --- what is remembered across a restart ------------------------------------------------

export type AddStatus =
  | "added"
  | "already_member"
  | "invite_needed"
  | "recently_left"
  | "left_after_add"
  | "blocked"
  | "not_on_whatsapp"
  | "failed"
  | "unknown"
  | "not_attempted";

export interface GroupLedger {
  /** When each add was attempted (ms), for the caps. */
  adds: number[];
  cooldown_until: number;
  /** When each create was attempted (ms), refused ones included, for the cap and the gap. */
  create_attempts: number[];
  /** `id` is null while WhatsApp has not confirmed the create. */
  creates: { name: string; id: string | null; at: number }[];
  /** `{group}|{digits as given}` → how the last attempt ended. */
  people: [string, PersonRecord][];
}

interface PersonRecord {
  status: AddStatus | "attempting";
  at: number;
  /**
   * The phone JID WhatsApp files this number under, when it is not the number
   * as given: Brazil's ninth digit, for one. The group lists them by this.
   */
  jid?: string;
}

// --- the tools' shapes --------------------------------------------------------------------

export type Audience = "admins" | "everyone";

export interface GroupSettings {
  who_can_send: Audience;
  who_can_edit_info: Audience;
  who_can_add_members: Audience;
  approve_new_members: boolean;
}

export interface GroupChanges extends Partial<GroupSettings> {
  name?: string;
  description?: string;
}

export interface GroupMember {
  jid: string;
  phone_number: string | null;
  name: string | null;
  role: "creator" | "admin" | "member";
  is_self: boolean;
}

export interface PendingRequest {
  jid: string;
  phone_number: string | null;
  name: string | null;
  requested_at: number | null;
}

export interface GroupView {
  chat_id: string;
  name: string;
  description: string | null;
  settings: GroupSettings;
  self_role: GroupMember["role"] | "not_a_member";
  member_count: number;
}

export interface GroupDetail extends GroupView {
  members: GroupMember[];
  members_truncated: boolean;
  /** Null when this account is not an admin, or WhatsApp did not answer. */
  pending_requests: PendingRequest[] | null;
  group_admin_enabled: boolean;
  adds_left_today: number;
}

export interface SettingResult {
  setting: keyof GroupChanges;
  status: "changed" | "unchanged" | "failed" | "unconfirmed" | "not_attempted";
  detail?: string;
}

export interface AddResult {
  phone_number: string;
  status: AddStatus;
  detail?: string;
}

export interface AddOutcome {
  chat_id: string;
  group_name: string;
  results: AddResult[];
  /** Why the call stopped before everyone was tried, or null. */
  stopped_reason: string | null;
  retry_after_seconds: number | null;
  adds_left_today: number;
}

export interface CreateOutcome {
  created: boolean;
  chat_id: string;
  note?: string;
  /** Null when the group could not be read back; `chat_id` still names it. */
  group: GroupView | null;
  settings: SettingResult[];
}

/** What the bridge lends this file. */
export interface GroupHost {
  enabled: boolean;
  /** The live socket; throws a BridgeError when there is none. */
  socket(): WaSocket;
  self(): SelfIdentity;
  clock(): number;
  sleep(ms: number): Promise<void>;
  /** Write the ledger (and whatever else is dirty). Rejects when it could not. */
  persist(): Promise<void>;
  learnGroup(group: GroupMetadata): void;
  learnLid(lid: string, pn: string): void;
  phoneOf(lid: string): string | undefined;
  nameOf(jid: string): string | undefined;
}

// --- reading WhatsApp's answers ------------------------------------------------------------

/**
 * The code WhatsApp REFUSED a query with, or undefined when the failure is not
 * a refusal: a timeout or a dropped socket, after which the write may have
 * been applied. Baileys carries a refusal's code as a Boom's `data` (its
 * `output.statusCode` is then a meaningless 500), or the error node itself.
 */
export function refusalCode(err: unknown): number | undefined {
  const data = (err as { data?: unknown } | undefined)?.data;
  if (typeof data === "number" && Number.isFinite(data)) return data;
  const code = Number((data as { attrs?: { code?: unknown } } | undefined)?.attrs?.code);
  if (Number.isFinite(code) && code > 0) return code;
  return /rate-overlimit/i.test(errMessage(err)) ? 429 : undefined;
}

function refusalText(code: number): string {
  switch (code) {
    case 401:
    case 403:
      return `WhatsApp refused it (${code}): this account is not allowed to, usually because it is not an admin of the group`;
    case 404:
      return "WhatsApp says the group does not exist (404)";
    case 406:
      return "WhatsApp did not accept the value (406), usually because it is too long";
    case 429:
      return "WhatsApp is rate-limiting this account (429)";
    default:
      return `WhatsApp refused it (${code})`;
  }
}

const describe = (err: unknown): string => {
  if (err instanceof BridgeError) return err.message;
  const code = refusalCode(err);
  return code !== undefined
    ? refusalText(code)
    : `WhatsApp did not confirm it (${errMessage(err)})`;
};

const ADD_DETAIL: Partial<Record<AddStatus, string>> = {
  invite_needed:
    "Their privacy settings stop this account adding them. Send them the invite link " +
    "(whatsapp_get_group_invite) privately, from someone they know. Not tried again.",
  recently_left:
    "They left this group recently, so WhatsApp refuses to add them back. Do not retry; " +
    "they can come back with the invite link.",
  left_after_add:
    "Was in this group before and is not shown in it any more: they left or were removed. Not added " +
    "again. If they want back in, send them the invite link.",
  blocked: "WhatsApp refused this person (401), usually because they blocked this account.",
  not_on_whatsapp: "No WhatsApp account has this number. Check it with them.",
  unknown:
    "WhatsApp did not confirm the add, and the group does not show them yet. Calling " +
    "again is safe: the group is checked first.",
};

function addStatusOf(code: string): AddStatus {
  switch (code) {
    case "200":
      return "added";
    case "409":
      return "already_member";
    case "403":
      return "invite_needed";
    case "408":
      return "recently_left";
    case "401":
      return "blocked";
    case "404":
      return "not_on_whatsapp";
    default:
      return "failed";
  }
}

/** Outcomes that stand: the person is not tried in this group again. */
const FINAL = new Set<string>(["added", "invite_needed", "recently_left", "blocked"]);

/**
 * The "+" is required. "5551234567" is a US number to the person typing it and
 * a Brazilian one to WhatsApp, and here a wrong guess adds a stranger.
 */
export function parsePhone(raw: string): string {
  const compact = raw.replace(/[\s().-]/g, "");
  if (!/^\+[1-9]\d{7,14}$/.test(compact)) {
    throw new BridgeError(
      `"${raw}" is not a full phone number. Use "+", the country code and the ` +
        `number, e.g. "+15551234567".`,
    );
  }
  return compact.slice(1);
}

const phoneJid = (digits: string): string => `${digits}@s.whatsapp.net`;
const plus = (jid: string): string => `+${jid.split("@")[0]}`;
const sameName = (a: string, b: string): boolean =>
  a.normalize("NFC").trim() === b.normalize("NFC").trim();

export class GroupAdmin {
  private ledger: GroupLedger = emptyLedger();
  private chain: Promise<unknown> = Promise.resolve();
  private lastWriteAt = Number.NEGATIVE_INFINITY;
  private lastAddAt = Number.NEGATIVE_INFINITY;
  /** Bumped when the account's state is wiped: work begun before it may not write after. */
  private epoch = 0;
  private runEpoch = 0;

  constructor(
    private readonly host: GroupHost,
    private readonly limits: GroupLimits = DEFAULT_GROUP_LIMITS,
  ) {}

  // --- the ledger -----------------------------------------------------------------------

  load(saved: GroupLedger | undefined): void {
    this.ledger = saved ? { ...emptyLedger(), ...saved } : emptyLedger();
  }

  snapshot(): GroupLedger {
    return this.ledger;
  }

  /** The account was unlinked, or replaced by another. */
  clear(): void {
    this.epoch++;
    this.ledger = emptyLedger();
  }

  private stale(): boolean {
    return this.runEpoch !== this.epoch;
  }

  /** Save the ledger if it still belongs to this account; a failure is logged. */
  private async save(): Promise<void> {
    if (this.stale()) return;
    await this.host.persist().catch((err: unknown) =>
      logWarning(`groups: could not save the group record: ${errMessage(err)}`),
    );
  }

  private async record(): Promise<void> {
    if (this.stale()) throw unlinked();
    try {
      await this.host.persist();
    } catch (err) {
      throw new BridgeError(
        `Could not save this bridge's record of what it is about to do ` +
          `(${errMessage(err)}), so nothing more was sent to WhatsApp. That record is what ` +
          `keeps a retry from repeating it. Retry the call.`,
      );
    }
  }

  private personKey = (chatId: string, digits: string): string => `${chatId}|${digits}`;

  private person(key: string): PersonRecord | undefined {
    return this.ledger.people.find(([k]) => k === key)?.[1];
  }

  private setPerson(key: string, status: AddStatus | "attempting", jid?: string): void {
    if (this.stale()) return;
    const known = jid ?? this.person(key)?.jid;
    const people = this.ledger.people.filter(([k]) => k !== key);
    people.push([key, { status, at: this.host.clock(), ...(known ? { jid: known } : {}) }]);
    this.ledger.people = people.slice(-PEOPLE_KEEP);
  }

  /**
   * How this person's add in this group was settled, whichever way their number
   * was written then. Undefined when it was not.
   */
  private settledAs(chatId: string, digits: string, filedAs?: string): AddStatus | undefined {
    const jids = new Set([phoneJid(digits), ...(filedAs ? [filedAs] : [])]);
    for (const [key, { status, jid }] of this.ledger.people) {
      if (!FINAL.has(status) || !key.startsWith(`${chatId}|`)) continue;
      if (jids.has(phoneJid(key.slice(chatId.length + 1))) || (jid && jids.has(jid))) {
        return status === "added" ? "left_after_add" : (status as AddStatus);
      }
    }
    return undefined;
  }

  /** Every "+number" this person may be listed under: as given, and as WhatsApp files it. */
  private phonesOf(digits: string): Set<string> {
    const phones = new Set([`+${digits}`]);
    for (const [key, { jid }] of this.ledger.people) {
      if (jid && key.endsWith(`|${digits}`)) phones.add(plus(jid));
    }
    return phones;
  }

  /** Milliseconds until one more add is allowed; 0 when it is allowed now. */
  private addWait(): number {
    const now = this.host.clock();
    this.ledger.adds = this.ledger.adds.filter((t) => now - t < DAY_MS);
    const adds = this.ledger.adds;
    const until = (count: number, windowMs: number): number => {
      const within = adds.filter((t) => now - t < windowMs);
      return within.length < count ? 0 : within[within.length - count]! + windowMs - now;
    };
    return Math.max(
      until(this.limits.addsPerTenMinutes, 600_000),
      until(this.limits.addsPerHour, 3_600_000),
      until(this.limits.addsPerDay, DAY_MS),
    );
  }

  /** Milliseconds until another create may be sent; 0 when it may be sent now. */
  private createWait(): number {
    const now = this.host.clock();
    const today = this.ledger.create_attempts.filter((t) => now - t < DAY_MS);
    const last = today.at(-1) ?? Number.NEGATIVE_INFINITY;
    // With the day's creates used up, the one that has to age out first.
    const capped = today.at(-this.limits.createsPerDay) ?? Number.NEGATIVE_INFINITY;
    return Math.max(0, last + this.limits.createGapMs - now, capped + DAY_MS - now);
  }

  private addsLeftToday(): number {
    if (this.cooling()) return 0;
    const now = this.host.clock();
    const used = this.ledger.adds.filter((t) => now - t < DAY_MS).length;
    return Math.max(0, this.limits.addsPerDay - used);
  }

  // --- the guards every write passes ---------------------------------------------------------

  /** One group write at a time, whichever tool asked. */
  private write<T>(work: (askedAt: number) => Promise<T>, { duringCooldown = false } = {}): Promise<T> {
    if (!this.host.enabled) {
      throw new BridgeError(
        "Running groups is switched off for this WhatsApp account, so nothing was " +
          "changed. An operator turns it on by setting WHATSAPP_GROUP_ADMIN_ENABLED to " +
          '"true" on this account\'s slug and redeploying.',
      );
    }
    const askedAt = this.host.clock();
    const next = this.chain.then(async () => {
      // The caller of a long-queued write has likely given up on it, and a
      // change nobody is waiting for should not happen behind their back.
      if (this.host.clock() - askedAt > this.limits.queueWaitMs) {
        throw new BridgeError(
          "Other group changes were still running, so this one was dropped before " +
            "anything was sent. Make group changes one call at a time, and retry this one.",
        );
      }
      this.runEpoch = this.epoch;
      const wait = this.ledger.cooldown_until - this.host.clock();
      if (wait > 0 && !duringCooldown) {
        throw new BridgeError(
          `WhatsApp rate-limited this account, so group changes are stopped for ` +
            `another ${Math.ceil(wait / 60_000)} minute(s). Do not work around it: ` +
            `pushing on is how the number gets banned.`,
        );
      }
      return work(askedAt);
    });
    this.chain = next.catch(() => {});
    return next;
  }

  /** One group mutation, spaced from the last, on whichever socket is live. */
  private async mutate<T>(run: (socket: WaSocket) => Promise<T>): Promise<T> {
    const gap = this.lastWriteAt + this.limits.writeGapMs - this.host.clock();
    if (gap > 0) await this.host.sleep(gap);
    try {
      return await this.ask(run);
    } finally {
      this.lastWriteAt = this.host.clock();
    }
  }

  /**
   * The one way this file talks to WhatsApp. A rate limit on any query, a read
   * included, starts the cooldown; an answer is not waited for past
   * `askTimeoutMs`; and one that arrives after the account was unlinked is
   * thrown away rather than written down.
   */
  private async ask<T>(run: (socket: WaSocket) => Promise<T>): Promise<T> {
    const epoch = this.epoch;
    let timer: NodeJS.Timeout | undefined;
    try {
      const work = run(this.host.socket());
      let waiting = true;
      // Nobody is waiting for a late answer, but a late rate limit still counts.
      work.catch((err: unknown) => {
        if (!waiting && epoch === this.epoch && refusalCode(err) === 429) void this.coolDown();
      });
      const result = await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            waiting = false;
            reject(new Error("no answer from WhatsApp in time"));
          }, this.limits.askTimeoutMs);
        }),
      ]);
      if (epoch !== this.epoch) throw unlinked();
      return result;
    } catch (err) {
      if (epoch !== this.epoch) throw unlinked();
      if (refusalCode(err) === 429) await this.coolDown();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** WhatsApp can also refuse one person inside an answer that succeeded. */
  private async heed(answers: { status: string }[]): Promise<void> {
    if (answers.some((a) => a.status === "429")) await this.coolDown();
  }

  private async coolDown(): Promise<void> {
    if (this.cooling()) return;
    this.ledger.cooldown_until = this.host.clock() + this.limits.cooldownMs;
    logWarning("groups: WhatsApp rate-limited this account; group writes stop for a while");
    // The stop holds in memory either way; losing the write only loses it over a restart.
    await this.host.persist().catch(() => {});
  }

  private cooling(): boolean {
    return this.ledger.cooldown_until > this.host.clock();
  }

  private groupId(raw: string): string {
    const id = normalizeJid(raw);
    if (!id || !isGroupJid(id)) {
      throw new BridgeError(
        `"${raw}" is not a group. A group's chat_id ends in "@g.us"; find it with ` +
          `whatsapp_list_chats, or take it from whatsapp_create_group.`,
      );
    }
    return id;
  }

  private async metadata(chatId: string): Promise<GroupMetadata> {
    try {
      const meta = await this.ask((s) => s.groupMetadata(chatId));
      for (const p of meta.participants) this.learnParticipant(p);
      this.host.learnGroup(meta);
      return meta;
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      throw new BridgeError(`Could not read the group ${chatId}: ${describe(err)}.`);
    }
  }

  private learnParticipant(p: GroupParticipant): void {
    const id = normalizeJid(p.id);
    if (!id) return;
    if (isLidJid(id) && p.phoneNumber) this.host.learnLid(id, p.phoneNumber);
    if (isPhoneJid(id) && p.lid) this.host.learnLid(p.lid, id);
  }

  /** The group after a write, or null: a read that fails does not unmake the write. */
  private async viewNow(chatId: string): Promise<GroupView | null> {
    return this.metadata(chatId).then((m) => this.view(m), () => null);
  }

  private async asAdmin(chatId: string): Promise<GroupMetadata> {
    const meta = await this.metadata(chatId);
    const role = this.view(meta).self_role;
    if (role !== "admin" && role !== "creator") {
      throw new BridgeError(
        `This WhatsApp account is ${role === "member" ? "a member, not an admin," : "not a member"} ` +
          `of "${meta.subject}", so it cannot do this. An admin of the group has to make ` +
          `it one, in WhatsApp.`,
      );
    }
    return meta;
  }

  // --- describing a group ---------------------------------------------------------------------

  private phoneFor(jid: string, known?: string | null): string | null {
    const id = normalizeJid(jid);
    const pn = normalizeJid(known);
    if (pn && isPhoneJid(pn)) return pn;
    if (!id) return null;
    return isPhoneJid(id) ? id : (this.host.phoneOf(id) ?? null);
  }

  private member(p: GroupParticipant): GroupMember {
    const jid = normalizeJid(p.id) ?? p.id;
    const pn = this.phoneFor(jid, p.phoneNumber);
    const self = this.host.self();
    const addresses = [jid, pn, normalizeJid(p.lid)].filter((a) => a !== null);
    return {
      jid,
      phone_number: pn ? plus(pn) : null,
      name: (pn ? this.host.nameOf(pn) : undefined) ?? this.host.nameOf(jid) ?? null,
      role: p.admin === "superadmin" ? "creator" : p.admin === "admin" ? "admin" : "member",
      is_self: addresses.some((a) => a === self.jid || a === self.lid),
    };
  }

  private view(meta: GroupMetadata): GroupView {
    const members = meta.participants.map((p) => this.member(p));
    return {
      chat_id: normalizeJid(meta.id) ?? meta.id,
      name: meta.subject ?? "",
      description: meta.desc || null,
      settings: settingsOf(meta),
      self_role: members.find((m) => m.is_self)?.role ?? "not_a_member",
      member_count: members.length,
    };
  }

  /** A phone number ("+…") or a jid, as one of the group's members. */
  private findMember(meta: GroupMetadata, who: string): GroupMember | undefined {
    const members = meta.participants.map((p) => this.member(p));
    const jid = who.includes("@") ? normalizeJid(who) : phoneJid(parsePhone(who));
    if (!jid) return undefined;
    const phones = isPhoneJid(jid) ? this.phonesOf(jid.split("@")[0]!) : new Set<string>();
    return members.find(
      (m) => m.jid === jid || (m.phone_number !== null && phones.has(m.phone_number)),
    );
  }

  private async pending(chatId: string): Promise<PendingRequest[]> {
    const raw: JoinRequest[] = await this.ask((s) => s.listJoinRequests(chatId));
    return raw.map((r) => {
      const jid = normalizeJid(r.jid) ?? r.jid;
      const pn = this.phoneFor(jid, r.phone_number ?? r.participant_pn);
      const at = Number(r.request_time);
      return {
        jid,
        phone_number: pn ? plus(pn) : null,
        name: (pn ? this.host.nameOf(pn) : undefined) ?? this.host.nameOf(jid) ?? null,
        requested_at: Number.isFinite(at) && at > 0 ? at : null,
      };
    });
  }

  // --- the tools ---------------------------------------------------------------------------------

  async get(chatId: string, limit: number): Promise<GroupDetail> {
    const id = this.groupId(chatId);
    const meta = await this.metadata(id);
    const view = this.view(meta);
    let pending: PendingRequest[] | null = null;
    if (view.self_role === "admin" || view.self_role === "creator") {
      pending = await this.pending(id).catch((err: unknown) => {
        logWarning(`groups: could not list join requests: ${errMessage(err)}`);
        return null;
      });
    }
    return {
      ...view,
      members: meta.participants.slice(0, limit).map((p) => this.member(p)),
      members_truncated: meta.participants.length > limit,
      pending_requests: pending,
      group_admin_enabled: this.host.enabled,
      adds_left_today: this.addsLeftToday(),
    };
  }

  /**
   * Create a group, unless this account is already in one of that name.
   *
   * WhatsApp has no idempotency key for a create, so the name is the key: the
   * account's groups are listed first (strictly: a list that did not come back
   * stops the create), and the attempt is written down before it is made. A
   * retry after a lost answer finds the group and finishes setting it up.
   */
  async create(request: { name: string } & Omit<GroupChanges, "name">): Promise<CreateOutcome> {
    const { name: rawName, ...changes } = request;
    const name = checkName(rawName);
    checkDescription(changes.description);
    return this.write(async () => {
      const now = this.host.clock();
      const mine = [...this.ledger.creates].reverse().find((c) => sameName(c.name, name));
      const live = await this.listGroups();
      const existing = async (id: string, note: string, ours = false): Promise<CreateOutcome> => {
        const settings = ours ? await this.apply(id, changes) : [];
        return { created: false, chat_id: id, note, group: await this.viewNow(id), settings };
      };

      const named = live.filter((g) => sameName(g.subject, name));
      const confirmed = named.find((g) => mine !== undefined && mine.id === g.id);
      const recovered =
        mine?.id === null ? await this.madeBy(mine.at, named.map((g) => g.id)) : null;
      if (recovered && mine) {
        mine.id = recovered;
        await this.record();
      }
      const ours = confirmed?.id ?? recovered;
      if (ours) {
        return existing(
          ours,
          "This bridge had already created this group, so no second one was made.",
          true,
        );
      }
      if (named[0]) {
        return existing(
          named[0].id,
          "This account is already in a group with this name, and this bridge has no record " +
            "of creating it. No group was made and this one was not changed. Use " +
            "whatsapp_update_group on it, or pick another name.",
        );
      }
      const renamed = live.find((g) => mine !== undefined && mine.id === g.id);
      if (renamed) {
        return existing(
          renamed.id,
          `This bridge created a group under this name, and it is called ` +
            `"${renamed.subject}" today. No group was made and that one was not changed. Use ` +
            `whatsapp_update_group on it, or pick another name for a new one.`,
        );
      }

      const hold = Math.max(this.limits.pendingCreateMs, this.limits.createGapMs);
      if (mine && mine.id === null && now - mine.at < hold) {
        const wait = Math.ceil(Math.max(mine.at + hold - now, this.createWait()) / 1000);
        throw new BridgeError(
          `A create of "${name}" was sent and never confirmed, and the group is not ` +
            `listed yet. Call again in ${wait}s: making it now could leave two.`,
        );
      }
      this.ledger.create_attempts = this.ledger.create_attempts.filter((t) => now - t < DAY_MS);
      if (this.ledger.create_attempts.length >= this.limits.createsPerDay) {
        throw new BridgeError(
          `Refused: ${this.limits.createsPerDay} groups were already created or tried in the ` +
            `last day. Creating many quickly is how an unofficial client gets banned. Call ` +
            `again in ${Math.ceil(this.createWait() / 1000)}s.`,
        );
      }
      const spacing = this.createWait();
      if (spacing > 0) {
        throw new BridgeError(
          `Nothing was created: this bridge leaves ${Math.round(this.limits.createGapMs / 60_000)} ` +
            `minutes between new groups, because creating several quickly can get the account ` +
            `logged out or banned. Call again in ${Math.ceil(spacing / 1000)}s.`,
        );
      }

      const entry = { name, id: null as string | null, at: now };
      this.ledger.create_attempts.push(now);
      this.ledger.creates = [
        // An unconfirmed attempt that never surfaced is replaced by this one.
        ...this.ledger.creates.filter((c) => c !== mine || c.id !== null),
        entry,
      ].slice(-CREATES_KEEP);
      try {
        await this.record();
      } catch (err) {
        // Nothing was sent, so this attempt must not stand in the retry's way.
        this.ledger.creates = this.ledger.creates.filter((c) => c !== entry);
        this.ledger.create_attempts = this.ledger.create_attempts.filter((t) => t !== now);
        throw err;
      }
      let id: string;
      let sent = false;
      try {
        const made = await this.mutate((s) => {
          sent = true;
          return s.groupCreate(name, []);
        });
        id = normalizeJid(made.id) ?? made.id;
        this.host.learnGroup(made);
      } catch (err) {
        const code = refusalCode(err);
        if ((code !== undefined && code < 500) || err instanceof BridgeError) {
          // Refused, or never sent: there is no group to look for.
          this.ledger.creates = this.ledger.creates.filter((c) => c !== entry);
          // Only what reached WhatsApp counts toward the gap and the cap.
          if (!sent) {
            this.ledger.create_attempts = this.ledger.create_attempts.filter((t) => t !== now);
          }
          await this.save();
          throw new BridgeError(`The group was not created. ${describe(err)}.`);
        }
        const again = await this.listGroups().catch(() => []);
        const made = await this.madeBy(
          now,
          again.filter((g) => sameName(g.subject, name)).map((g) => g.id),
        ).catch(() => null);
        if (!made) {
          throw new BridgeError(
            `WhatsApp did not confirm the group "${name}" (${errMessage(err)}), so it may ` +
              `or may not exist. Call this again with the same name: it looks for the group ` +
              `first, and makes no second one for ` +
              `${Math.round(hold / 60_000)} minutes.`,
          );
        }
        id = made;
      }
      entry.id = id;
      // Not `record()`: the group exists by this point, and a retry finds it by name.
      await this.save();
      const settings = await this.apply(id, changes);
      const group = await this.viewNow(id);
      return {
        created: true,
        chat_id: id,
        ...(group ? {} : { note: NOT_READ_BACK }),
        group,
        settings,
      };
    });
  }

  /**
   * Which of these groups an unconfirmed create at `at` made: one this account
   * created, no earlier than the attempt. Sharing the name is not enough, since
   * somebody may have added the account to theirs in the meantime.
   */
  private async madeBy(at: number, ids: string[]): Promise<string | null> {
    for (const id of ids) {
      const meta = await this.metadata(id);
      const created = (meta.creation ?? 0) * 1000;
      if (this.view(meta).self_role === "creator" && created >= at - CLOCK_SLACK_MS) return id;
    }
    return null;
  }

  private async listGroups(): Promise<{ id: string; subject: string }[]> {
    try {
      return await this.ask((s) => s.listGroups());
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      throw new BridgeError(
        `Could not list this account's groups (${describe(err)}), and without that list ` +
          `a create could duplicate one. Nothing was created. Retry the call.`,
      );
    }
  }

  async update(
    chatId: string,
    changes: GroupChanges,
  ): Promise<{
    chat_id: string;
    note?: string;
    group: GroupView | null;
    settings: SettingResult[];
  }> {
    const id = this.groupId(chatId);
    const wanted = { ...changes };
    if (wanted.name !== undefined) wanted.name = checkName(wanted.name);
    checkDescription(wanted.description);
    if (Object.values(wanted).every((v) => v === undefined)) {
      throw new BridgeError(
        "Nothing to change: pass at least one of name, description, who_can_send, " +
          "who_can_edit_info, who_can_add_members or approve_new_members.",
      );
    }
    return this.write(async () => {
      await this.asAdmin(id);
      const settings = await this.apply(id, wanted);
      const group = await this.viewNow(id);
      // A create of the old name must not find this group and take it over.
      const made = this.ledger.creates.find((c) => c.id === id);
      if (made && group && !sameName(made.name, group.name)) {
        made.name = group.name;
        await this.save();
      }
      return { chat_id: id, ...(group ? {} : { note: NOT_READ_BACK }), group, settings };
    });
  }

  /** Change only what differs, one query per setting, then read the group back. */
  private async apply(chatId: string, changes: GroupChanges): Promise<SettingResult[]> {
    const wanted = (Object.keys(changes) as (keyof GroupChanges)[]).filter(
      (k) => changes[k] !== undefined,
    );
    if (wanted.length === 0) return [];
    let before: GroupMetadata;
    try {
      before = await this.metadata(chatId);
    } catch (err) {
      return wanted.map((setting) => ({
        setting,
        status: "not_attempted" as const,
        detail: errMessage(err),
      }));
    }
    const results: SettingResult[] = [];
    for (const setting of wanted) {
      if (matches(before, setting, changes[setting])) {
        results.push({ setting, status: "unchanged" });
        continue;
      }
      if (this.cooling()) {
        results.push({ setting, status: "not_attempted", detail: refusalText(429) });
        continue;
      }
      try {
        await this.mutate((s) => send(s, chatId, setting, changes, before));
        results.push({ setting, status: "changed" });
      } catch (err) {
        results.push({
          setting,
          status: refusalCode(err) === undefined ? "unconfirmed" : "failed",
          detail: describe(err),
        });
      }
    }
    if (results.some((r) => r.status === "changed" || r.status === "unconfirmed")) {
      const after = await this.metadata(chatId).catch(() => null);
      for (const r of results) {
        if (r.status !== "changed" && r.status !== "unconfirmed") continue;
        if (after && matches(after, r.setting, changes[r.setting])) {
          r.status = "changed";
          delete r.detail;
        } else {
          r.status = "unconfirmed";
          r.detail ??= after
            ? "WhatsApp accepted this and the group does not show it. Check with whatsapp_get_group."
            : "The group could not be read back. Check with whatsapp_get_group.";
        }
      }
    }
    return results;
  }

  /**
   * Add people one at a time, each with their own answer. Never throws once it
   * has started: whoever was not reached comes back `not_attempted`.
   */
  async add(chatId: string, phoneNumbers: string[]): Promise<AddOutcome> {
    const id = this.groupId(chatId);
    const people = [...new Set(phoneNumbers.map(parsePhone))];
    if (people.length === 0 || people.length > MAX_ADDS_PER_CALL) {
      throw new BridgeError(
        `Pass 1 to ${MAX_ADDS_PER_CALL} phone numbers per call; got ${people.length}. The ` +
          `caps apply across calls too: this is not a bulk-import channel.`,
      );
    }
    return this.write(async (askedAt) => {
      const meta = await this.asAdmin(id);
      const results: AddResult[] = [];
      let stopped: string | null = null;
      let retryAfter: number | null = null;
      let size = meta.participants.length;
      let unsaved = false;

      for (const digits of people) {
        const phone_number = `+${digits}`;
        const finish = (status: AddStatus, detail = ADD_DETAIL[status]): void => {
          results.push({ phone_number, status, ...(detail ? { detail } : {}) });
        };
        // Free: these ask WhatsApp nothing about the person.
        const key = this.personKey(id, digits);
        const past = this.person(key)?.status;
        if (this.findMember(meta, phone_number)) {
          // Seen here, so somebody who leaves after this is not added back.
          if (past !== "added") {
            this.setPerson(key, "added");
            unsaved = true;
          }
          finish("already_member");
          continue;
        }
        const settled = this.settledAs(id, digits);
        if (settled) {
          finish(settled);
          continue;
        }
        if (!stopped) {
          const wait = this.addWait();
          if (size >= MAX_GROUP_SIZE) {
            stopped = `The group is full (${MAX_GROUP_SIZE} members).`;
          } else if (wait > 0) {
            retryAfter = Math.ceil(wait / 1000);
            stopped =
              `This bridge adds at most ${this.limits.addsPerTenMinutes} people in ten ` +
              `minutes, ${this.limits.addsPerHour} an hour and ${this.limits.addsPerDay} a day.`;
          } else if (this.host.clock() - askedAt > this.limits.addCallBudgetMs) {
            retryAfter = 0;
            stopped = "This call ran long, so the rest were left for the next one.";
          }
        }
        if (stopped) {
          finish("not_attempted");
          continue;
        }
        try {
          const status = await this.addOne(meta, id, digits, key);
          if (status.status === "added") size++;
          finish(status.status, status.detail);
        } catch (err) {
          // Before or instead of the add itself: the record could not be saved,
          // or the socket is gone. The next person would meet the same thing.
          stopped = errMessage(err);
          finish("not_attempted");
        }
        if (this.stale()) {
          stopped = unlinked().message;
        } else if (this.cooling()) {
          retryAfter = Math.ceil((this.ledger.cooldown_until - this.host.clock()) / 1000);
          stopped =
            "WhatsApp rate-limited this account. Group changes are stopped; do not work around it.";
        }
      }
      if (unsaved) await this.save();
      return {
        chat_id: id,
        group_name: meta.subject ?? "",
        results,
        stopped_reason: stopped,
        retry_after_seconds: retryAfter,
        adds_left_today: this.addsLeftToday(),
      };
    });
  }

  private async addOne(
    meta: GroupMetadata,
    chatId: string,
    digits: string,
    key: string,
  ): Promise<{ status: AddStatus; detail?: string }> {
    const gap =
      this.lastAddAt +
      this.limits.addGapMs +
      Math.floor(Math.random() * this.limits.addJitterMs) -
      this.host.clock();
    if (gap > 0) await this.host.sleep(gap);
    this.host.socket();
    if (this.stale()) throw unlinked();

    // Counted and written down BEFORE WhatsApp hears about this person. The
    // lookup counts too: asking about number after number is its own signal.
    this.ledger.adds.push(this.host.clock());
    this.setPerson(key, "attempting");
    await this.record();
    this.lastAddAt = this.host.clock();

    let jid = phoneJid(digits);
    const settle = async (status: AddStatus, detail?: string) => {
      // A 409 is WhatsApp saying they are in the group, listed here or not.
      const known = status === "already_member" || status === "left_after_add" ? "added" : status;
      this.setPerson(key, known, jid === phoneJid(digits) ? undefined : jid);
      await this.save();
      return { status, ...(detail ? { detail } : {}) };
    };

    let target = jid;
    try {
      const found = await this.ask((s) => s.onWhatsApp(jid));
      if (!found) return await settle("failed", "WhatsApp did not answer the number lookup.");
      const hit = found.find((f) => f.exists);
      if (!hit) return await settle("not_on_whatsapp");
      target = normalizeJid(hit.jid) ?? jid;
      if (isPhoneJid(target)) jid = target;
      else if (isLidJid(target)) this.host.learnLid(target, jid);
      // The lookup may have shown they are a member the caller's spelling hid.
      if (this.findMember(meta, jid) ?? this.findMember(meta, target)) {
        return await settle("already_member");
      }
      const settled = jid === phoneJid(digits) ? undefined : this.settledAs(chatId, digits, jid);
      if (settled) return await settle(settled);
    } catch (err) {
      return await settle("failed", `The number lookup failed: ${describe(err)}.`);
    }

    try {
      const [answer] = await this.mutate((s) => s.groupParticipantsUpdate(chatId, [target], "add"));
      if (answer) {
        const answered = normalizeJid(answer.jid);
        if (answered && isLidJid(answered)) this.host.learnLid(answered, jid);
        await this.heed([answer]);
        const status = addStatusOf(answer.status);
        return await settle(
          status,
          status === "failed" ? refusalText(Number(answer.status) || 0) : undefined,
        );
      }
    } catch (err) {
      if (refusalCode(err) !== undefined) return await settle("failed", `${describe(err)}.`);
    }
    // No answer: a timeout or a dropped socket. The group itself says.
    const after = await this.metadata(chatId).catch(() => null);
    const there = after && (this.findMember(after, jid) ?? this.findMember(after, target));
    return await settle(there ? "added" : "unknown");
  }

  async setAdmin(
    chatId: string,
    who: string,
    admin: boolean,
  ): Promise<{ chat_id: string; member: GroupMember; changed: boolean }> {
    const id = this.groupId(chatId);
    return this.write(async () => {
      const meta = await this.asAdmin(id);
      const member = this.findMember(meta, who);
      if (!member) {
        throw new BridgeError(
          `${who} is not a member of "${meta.subject}" as far as WhatsApp shows this ` +
            `account. Add them first, or pass their jid from whatsapp_get_group.`,
        );
      }
      const isAdmin = member.role !== "member";
      if (isAdmin === admin) return { chat_id: id, member, changed: false };
      if (!admin && member.is_self) {
        throw new BridgeError(
          "This would remove the paired account's own admin rights, and it could not give " +
            "them back. Another admin can do it in WhatsApp.",
        );
      }
      if (!admin && member.role === "creator") {
        throw new BridgeError("WhatsApp does not let anyone take admin from a group's creator.");
      }
      let failure = "WhatsApp did not confirm it";
      let accepted = false;
      try {
        const [answer] = await this.mutate((s) =>
          s.groupParticipantsUpdate(id, [member.jid], admin ? "promote" : "demote"),
        );
        accepted = answer?.status === "200";
        if (answer && !accepted) {
          await this.heed([answer]);
          failure = refusalText(Number(answer.status) || 0);
        }
      } catch (err) {
        failure = describe(err);
      }
      const now = await this.metadata(id).catch(() => null);
      if (!now) {
        if (accepted) {
          return { chat_id: id, member: { ...member, role: admin ? "admin" : "member" }, changed: true };
        }
        throw new BridgeError(
          `${failure}, and the group could not be read back, so ${who} may or may not have ` +
            `changed. Check with whatsapp_get_group. Repeating the call is safe.`,
        );
      }
      const after = this.findMember(now, member.jid);
      if (after && (after.role !== "member") === admin) {
        return { chat_id: id, member: after, changed: true };
      }
      throw new BridgeError(
        `The group still shows ${who} as ${admin ? "not an admin" : "an admin"}. ${failure}. ` +
          `Repeating the call is safe.`,
      );
    });
  }

  async review(
    chatId: string,
    requesters: string[],
    decision: "approve" | "reject",
  ): Promise<{
    chat_id: string;
    decision: "approve" | "reject";
    results: { requester: string; status: string; detail?: string }[];
    still_pending: number | null;
  }> {
    const id = this.groupId(chatId);
    const asked = [...new Set(requesters.map((r) => r.trim()))];
    if (asked.length === 0 || asked.length > MAX_REVIEWS_PER_CALL) {
      throw new BridgeError(`Pass 1 to ${MAX_REVIEWS_PER_CALL} requesters; got ${asked.length}.`);
    }
    // Validated before anything is sent, so one typo does not decide half a list.
    const wanted = asked.map((who) => ({
      who,
      jid: who.includes("@") ? normalizeJid(who) : phoneJid(parsePhone(who)),
    }));
    const done = decision === "approve" ? "approved" : "rejected";
    return this.write(async () => {
      const meta = await this.asAdmin(id);
      const listed = await this.pending(id).catch((err: unknown) => {
        throw new BridgeError(`Could not list the join requests: ${describe(err)}.`);
      });
      const results: { requester: string; status: string; detail?: string }[] = [];
      const acting: { who: string; jid: string }[] = [];
      for (const { who, jid } of wanted) {
        const phones =
          jid && isPhoneJid(jid) ? this.phonesOf(jid.split("@")[0]!) : new Set<string>();
        const request = listed.find(
          (p) => p.jid === jid || (p.phone_number !== null && phones.has(p.phone_number)),
        );
        if (request) {
          if (!acting.some((a) => a.jid === request.jid)) acting.push({ who, jid: request.jid });
        } else if (this.findMember(meta, who)) {
          results.push({ requester: who, status: "already_member" });
        } else {
          results.push({
            requester: who,
            status: "no_pending_request",
            detail:
              "If they did ask, WhatsApp may hide their number or file it another way: look " +
              "for them in whatsapp_get_group's pending_requests and pass that jid.",
          });
        }
      }
      let still: PendingRequest[] | null = listed;
      if (acting.length > 0) {
        let answers: { jid?: string; status: string }[] = [];
        let failure = "WhatsApp did not confirm it";
        let refused = false;
        const phones = new Map(listed.map((p) => [p.jid, p.phone_number]));
        // The request may name a LID and the answer a phone number.
        const answerFor = (jid: string) =>
          answers.find((a) => {
            const answered = normalizeJid(a.jid);
            const phone = phones.get(jid);
            return answered === jid || (phone && answered === phoneJid(phone.slice(1)));
          });
        try {
          answers = await this.mutate((s) =>
            s.groupRequestParticipantsUpdate(id, acting.map((a) => a.jid), decision),
          );
          await this.heed(answers);
        } catch (err) {
          failure = describe(err);
          refused = refusalCode(err) !== undefined;
        }
        still = await this.pending(id).catch(() => null);
        // Off the waiting list says nothing by itself: they may have withdrawn,
        // or another admin may have decided.
        const after =
          !refused && acting.some((a) => !answerFor(a.jid))
            ? await this.metadata(id).catch(() => null)
            : null;
        for (const { who, jid } of acting) {
          const answer = answerFor(jid);
          const phone = phones.get(jid);
          const inGroup =
            after === null
              ? null
              : Boolean(this.findMember(after, jid) ?? (phone && this.findMember(after, phone)));
          const settled =
            decision === "approve"
              ? inGroup === true
              : inGroup === false && still !== null && !still.some((p) => p.jid === jid);
          if (answer?.status === "200") results.push({ requester: who, status: done });
          else if (answer) {
            results.push({
              requester: who,
              status: "failed",
              detail: refusalText(Number(answer.status) || 0),
            });
          } else if (refused) results.push({ requester: who, status: "failed", detail: failure });
          else if (settled) results.push({ requester: who, status: done });
          else {
            results.push({
              requester: who,
              status: "unknown",
              detail: `${failure}. Calling again is safe.`,
            });
          }
        }
      }
      return { chat_id: id, decision, results, still_pending: still?.length ?? null };
    });
  }

  private async inviteCode(chatId: string): Promise<string> {
    let code: string | undefined;
    try {
      code = await this.ask((s) => s.groupInviteCode(chatId));
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      throw new BridgeError(`Could not read the invite link: ${describe(err)}.`);
    }
    if (!code) throw new BridgeError("WhatsApp returned no invite link. Retry the call.");
    return code;
  }

  async invite(
    chatId: string,
  ): Promise<{ chat_id: string; group_name: string; invite_link: string; approve_new_members: boolean }> {
    const id = this.groupId(chatId);
    return this.write(async () => {
      const meta = await this.asAdmin(id);
      return {
        chat_id: id,
        group_name: meta.subject ?? "",
        invite_link: linkOf(await this.inviteCode(id)),
        approve_new_members: meta.joinApprovalMode === true,
      };
    }, { duringCooldown: true });
  }

  /**
   * Revoking names the link being revoked. WhatsApp's own call is "replace
   * whatever is current", so a retry of one that had worked would kill the NEW
   * link, possibly after it was sent to people.
   */
  async revokeInvite(
    chatId: string,
    inviteLink: string,
  ): Promise<{ chat_id: string; revoked: boolean; invite_link: string; note?: string }> {
    const id = this.groupId(chatId);
    const given = codeOf(inviteLink);
    return this.write(
      async () => {
        await this.asAdmin(id);
        const before = await this.inviteCode(id);
        if (before !== given) {
          return {
            chat_id: id,
            revoked: false,
            invite_link: linkOf(before),
            note:
              "The link you passed is not this group's current one, so nothing was revoked. If " +
              "it was this group's before, it is already dead. It may be ANOTHER group's " +
              "link, and still work: check which group it belongs to.",
          };
        }
        let failure = "WhatsApp did not confirm it";
        try {
          await this.mutate((s) => s.groupRevokeInvite(id));
        } catch (err) {
          failure = describe(err);
        }
        const after = await this.inviteCode(id).catch((err: unknown) => {
          throw new BridgeError(
            `The link may or may not have been revoked: ${failure}, and it could not be ` +
              `read back (${errMessage(err)}). Call this again with the same link; if it ` +
              `is already dead, nothing more is revoked.`,
          );
        });
        if (after === before) {
          throw new BridgeError(
            `The link was NOT revoked, as far as the group shows: it is still the current ` +
              `one. ${failure}. Call this again with the same link.`,
          );
        }
        return { chat_id: id, revoked: true, invite_link: linkOf(after) };
      },
      // Closing a leaked link must work even while everything else is stopped.
      { duringCooldown: true },
    );
  }

  /** `send` is the bridge's own paced send: a pin is a message to the group. */
  async pin<T>(
    chatId: string,
    send: (id: string, ask: <R>(run: (s: WaSocket) => Promise<R>) => Promise<R>) => Promise<T>,
  ): Promise<T> {
    const id = this.groupId(chatId);
    return this.write(async () => {
      await this.asAdmin(id);
      return send(id, (run) => this.ask(run));
    });
  }
}

// --- helpers ---------------------------------------------------------------------------------

const unlinked = (): BridgeError =>
  new BridgeError("The WhatsApp account was unlinked while this was running, so it stopped.");

function emptyLedger(): GroupLedger {
  return { adds: [], cooldown_until: 0, create_attempts: [], creates: [], people: [] };
}

function checkName(raw: string): string {
  const name = raw.trim();
  if (name === "" || name.length > MAX_NAME_LENGTH) {
    throw new BridgeError(
      `A group name is 1 to ${MAX_NAME_LENGTH} characters; this one is ${name.length}.`,
    );
  }
  return name;
}

function checkDescription(text: string | undefined): void {
  if (text !== undefined && text.length > MAX_DESCRIPTION_LENGTH) {
    throw new BridgeError(
      `A group description is at most ${MAX_DESCRIPTION_LENGTH} characters; this one is ${text.length}.`,
    );
  }
}

function settingsOf(meta: GroupMetadata): GroupSettings {
  return {
    who_can_send: meta.announce ? "admins" : "everyone",
    who_can_edit_info: meta.restrict ? "admins" : "everyone",
    who_can_add_members: meta.memberAddMode ? "everyone" : "admins",
    approve_new_members: meta.joinApprovalMode === true,
  };
}

function currentValue(meta: GroupMetadata, setting: keyof GroupChanges): string | boolean {
  if (setting === "name") return meta.subject ?? "";
  if (setting === "description") return meta.desc ?? "";
  return settingsOf(meta)[setting];
}

/** WhatsApp trims text and may normalise line endings; neither is a difference. */
function matches(
  meta: GroupMetadata,
  setting: keyof GroupChanges,
  wanted: string | boolean | undefined,
): boolean {
  const flat = (v: string | boolean | undefined) =>
    typeof v === "string" ? v.normalize("NFC").replace(/\r\n/g, "\n").trim() : v;
  return flat(currentValue(meta, setting)) === flat(wanted);
}

function send(
  s: WaSocket,
  chatId: string,
  setting: keyof GroupChanges,
  changes: GroupChanges,
  before: GroupMetadata,
): Promise<void> {
  switch (setting) {
    case "name":
      return s.groupUpdateSubject(chatId, changes.name!);
    case "description":
      return s.setGroupDescription(chatId, changes.description!, before.descId ?? null);
    case "who_can_send":
      return s.groupSettingUpdate(
        chatId,
        changes.who_can_send === "admins" ? "announcement" : "not_announcement",
      );
    case "who_can_edit_info":
      return s.groupSettingUpdate(
        chatId,
        changes.who_can_edit_info === "admins" ? "locked" : "unlocked",
      );
    case "who_can_add_members":
      return s.groupMemberAddMode(
        chatId,
        changes.who_can_add_members === "admins" ? "admin_add" : "all_member_add",
      );
    case "approve_new_members":
      return s.groupJoinApprovalMode(chatId, changes.approve_new_members ? "on" : "off");
  }
}

const INVITE_BASE = "https://chat.whatsapp.com/";
const linkOf = (code: string): string => `${INVITE_BASE}${code}`;

function codeOf(link: string): string {
  const code = link.trim().replace(/^(https?:\/\/)?chat\.whatsapp\.com\/(invite\/)?/i, "").split(/[/?#]/)[0]!;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(code)) {
    throw new BridgeError(
      "`invite_link` must be the link to revoke, as whatsapp_get_group_invite returned it.",
    );
  }
  return code;
}
