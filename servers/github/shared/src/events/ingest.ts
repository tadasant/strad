/**
 * The GitHub events ingest: ONE reader of the configured repositories' issues,
 * pull requests and comments, a sealed ring buffer in strad's state store, and
 * webhook delivery out of it.
 *
 * HOW A CHANGE IS HEARD ABOUT.
 *   - POLLED: each repository, every {@link POLL_MS}. Three lists, newest first:
 *     issue events, issue comments, review comments. Each is a conditional
 *     request, and GitHub does not count a 304 against the rate limit.
 *   - PUSHED, when the App's webhook is configured (`inbound.ts`): a delivery
 *     starts the same read of its one repository within a second or two. GitHub
 *     never retries a delivery, so the poll stays on, every {@link POLL_PUSHED_MS}.
 *   Either way the READ makes the events, so the two cannot disagree, and an
 *   event read twice has one id.
 *
 * EACH REPOSITORY IS ITS OWN. Its progress and its errors are, so one that was
 * deleted or that the App lost holds up no other. A rate limit is the account's. A repository's
 * first-ever read takes nothing older than itself.
 *
 * WHO WE ARE COMES FIRST. Nothing is read until GitHub has said which App this
 * is: without that, the App's own replies would be events.
 *
 * ONE PROCESS READS: the lease (`store.ts`). A superseded process stops
 * reading and answers polls from the owner's buffer.
 *
 * NOTHING HERE THROWS INTO THE HOST. A failure is a state and a log line, and
 * no line carries a comment, a title, a token or a secret.
 */
import type { AppIdentity } from "../auth.js";
import { gone, type GitHubClient } from "../client.js";
import type { EnvLike, Repo } from "../config.js";
import { GitHubApiError } from "../errors.js";
import {
  decodeCursor,
  DEFAULT_MAX_EVENTS,
  encodeCursor,
  EventBuffer,
  InvalidEventArguments,
  MAX_MAX_EVENTS,
  parseEventArgs,
  type BufferDoc,
  type EventArgs,
} from "./buffer.js";
import {
  eventsRequested,
  GITHUB_EVENTS_ENV,
  loadEventsConfig,
  missingEventsEnv,
  notConfiguredMessage,
  type GitHubEventsConfig,
} from "./config.js";
import { checkInbound, type InboundAnswer, type InboundRequest } from "./inbound.js";
import {
  commentEvent,
  commentEventId,
  EVENT_TYPES,
  isOwn,
  issueEventId,
  numberIn,
  reviewCommentEventId,
  stateEvent,
  type EventType,
  type IssueCommentNode,
  type IssueEventNode,
  type IssueNode,
  type NewEvent,
  type ReviewCommentNode,
} from "./normalize.js";
import { GcsBlobStore, type BlobStore } from "./state-store.js";
import { EventsStore, LEASE_CHECK_MS, SupersededError } from "./store.js";
import { WebhookDelivery, type SubscribeInput, type SubscribeResult } from "./webhook/delivery.js";
import { HttpsWebhookTransport, type WebhookTransport } from "./webhook/transport.js";

export const POLL_MS = 60_000;
export const POLL_PUSHED_MS = 120_000;
/**
 * The least time between two reads of one repository that deliveries start. It
 * doubles with each such read, up to the second figure, and starts over once
 * deliveries have stopped for the third: a lone comment is read at once, and an
 * hour of bulk edits costs no more than polling.
 */
