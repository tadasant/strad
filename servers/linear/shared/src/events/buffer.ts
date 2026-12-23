/**
 * The ring buffer `events/poll` and webhook delivery are answered from: the
 * comment and issue events of the last N days, in ingest order, deduplicated
 * on the event id.
 *
 * The cursor, sequencing, eviction and merge rules are the Slack source's
 * (`servers/bundle-api/fork/slack/src/events/buffer.ts`): a cursor is a
 * sequence number that grows with the clock, so it survives a deploy and a
 * lost buffer; order is ingest order; truncation means an event above the
 * client's cursor was evicted. All three event types share one sequence.
 */
import { CURSOR_PREFIX, encodeCursor } from "./webhook/cursor.js";
import type { EventType, StoredEvent } from "./normalize.js";

export { encodeCursor };

export const DEFAULT_MAX_EVENTS = 100;
export const MAX_MAX_EVENTS = 1000;
export const MAX_BUFFERED_EVENTS = 20_000;
export const MAX_IDS = 100;

export class InvalidEventArguments extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidEventArguments";
  }
}

const ID_LISTS = ["author_ids", "team_ids", "project_ids", "issue_ids"] as const;
type IdList = (typeof ID_LISTS)[number];
const ARG_NAMES = new Set<string>([...ID_LISTS, "include_app_authors"]);

export type EventArgs = { eventType: EventType; include_app_authors: boolean } & Partial<Record<IdList, string[]>>;

/** Unknown keys are refused: a filter silently ignored widens a trigger. */
export function parseEventArgs(eventType: EventType, raw: unknown): EventArgs {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new InvalidEventArguments("arguments must be an object");
  const o = raw as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!ARG_NAMES.has(key)) {
      throw new InvalidEventArguments(
        `unknown argument "${key}" for ${eventType}; accepted: ${[...ARG_NAMES].join(", ")}`,
      );
    }
  }
  const out: EventArgs = { eventType, include_app_authors: true };
  for (const key of ID_LISTS) {
    const value = o[key];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v === "")) {
      throw new InvalidEventArguments(`${key} must be an array of Linear id strings`);
    }
    if (value.length > MAX_IDS) throw new InvalidEventArguments(`${key} takes at most ${MAX_IDS} ids`);
    out[key] = value as string[];
  }
  const include = o.include_app_authors;
  if (include !== undefined && include !== null) {
    if (typeof include !== "boolean") throw new InvalidEventArguments("include_app_authors must be a boolean");
    out.include_app_authors = include;
  }
  return out;
}

/** Every argument narrows. An empty list matches nothing: it names no id. */
export function matches(e: StoredEvent, a: EventArgs): boolean {
  if (e.name !== a.eventType) return false;
  const d = e.data;
  const author = "author_id" in d ? d.author_id : d.actor_id;
  const authorType = "author_type" in d ? d.author_type : d.actor_type;
  const within = (list: string[] | undefined, id: string | null) =>
    list === undefined || (id !== null && list.includes(id));
  return (
    within(a.author_ids, author) &&
    within(a.team_ids, d.team_id) &&
    within(a.project_ids, d.project_id) &&
    // An issue is named by its UUID or by its identifier (ENG-123).
    (a.issue_ids === undefined || a.issue_ids.includes(d.issue_id) || a.issue_ids.includes(d.issue_identifier)) &&
    (a.include_app_authors || authorType === "user")
  );
}

/** Null for a null or absent cursor ("from now"); throws for one this server did not mint. */
export function decodeCursor(cursor: unknown): number | null {
  if (cursor === undefined || cursor === null) return null;
  const seq = typeof cursor === "string" && cursor.startsWith(CURSOR_PREFIX) ? Number(cursor.slice(CURSOR_PREFIX.length)) : NaN;
  if (!Number.isSafeInteger(seq) || seq < 0) throw new InvalidEventArguments("cursor is not one this server issued");
  return seq;
}

export interface BufferDoc {
  version: 1;
  last_seq: number;
  evicted_through: number;
  /** Epoch ms the last complete read of Linear started. */
  live_through: number | null;
  /** Epoch ms of the first-ever read. Nothing from before it is an event. */
  started_at: number | null;
  events: StoredEvent[];
}

export interface PollOutcome {
  events: StoredEvent[];
  cursor: number;
  truncated: boolean;
  hasMore: boolean;
}

export class EventBuffer {
  private events: StoredEvent[] = [];
  private ids = new Set<string>();
  private lastSeq = 0;
  private evictedThrough = 0;
  liveThrough: number | null = null;
  startedAt: number | null = null;
  /** Bumped on every change; the persister flushes when it moves. */
  revision = 0;

  constructor(
    private readonly retentionMs: number,
    private readonly clock: () => number = Date.now,
    private readonly maxEvents: number = MAX_BUFFERED_EVENTS,
  ) {}

