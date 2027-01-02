/**
 * A fake WhatsApp socket: the `WaSocket` interface, driven by the test.
 *
 * It behaves like Baileys where the bridge depends on the behaviour:
 *   - `sendMessage` resolves with the WAMessage AND emits it through
 *     `messages.upsert` first (Baileys' `emitOwnEvents`), so the echo races
 *     the return value exactly as it does for real;
 *   - `requestPairingCode` writes `creds.me` with the `~` placeholder name,
 *     the way Baileys does, and emits `creds.update`;
 *   - `end()` emits a `close`, which the bridge must ignore for a socket it
 *     abandoned.
 *
 * Every identifier in these fixtures is invented.
 */
import { EventEmitter } from "node:events";
import type {
  AuthState,
  GroupMetadata,
  JoinRequest,
  ParticipantAnswer,
  PinContent,
  SocketFactory,
  SocketOptions,
  WaSocket,
} from "../src/socket.js";
import type { RawKey, RawMessage } from "../src/normalize.js";

export const SELF_PN = "15550000001@s.whatsapp.net";
export const SELF_LID = "900000000000001@lid";
export const GROUP = "120363000000000001@g.us";
export const GRACE_PN = "15550000002@s.whatsapp.net";
export const GRACE_LID = "900000000000002@lid";
export const ADA_PN = "15550000003@s.whatsapp.net";

/**
 * WhatsApp's side of groups: shared by every socket of one fake, so a group
 * outlives a reconnect and a restarted bridge, as a real one does.
 *
 * It fails the way Baileys does, which is what `src/groups.ts` is built around:
 *   - a REFUSAL is an error whose `data` is WhatsApp's code (`refuse`);
 *   - a TIMEOUT is not an error. Settings calls resolve, participant calls
 *     resolve with [], and only calls that must parse the answer throw
 *     (`lose`: "before" WhatsApp applied it, or "after").
 */
export class FakeGroupServer {
  readonly groups = new Map<string, GroupMetadata & { code: string; requests: JoinRequest[] }>();
  /** Every group query that reached WhatsApp, in order. */
  readonly calls: string[] = [];
  /** Fail the next call of this name. */
  readonly refuse = new Map<string, number>();
  readonly lose = new Map<string, "before" | "after">();
  /**
   * How reads fail, by name: "lost" (no answer) or a refusal's code. `skip`
   * lets that many through first. Reads are not in `calls`.
   */
  readonly failReads = new Map<string, { how: "lost" | number; skip?: number; times?: number }>();
  /** Numbers WhatsApp files under another form: given JID → its own. */
  readonly canonical = new Map<string, string>();
  now: () => number = Date.now;
  /** The next group lists come back unanswered. */
  listTimeouts = 0;
  /** How adding this phone JID ends, when not "200". */
  readonly addAnswers = new Map<string, string>();
  readonly notOnWhatsApp = new Set<string>();
  /** LIDs, for a group that addresses people that way. */
  readonly lids = new Map<string, string>();
  private counter = 0;

  /** Returns "lost" when the answer never comes back and nothing was applied. */
  begin(name: string, detail = ""): "applied" | "lost-after" | "lost-before" {
    this.calls.push(detail ? `${name}:${detail}` : name);
    const code = this.refuse.get(name);
    if (code !== undefined) {
      this.refuse.delete(name);
      throw Object.assign(new Error(code === 429 ? "rate-overlimit" : "refused"), {
        data: code,
        output: { statusCode: 500 },
      });
    }
    const lost = this.lose.get(name);
    this.lose.delete(name);
    return lost === undefined ? "applied" : lost === "after" ? "lost-after" : "lost-before";
  }

  /** True when this read's answer is lost; throws when it is refused. */
  read(name: string): boolean {
    const fail = this.failReads.get(name);
    if (!fail) return false;
    if (fail.skip) {
      fail.skip--;
      return false;
    }
    if ((fail.times = (fail.times ?? 1) - 1) <= 0) this.failReads.delete(name);
    if (fail.how === "lost") return true;
    throw Object.assign(new Error("refused"), { data: fail.how });
  }

  group(id: string) {
    const g = this.groups.get(id);
    if (!g) throw Object.assign(new Error("item-not-found"), { data: 404 });
    return g;
  }

  make(subject: string, creator = SELF_PN): string {
    const id = `12036300000000${String(++this.counter).padStart(4, "0")}@g.us`;
    this.groups.set(id, {
      id,
      subject,
      participants: [{ id: creator, admin: "superadmin" }],
      announce: false,
      restrict: false,
      memberAddMode: true,
      joinApprovalMode: false,
      creation: Math.floor(this.now() / 1000),
      code: `CODE${this.counter}aaaaaaaaaaaaaaaa`,
      requests: [],
    });
    return id;
  }

