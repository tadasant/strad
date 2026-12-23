/**
 * The Linear events ingest: ONE reader of one workspace's comments and issue
 * history, a sealed ring buffer in strad's state store, and webhook delivery
 * out of it.
 *
 * HOW A CHANGE IS HEARD ABOUT.
 *   - POLLED: comments created, and issues updated, since just before the last
 *     complete read, every {@link POLL_MS}.
 *   - PUSHED, when Linear's webhook is configured (`inbound.ts`): a delivery
 *     starts the same read within a second or two. Linear retries a delivery
 *     only three times and can disable a webhook, so the poll stays on, every
 *     {@link POLL_PUSHED_MS}.
 *   Either way the READ makes the events, so the two cannot disagree, and an
 *   event read twice has one id.
 *
 * A FIRST-EVER BOOT reads nothing older than itself, and remembers when that
 * was (`started_at`), because each read reaches back past the last one.
 *
 * WHO WE ARE COMES FIRST. Nothing is read until Linear has said which user the
 * app is: without that, the app's own replies would be events.
 *
 * ONE PROCESS READS: the lease (`store.ts`). A superseded process stops
 * reading and answers polls from the owner's buffer.
 *
 * NOTHING HERE THROWS INTO THE HOST. A failure is a state and a log line, and
 * no line carries a comment, a title, a token or a secret.
 */
import type { LinearClient } from "../client.js";
import type { EnvLike } from "../config.js";
import { LinearApiError } from "../errors.js";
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
  LINEAR_EVENTS_ENV,
  loadEventsConfig,
  missingEventsEnv,
  notConfiguredMessage,
  type LinearEventsConfig,
} from "./config.js";
import { checkInbound, type InboundAnswer, type InboundRequest } from "./inbound.js";
import {
  commentEvent,
  EVENT_DOCUMENTS,
  EVENT_TYPES,
  issueCreatedEvent,
  issueUpdatedEvent,
  type AppIdentity,
  type CommentNode,
  type Connection,
  type EventType,
  type HistoryNode,
  type IssueNode,
  type NewEvent,
} from "./normalize.js";
import { GcsBlobStore, type BlobStore } from "./state-store.js";
import { EventsStore, LEASE_CHECK_MS, SupersededError } from "./store.js";
import { WebhookDelivery, type SubscribeInput, type SubscribeResult } from "./webhook/delivery.js";
import { HttpsWebhookTransport, type WebhookTransport } from "./webhook/transport.js";

export const POLL_MS = 30_000;
export const POLL_PUSHED_MS = 120_000;
/**
 * The least time between two reads that deliveries start. It doubles with each
 * such read, up to the second figure, and starts over once deliveries have
 * stopped for the third: a lone comment is read at once, and an hour of bulk
 * edits costs no more than polling, out of the rate limit the tools share.
 */
export const PUSH_GAP_MS = 2_000;
export const PUSH_GAP_MAX_MS = POLL_MS;
export const PUSH_QUIET_MS = 60_000;
/** One more read this long after a delivery, in case the first beat Linear's own replication. */
export const PUSH_FOLLOW_UP_MS = 5_000;
/** How far before the last complete read each read reaches: clock skew, and Linear's own lag. */
export const OVERLAP_MS = 2 * 60_000;
export const SCHEDULER_TICK_MS = 1_000;
export const WEBHOOK_TICK_MS = 1_000;
export const NEXT_POLL_MS = 5_000;
/** Pages of one kind a read follows. Past it the oldest are lost, and the status says so. */
const MAX_PAGES = 200;
const IDENTITY_RETRY_MS = 10 * 60_000;
const FLUSH_DEBOUNCE_MS = 2_000;
const LEASE_STALE_MS = LEASE_CHECK_MS * 3;
const SUPERSEDED_RELOAD_MS = 5_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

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
  client: LinearClient | null;
  /** Why `client` is null. */
  clientProblem?: string | null;
  clientId?: string;
  blobs?: BlobStore;
  webhookTransport?: WebhookTransport;
  clock?: () => number;
  /** Tests only: no timers; every periodic step driven by hand. */
  manualTimers?: boolean;
  warn?: (message: string) => void;
}