  get size(): number {
    return this.events.length;
  }

  get head(): number {
    return this.lastSeq;
  }

  get evictedThroughSeq(): number {
    return this.evictedThrough;
  }

  has(eventId: string): boolean {
    return this.ids.has(eventId);
  }

  private firstAfter(after: number): number {
    let lo = 0;
    let hi = this.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.events[mid]!.seq <= after) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Matching events after `after`, oldest first, at most `limit`. What webhook delivery reads. */
  eventsAfter(after: number, args: EventArgs, limit: number): StoredEvent[] {
    const out: StoredEvent[] = [];
    for (let i = this.firstAfter(after); i < this.events.length && out.length < limit; i++) {
      if (matches(this.events[i]!, args)) out.push(this.events[i]!);
    }
    return out;
  }

  private nextSeq(): number {
    this.lastSeq = Math.max(this.lastSeq + 1, this.clock() * 1000);
    return this.lastSeq;
  }

  private expired(timestamp: string): boolean {
    return Date.parse(timestamp) < this.clock() - this.retentionMs;
  }

  /** Appends unless the id is already buffered or the event is past retention. */
  add(event: Omit<StoredEvent, "seq">): StoredEvent | null {
    if (this.ids.has(event.eventId) || this.expired(event.timestamp)) return null;
    const stored: StoredEvent = { ...event, seq: this.nextSeq() };
    this.events.push(stored);
    this.ids.add(stored.eventId);
    this.revision++;
    this.prune();
    return stored;
  }

  prune(): void {
    const before = this.events.length;
    const kept: StoredEvent[] = [];
    for (const e of this.events) {
      if (this.expired(e.timestamp)) this.evict(e);
      else kept.push(e);
    }
    while (kept.length > this.maxEvents) this.evict(kept.shift()!);
    this.events = kept;
    if (this.events.length !== before) this.revision++;
  }

  private evict(e: StoredEvent): void {
    this.ids.delete(e.eventId);
    this.evictedThrough = Math.max(this.evictedThrough, e.seq);
  }

  poll(opts: { cursor: number | null; args: EventArgs; maxEvents: number; maxAgeMs?: number }): PollOutcome {
    if (opts.cursor === null) return { events: [], cursor: this.lastSeq, truncated: false, hasMore: false };
    const from = opts.cursor;
    const notBefore = opts.maxAgeMs !== undefined ? this.clock() - opts.maxAgeMs : -Infinity;
    const out: StoredEvent[] = [];
    let hasMore = false;
    for (let i = this.firstAfter(from); i < this.events.length; i++) {
      const e = this.events[i]!;
      if (Date.parse(e.timestamp) < notBefore || !matches(e, opts.args)) continue;
      if (out.length >= opts.maxEvents) {
        hasMore = true;
        break;
      }
      out.push(e);
    }
    return {
      events: out,
      cursor: hasMore ? out[out.length - 1]!.seq : Math.max(from, this.lastSeq),
      truncated: from < this.evictedThrough,
      hasMore,
    };
  }

  toDoc(): BufferDoc {
    return {
      version: 1,
      last_seq: this.lastSeq,
      evicted_through: this.evictedThrough,
      live_through: this.liveThrough,
      started_at: this.startedAt,
      events: this.events,
    };
  }

  /**
   * Folds a persisted document in: the union by event id. `resequence`: false
   * at boot, when the document's numbers are the ones clients hold; true after
   * a write conflict, when another live process's events must land after every
   * cursor this one has handed out.
   */
  merge(doc: BufferDoc, opts: { resequence: boolean }): void {
    if (doc.version !== 1) return;
    this.lastSeq = Math.max(this.lastSeq, doc.last_seq);
    this.evictedThrough = Math.max(this.evictedThrough, doc.evicted_through);
    for (const e of [...doc.events].sort((a, b) => a.seq - b.seq)) {
      if (this.ids.has(e.eventId)) continue;
      this.events.push(opts.resequence ? { ...e, seq: this.nextSeq() } : e);
      this.ids.add(e.eventId);
    }
    this.events.sort((a, b) => a.seq - b.seq);
    if (doc.live_through !== null) this.liveThrough = Math.max(this.liveThrough ?? 0, doc.live_through);
    if (doc.started_at !== null) this.startedAt = Math.min(this.startedAt ?? doc.started_at, doc.started_at);
    this.revision++;
    this.prune();
  }

  /** Becomes exactly the document: what a superseded process answers polls from. */
  replace(doc: BufferDoc): void {
    if (doc.version !== 1) return;
    this.events = [...doc.events].sort((a, b) => a.seq - b.seq);
    this.ids = new Set(this.events.map((e) => e.eventId));
    this.lastSeq = doc.last_seq;
    this.evictedThrough = doc.evicted_through;
    this.liveThrough = doc.live_through;
    this.startedAt = doc.started_at;
    this.revision++;
  }
}