export const PUSH_GAP_MS = 2_000;
export const PUSH_GAP_MAX_MS = POLL_MS;
export const PUSH_QUIET_MS = 60_000;
/** One more read this long after a delivery, in case the first beat GitHub's own replication. */
export const PUSH_FOLLOW_UP_MS = 5_000;
/** How far before the last complete read each read reaches: clock skew, and GitHub's own lag. */
export const OVERLAP_MS = 10 * 60_000;
export const SCHEDULER_TICK_MS = 1_000;
export const WEBHOOK_TICK_MS = 1_000;
export const NEXT_POLL_MS = 5_000;
export const PAGE_SIZE = 100;
/** Pages of one list a read follows. Past it the oldest are lost, and the status says so. */
export const MAX_PAGES = 100;
/** Repositories read at once. GitHub asks for few concurrent requests. */
export const MAX_READERS = 5;
/** Deliveries remembered by id. A forgotten one costs a read, and still makes no second event. */
const MAX_DELIVERY_IDS = 5_000;
/** An App can be renamed, and its comments are recognised by its name. */
const IDENTITY_TTL_MS = 60 * 60_000;
const FLUSH_DEBOUNCE_MS = 2_000;
const LEASE_STALE_MS = LEASE_CHECK_MS * 3;
const SUPERSEDED_RELOAD_MS = 5_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

/** One repository, as this process is reading it. */
interface Watch {
  repo: Repo;
  reading: boolean;
  lastReadAt: number | null;
  /** When a delivery asked for a read, and for the one after it. */
  wakeAt: number | null;
  followUpAt: number | null;
  pushGap: number;
  lastDeliveryAt: number | null;
  /** By list. Only from a read whose every event reached the buffer. */
  etags: Map<string, string>;
  /**
   * Issues and reviews looked up by a read that a rate limit cut short, for the
   * next one. Without them a read that needs more than an hour's allowance
   * would start over every hour and never end.
   */
  lookups: Map<string, unknown>;
  last: { at: number; added: number; cut: boolean } | null;
  error: string | null;
}

export type IngestState =
  | "not_configured"
  | "config_error"
  | "starting"
  | "running"
  | "degraded"
  | "superseded"
  | "stopped";

export class EventsNotServed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventsNotServed";
  }
}
export { InvalidEventArguments };

export interface PollParams {
  name: EventType;
  arguments?: unknown;
  cursor?: unknown;
  maxEvents?: unknown;
  maxAgeMs?: unknown;
}

