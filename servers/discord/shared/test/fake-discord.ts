/**
 * A Discord that behaves as its published reference says, as far as this server
 * can tell: permission overwrites, the silent empty list without Read Message
 * History, fields blanked without the Message Content intent, channels left out
 * of a listing, a search index that is not ready, and rate limits.
 *
 * It answers GET and nothing else. Any other method is recorded and refused.
 */
import { snowflakeAt } from "../src/snowflake.js";

export const TOKEN = "not-a-real-token.for-tests-only.0123456789";
export const BOT = "900000000000000001";
export const NOW = Date.parse("2026-12-24T12:00:00Z");

export const VIEW = 1n << 10n;
export const HISTORY = 1n << 16n;
export const ADMIN = 1n << 3n;
export const CONNECT = 1n << 20n;

let serial = 0n;
/** An id for a moment, unique across the suite. */
export const idAt = (iso: string): string => String(snowflakeAt(Date.parse(iso)) + ++serial);

export interface FakeChannel {
  id: string;
  type: number;
  guild_id?: string;
  name?: string;
  topic?: string;
  nsfw?: boolean;
  parent_id?: string | null;
  position?: number;
  permission_overwrites?: Array<{ id: string; type: number; allow: string; deny: string }>;
  [key: string]: unknown;
}

export interface FakeMessage {
  id: string;
  channel_id: string;
  [key: string]: unknown;
}

export interface FakeGuild {
  id: string;
  name: string;
  roles: Array<{ id: string; permissions: string }>;
  botRoles: string[];
}

export interface Seen {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
  redirect: string | undefined;
}

interface Canned {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export class FakeDiscord {
  readonly seen: Seen[] = [];
  readonly guilds = new Map<string, FakeGuild>();
  readonly channels = new Map<string, FakeChannel>();
  readonly messages: FakeMessage[] = [];
  messageContentIntent = true;
  /** Answers to give first, for a path, before behaving. */
  readonly canned: Array<{ path: RegExp; answer: Canned | Error }> = [];
  /** Send this in every search as well: what a filter Discord ignored would do. */
  searchIgnoresChannels = false;
  /** Leave `threads` out of a search answer. */
  searchOmitsThreads = false;

  guild(id: string, name: string, everyone: bigint, bot: bigint = VIEW | HISTORY): FakeGuild {
    const guild = {
      id,
      name,
      roles: [
        { id, permissions: String(everyone) },
        { id: `${id.slice(0, -1)}9`, permissions: String(bot) },
      ],
      botRoles: [`${id.slice(0, -1)}9`],
    };
    this.guilds.set(id, guild);
    return guild;
  }

  channel(c: FakeChannel): FakeChannel {
    const thread = [10, 11, 12].includes(c.type);
    const made = { ...(thread || !c.guild_id ? {} : { permission_overwrites: [] }), ...c };
    this.channels.set(c.id, made);
    return made;
  }

  message(channelId: string, iso: string, content: string, extra: Record<string, unknown> = {}): FakeMessage {
    const m = {
      id: idAt(iso),
      channel_id: channelId,
      type: 0,
      author: { id: "800000000000000001", username: "mason", global_name: "Mason" },
      content,
      timestamp: iso,
      edited_timestamp: null,
      embeds: [],
      attachments: [],
      components: [],
      mentions: [],
      ...extra,
    };
    this.messages.push(m);
    return m;
  }

  private permissions(channel: FakeChannel): bigint {
    const guild = this.guilds.get(channel.guild_id!)!;
    const source = [10, 11, 12].includes(channel.type) ? this.channels.get(channel.parent_id!)! : channel;
    let bits = 0n;
    for (const r of guild.roles) if (r.id === guild.id || guild.botRoles.includes(r.id)) bits |= BigInt(r.permissions);
    if (bits & ADMIN) return ~0n;
    const over = source.permission_overwrites ?? [];
    for (const layer of [
      over.filter((o) => o.id === guild.id),
      over.filter((o) => guild.botRoles.includes(o.id)),
      over.filter((o) => o.type === 1 && o.id === BOT),
    ]) {
      for (const o of layer) bits &= ~BigInt(o.deny);
      for (const o of layer) bits |= BigInt(o.allow);
    }
    return bits;
  }