  join(id: string, pn: string, admin: string | null = null): void {
    const lid = this.lids.get(pn);
    this.group(id).participants.push(lid ? { id: lid, phoneNumber: pn, admin } : { id: pn, admin });
  }

  has(id: string, jid: string): boolean {
    return this.group(id).participants.some((p) => p.id === jid || p.phoneNumber === jid);
  }
}

export class FakeSocket implements WaSocket {
  readonly ev = new EventEmitter();
  readonly pins: { jid: string; content: PinContent }[] = [];
  readonly sent: { jid: string; text: string; quoted?: RawMessage }[] = [];
  readonly presence: string[] = [];
  pairingRequests: string[] = [];
  loggedOut = false;
  ended = false;
  failNextSendAfterDelivery = false;
  /** Media re-upload requests, and the URL the "phone" re-uploads to (none: it refuses). */
  readonly reuploads: RawMessage[] = [];
  reuploadTo: string | null = null;
  /** Resend asks, and what the "phone" answers each with (nothing: it is offline). */
  readonly resendRequests: RawKey[] = [];
  readonly historyRequests: { count: number; key: RawKey; timestampMs: number }[] = [];
  answerResend: ((key: RawKey) => RawMessage | null) | null = null;
  answerHistory: ((key: RawKey, count: number) => RawMessage[]) | null = null;
  /** A phone that never answers a re-upload request. */
  hangReupload = false;
  readonly forgottenResends: string[] = [];
  private counter = 0;

  constructor(
    readonly options: SocketOptions,
    private readonly now: () => number,
    readonly server: FakeGroupServer = new FakeGroupServer(),
  ) {}

  get auth(): AuthState {
    return this.options.auth;
  }

  emit(event: string, payload: unknown): void {
    this.ev.emit(event, payload);
  }

  open(): void {
    this.emit("connection.update", { connection: "open" });
  }