export class LinearEventsIngest {
  state: IngestState;
  private readonly config: LinearEventsConfig | null = null;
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
  /** When to ask again for the part of the identity Linear would not give, or null when it is whole. */
  private identityRetryAt: number | null = null;
  private syncing: Promise<void> | null = null;
  private syncAgain = false;
  private lastSyncAt: number | null = null;
  /** When a delivery asked for a read, and for the one after it. */
  private wakeAt: number | null = null;
  private followUpAt: number | null = null;
  private pushGap = PUSH_GAP_MS;
  private lastDeliveryAt: number | null = null;
  /** Linear's rate limit: no read before this. */
  private notBefore = 0;

  private lastError: string | null = null;
  private lastSync: { at: number; added: number; cut: boolean; error?: string } | null = null;
  private lastFlushAt: number | null = null;
  private lastFlushError: string | null = null;
  private inbound = { accepted: 0, refused: 0, lastAcceptedAt: null as number | null };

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
    let config: LinearEventsConfig;
    try {
      if (!deps.client) throw new Error(deps.clientProblem ?? "Linear is not configured on this mount.");
      config = loadEventsConfig(deps.env, deps.slug);
    } catch (err) {
      this.problem = errText(err);
      this.state = "config_error";
      this.warn(this.problem);
      return;
    }
    this.config = config;
    this.state = "starting";
    for (const problem of [config.signingSecretProblem, config.webhookAccessProblem]) if (problem) this.warn(problem);