  private sent(m: FakeMessage): FakeMessage {
    if (this.messageContentIntent) return m;
    const author = m.author as { id: string };
    const mentions = m.mentions as Array<{ id: string }>;
    if (author.id === BOT || mentions.some((u) => u.id === BOT)) return m;
    const { poll: _poll, ...rest } = m;
    return { ...rest, content: "", embeds: [], attachments: [], components: [] };
  }

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    this.seen.push({ method: init.method ?? "GET", url, headers, body: init.body, redirect: init.redirect });
    const path = url.pathname.replace(/^\/api\/v10/, "");
    const at = this.canned.findIndex((c) => c.path.test(path));
    if (at !== -1) {
      const [{ answer }] = this.canned.splice(at, 1) as [{ answer: Canned | Error }];
      if (answer instanceof Error) throw answer;
      return this.answer(answer);
    }
    if ((init.method ?? "GET") !== "GET") return this.answer({ status: 405, body: { message: "405", code: 0 } });
    if (headers.authorization !== `Bot ${TOKEN}`) {
      return this.answer({ status: 401, body: { message: "401: Unauthorized", code: 0 } });
    }
    return this.answer(this.route(path, url.searchParams));
  }) as typeof fetch;

  private answer({ status, body, headers }: Canned): Response {
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
  }

  private route(path: string, q: URLSearchParams): Canned {
    const ok = (body: unknown): Canned => ({ status: 200, body });
    const missing: Canned = { status: 404, body: { message: "Unknown Channel", code: 10003 } };
    const forbidden: Canned = { status: 403, body: { message: "Missing Access", code: 50001 } };
    const p = path.split("/").slice(1);

    if (path === "/users/@me") return ok({ id: BOT, username: "reader", bot: true });
    if (path === "/users/@me/guilds") {
      const after = BigInt(q.get("after") ?? 0);
      const all = [...this.guilds.values()].filter((g) => BigInt(g.id) > after).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      return ok(all.slice(0, Number(q.get("limit"))).map((g) => ({ id: g.id, name: g.name, approximate_member_count: 3 })));
    }
    if (p[0] === "guilds") {
      const guild = this.guilds.get(p[1]!);
      if (!guild) return { status: 404, body: { message: "Unknown Guild", code: 10004 } };
      const inGuild = [...this.channels.values()].filter((c) => c.guild_id === guild.id && this.permissions(c) & VIEW);
      if (p[2] === "roles") return ok(guild.roles);
      if (p[2] === "members") return ok({ user: { id: BOT }, roles: guild.botRoles });
      if (p[2] === "channels") return ok(inGuild.filter((c) => ![10, 11, 12].includes(c.type)));
      const threads = inGuild.filter((c) => [10, 11, 12].includes(c.type));
      const archived = (c: FakeChannel) => (c.thread_metadata as { archived?: boolean } | undefined)?.archived === true;
      if (p[2] === "threads") return ok({ threads: threads.filter((t) => !archived(t)), members: [] });
      if (p[2] === "messages") {
        const wanted = q.getAll("channel_id");
        const hits = this.messages
          .filter((m) => inGuild.some((c) => c.id === m.channel_id))
          .filter((m) => !q.get("content") || String(m.content).includes(q.get("content")!))
          .filter((m) => !q.get("author_id") || (m.author as { id: string }).id === q.get("author_id"))
          .filter((m) => !q.get("min_id") || BigInt(m.id) > BigInt(q.get("min_id")!))
          .filter((m) => !q.get("max_id") || BigInt(m.id) < BigInt(q.get("max_id")!))
          .filter((m) => q.get("include_nsfw") === "true" || !this.channels.get(m.channel_id)!.nsfw)
          .filter((m) => this.searchIgnoresChannels || wanted.length === 0 || wanted.includes(m.channel_id))
          .sort((a, b) => (BigInt(a.id) > BigInt(b.id) === (q.get("sort_order") !== "asc") ? -1 : 1));
        const from = Number(q.get("offset") ?? 0);
        const page = hits.slice(from, from + Number(q.get("limit")));
        return ok({
          total_results: hits.length,
          doing_deep_historical_index: false,
          messages: page.map((m) => {
            const { reactions: _reactions, ...rest } = this.sent(m);
            return [rest];
          }),
          ...(this.searchOmitsThreads ? {} : { threads: threads.filter((t) => page.some((m) => m.channel_id === t.id)) }),
        });
      }
    }
    if (p[0] === "channels") {
      const channel = this.channels.get(p[1]!);
      if (!channel) return missing;
      if (channel.guild_id && !(this.permissions(channel) & VIEW)) return forbidden;
      if (p.length === 2) return ok(channel);
      const history = !channel.guild_id || (this.permissions(channel) & HISTORY) !== 0n;
      const held = this.messages.filter((m) => m.channel_id === channel.id);
      if (p[2] === "threads") {
        if (!history) return forbidden;
        const stamp = (c: FakeChannel) => (c.thread_metadata as { archive_timestamp: string }).archive_timestamp;
        const all = [...this.channels.values()]
          .filter((c) => c.parent_id === channel.id && (c.thread_metadata as { archived?: boolean } | undefined)?.archived)
          .filter((c) => !q.get("before") || Date.parse(stamp(c)) < Date.parse(q.get("before")!))
          .sort((a, b) => Date.parse(stamp(b)) - Date.parse(stamp(a)));
        const limit = Number(q.get("limit"));
        return ok({ threads: all.slice(0, limit), members: [], has_more: all.length > limit });
      }
      if (p[2] === "messages" && p[3]) {
        if (!history) return forbidden;
        const m = held.find((x) => x.id === p[3]);
        return m ? ok(this.sent(m)) : { status: 404, body: { message: "Unknown Message", code: 10008 } };
      }
      if (p[2] === "messages") {
        if (!history) return ok([]);
        if (q.get("before") && q.get("after")) return { status: 400, body: { message: "Invalid Form Body", code: 50035 } };
        const limit = Number(q.get("limit") ?? 50);
        const newest = held.sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1));
        const after = q.get("after");
        const before = q.get("before");
        const page = after
          ? newest.filter((m) => BigInt(m.id) > BigInt(after)).slice(-limit)
          : newest.filter((m) => !before || BigInt(m.id) < BigInt(before)).slice(0, limit);
        return ok(page.map((m) => this.sent(m)));
      }
    }
    return { status: 404, body: { message: "404: Not Found", code: 0 } };
  }
}