  close(statusCode: number): void {
    this.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode } } },
    });
  }

  /** WhatsApp is ready for this device to register: Baileys emits a QR ref. */
  offerPairing(qr = "ref,noise,identity,adv"): void {
    this.emit("connection.update", { qr });
  }

  /** What Baileys does when the phone enters the code: it sends companion_finish. */
  phoneEnteredCode(): void {
    this.auth.creds.registered = true;
    this.emit("creds.update", { registered: true });
  }

  /** What Baileys does when the phone accepts the code (pair-success). */
  acceptPairing(): void {
    Object.assign(this.auth.creds, {
      me: { id: "15550000001:7@s.whatsapp.net", lid: "900000000000001:7@lid", name: "Bridge" },
      account: { details: "signed" },
      registered: true,
    });
    this.emit("creds.update", { me: this.auth.creds.me, account: this.auth.creds.account });
    this.emit("connection.update", { isNewLogin: true });
  }

  async requestPairingCode(phoneNumber: string): Promise<string> {
    this.pairingRequests.push(phoneNumber);
    this.auth.creds.me = { id: `${phoneNumber}@s.whatsapp.net`, name: "~" };
    this.emit("creds.update", { me: this.auth.creds.me });
    return "ABCD2EFG";
  }

  async sendMessage(
    jid: string,
    content: { text: string } | PinContent,
    options?: { quoted?: RawMessage; messageId?: string },
  ): Promise<RawMessage | undefined> {
    if ("pin" in content) {
      this.server.begin("pin");
      this.pins.push({ jid, content });
      const pinned: RawMessage = {
        key: { remoteJid: jid, fromMe: true, id: options?.messageId ?? `3EB0PIN${++this.counter}` },
        message: { pinInChatMessage: { key: content.pin, type: content.type } },
        messageTimestamp: Math.floor(this.now() / 1000),
      };
      this.emit("messages.upsert", { type: "append", messages: [pinned] });
      return pinned;
    }
    if (this.failNextSendAfterDelivery) {
      // The stanza went out (the echo comes back) but the call fails.
      this.failNextSendAfterDelivery = false;
      this.emit("messages.upsert", {
        type: "append",
        messages: [
          {
            key: { remoteJid: jid, fromMe: true, id: options?.messageId ?? "LOST" },
            message: { conversation: content.text },
            messageTimestamp: Math.floor(this.now() / 1000),
          },
        ],
      });
      throw new Error("socket closed before the ack");
    }
    this.sent.push({ jid, text: content.text, ...(options?.quoted ? { quoted: options.quoted } : {}) });
    const message: RawMessage = {
      key: { remoteJid: jid, fromMe: true, id: options?.messageId ?? `3EB0SENT${++this.counter}` },
      message: options?.quoted
        ? { extendedTextMessage: { text: content.text, contextInfo: { stanzaId: options.quoted.key?.id } } }
        : { conversation: content.text },
      messageTimestamp: Math.floor(this.now() / 1000),
    };
    this.emit("messages.upsert", { type: "append", messages: [message] });
    return message;
  }

  /** Deletes that reached WhatsApp, and how the next ends, when not accepted. */
  readonly revokes: { jid: string; targetId: string; messageId: string }[] = [];
  failNextRevoke: Error | null = null;

  async revokeMessage(jid: string, targetId: string, messageId: string): Promise<void> {
    this.revokes.push({ jid, targetId, messageId });
    const err = this.failNextRevoke;
    this.failNextRevoke = null;
    if (err) throw err;
  }

  async sendPresenceUpdate(type: "composing" | "paused", jid: string): Promise<void> {
    this.presence.push(`${type}:${jid}`);
  }

  async listGroups() {
    this.server.calls.push("list");
    if (this.server.listTimeouts > 0) {
      this.server.listTimeouts--;
      throw new Error("WhatsApp did not answer the group list");
    }
    return [...this.server.groups.values()].map((g) => ({ id: g.id, subject: g.subject ?? "" }));
  }

  async groupMetadata(jid: string): Promise<GroupMetadata> {
    if (this.server.read("metadata")) {
      throw new Error("Invalid group metadata response: missing <group> node");
    }
    return structuredClone(this.server.group(jid));
  }

  async groupCreate(subject: string, participants: string[]): Promise<GroupMetadata> {
    const how = this.server.begin("create", subject);
    if (how === "lost-before") throw new Error("Invalid group metadata response: missing <group> node");
    const id = this.server.make(subject);
    for (const p of participants) this.server.join(id, p);
    if (how === "lost-after") throw new Error("Invalid group metadata response: missing <group> node");
    return structuredClone(this.server.group(id));
  }

  async groupUpdateSubject(jid: string, subject: string): Promise<void> {
    if (this.server.begin("subject") !== "lost-before") this.server.group(jid).subject = subject;
  }

  async setGroupDescription(jid: string, text: string, previousId: string | null): Promise<void> {
    const how = this.server.begin("description");
    const g = this.server.group(jid);
    // WhatsApp refuses a change that does not name the description it replaces.
    if ((g.descId ?? null) !== previousId) {
      throw Object.assign(new Error("conflict"), { data: 409 });
    }
    if (how === "lost-before") return;
    g.desc = text.trim();
    g.descId = text ? `DESC${++this.counter}` : undefined;
  }

  async groupSettingUpdate(jid: string, setting: string): Promise<void> {
    if (this.server.begin("setting", setting) === "lost-before") return;
    const g = this.server.group(jid);
    if (setting.endsWith("announcement")) g.announce = setting === "announcement";
    else g.restrict = setting === "locked";
  }

  async groupMemberAddMode(jid: string, mode: string): Promise<void> {
    if (this.server.begin("addMode", mode) === "lost-before") return;
    this.server.group(jid).memberAddMode = mode === "all_member_add";
  }

  async groupJoinApprovalMode(jid: string, mode: string): Promise<void> {
    if (this.server.begin("approval", mode) === "lost-before") return;
    this.server.group(jid).joinApprovalMode = mode === "on";
  }

  async groupParticipantsUpdate(
    jid: string,
    participants: string[],
    action: "add" | "promote" | "demote",
  ): Promise<ParticipantAnswer[]> {
    const how = this.server.begin(action, participants.join(","));
    if (how === "lost-before") return [];
    const answers = participants.map((p) => {
      if (action !== "add") {
        const member = this.server.group(jid).participants.find((m) => m.id === p);
        if (!member) return { jid: p, status: "404" };
        member.admin = action === "promote" ? "admin" : null;
        return { jid: p, status: "200" };
      }
      const status = this.server.has(jid, p) ? "409" : (this.server.addAnswers.get(p) ?? "200");
      if (status === "200") this.server.join(jid, p);
      return { jid: this.server.lids.get(p) ?? p, status };
    });
    return how === "lost-after" ? [] : answers;
  }

  async listJoinRequests(jid: string): Promise<JoinRequest[]> {
    if (this.server.read("requests")) {
      throw new Error("WhatsApp did not answer the list of join requests");
    }
    return structuredClone(this.server.group(jid).requests);
  }

  async groupRequestParticipantsUpdate(
    jid: string,
    participants: string[],
    action: "approve" | "reject",
  ): Promise<ParticipantAnswer[]> {
    const how = this.server.begin(action, participants.join(","));
    if (how === "lost-before") return [];
    const g = this.server.group(jid);
    for (const p of participants) {
      g.requests = g.requests.filter((r) => r.jid !== p);
      if (action === "approve") g.participants.push({ id: p, admin: null });
    }
    return how === "lost-after" ? [] : participants.map((p) => ({ jid: p, status: "200" }));
  }

  async groupInviteCode(jid: string): Promise<string | undefined> {
    if (this.server.read("invite")) return undefined;
    return this.server.group(jid).code;
  }

  async groupRevokeInvite(jid: string): Promise<string | undefined> {
    const how = this.server.begin("revoke");
    if (how === "lost-before") return undefined;
    const g = this.server.group(jid);
    g.code = `NEW${g.code}`;
    return how === "lost-after" ? undefined : g.code;
  }

  async onWhatsApp(...jids: string[]) {
    if (this.server.begin("lookup", jids.join(",")) !== "applied") return undefined;
    return jids
      .filter((j) => !this.server.notOnWhatsApp.has(j))
      .map((jid) => ({ jid: this.server.canonical.get(jid) ?? jid, exists: true }));
  }

  async groupFetchAllParticipating() {
    return {
      [GROUP]: {
        id: GROUP,
        subject: "Wedding planning",
        participants: [{ id: SELF_LID }, { id: GRACE_LID }, { id: ADA_PN }],
      },
    };
  }

  /**
   * Baileys rewrites the content's `directPath` and `url` in place and
   * resolves with the same message; a phone that cannot answers with a Boom
   * whose `output.statusCode` is 404.
   */
  async updateMediaMessage(message: RawMessage): Promise<RawMessage> {
    this.reuploads.push(message);
    if (this.hangReupload) return new Promise<RawMessage>(() => {});
    if (!this.reuploadTo) {
      throw Object.assign(new Error("Media re-upload failed by device (NOT_FOUND)"), {
        output: { statusCode: 404 },
      });
    }
    const [kind] = Object.keys(message.message ?? {});
    const body = (message.message as Record<string, Record<string, unknown>>)[kind!]!;
    delete body.directPath;
    body.url = this.reuploadTo;
    return message;
  }

  /** The phone answers a resend as Baileys does: through `messages.upsert`. */
  async requestPlaceholderResend(key: RawKey): Promise<string | undefined> {
    this.resendRequests.push(key);
    const answer = this.answerResend?.(key);
    if (answer) {
      setTimeout(() => this.emit("messages.upsert", { type: "notify", messages: [answer] }), 5);
    }
    return "RESEND1";
  }

  /** And an on-demand history request through `messaging-history.set`. */
  async fetchMessageHistory(count: number, key: RawKey, timestampMs: number): Promise<string> {
    this.historyRequests.push({ count, key, timestampMs });
    const messages = this.answerHistory?.(key, count) ?? [];
    if (messages.length) {
      setTimeout(() => this.emit("messaging-history.set", { messages, chats: [], contacts: [] }), 5);
    }
    return "HISTORY1";
  }

  forgetPlaceholderResend(id: string): void {
    this.forgottenResends.push(id);
  }

  async logout(): Promise<void> {
    this.loggedOut = true;
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.close(428);
  }
}