    const blobs =
      deps.blobs ??
      new GcsBlobStore({
        bucket: config.bucket,
        clientEmail: config.clientEmail,
        privateKey: config.privateKey,
        who: "the Linear events ingest",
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
    (this.deps.warn ?? ((m: string) => console.warn(`[linear-events ${this.deps.slug}] ${m}`)))(message);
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
    void this.requestSync();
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
    // Not the read in flight: the next process repeats it from `live_through`,
    // and waiting on Linear would spend the shutdown's few seconds.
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

  // --- reading Linear ---------------------------------------------------------------

  /** Runs a read when one is due. Exposed for tests; the interval calls it. */
  async schedulerTick(): Promise<void> {
    if (!this.owner) return;
    const now = this.clock();
    if (now < this.notBefore) return;
    const interval = this.config!.signingSecret ? POLL_PUSHED_MS : POLL_MS;
    const due =
      this.lastSyncAt === null ||
      now - this.lastSyncAt >= interval ||
      (this.wakeAt !== null && now >= this.wakeAt) ||
      (this.followUpAt !== null && now >= this.followUpAt);
    if (due) await this.requestSync();
  }

  /** One read at a time: a request during a read runs once more after it. */
  requestSync(): Promise<void> {
    if (!this.owner) return Promise.resolve();
    if (this.syncing) {
      this.syncAgain = true;
      return this.syncing;
    }
    this.syncing = (async () => {
      try {
        do {
          this.syncAgain = false;
          await this.syncOnce();
        } while (this.syncAgain && this.owner && this.clock() >= this.notBefore);
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  private async syncOnce(): Promise<void> {
    const buffer = this.buffer!;
    const started = this.clock();
    const epoch = this.epoch;
    this.lastSyncAt = started;
    const woken = this.wakeAt !== null && this.wakeAt <= started;
    const followed = this.followUpAt !== null && this.followUpAt <= started;
    if (woken) this.wakeAt = null;
    if (followed) this.followUpAt = null;
    if (woken || followed) this.pushGap = Math.min(this.pushGap * 2, PUSH_GAP_MAX_MS);
    let added = 0;
    try {
      if (!this.identity || (this.identityRetryAt !== null && started >= this.identityRetryAt)) {
        this.identity = await this.whoAmI();
      }
      const app = this.identity;
      if (!this.owner || epoch !== this.epoch) return;
      if (buffer.startedAt === null) {
        buffer.startedAt = started;
        buffer.liveThrough = started;
        buffer.revision++;
        this.scheduleFlush();
      }
      const since = Math.max(
        (buffer.liveThrough ?? started) - OVERLAP_MS,
        buffer.startedAt,
        started - this.config!.retentionDays * 86_400_000,
      );
      const { events, cut } = await this.read(since, app);
      if (!this.owner || epoch !== this.epoch) return;
      // Linear lists newest first; reversed first, so a tie keeps the order things happened in.
      events.reverse().sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
      for (const e of events) if (buffer.add(e)) added++;
      buffer.liveThrough = started;
      buffer.revision++;
      this.scheduleFlush();
      this.lastSync = { at: started, added, cut };
      if (cut) this.warn(`more than ${MAX_PAGES} pages changed since the last read; the oldest are not events`);
      if (this.state === "degraded") this.state = "running";
      this.lastError = null;
    } catch (err) {
      // Nothing advanced: the next read starts from the same place.
      if (!this.owner || epoch !== this.epoch) return;
      if (err instanceof LinearApiError && err.retryAfterMs !== undefined) {
        this.notBefore = this.clock() + err.retryAfterMs;
      }
      this.lastSync = { at: started, added, cut: false, error: errText(err) };
      this.state = "degraded";
      this.fail(`reading Linear: ${errText(err)}`);
    }
  }

  private async whoAmI(): Promise<AppIdentity> {
    const client = this.deps.client!;
    const { viewer } = await client.request<{ viewer: { id: string; name: string } }>(EVENT_DOCUMENTS.viewer);
    const ids = new Set([viewer.id]);
    let name: string | null = viewer.name;
    if (this.deps.clientId) {
      ids.add(this.deps.clientId);
      try {
        const { applicationInfo } = await client.request<{ applicationInfo: { id: string; name: string } }>(
          EVENT_DOCUMENTS.application,
          { clientId: this.deps.clientId },
        );
        ids.add(applicationInfo.id);
        name = applicationInfo.name;
        this.identityRetryAt = null;
      } catch (err) {
        // A rate limit or an outage: the whole read is retried.
        if (!(err instanceof LinearApiError) || err.status === 0 || err.status >= 429) throw err;
        // Anything else may be a refusal or a passing fault, and Linear does not
        // say which. Read on with the app's user, and ask again later: a write
        // Linear credits to the app's record is not recognised until then.
        this.identityRetryAt = this.clock() + IDENTITY_RETRY_MS;
        this.warn(`could not read the app's own record; using its user, and asking again: ${errText(err)}`);
      }
    }
    return { ids, name };
  }

  private async read(sinceMs: number, app: AppIdentity): Promise<{ events: NewEvent[]; cut: boolean }> {
    const client = this.deps.client!;
    const since = new Date(sinceMs).toISOString();
    const events: NewEvent[] = [];
    const push = (e: NewEvent | null) => {
      if (e && Date.parse(e.timestamp) >= sinceMs) events.push(e);
    };

    const comments = await this.pages(async (after) => {
      const data = await client.request<{ comments: Connection<CommentNode> }>(EVENT_DOCUMENTS.comments, {
        since,
        after,
      });
      return data.comments;
    });
    for (const c of comments.nodes) push(commentEvent(c, app));

    const issues = await this.pages(async (after) => {
      const data = await client.request<{ issues: Connection<IssueNode> }>(EVENT_DOCUMENTS.issues, { since, after });
      return data.issues;
    });
    let cut = comments.cut || issues.cut;
    for (const issue of issues.nodes) {
      push(issueCreatedEvent(issue, app));
      const history = [...issue.history.nodes];
      const last = history[history.length - 1];
      // Newest first: while the oldest entry read is still inside the window, there may be more.
      if (issue.history.pageInfo.hasNextPage && last && Date.parse(last.updatedAt) >= sinceMs) {
        const more = await this.pages(
          async (after) => {
            const data = await client.request<{ issue: { history: Connection<HistoryNode> } }>(EVENT_DOCUMENTS.history, {
              id: issue.id,
              after,
            });
            return data.issue.history;
          },
          issue.history.pageInfo.endCursor,
          (h) => Date.parse(h.updatedAt) >= sinceMs,
        );
        history.push(...more.nodes);
        cut ||= more.cut;
      }
      for (const h of history) push(issueUpdatedEvent(issue, h, app));
    }
    return { events, cut };
  }

  /** Follows a connection, while its last node is still `wanted`. */
  private async pages<T>(
    fetchPage: (after: string | null) => Promise<Connection<T>>,
    after: string | null = null,
    wanted: (node: T) => boolean = () => true,
  ): Promise<{ nodes: T[]; cut: boolean }> {
    const nodes: T[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const { nodes: got, pageInfo } = await fetchPage(after);
      nodes.push(...got);
      const last = got[got.length - 1];
      if (!pageInfo.hasNextPage || last === undefined || !wanted(last)) return { nodes, cut: false };
      after = pageInfo.endCursor;
    }
    return { nodes, cut: true };
  }

  // --- Linear's webhook ----------------------------------------------------------------

  /**
   * One delivery from Linear. Answers at once: the read it asks for runs on
   * the scheduler. A process that is not the reader accepts it and does
   * nothing, because the reader's own poll covers it.
   */
  receive(request: InboundRequest): InboundAnswer {
    const now = this.clock();
    const answer = checkInbound(this.config?.signingSecret ?? null, request, now);
    if (answer.status !== 200) {
      this.inbound.refused++;
      return answer;
    }
    this.inbound.accepted++;
    this.inbound.lastAcceptedAt = now;
    if (answer.relevant) {
      if (this.lastDeliveryAt === null || now - this.lastDeliveryAt >= PUSH_QUIET_MS) this.pushGap = PUSH_GAP_MS;
      this.lastDeliveryAt = now;
      const soonest = (this.lastSyncAt ?? 0) + this.pushGap;
      this.wakeAt ??= Math.max(now, soonest);
      this.followUpAt = Math.max(now + PUSH_FOLLOW_UP_MS, soonest);
    }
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
        this.epoch++;
        const doc = await this.store.readBuffer();
        if (doc) this.buffer!.replace(doc);
        this.flushedRevision = this.buffer!.revision;
        this.state = "running";
        this.lastError = null;
        this.warn("took the lease back from an owner that stopped heartbeating");
        void this.requestSync();
      }
    } catch (err) {
      this.warn(`lease check failed: ${errText(err)}`);
    }
  }

  private onSuperseded(): void {
    this.epoch++;
    this.syncAgain = false;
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
    const args = parseEventArgs(input.eventType, input.arguments);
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

  private async served(): Promise<void> {
    if (!this.config) throw new EventsNotServed(this.problem ?? "Linear events are not configured on this mount.");
    try {
      await this.start();
    } catch (err) {
      throw new EventsNotServed(
        `The Linear events buffer could not be loaded from GCS (${errText(err)}). This is retried automatically.`,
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
    if (!this.config) throw new EventsNotServed(this.problem ?? "Linear events are not configured on this mount.");
    const args = parseEventArgs(params.name, params.arguments);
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
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    if (!this.config) return { state: this.state, events_served: false, reason: this.problem };
    const b = this.buffer!;
    const pushed = this.config.signingSecret !== null;
    return {
      state: this.state,
      events_served: true,
      event_types: EVENT_TYPES,
      last_error: this.lastError,
      app_user_known: this.identity !== null,
      app_record_known: this.identity !== null && this.identityRetryAt === null,
      poll_every_seconds: (pushed ? POLL_PUSHED_MS : POLL_MS) / 1000,
      last_read: this.lastSync && { ...this.lastSync, at: iso(this.lastSync.at) },
      rate_limited_until: this.notBefore > this.clock() ? iso(this.notBefore) : null,
      linear_webhook: {
        configured: pushed,
        problem: this.config.signingSecretProblem,
        ...(pushed ? {} : { to_configure: LINEAR_EVENTS_ENV.signingSecret }),
        accepted: this.inbound.accepted,
        refused: this.inbound.refused,
        last_accepted_at: iso(this.inbound.lastAcceptedAt),
      },
      buffer: {
        events: b.size,
        retention_days: this.config.retentionDays,
        started_at: iso(b.startedAt),
        live_through: iso(b.liveThrough),
        last_flush_at: iso(this.lastFlushAt),
        last_flush_error: this.lastFlushError,
        gcs_prefix: this.config.prefix,
      },
      lease: this.store!.lease,
      webhook_subscriptions: [...this.deliveries.values()].flatMap((d) => d.status()),
      delivery_access_problem: this.config.webhookAccessProblem,
    };
  }

  /** A failure that repeats every read is said once. */
  private fail(message: string): void {
    if (message !== this.lastError) this.warn(message);
    this.lastError = message;
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