export interface PollResult {
  events: { eventId: string; name: string; timestamp: string; data: Record<string, unknown> }[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

export interface IngestDeps {
  env: EnvLike;
  /** The mount's slug: names the default state folder. */
  slug: string;
  /** Null when the mount has no app credentials, or they are malformed. */
  client: GitHubClient | null;
  /** Why `client` is null. */
  clientProblem?: string | null;
  repos?: ReadonlyMap<string, Repo>;
  blobs?: BlobStore;
  webhookTransport?: WebhookTransport;
  clock?: () => number;
  /** Tests only: no timers; every periodic step driven by hand. */
  manualTimers?: boolean;
  warn?: (message: string) => void;
}

export class GitHubEventsIngest {
  state: IngestState;
  private readonly config: GitHubEventsConfig | null = null;
  private readonly problem: string | null = null;
  private readonly clock: () => number;
  private readonly manual: boolean;
  private readonly store: EventsStore | null = null;
  private readonly buffer: EventBuffer | null = null;
  private readonly deliveries = new Map<EventType, WebhookDelivery<EventArgs>>();

  private ready: Promise<void> | null = null;
  private booted = false;
  private stopped = false;
  private bootFailure: unknown = null;
  private bootBackoffMs = BACKOFF_START_MS;
  private timers: ReturnType<typeof setInterval>[] = [];
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushedRevision = -1;
  private flushing: Promise<void> | null = null;
  private lastSupersededReload = 0;
  /** Bumped when ownership changes hands: a read started under one never writes under another. */
  private epoch = 0;

  private identity: AppIdentity | null = null;
  private identityAt = 0;
  private identifying: Promise<AppIdentity> | null = null;
  private readonly watches = new Map<string, Watch>();
  private readers = 0;
  /** By account: no read before this. The limit is an installation's, and an account has one. */
  private readonly notBefore = new Map<string, number>();
  private readonly deliveryIds = new Set<string>();

  private lastError: string | null = null;
  private lastFlushAt: number | null = null;
  private lastFlushError: string | null = null;
  private inbound = { accepted: 0, refused: 0, duplicates: 0, lastAcceptedAt: null as number | null };

  constructor(private readonly deps: IngestDeps) {
    this.clock = deps.clock ?? Date.now;
    this.manual = deps.manualTimers === true;
    const missing = missingEventsEnv(deps.env);
    if (missing.length > 0) {
      this.problem = notConfiguredMessage(missing);
      this.state = "not_configured";
      if (eventsRequested(deps.env)) this.warn(this.problem);
      return;
    }
    let config: GitHubEventsConfig;
    try {
      if (!deps.client) throw new Error(deps.clientProblem ?? "GitHub is not configured on this mount.");
      config = loadEventsConfig(deps.env, deps.slug);
    } catch (err) {
      this.problem = errText(err);
      this.state = "config_error";
      this.warn(this.problem);
      return;
    }
    this.config = config;
    this.state = "starting";
    for (const [key, repo] of deps.repos ?? []) {
      this.watches.set(key, {
        repo,
        reading: false,
        lastReadAt: null,
        wakeAt: null,
        followUpAt: null,
        pushGap: PUSH_GAP_MS,
        lastDeliveryAt: null,
        etags: new Map(),
        lookups: new Map(),
        last: null,
        error: null,
      });
    }
    for (const problem of [config.signingSecretProblem, config.webhookAccessProblem]) if (problem) this.warn(problem);

    const blobs =
      deps.blobs ??
      new GcsBlobStore({
        bucket: config.bucket,
        clientEmail: config.clientEmail,
        privateKey: config.privateKey,
        who: "the GitHub events ingest",
        warn: (message) => this.warn(message),
      });
    const store = new EventsStore(blobs, config.encryptionKey, config.prefix, this.clock);
    const buffer = new EventBuffer(config.retentionDays * 86_400_000, this.clock);
    this.store = store;
    this.buffer = buffer;
    const transport = deps.webhookTransport ?? new HttpsWebhookTransport();
    for (const type of EVENT_TYPES) {
      this.deliveries.set(
        type,
        new WebhookDelivery<EventArgs>({
          store: store.registryFor(type),
          source: {
            head: () => buffer.head,
            evictedThrough: () => buffer.evictedThroughSeq,
            eventsAfter: (after, args, limit) => buffer.eventsAfter(after, args, limit),
          },
          transport,
          parseArgs: (raw) => parseEventArgs(type, raw),
          access: config.webhookAccess,
          clock: this.clock,
          warn: (message) => this.warn(`${type}: ${message}`),
        }),
      );
    }
  }

  get configured(): boolean {
    return this.config !== null;
  }

  private warn(message: string): void {
    (this.deps.warn ?? ((m: string) => console.warn(`[github-events ${this.deps.slug}] ${m}`)))(message);
  }

  // --- lifecycle ----------------------------------------------------------------

  /** Idempotent. Resolves once the persisted buffer is loaded and the lease claimed. */
  start(): Promise<void> {
    if (!this.config || this.stopped) return Promise.resolve();
    if (this.retryTimer) return Promise.reject(this.bootFailure);
    this.ready ??= this.boot();
    return this.ready;
  }

  private async boot(): Promise<void> {
    const store = this.store!;
    const buffer = this.buffer!;
    try {
      const doc = await store.readBuffer();
      if (doc) buffer.merge(doc, { resequence: false });
      this.flushedRevision = buffer.revision;
      buffer.keepRepos(new Set(this.watches.keys()));
      await store.claimLease();
      this.bootFailure = null;
      this.booted = true;
      this.state = "running";
    } catch (err) {
      // Serving an empty buffer would answer every poll "nothing new".
      this.fail(`loading the buffer from GCS: ${errText(err)}`);
      this.state = "degraded";
      this.ready = null;
      this.bootFailure = err;
      if (!this.manual && !this.stopped) {
        const wait = this.bootBackoffMs;
        this.bootBackoffMs = Math.min(this.bootBackoffMs * 2, BACKOFF_MAX_MS);
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.start().catch(() => {});
        }, wait);
        this.retryTimer.unref?.();
      }
      throw err;
    }
    if (this.stopped || this.manual) return;
    this.timers.push(
      setInterval(() => void this.leaseTick(), LEASE_CHECK_MS),
      setInterval(() => void this.schedulerTick(), SCHEDULER_TICK_MS),
      setInterval(() => void this.webhookTick(), WEBHOOK_TICK_MS),
    );
    for (const t of this.timers) t.unref?.();
    void this.schedulerTick();
  }