export interface FakeWhatsApp {
  factory: SocketFactory;
  sockets: FakeSocket[];
  server: FakeGroupServer;
  latest(): FakeSocket;
  /** When set, every new socket opens itself (a restored, paired login). */
  autoOpen: boolean;
}

export function fakeWhatsApp(now: () => number = Date.now): FakeWhatsApp {
  const fake: FakeWhatsApp = {
    sockets: [],
    server: new FakeGroupServer(),
    autoOpen: false,
    latest: () => fake.sockets[fake.sockets.length - 1]!,
    factory: async (options) => {
      const socket = new FakeSocket(options, now, fake.server);
      fake.sockets.push(socket);
      if (fake.autoOpen) setTimeout(() => socket.open(), 0);
      return socket;
    },
  };
  fake.server.now = now;
  return fake;
}

/** A group text message, as Baileys hands it over. */
export function groupText(
  id: string,
  timestamp: number,
  text: string,
  extra: { participant?: string; participantAlt?: string; contextInfo?: Record<string, unknown>; pushName?: string } = {},
): RawMessage {
  return {
    key: {
      remoteJid: GROUP,
      fromMe: false,
      id,
      participant: extra.participant ?? GRACE_LID,
      participantAlt: extra.participantAlt ?? GRACE_PN,
    },
    message: extra.contextInfo
      ? { extendedTextMessage: { text, contextInfo: extra.contextInfo } }
      : { conversation: text },
    messageTimestamp: timestamp,
    pushName: extra.pushName ?? "Grace",
  };
}

export async function waitFor(check: () => boolean | Promise<boolean>, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}