  /** Flushes and stops. The host calls it on SIGTERM. */
  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.timers = [];
    this.retryTimer = this.flushTimer = null;
    // Not the read in flight: the next process repeats it from where the last one ended,
    // and waiting on GitHub would spend the shutdown's few seconds.
    try {
      await this.flush();
      for (const d of this.deliveries.values()) await d.flush();
    } catch (err) {
      this.warn(`close: ${errText(err)}`);
    }
    if (this.config) this.state = "stopped";
  }

  private get owner(): boolean {
    return this.booted && !this.stopped && !this.store!.superseded;
  }

  // --- reading GitHub ---------------------------------------------------------------

  /**
   * Reads every repository that is due, a few at a time. Resolves once the
   * readers it started have nothing left. The interval calls it, and tests do.
   */
  async schedulerTick(): Promise<void> {
    const started: Promise<void>[] = [];
    while (this.readers < MAX_READERS && this.nextDue()) started.push(this.reader());
    await Promise.all(started);
  }

  private async reader(): Promise<void> {
    this.readers++;
    try {
      for (let w = this.nextDue(); w; w = this.nextDue()) await this.readRepo(w);
    } finally {
      this.readers--;
    }
  }

  /** One a delivery asked for goes before one whose turn it is, and then the longest unread. */
  private nextDue(): Watch | null {
    if (!this.owner) return null;
    const now = this.clock();
    const interval = this.config!.signingSecret ? POLL_PUSHED_MS : POLL_MS;
    let best: Watch | null = null;
    let bestRank = -Infinity;
    for (const w of this.watches.values()) {
      if (w.reading || now < (this.notBefore.get(w.repo.owner.toLowerCase()) ?? 0)) continue;
      const waited = w.lastReadAt === null ? Number.MAX_SAFE_INTEGER / 4 : now - w.lastReadAt;
      const asked = (w.wakeAt !== null && now >= w.wakeAt) || (w.followUpAt !== null && now >= w.followUpAt);
      if (!asked && waited < interval) continue;
      const rank = asked ? Number.MAX_SAFE_INTEGER / 2 + waited : waited;
      if (rank > bestRank) [best, bestRank] = [w, rank];
    }
    return best;
  }

  private async readRepo(w: Watch): Promise<void> {
    const buffer = this.buffer!;
    const started = this.clock();
    const epoch = this.epoch;
    w.reading = true;
    w.lastReadAt = started;
    const woken = w.wakeAt !== null && w.wakeAt <= started;
    const followed = w.followUpAt !== null && w.followUpAt <= started;
    if (woken) w.wakeAt = null;
    if (followed) w.followUpAt = null;
    if (woken || followed) w.pushGap = Math.min(w.pushGap * 2, PUSH_GAP_MAX_MS);
    const current = () => this.owner && epoch === this.epoch;
    try {
      const app = await this.whoAmI();
      if (!current()) return;
      let progress = buffer.progress(w.repo.key);
      if (progress === null) {
        // GitHub's times are whole seconds.
        progress = { started_at: Math.floor(started / 1000) * 1000, live_through: started };
        buffer.setProgress(w.repo.key, progress);
        this.scheduleFlush();
      }
      const since = Math.max(
        progress.live_through - OVERLAP_MS,
        progress.started_at,
        started - this.config!.retentionDays * 86_400_000,
      );
      const { events, cut, etags } = await this.read(w, since, app);
      if (!current()) return;
      events.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
      let added = 0;
      for (const e of events) if (buffer.add(e)) added++;
      buffer.setProgress(w.repo.key, { ...progress, live_through: started });
      w.etags = etags;
      w.lookups = new Map();
      this.scheduleFlush();
      w.last = { at: started, added, cut };
      w.error = null;
      if (cut) {
        this.warn(`${w.repo.fullName}: more than ${MAX_PAGES} pages since the last read; the oldest are not events`);
      }
    } catch (err) {
      // Nothing advanced: the next read starts from the same place.
      if (!current()) return;
      if (err instanceof GitHubApiError && err.retryAfterMs !== undefined) {
        this.notBefore.set(w.repo.owner.toLowerCase(), this.clock() + err.retryAfterMs);
      } else {
        w.lookups = new Map();
      }
      const message = errText(err);
      if (message !== w.error) this.warn(`reading ${w.repo.fullName}: ${message}`);
      w.error = message;
    } finally {
      w.reading = false;
    }
  }

  private async whoAmI(): Promise<AppIdentity> {
    if (this.identity && this.clock() - this.identityAt < IDENTITY_TTL_MS) return this.identity;
    this.identifying ??= this.deps
      .client!.auth.identity()
      .then((identity) => {
        this.identityAt = this.clock();
        return (this.identity = identity);
      })
      .finally(() => {
        this.identifying = null;
      });
    try {
      return await this.identifying;
    } catch (err) {
      // An App already known is still the same App.
      if (this.identity) return this.identity;
      throw err;
    }
  }

  private async read(
    w: Watch,
    since: number,
    app: AppIdentity,
  ): Promise<{ events: NewEvent[]; cut: boolean; etags: Map<string, string> }> {
    const client = this.deps.client!;
    const buffer = this.buffer!;
    const { repo } = w;
    const events: NewEvent[] = [];
    const etags = new Map<string, string>();
    let cut = false;

    /**
     * Asks newest first by `at`, back to `since`, and returns oldest first: GitHub's
     * times are whole seconds, and a tie must keep the order things happened in.
     * A 304 has nothing this process has not already taken.
     */
    const list = async <T>(path: string, query: Record<string, string>, at: (node: T) => string): Promise<T[]> => {
      const nodes: T[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const params = { ...query, per_page: PAGE_SIZE, ...(page > 1 ? { page } : {}) };
        const got = await client.fetch<T[]>(repo, path, params, page === 1 ? (w.etags.get(path) ?? null) : null);
        if (page === 1 && got.etag !== null) etags.set(path, got.etag);
        if (got.unchanged) return [];
        const fresh = got.data!.filter((node) => Date.parse(at(node)) >= since);
        nodes.push(...fresh);
        if (!got.more || fresh.length < got.data!.length) return nodes.reverse();
      }
      cut = true;
      return nodes.reverse();
    };
    const lookUp = async <T>(path: string): Promise<T | null> => {
      if (!w.lookups.has(path)) {
        const found = await client.get<T>(repo, path).catch((err: unknown) => {
          if (gone(err)) return null;
          throw err;
        });
        w.lookups.set(path, found);
      }
      return w.lookups.get(path) as T | null;
    };
    const issueAt = (path: string) => lookUp<IssueNode>(path);
    const reviewAt = (path: string) => lookUp<{ submitted_at?: string | null }>(path);

    const issueEvents = await list<IssueEventNode>("/issues/events", {}, (e) => e.created_at);
    const merged = new Set(issueEvents.filter((e) => e.event === "merged" && e.issue).map((e) => e.issue!.number));
    for (const e of issueEvents) {
      if (buffer.has(issueEventId(e.id))) continue;
      const event = stateEvent(repo, e, merged);
      if (event) events.push(event);
    }

    const newest = { sort: "created", direction: "desc" };
    for (const c of await list<IssueCommentNode>("/issues/comments", newest, (c) => c.created_at)) {
      if (isOwn(c, app) || buffer.has(commentEventId(c.id))) continue;
      const number = numberIn(c.issue_url);
      const issue = number === null ? null : await issueAt(`/issues/${number}`);
      if (issue) events.push(commentEvent(repo, issue, c, "conversation", c.created_at));
    }

    // By update: a comment drafted long ago is updated when its review is submitted.
    const updated = { sort: "updated", direction: "desc" };
    for (const c of await list<ReviewCommentNode>("/pulls/comments", updated, (c) => c.updated_at)) {
      if (isOwn(c, app) || buffer.has(reviewCommentEventId(c.id))) continue;
      const number = numberIn(c.pull_request_url);
      if (number === null) continue;
      const review =
        c.pull_request_review_id === null
          ? null
          : await reviewAt(`/pulls/${number}/reviews/${c.pull_request_review_id}`);
      const at = review?.submitted_at ?? c.created_at;
      // Otherwise it is an edit of a comment from before.
      if (Date.parse(at) < since) continue;
      const issue = await issueAt(`/issues/${number}`);
      if (issue) events.push(commentEvent(repo, issue, c, "review", at));
    }
    return { events, cut, etags };
  }

  // --- the App's webhook ----------------------------------------------------------------

  /**
   * One delivery from GitHub. Answers at once: the read it asks for runs on the
   * scheduler. A process that is not the reader accepts it and does nothing,
   * because the reader's own poll covers it.
   */
  receive(request: InboundRequest): InboundAnswer {
    const now = this.clock();
    const { answer, repo } = checkInbound(this.config?.signingSecret ?? null, request, this.watches);
    if (answer.status !== 200) {
      this.inbound.refused++;
      return answer;
    }
    if (this.deliveryIds.has(request.delivery!)) {
      this.inbound.duplicates++;
      return { status: 200, body: { ok: true, relevant: repo !== null, duplicate: true } };
    }
    this.inbound.accepted++;
    this.inbound.lastAcceptedAt = now;
    if (repo === null || !this.owner) return answer;
    this.deliveryIds.add(request.delivery!);
    if (this.deliveryIds.size > MAX_DELIVERY_IDS) this.deliveryIds.delete(this.deliveryIds.values().next().value!);
    const w = this.watches.get(repo)!;
    if (w.lastDeliveryAt === null || now - w.lastDeliveryAt >= PUSH_QUIET_MS) w.pushGap = PUSH_GAP_MS;
    w.lastDeliveryAt = now;
    const soonest = (w.lastReadAt ?? 0) + w.pushGap;
    w.wakeAt ??= Math.max(now, soonest);
    w.followUpAt = Math.max(now + PUSH_FOLLOW_UP_MS, soonest);
    return answer;
  }

  // --- persistence and the lease ----------------------------------------------------------

  /** Exposed for tests; the interval calls it. */
  async leaseTick(): Promise<void> {
    if (!this.store || this.stopped || !this.booted) return;
    try {
      if (!this.store.superseded) {
        if (!(await this.store.checkLease())) this.onSuperseded();
        return;
      }
      if (await this.store.reclaimIfStale(LEASE_STALE_MS)) {
        this.newEpoch();
        const doc = await this.store.readBuffer();
        if (doc) this.buffer!.replace(doc);
        this.flushedRevision = this.buffer!.revision;
        this.buffer!.keepRepos(new Set(this.watches.keys()));
        this.state = "running";
        this.lastError = null;
        this.warn("took the lease back from an owner that stopped heartbeating");
        if (!this.manual) void this.schedulerTick();
      }
    } catch (err) {
      this.warn(`lease check failed: ${errText(err)}`);
    }
  }

  /** The buffer is another process's from here: what was unchanged since our last read says nothing about it. */
  private newEpoch(): void {
    this.epoch++;
    for (const w of this.watches.values()) [w.etags, w.lookups] = [new Map(), new Map()];
  }

  private onSuperseded(): void {
    this.newEpoch();
    this.state = "superseded";
    this.lastError = new SupersededError().message;
  }

  private scheduleFlush(): void {
    if (this.manual || this.flushTimer || this.stopped) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_DEBOUNCE_MS);
    this.flushTimer.unref?.();
  }

  /** Writes the buffer if it changed since the last write. Never throws. */
  async flush(): Promise<void> {
    if (!this.store || !this.buffer || this.store.superseded || !this.booted) return;
    if (this.flushing) await this.flushing;
    if (this.buffer.revision === this.flushedRevision) return;
    const buffer = this.buffer;
    const revision = buffer.revision;
    this.flushing = this.store
      .writeBuffer(buffer.toDoc(), (theirs: BufferDoc) => {
        buffer.merge(theirs, { resequence: true });
        return buffer.toDoc();
      })
      .then(() => {
        this.flushedRevision = Math.max(this.flushedRevision, revision);
        this.lastFlushAt = this.clock();
        this.lastFlushError = null;
      })
      .catch((err: unknown) => {
        if (err instanceof SupersededError) {
          this.onSuperseded();
          return;
        }
        this.lastFlushError = errText(err);
        this.warn(`buffer flush failed: ${errText(err)}`);
      })
      .finally(() => {
        this.flushing = null;
      });
    await this.flushing;
  }

  // --- webhook delivery to subscribers -------------------------------------------------------

  /** Delivers what is due, when this process holds the lease. Exposed for tests. */
  async webhookTick(): Promise<void> {
    if (this.stopped) return;
    for (const d of this.deliveries.values()) await d.tick(this.owner);
  }

  /** Tests: wait for every POST in flight. */
  async webhooksSettled(): Promise<void> {
    for (const d of this.deliveries.values()) await d.settle();
  }

  async subscribe(
    input: Omit<SubscribeInput<EventArgs>, "parsedArguments" | "eventType"> & { eventType: EventType },
  ): Promise<SubscribeResult> {
    const args = this.checkedArgs(input.eventType, input.arguments);
    await this.served();
    return this.deliveries.get(input.eventType)!.subscribe({ ...input, parsedArguments: args });
  }

  async unsubscribe(input: {
    eventType: EventType;
    principal: string;
    name: string;
    url: string;
    arguments: Record<string, unknown>;
  }): Promise<void> {
    await this.served();
    await this.deliveries.get(input.eventType)!.unsubscribe(input);
  }

  /** A trigger on a repository nobody reads would never fire, so it is refused where it is made. */
  private checkedArgs(eventType: EventType, raw: unknown): EventArgs {
    const args = parseEventArgs(eventType, raw);
    const unknown = args.repos?.find((repo) => !this.watches.has(repo));
    if (unknown !== undefined && this.config) {
      throw new InvalidEventArguments(
        `"${unknown.slice(0, 200)}" is not a repository this server is configured for. It has: ` +
          [...this.watches.values()].map((w) => w.repo.fullName).join(", "),
      );
    }
    return args;
  }

  private async served(): Promise<void> {
    if (!this.config) throw new EventsNotServed(this.problem ?? "GitHub events are not configured on this mount.");
    try {
      await this.start();
    } catch (err) {
      throw new EventsNotServed(
        `The GitHub events buffer could not be loaded from GCS (${errText(err)}). This is retried automatically.`,
      );
    }
    if (!this.store!.superseded || this.clock() - this.lastSupersededReload < SUPERSEDED_RELOAD_MS) return;
    this.lastSupersededReload = this.clock();
    try {
      const doc = await this.store!.readBuffer();
      if (doc) this.buffer!.replace(doc);
    } catch (err) {
      this.warn(`superseded re-read failed: ${errText(err)}`);
    }
  }

  // --- events/poll ------------------------------------------------------------------------------

  async poll(params: PollParams): Promise<PollResult> {
    if (!this.config) throw new EventsNotServed(this.problem ?? "GitHub events are not configured on this mount.");
    const args = this.checkedArgs(params.name, params.arguments);
    const cursor = decodeCursor(params.cursor);
    const { maxEvents, maxAgeMs } = params;
    if (maxEvents !== undefined && maxEvents !== null && !(Number.isInteger(maxEvents) && (maxEvents as number) >= 1)) {
      throw new InvalidEventArguments("maxEvents must be a positive integer");
    }
    if (maxAgeMs !== undefined && maxAgeMs !== null && !(typeof maxAgeMs === "number" && maxAgeMs >= 0)) {
      throw new InvalidEventArguments("maxAgeMs must be a non-negative number");
    }
    await this.served();
    const out = this.buffer!.poll({
      cursor,
      args,
      maxEvents: Math.min((maxEvents as number | null | undefined) ?? DEFAULT_MAX_EVENTS, MAX_MAX_EVENTS),
      ...(typeof maxAgeMs === "number" ? { maxAgeMs } : {}),
    });
    return {
      events: out.events.map((e) => ({
        eventId: e.eventId,
        name: e.name,
        timestamp: e.timestamp,
        data: e.data as unknown as Record<string, unknown>,
      })),
      cursor: encodeCursor(out.cursor),
      truncated: out.truncated,
      hasMore: out.hasMore,
      nextPollMs: NEXT_POLL_MS,
    };
  }

  // --- status -------------------------------------------------------------------------------------

  /** Every secret of this ingest's, for the tools' scrubber. */
  secrets(): string[] {
    return this.config?.signingSecret ? [this.config.signingSecret] : [];
  }

  status(): Record<string, unknown> {
    const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
    if (!this.config) return { state: this.state, events_served: false, reason: this.problem };
    const b = this.buffer!;
    const now = this.clock();
    const pushed = this.config.signingSecret !== null;
    const watches = [...this.watches.values()];
    const failing = this.state === "running" && watches.some((w) => w.error !== null);
    return {
      state: failing ? "degraded" : this.state,
      events_served: true,
      event_types: EVENT_TYPES,
      last_error: this.lastError,
      app: this.identity?.slug ?? null,
      poll_every_seconds: (pushed ? POLL_PUSHED_MS : POLL_MS) / 1000,
      repositories: watches.map((w) => {
        const limited = this.notBefore.get(w.repo.owner.toLowerCase()) ?? 0;
        return {
          repository: w.repo.fullName,
          read_through: iso(b.progress(w.repo.key)?.live_through),
          last_read: w.last && { ...w.last, at: iso(w.last.at) },
          error: w.error,
          ...(limited > now ? { rate_limited_until: iso(limited) } : {}),
        };
      }),
      github_webhook: {
        configured: pushed,
        problem: this.config.signingSecretProblem,
        ...(pushed ? {} : { to_configure: GITHUB_EVENTS_ENV.signingSecret }),
        accepted: this.inbound.accepted,
        duplicates: this.inbound.duplicates,
        refused: this.inbound.refused,
        last_accepted_at: iso(this.inbound.lastAcceptedAt),
      },
      buffer: {
        events: b.size,
        retention_days: this.config.retentionDays,
        last_flush_at: iso(this.lastFlushAt),
        last_flush_error: this.lastFlushError,
        gcs_prefix: this.config.prefix,
      },
      lease: this.store!.lease,
      webhook_subscriptions: [...this.deliveries.values()].flatMap((d) => d.status()),
      delivery_access_problem: this.config.webhookAccessProblem,
    };
  }

  /** A failure that repeats is said once. */
  private fail(message: string): void {
    if (message !== this.lastError) this.warn(message);
    this.lastError = message;
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
