import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Request, Response } from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ErrorCode,
  McpError,
  ResultSchema,
  type Tool,
  type Resource,
  type ReadResourceResult,
  type ClientCapabilities as SdkClientCapabilities,
} from "@modelcontextprotocol/sdk/types.js";
import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import type { ServerKind } from "../../config/schema.ts";
import { GATEWAY_UPSTREAM_CAPABILITIES } from "../clientCapabilities.ts";
import {
  elapsedSeconds,
  errorKind,
  event,
  instruments,
  tracer,
  type ErrorKind,
  type SelfClassifyingError,
} from "../../telemetry/index.ts";
import { remedyText, type HostState, type LocalHost } from "../troubleshoot.ts";
import {
  elicitationMeta,
  elicitationSkipMeta,
  type ElicitationChannel,
} from "../elicitation.ts";
import { ServerUnconfiguredError } from "../unconfigured.ts";
import { SecretNotFoundError } from "../../secrets/provider/index.ts";
import type {
  CallContext,
  CallProgress,
  CallToolResult,
  EventDescriptor,
  PollEventsParams,
  PollEventsResult,
  PostRawOptions,
  WebhookSubscribeParams,
  WebhookUnsubscribeParams,
  ServerAdapter,
} from "./types.ts";
import { EVENTS_EXTENSION } from "../events.ts";
import { requestToolList } from "../list-tools.ts";
import { DeadlineError, withDeadline } from "../../util/deadline.ts";
import { errorText } from "../../util/error-text.ts";
import { answerIfCut, isStreamCut } from "./cut-stream.ts";
import {
  isRetryableStatus,
  retryDelayMs,
  sleep,
  type RetryBudget,
} from "../../http/retry.ts";

/**
 * The abort signal of the `tools/call` whose POST is being sent, if it has one.
 *
 * The SDK client cancels a request by sending `notifications/cancelled` and
 * rejecting its promise. It does NOT abort the HTTP request: the POST's fetch
 * carries the transport's signal, not the call's. Against a STATELESS upstream
 * that means a cancelled call keeps running, because the cancellation arrives
 * on a new POST at a new server instance that never saw the request. So the
 * fetch wrapper reads this and aborts the POST itself, which closes the
 * upstream's response, which is what aborts its handler. A confirmed tool's
 * whole safety rests on that: see src/gateway/elicitation.ts.
 */
const callSignal = new AsyncLocalStorage<AbortSignal>();

/**
 * How long a `supplementary-image` connection's HANDSHAKE is believed.
 *
 * The connection is cached so a tool call does not pay for `initialize`, and
 * what `initialize` answered — the upstream's capabilities, the events
 * extension among them — is cached with it. A bundle component is stateless
 * Streamable HTTP, so a deploy that replaces its container behind the same URL
 * does not break the connection: the next POST reaches the new container,
 * tools keep working, and the cached capabilities keep describing the container
 * that is gone — a bundle redeployed with events switched on would stay
 * unadvertised until core restarted.
 *
 * So the first lease after this age shakes hands again, and the new connection
 * replaces the old one only once its handshake has succeeded; requests already
 * on the old one finish there. A re-handshake that fails keeps the old
 * connection, which still works, and tries again an interval later.
 *
 * `supplementary-image` only: that is the kind strad redeploys behind a fixed
 * URL. A `remote-http` upstream may hold a session per connection, which a
 * periodic reconnect would orphan, and a `local-tunnel` handshake is the one
 * bounded as "is the machine on" — neither is replaced under core by a strad
 * deploy. The reachability prober lists every slug every minute, so this costs
 * each bundle slug one `initialize` per interval whether or not anyone calls it.
 */
export const HANDSHAKE_MAX_AGE_MS = 5 * 60_000;

/** Where this adapter connects, and with what credential. */
export interface HttpEndpoint {
  url: string;
  headers: Record<string, string>;
}

/**
 * Internal: a handshake completed against a credential that has since been
 * superseded. Never escapes `connect()` — it triggers one retry against the
 * current credential. It carries the slug and nothing else.
 */
class StaleCredentialError extends Error {
  constructor(slug: string) {
    super(`upstream "${slug}": credential rotated during connect`);
    this.name = "StaleCredentialError";
  }
}

/**
 * One upstream connection, plus a count of the gateway requests using it.
 *
 * The connection is SHARED: one cached MCP `Client` per slug serves every
 * concurrent request for that server. Sharing is what keeps a full handshake off
 * every tool call, and it is also why closing one is not a decision a single
 * failing call gets to make on its own — `client.close()` tears down the
 * transport, and every request in flight on it dies at the same instant, whatever
 * they were doing.
 *
 * So retirement and closure are separated. `retire()` says "no further caller
 * should be handed this one"; the socket itself is closed only once the last
 * lease is released. A call that fails can therefore always take its connection
 * out of service, and can never take a peer's in-flight call down with it.
 */
class Conn {
  private leases = 0;
  private retired = false;
  private closed = false;

  /**
   * `onClosed` fires exactly once, when the socket actually goes. The adapter
   * uses it to forget this connection — a retired one detaches from the cache
   * immediately but can outlive that by a whole request, and something has to
   * still be able to reach it at shutdown.
   */
  constructor(
    readonly client: Client,
    /**
     * The endpoint this connection's transport was built with — the credential
     * every request on it carries. What a `401` on it is reported against.
     */
    readonly endpoint: HttpEndpoint,
    private readonly onClosed: () => void,
    /**
     * When this connection's handshake was last believed: when it completed,
     * or when a re-handshake failed and it was kept anyway. What
     * `HANDSHAKE_MAX_AGE_MS` is measured from.
     */
    public checkedAt: number,
  ) {}

  /**
   * Take a lease, if this connection is still in service.
   *
   * Returns false once retired, and the caller must then get another
   * connection: between `connect()` handing this one back and the caller
   * resuming a microtask later, a peer's failure can have retired and closed it.
   * Acquiring anyway would run the request on a closed socket — a small version
   * of exactly the failure the lease exists to prevent.
   */
  acquire(): boolean {
    if (this.retired) return false;
    this.leases += 1;
    return true;
  }

  /** Release one lease, closing the socket if this was the last one out. */
  release(): void {
    this.leases -= 1;
    if (this.retired && this.leases === 0) this.closeNow();
  }

  /**
   * Take this connection out of service. Idempotent: two callers failing on the
   * same dead socket retire it once.
   */
  retire(): void {
    if (this.retired) return;
    this.retired = true;
    if (this.leases === 0) this.closeNow();
  }

  /**
   * Close now, in-flight leases or not. Only adapter shutdown does this — the
   * process is going away, so waiting for a lease that may be blocked on a
   * two-minute upstream timeout buys nothing.
   */
  async closeHard(): Promise<void> {
    this.retired = true;
    if (this.closed) return;
    this.closed = true;
    this.onClosed();
    await this.client.close().catch(() => {});
  }

  private closeNow(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosed();
    void this.client.close().catch(() => {});
  }
}

/**
 * Proxies an MCP server reachable over Streamable HTTP.
 *
 * This backs THREE config kinds, because at runtime they are the same thing:
 *
 *   remote-http          -> some URL on the internet (Granola's server, ...)
 *   local-tunnel         -> a URL that tunnels to a machine a human owns
 *   supplementary-image  -> a container we deployed, at ${bundle.PRIVATE_URL}
 *
 * The only difference is who resolved the URL. Keeping one implementation means
 * a supplementary image gets the same retry/timeout behaviour as a third-party
 * server, for free.
 *
 * `local-tunnel` differs in one respect that IS behavioural rather than
 * cosmetic: its upstream is expected to be absent much of the time, so the
 * handshake is bounded by `connectTimeoutMs` and a connection failure is
 * reported as a machine that is offline. See `LocalMachineOfflineError`.
 *
 * ## The endpoint is a thunk, not a value
 *
 * `endpoint()` is resolved on EVERY operation rather than captured once at
 * construction, because the URL and headers may contain `${SECRET}` references
 * whose values live in a store that a human can change while this process runs.
 * Baking them into the constructor is what makes a rotated credential require a
 * redeploy.
 *
 * The cost is a map lookup against a warm cache in the common case (see
 * src/secrets/provider/store.ts), not a network call. When the resolved endpoint
 * CHANGES, the cached MCP connection is torn down and rebuilt — an established
 * transport still carries the old `Authorization` header, so keeping it would
 * make the rotation invisible until the next restart.
 */
export class HttpServerAdapter implements ServerAdapter {
  readonly slug: string;
  readonly kind: Exclude<ServerKind, "builtin">;
  /** See `ServerAdapter.host`. Set for `local-tunnel` and nothing else. */
  readonly host?: LocalHost;

  private conn: Conn | null = null;
  private connecting: Promise<Conn> | null = null;
  /**
   * Every connection still holding a socket, cached or not.
   *
   * A retired connection detaches from `conn` while its last request finishes,
   * which leaves it reachable by nobody — and `close()` has to be able to reach
   * it, or a shutdown returns having closed a socket that is still open.
   */
  private readonly live = new Set<Conn>();
  /** Digest of the credential currently believed current. */
  private fingerprint: string | null = null;
  /**
   * Bumped whenever the credential changes.
   *
   * The fingerprint alone cannot serve as the "is this attempt still valid"
   * check, because retiring a connection — which a transport failure does —
   * would have to clear it, and a cleared fingerprint reads as a rotation to any
   * in-flight connect, making it discard a perfectly good connection. Separating
   * "what the credential is" from "how many times it has changed" lets a dropped
   * SOCKET and a rotated CREDENTIAL stop being the same event.
   */
  private epoch = 0;
  /** Set by close(), so a late attempt cannot revive a shut-down adapter. */
  private closed = false;
  /**
   * The bare names in the last listing this upstream answered. Replaced whole,
   * so it never outgrows one listing; kept when a listing fails, so an upstream
   * that is down does not lose the names of the calls failing against it.
   */
  private listed: ReadonlySet<string> = new Set();
  /** When each listing of a `local-tunnel` began to fail. See `settled()`. */
  private readonly failingSince = new Map<"tools" | "resources", number>();
  /** A `recheckResources()` is out, so the next tools listing starts no second. */
  private rechecking = false;

  constructor(
    private readonly opts: {
      slug: string;
      kind: Exclude<ServerKind, "builtin">;
      /** Resolve the current URL + headers. Called on every operation. */
      endpoint: () => Promise<HttpEndpoint>;
      /**
       * The MCP SDK's default request timeout is 60 SECONDS, and it applies at
       * EVERY hop. Left alone, a long tool call dies at exactly 60s and looks
       * for all the world like an App Platform bug. It is not. Set it here.
       */
      timeoutMs: number;
      /**
       * Bound on the HANDSHAKE specifically. Unset -> the handshake is bounded
       * by `timeoutMs` like every other hop.
       *
       * Worth separating for an upstream that is legitimately absent much of the
       * time, because the two answer different questions: `timeoutMs` is "how
       * long may this work take", and this is "how long until I conclude nobody
       * is there". A closed laptop should not cost a caller the former.
       *
       * It is applied TWICE, deliberately. The SDK's own request timeout rejects
       * the `initialize` call, and an `AbortSignal` on the underlying fetch kills
       * the socket. Only the second one covers the case that actually hurts: a
       * host that accepts a TCP connection and then says nothing, where undici
       * would otherwise sit on it for its 300s headers timeout with the SDK
       * timer unable to free the socket.
       */
      connectTimeoutMs?: number;
      /**
       * Set when the upstream is ITSELF a strad gateway (a bundle component).
       *
       * A bundle is a strad process, so it has already namespaced its tools as
       * `<slug>__<tool>` before we ever see them. Namespacing again would give
       * the client `bundled__bundled__whoami`, and a tools/call would strip only
       * the outer prefix and forward a bare `whoami` that the bundle cannot
       * route. So for these upstreams we strip the inner prefix on the way out
       * and restore it on the way back in — the wire format the bundle expects
       * is its business, not the client's.
       *
       * Unset for third-party servers (remote-http, supplementary-image): those
       * don't know what a strad slug is and name their tools plainly.
       */
      innerPrefix?: string;
      /**
       * Forward the caller's confirmation channel on `tools/call`, as `_meta`.
       *
       * Set only for a `supplementary-image` slug that declares
       * `confirmations: true`, where a confirmed tool reads it
       * (src/gateway/elicitation.ts). Every other mount, and every third
       * party's URL, has no use for the caller's channel and is not handed it:
       * the URL is a credential for that session's prompts.
       */
      forwardElicitation?: boolean;
      /**
       * Tell the bundle to run this slug's confirmed tools without a human,
       * on every `tools/call` (a `skipConfirmations: true` slug). Never set
       * beside `forwardElicitation`; the schema refuses a slug declaring both.
       */
      skipConfirmations?: boolean;
      /**
       * The headers the bundle sends on its approval requests, resolved per
       * call (the slug's `confirmationHeaders:`). Only read when a channel is
       * forwarded. A resolution failure refuses THAT call's channel, so the
       * confirmed tool refuses and every other tool on the slug is untouched.
       */
      confirmationHeaders?: () => Promise<Record<string, string>>;
      /**
       * The machine behind a `local-tunnel`, as the config describes it.
       *
       * Present for that kind alone. It is what turns "this upstream failed"
       * into "go and run these two commands on that laptop" — both in the error
       * a tool call raises and in the troubleshooting tool the listing offers.
       */
      host?: LocalHost;
      /**
       * The upstream answered `401` to a request carrying `rejected`.
       *
       * Set when the credential is MINTED rather than configured (a
       * `remote-http` with `oauthRefresh:`): the callback tells the minter which
       * access token was refused, and the operation is tried ONCE more, against
       * whatever `endpoint()` resolves to next. A `401` is the upstream refusing
       * the request before running it, so the retry cannot run a tool twice.
       * Unset, a `401` is an ordinary upstream failure, as it always was.
       */
      onUnauthorized?: (rejected: HttpEndpoint) => void;
      /** Shorter `LOCAL_LISTING_MS` looks. Tests only. */
      localListingMs?: readonly number[];
      /** The clock a handshake's age is measured on. Tests only. */
      now?: () => number;
    },
  ) {
    this.slug = opts.slug;
    this.kind = opts.kind;
    this.host = opts.host;
  }

  /**
   * Connect lazily and keep the connection. Reconnecting per request would add
   * a full MCP handshake to every tool call.
   *
   * The endpoint is resolved first, and its digest compared with the one the
   * cached connection was built from. Equal (the overwhelmingly common case) ->
   * reuse. Different -> a secret was rotated or a URL changed under us, so drop
   * the connection and handshake again with the new credential. That comparison
   * is the whole runtime-rotation mechanism.
   */
  private async connect(attemptsLeft = 3): Promise<Conn> {
    // Snapshot the epoch BEFORE resolving. `endpoint()` can await (a cache miss
    // reaches the store), so two callers can resolve interleaved and a slow one
    // can return older values than a fast one that already landed. Comparing
    // against the epoch as it was when THIS resolution started is what stops a
    // late straggler from installing a superseded credential over a newer one.
    const startedAt = this.epoch;
    const endpoint = await this.opts.endpoint();
    const fingerprint = fingerprintOf(endpoint);

    if (
      startedAt !== this.epoch &&
      this.fingerprint !== null &&
      this.fingerprint !== fingerprint
    ) {
      // A STRAGGLER: this resolution began before a credential change another
      // caller has already installed, and it disagrees with that change. It
      // cannot say which of the two is current, so it must not build anything
      // from what it holds — a transport built here would carry a superseded
      // credential under a fingerprint that reads "current", and nothing would
      // ever replace it. Resolve again instead. For a minted bearer this is the
      // difference between a re-seeded account and the account it replaced.
      if (attemptsLeft > 1 && !this.closed) {
        return this.connect(attemptsLeft - 1);
      }
      throw this.wrap(new StaleCredentialError(this.slug), "connect");
    }

    if (
      startedAt === this.epoch &&
      this.fingerprint !== null &&
      this.fingerprint !== fingerprint
    ) {
      // Rotated, and nothing newer has been observed since this resolution
      // began. Abandon the cached connection and any in-flight connect: both are
      // bound to the superseded credential. Requests already running on the old
      // connection keep it alive until they finish — they were authorized when
      // they started, and killing them mid-flight would turn every rotation into
      // a handful of failed client calls.
      this.epoch += 1;
      this.fingerprint = fingerprint;
      this.retireCurrent();
      this.connecting = null;
    } else if (this.fingerprint === null) {
      this.fingerprint = fingerprint;
    }

    // A handshake past its age is not trusted to describe the upstream any
    // more (see HANDSHAKE_MAX_AGE_MS). It stays cached, and is what a failed
    // re-handshake falls back to; a successful one replaces it below.
    const stale =
      this.conn && this.handshakeExpired(this.conn) ? this.conn : null;
    if (this.conn && !stale) return this.conn;

    // Join an in-flight attempt — but through the same handler below, not by
    // returning its promise raw. A raw return skips the retry and the
    // UpstreamError wrap, so a joiner would receive a StaleCredentialError
    // verbatim out of listTools()/callTool().
    const existing = this.connecting;
    if (existing) return this.settle(existing, attemptsLeft, stale);

    const epoch = this.epoch;
    const connectTimeoutMs = this.opts.connectTimeoutMs;
    this.connecting = (async () => {
      // Flipped once the handshake is done. The fetch wrapper below closes over
      // it so that the connect deadline applies to the handshake's HTTP request
      // and NOT to the tool calls that later run on the same transport — a
      // 5s bound is right for "is anyone home" and quite wrong for a tool that
      // drives a browser.
      let handshaking = connectTimeoutMs !== undefined;
      // ONE deadline for the whole handshake, which is two POSTs: `initialize`
      // and the `initialized` notification. Per request, it would allow twice
      // the bound it names.
      const deadline =
        connectTimeoutMs === undefined
          ? undefined
          : AbortSignal.timeout(connectTimeoutMs);

      const transport = new StreamableHTTPClientTransport(
        new URL(endpoint.url),
        {
          requestInit: { headers: endpoint.headers },
          // Inject W3C trace context (`traceparent`) into every upstream request.
          //
          // This is what makes a bundle's spans join the core's trace instead of
          // floating free, and it is the difference between "the request took 8s"
          // and "the request took 8s, of which 7.6s was Chromium inside
          // bundle-fetchpet". After the collapse — when one container holds
          // everything — an unstitched trace would be nearly useless, because the
          // only way to attribute the shared 1 vCPU is to see the whole waterfall.
          //
          // `requestInit.headers` above is static (it is the auth header, set at
          // construction), so the per-request context has to be injected here.
          // When no SDK is registered, `propagation.inject` is a no-op and this
          // adds exactly one empty object to each call.
          fetch: async (url, init) => {
            const headers = new Headers(init?.headers);
            propagation.inject(context.active(), headers, {
              set: (h, k, v) => h.set(k, v),
            });
            // POSTs only. The SDK opens the long-lived server->client SSE
            // stream with a GET, fired from `send()` WITHOUT being awaited, so
            // it lands here a microtask before the handshake resolves and would
            // otherwise inherit the connect deadline — killing the notification
            // stream a few seconds into every connection and making the SDK
            // reconnect it. A deadline meant for "is anyone home" has no
            // business on a stream that is supposed to stay open.
            const isGet = (init?.method ?? "GET").toUpperCase() === "GET";
            // A call's own signal, on that call's POST only (see callSignal).
            const call = isGet ? undefined : callSignal.getStore();
            const own =
              call && init?.signal
                ? AbortSignal.any([init.signal, call])
                : (call ?? init?.signal);
            if (isGet) return fetch(url, { ...init, headers, signal: own });
            // Compose rather than replace: the SDK sets its own signal on this
            // request, and dropping it would strip the caller's cancellation.
            const signal =
              !handshaking || deadline === undefined
                ? own
                : own
                  ? AbortSignal.any([own, deadline])
                  : deadline;
            const sent = { ...init, headers, signal };
            return answerIfCut(await fetch(url, sent), sent);
          },
        },
      );

      const client = new Client(
        { name: "strad-gateway", version: "0.1.0" },
        // Advertise MCP-Apps capability upstream so an app-server offers its
        // `ui://` resource + tool `_meta` to the gateway, which relays them to
        // the end client. Constant across requests, so the cached connection
        // below stays correct for every caller (see clientCapabilities.ts).
        //
        // Cast: our structural ClientCapabilities is intentionally looser than
        // the SDK's (it must let arbitrary `extensions` keys through), so we
        // hand the SDK its own shape here.
        {
          capabilities:
            GATEWAY_UPSTREAM_CAPABILITIES as unknown as SdkClientCapabilities,
        },
      );

      // The handshake is a hop like any other, and on a saturated box it is
      // often the FIRST thing to get slow — a bundle too busy to answer
      // `initialize` inside the timeout looks, from the client's side, like a
      // server that does not exist.
      try {
        await this.hop("connect", () =>
          client.connect(
            transport,
            connectTimeoutMs === undefined
              ? undefined
              : { timeout: connectTimeoutMs },
          ),
        );
      } catch (err) {
        if (isUnauthorized(err)) this.opts.onUnauthorized?.(endpoint);
        throw err;
      } finally {
        // Whatever happened, the connect deadline stops applying: on success
        // the transport goes on to serve tool calls, and on failure it is
        // discarded. Clearing it in `finally` is what keeps a retry from
        // inheriting a signal that has already fired.
        handshaking = false;
      }

      // Only publish this client if the credential it was built with is still
      // the current one, and the adapter is still open. Two concurrent calls
      // straddling a rotation would otherwise race: the OLD one can finish last
      // and clobber `this.client` with a connection carrying the superseded
      // Authorization header — while `this.fingerprint` already reads "new", so
      // nothing ever reconnects and the rotation is permanently invisible.
      // Losing the race means throwing this connection away, not installing it.
      if (this.epoch !== epoch || this.closed) {
        void client.close().catch(() => {});
        throw new StaleCredentialError(this.slug);
      }
      const conn: Conn = new Conn(
        client,
        endpoint,
        () => this.live.delete(conn),
        this.clock(),
      );
      this.live.add(conn);
      // A re-handshake replaces the connection it refreshed. Requests leased
      // on that one finish there, and its socket closes with the last of them.
      const previous = this.conn;
      this.conn = conn;
      previous?.retire();
      return conn;
    })();

    const attempt = this.connecting;
    // Clear only OUR attempt. A blanket `this.connecting = null` would also wipe
    // a newer attempt that a rotation started while this one was in flight,
    // sending the next caller off to open a third connection.
    void attempt
      .catch(() => {})
      .finally(() => {
        if (this.connecting === attempt) this.connecting = null;
      });

    return this.settle(attempt, attemptsLeft, stale);
  }

  /**
   * Await one connect attempt, translating its failures.
   *
   * Both the caller that STARTED an attempt and any caller that joined one go
   * through here, so the retry and the error wrapping apply identically. A
   * `StaleCredentialError` is internal and must never escape: it means the
   * credential moved mid-handshake, which is a reason to try again, not an error
   * the client asked about.
   */
  private async settle(
    attempt: Promise<Conn>,
    attemptsLeft: number,
    /** The aged connection this attempt refreshes, if it is a re-handshake. */
    stale: Conn | null = null,
  ): Promise<Conn> {
    try {
      return await attempt;
    } catch (err) {
      if (
        err instanceof StaleCredentialError &&
        attemptsLeft > 1 &&
        !this.closed
      ) {
        // Bounded, so a rotation arriving faster than a handshake completes
        // fails loudly rather than spinning.
        return this.connect(attemptsLeft - 1);
      }
      // A re-handshake that failed costs nothing the caller had: the aged
      // connection still works, so it serves this request and is believed
      // for another interval. Only while it is still the cached one — a
      // rotation or a failure on it has already taken it out of service.
      if (stale && this.conn === stale && !this.closed) {
        stale.checkedAt = this.clock();
        return stale;
      }
      throw this.wrap(err, "connect");
    }
  }

  /**
   * Turn an upstream failure into the error a caller should see.
   *
   * "The machine is off" is a claim about the TRANSPORT, and only about it.
   *
   * It is tempting to reuse `isConnectionFault` here, since both questions look
   * like "was this the connection's fault". They are not the same question.
   * That predicate decides whether to RETIRE A SOCKET, where guessing wrong
   * costs one handshake, so it answers `true` for everything it does not
   * recognise. This decides what to TELL A HUMAN, and what
   * `listToolsFor` may quietly drop — and there, guessing wrong means a running
   * machine is reported as switched off and its failure disappears from a
   * listing that should have failed. So this predicate is narrow, and anything
   * it is unsure about stays an ordinary upstream error.
   */
  private wrap(err: unknown, phase: "connect" | "request"): UpstreamError {
    if (this.kind !== "local-tunnel") return new UpstreamError(this.slug, err);
    // The remedy rides on the error, not just on the troubleshooting tool: a
    // client calling a REAL tool on a sleeping laptop gets this message, and
    // there is no version of this where that caller deserves less help than one
    // who happened to list tools first. Built per branch rather than up front —
    // an ordinary 404 from this kind is a failure like any other and should not
    // pay for prose nobody will read.
    const host = this.opts.host;

    // A door that said no. Narrow on purpose — 401/403 only, and only for this
    // kind — because it is the one 4xx whose fix is a credential somebody owns
    // rather than a strad config error. A 404 (wrong path) and a 500 (the
    // server ran and threw) stay ordinary upstream failures.
    if (refusedByHost(err)) {
      return new LocalHostRefusedError(
        this.slug,
        err,
        host && remedyText(host, "refused"),
      );
    }

    const verdict = this.offlineReason(err, phase);
    if (!verdict) return new UpstreamError(this.slug, err);
    return new LocalMachineOfflineError(
      this.slug,
      err,
      // A duration is only honest when a deadline is what expired, and only the
      // handshake's deadline is this one. A refused connection came back in a
      // millisecond, and saying "no answer within 5000ms" about it invites
      // someone to go looking for a slow network.
      verdict === "timeout" ? this.opts.connectTimeoutMs : undefined,
      host && remedyText(host, "offline"),
    );
  }

  /**
   * Is this failure, on this adapter, a machine that is not there?
   *
   * The kind check belongs with the verdict rather than at each caller: only a
   * `local-tunnel` HAS a machine to be off, and every other kind's unreachable
   * upstream is a hosted component that should be investigated.
   */
  private offlineReason(
    err: unknown,
    phase: "connect" | "request",
  ): "timeout" | "unreachable" | null {
    return this.kind === "local-tunnel" ? offlineVerdict(err, phase) : null;
  }

  /**
   * One instrumented hop to this upstream.
   *
   * Every network round-trip strad makes on a client's behalf goes through here,
   * which is what gives us a per-server latency histogram — the thing that
   * answers "which server is starving the others" when 21 of them share a box.
   *
   * Timeouts get their own counter, deliberately. The MCP SDK's request timeout
   * defaults to 60s and applies at EVERY hop, so a slow tool behind the gateway
   * dies at exactly 60s and presents as a mysterious platform failure. Counting
   * them separately from other upstream errors turns that into a one-glance
   * diagnosis.
   */
  private async hop<T>(
    op: string,
    run: () => Promise<T>,
    timeoutMs = this.opts.timeoutMs,
  ): Promise<T> {
    const inst = instruments();
    const attrs = {
      "mcp.server": this.slug,
      "mcp.upstream.kind": this.kind,
      "mcp.upstream.op": op,
    };
    const span = tracer().startSpan(`mcp.upstream.${op}`, {
      kind: SpanKind.CLIENT,
      attributes: { ...attrs, "mcp.upstream.timeout_ms": timeoutMs },
    });
    const startedAt = process.hrtime.bigint();

    try {
      const result = await context.with(
        trace.setSpan(context.active(), span),
        run,
      );
      inst.upstreamDuration.record(elapsedSeconds(startedAt), {
        ...attrs,
        outcome: "ok",
      });
      return result;
    } catch (err) {
      // The RAW failure, ahead of `wrap()` — this hop runs inside the try that
      // wraps it, so the `LocalMachineOfflineError` built from this error does
      // not exist yet and a kind it declares cannot reach here. The verdict has
      // to be asked for directly, from the same predicate `wrap()` uses, or the
      // counter and the error a caller receives disagree about the same failure:
      // a switched-off laptop was scattered across `upstream_unavailable` (a
      // refused connection), `timeout` (a black hole) and `unknown` (a tunnel
      // edge answering 502/530, which is the commonest shape and the one prod
      // logged 239 of), with no way to tell any of them from a real fault.
      const offline = this.offlineReason(
        err,
        op === "connect" ? "connect" : "request",
      );
      const kind = offline ? "local_machine_offline" : errorKind(err);
      span.setAttribute("error.kind", kind);
      // No recordException — an upstream's error message is not ours to export.
      // See src/telemetry/redact.ts.
      span.setStatus({ code: SpanStatusCode.ERROR });

      inst.upstreamDuration.record(elapsedSeconds(startedAt), {
        ...attrs,
        outcome: "error",
      });
      inst.upstreamErrors.add(1, { ...attrs, "error.kind": kind });
      // A deadline expired is a deadline expired, whoever's machine it was. The
      // offline verdict renames the ERROR KIND, and letting it also suppress
      // this counter would quietly drop every handshake that blew
      // `connectTimeoutMs` out of the one series that answers "how long are we
      // waiting on people who are not there".
      if (kind === "timeout" || offline === "timeout") {
        inst.upstreamTimeouts.add(1, attrs);
      }

      throw err;
    } finally {
      span.end();
    }
  }

  /**
   * Run one request on a leased connection.
   *
   * This is the only path that touches the shared client, and it is where the
   * "a failure retires the connection" rule lives — narrowed to failures that
   * actually mean the connection is unusable. An upstream that ANSWERS, even
   * with a JSON-RPC error, has a working transport, so retiring it would be
   * pointless churn; the lease is what keeps that churn from also being fatal to
   * whatever else is running on the connection.
   */
  private async lease<T>(
    conn: Conn,
    op: string,
    run: (client: Client) => Promise<T>,
    /** The caller cancelled: its failure says nothing about the connection. */
    callerGone?: () => boolean,
    /** The deadline `run` is held to, when it is not the slug's own. */
    timeoutMs?: number,
  ): Promise<T> {
    try {
      return await this.hop(op, () => run(conn.client), timeoutMs);
    } catch (err) {
      if (isConnectionFault(err) && !callerGone?.()) this.retire(conn);
      if (isUnauthorized(err)) this.opts.onUnauthorized?.(conn.endpoint);
      // A request failure CAN be an offline verdict, and usually is the first
      // one anyone sees: the connection is cached, so shutting a laptop is
      // discovered by a request running on a socket that has just died rather
      // than by a fresh handshake. What `phase` buys is the narrower reading of
      // a DEADLINE here: on its own it cannot tell a slow tool from a machine
      // that left after the handshake, so it is not a verdict. A listing can
      // afford to find out which, and does (`listing()`); a tool call cannot.
      throw this.wrap(err, "request");
    } finally {
      conn.release();
    }
  }

  /**
   * A connection with a lease already taken on it. Every request path starts
   * here, and `lease()` releases it.
   *
   * The retry covers the handoff: `connect()` can hand back a connection that a
   * peer's failure retires before this caller resumes. That connection is
   * already detached from the cache, so connecting again builds a fresh one.
   * Bounded, because "the connection I was just given is gone" repeating without
   * end is a bug, not a condition to spin on.
   */
  private async leased(attemptsLeft = 3): Promise<Conn> {
    const conn = await this.connect();
    if (conn.acquire()) return conn;
    if (attemptsLeft > 1) return this.leased(attemptsLeft - 1);
    throw new UpstreamError(
      this.slug,
      new Error("every connection was retired before it could be used"),
    );
  }

  /**
   * A leased connection whose handshake completed at `since` or later: the
   * upstream answered that recently, or this throws what `connect()` threw.
   *
   * A cached connection older than that proves nothing about now, so it is
   * retired and replaced. Requests a peer has running on it finish there.
   */
  private async leasedSince(since: number, attemptsLeft = 3): Promise<Conn> {
    const conn = await this.leased();
    if (conn.checkedAt >= since) return conn;
    this.retire(conn);
    conn.release();
    if (attemptsLeft > 1) return this.leasedSince(since, attemptsLeft - 1);
    throw new UpstreamError(
      this.slug,
      new Error("every connection was retired before it could be used"),
    );
  }

  /**
   * Send one listing, and on a `local-tunnel` find out what silence MEANT.
   *
   * Every other kind sends it once, with the slug's whole `timeoutMs`.
   *
   * A `local-tunnel` connection is cached while the machine is awake and
   * outlives its lid being closed. A listing sent on it then gets no answer, and
   * the handshake it is running on says nothing about whether the machine is
   * there NOW. Reported as an ordinary timeout, that paged production over a
   * laptop that had dropped off, after holding the client for the slug's whole
   * tool-call budget (#721). So the wait is cut into looks (`LOCAL_LISTING_MS`),
   * and a look that ends in silence is followed by a FRESH handshake, bounded by
   * `connectTimeoutMs`:
   *
   * - It fails: the machine is off, and `connect()` says so in the error
   *   `listToolsFor` serves `troubleshoot_host` for. A host that answers it with
   *   a refusal, a `404` or a `500` fails as that instead.
   * - It succeeds: the machine is there, so the listing is sent again on the new
   *   connection. When every look has ended in silence on a machine that still
   *   answers a handshake, either its server does not list or its network came
   *   back just long enough for the handshake. The timeout escapes as itself,
   *   and `settled()` decides which of those to report.
   *
   * Earlier requests are left running, and the first answer from any of them
   * wins, a handshake in progress included. A machine that is merely slow
   * therefore finishes in the time it always took, rather than starting over at
   * each look.
   *
   * Listings only: they read, so sending one again is harmless.
   */
  private async listing<T>(
    what: "tools" | "resources",
    send: (conn: Conn, timeoutMs: number) => Promise<T>,
  ): Promise<T> {
    let conn = await this.leased();
    if (this.kind !== "local-tunnel") return send(conn, this.opts.timeoutMs);

    const looks = this.opts.localListingMs ?? LOCAL_LISTING_MS;
    const lifetimeMs = Math.min(
      looks.reduce((sum, ms) => sum + ms, 0),
      this.opts.timeoutMs,
    );
    let settle!: (answer: { value: T }) => void;
    const answer = new Promise<{ value: T }>((resolve) => (settle = resolve));

    for (let sent = 1; ; sent++) {
      let cut: unknown;
      const request = send(conn, lifetimeMs).then((value) => {
        settle({ value });
        return { value };
      });
      try {
        const { value } = await withDeadline(
          () => Promise.race([answer, request]),
          looks[sent - 1]!,
          `${what}/list`,
        );
        return value;
      } catch (err) {
        // Its own failure, rather than silence, is this listing's answer. An
        // OLDER request's failure is not: it ran on a connection already given
        // up on, and nothing here waits for it.
        //
        // A response stream cut short counts as silence: whether the machine
        // is still there is for the handshake below to say.
        if (isStreamCut(err instanceof UpstreamError ? err.cause : err)) {
          cut = err;
        }
        const silent =
          cut || err instanceof DeadlineError || isRequestTimeout(err);
        if (!silent || this.closed) throw this.counted(err, sent);
      }

      const handshake = this.leasedSince(this.clock());
      const next = await Promise.race([answer, handshake]).catch(
        (err: unknown) => {
          throw this.counted(err, sent);
        },
      );
      if (!(next instanceof Conn)) {
        // Answered after all. The lease is given back when it arrives.
        void handshake.then(
          (unused) => unused.release(),
          () => {},
        );
        return next.value;
      }
      if (sent === looks.length) {
        next.release();
        // Not a timeout: nothing was waited for. `transient()` backs off and
        // looks again, as it does for a hosted upstream that drops a listing.
        if (cut) throw this.counted(cut, sent);
        throw this.counted(
          this.wrap(
            new McpError(ErrorCode.RequestTimeout, "Request timed out"),
            "request",
          ),
          sent,
        );
      }
      event({
        evt: "mcp.list_retry",
        slug: this.slug,
        listing: what,
        attempt: sent,
        delay_ms: 0,
        // Worded so `errorKind()` reads the first as the `upstream_unavailable`
        // it is, and the second as the `timeout` it is.
        error: `${what}/list ${cut ? "ended in a socket hang up" : "timed out"}`,
      });
      conn = next;
    }
  }

  /** Note on `err` how many requests this listing sent. See `transient()`. */
  private counted(err: unknown, sent: number): unknown {
    if (typeof err === "object" && err !== null) LISTINGS_SENT.set(err, sent);
    return err;
  }

  /**
   * Run one operation, and run it once more if the upstream refused a MINTED
   * credential.
   *
   * By the time the first attempt's `401` reaches here, `onUnauthorized` has
   * already told the minter which token was refused and the connection carrying
   * it is retired, so the second attempt resolves the endpoint afresh and
   * handshakes with whatever the minter hands back. Once, because an upstream
   * that refuses a token minted a moment ago will refuse the next one too, and
   * the minter's own floor is what stops that becoming a refresh per request.
   */
  private async authorized<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (!this.opts.onUnauthorized || !isUnauthorized(err) || this.closed) {
        throw err;
      }
      return run();
    }
  }

  /**
   * Run a LISTING, and run it again if the upstream failed in a way that says
   * "not now" rather than "no".
   *
   * A listing fails into an ERROR-severity `_failed` record, and that record
   * pages. One `503` from a hosted server's edge — a single bad second on
   * somebody else's infrastructure — paged prod as a strad fault (#379), and
   * the listing a moment later would have answered. So a transient failure gets
   * a short, bounded second look, and only an exhausted budget reaches the
   * caller, which still emits `_failed` at ERROR: a sustained outage pages
   * exactly as before, one budget later.
   *
   * Each attempt the budget absorbs is an `mcp.list_retry` record at Info —
   * not a fault, and nothing pages on it — which says how often a slug's
   * listings are being rescued at all (#468). What a `_failed` that DID page
   * needs is on the `_failed` record itself, because the retry records are
   * throttled per slug: the error that escapes carries how many attempts it
   * took and why the loop stopped (`listRetryOutcome`).
   *
   * Listings only. A listing reads, so repeating one cannot do anything twice;
   * a `tools/call` can, and a `5xx` says nothing about whether the tool ran.
   *
   * Outside `authorized()`, so a `401` on a minted credential keeps its own
   * single retry and never spends this budget.
   */
  private async transient<T>(
    listing: "tools" | "resources" | "events",
    run: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    let spentMs = 0;
    let sent = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await run();
      } catch (err) {
        const isObject = typeof err === "object" && err !== null;
        // More than one when `listing()` sent a local-tunnel's again.
        const looks = (isObject && LISTINGS_SENT.get(err)) || 1;
        sent += looks;
        const stop = (retry: ListRetryStop): unknown => {
          if (isObject) LIST_RETRY_OUTCOMES.set(err, { attempts: sent, retry });
          return err;
        };
        if (this.closed) throw stop("closed");
        if (looks > 1 && isRequestTimeout(err)) throw stop("deadline");
        if (!isTransientListFailure(err)) throw stop("not_transient");
        // The wall clock, not just the sleeps: a `504` can take as long as the
        // proxy that emitted it was willing to wait, and three of those in a row
        // is a listing the client has already given up on.
        //
        // The FIRST retry has the longer bound. The clock includes the first
        // attempt's own duration, and a connection to a component being
        // replaced can hang for seconds before it is reset — a failure
        // classified transient that would otherwise get zero retries (#494).
        const deadlineMs =
          attempt === 0 ? LIST_FIRST_RETRY_DEADLINE_MS : LIST_RETRY_DEADLINE_MS;
        if (Date.now() - startedAt >= deadlineMs) {
          throw stop("deadline");
        }
        const delay = retryDelayMs({
          attempt,
          spentMs,
          budget: LIST_RETRY_BUDGET,
        });
        if (delay === undefined) throw stop("budget");
        event({
          evt: "mcp.list_retry",
          slug: this.slug,
          listing,
          // 1-based: the attempt that just failed.
          attempt: attempt + 1,
          delay_ms: delay,
          // Stays on stdout in full; the exporter substitutes `error.kind`.
          error: errorText(err),
        });
        spentMs += delay;
        await sleep(delay);
        // A reload can close this adapter mid-backoff, and a retry after that
        // would handshake with an upstream nobody is listening to.
        if (this.closed) throw stop("closed");
      }
    }
  }

  async listTools(): Promise<Tool[]> {
    try {
      return await this.settled("tools", () =>
        this.transient("tools", () => this.listToolsOnce()),
      );
    } finally {
      this.recheckResources();
    }
  }

  /**
   * Ask for resources again if their clock is running, so that it measures one
   * unbroken failure.
   *
   * Only clients list resources. Without this, a clock started by one lost
   * answer would still be running at the next, hours later, and the two would
   * read as a server broken all that time. It rides on the tools listing because
   * `ToolSurfaceMonitor` makes one every minute. The answer goes to `settled()`
   * and nowhere else: the page belongs to a client's own listing.
   */
  private recheckResources(): void {
    if (this.closed || this.rechecking) return;
    if (!this.failingSince.has("resources")) return;
    this.rechecking = true;
    void this.listResources()
      .catch(() => {})
      .finally(() => {
        this.rechecking = false;
      });
  }

  /**
   * Run a listing, and call an ambiguous failure of it a fault only once it has
   * LASTED.
   *
   * On a `local-tunnel`, some failures come equally from a broken server on a
   * machine that is up and from a working one whose network is dropping in and
   * out (`isAmbiguousListFailure`). Nothing inside one listing separates them: a
   * flapping network can let every handshake through and lose every answer, and
   * that paged production (#763). Time does. A network that flaps soon fails a
   * handshake or lets a listing through, and a broken server does neither.
   *
   * So the first ambiguous failure starts a clock, and until it has run for
   * `LISTING_FAULT_AFTER_MS` each one is reported as a machine that is unsteady,
   * at Info, with `troubleshoot_host`. After that the failure escapes as itself
   * and pages. Two things stop the clock: this listing answering, and an offline
   * verdict on the machine from either listing. One listing answering says
   * nothing about the other, because a server can serve tools and hang on
   * resources.
   *
   * `ToolSurfaceMonitor` lists tools every minute through this method, so that
   * clock runs with no client asking, and a resources clock that has started is
   * kept honest by `recheckResources()`. What the monitor itself concludes is not
   * an input: its own deadline is shorter than `listing()`'s looks, so it calls
   * a server that always hangs `offline`, and taking that for a verdict would
   * stop the clock every minute and never page.
   *
   * Every other failure passes through untouched, and leaves the clock alone.
   */
  private async settled<T>(
    what: "tools" | "resources",
    run: () => Promise<T>,
  ): Promise<T> {
    if (this.kind !== "local-tunnel") return run();
    try {
      const value = await run();
      this.failingSince.delete(what);
      return value;
    } catch (err) {
      if (err instanceof LocalMachineOfflineError) this.failingSince.clear();
      if (!isAmbiguousListFailure(err)) throw err;
      const now = this.clock();
      const since = this.failingSince.get(what) ?? now;
      this.failingSince.set(what, since);
      if (now - since >= LISTING_FAULT_AFTER_MS) throw err;
      const host = this.opts.host;
      throw new LocalMachineUnsteadyError(
        this.slug,
        err instanceof UpstreamError ? err.cause : err,
        host && remedyText(host, "unsteady"),
      );
    }
  }

  private async listToolsOnce(): Promise<Tool[]> {
    return this.authorized(async () => {
      const res = await this.listing("tools", (conn, timeout) =>
        this.lease(
          conn,
          "list_tools",
          (client) => requestToolList(client, { timeout }),
          undefined,
          timeout,
        ),
      );
      const tools = res.tools.map((t) => ({ ...t, name: this.strip(t.name) }));
      this.listed = new Set(tools.map((t) => t.name));
      return tools;
    });
  }

  /**
   * Learned from every listing that crosses this adapter: a client's
   * `tools/list`, and the `ToolSurfaceMonitor` probe that runs at boot and every
   * minute after. The second is what covers a client that calls from a listing
   * it cached before this process started.
   */
  knowsTool(name: string): boolean {
    return this.listed.has(name);
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    ctx?: CallContext,
  ): Promise<CallToolResult> {
    // Core's own `_meta`, never the client's: the router forwards a client's
    // name and arguments and nothing else, which is what lets the upstream
    // trust this key.
    const confirmed = this.opts.forwardElicitation === true;
    const _meta = this.opts.skipConfirmations
      ? elicitationSkipMeta(this.slug)
      : confirmed && ctx?.elicitation
        ? elicitationMeta(
            await this.withConfirmationHeaders(ctx.elicitation),
            this.slug,
            this.opts.timeoutMs,
          )
        : undefined;
    // A confirmed slug's call is torn down the moment the caller goes away or
    // the hop's deadline passes, so the bundle never confirms into the void.
    // Its keepalives come back as progress, and go on to the caller if it
    // asked for progress. Every other slug keeps the SDK's defaults.
    // What tears this call's own POST down: the caller leaving, or a moment
    // after the SDK's own timeout has already failed the call. The SDK is
    // handed the caller's signal alone, so a timeout still reads as the SDK's
    // RequestTimeout rather than as an aborted fetch. Built at send time, so
    // the deadline starts with the SDK's timer.
    const POST_GRACE_MS = 1_000;
    const signalFor = () =>
      confirmed
        ? AbortSignal.any(
            [
              AbortSignal.timeout(this.opts.timeoutMs + POST_GRACE_MS),
              ctx?.signal,
            ].filter((s): s is AbortSignal => s !== undefined),
          )
        : undefined;
    const callerGone = () => ctx?.signal?.aborted === true;
    return this.authorized(async () => {
      const conn = await this.leased();
      // The call's signal scopes this call's own POST and nothing else: not the
      // handshake above, which a concurrent caller may be joined to.
      const res = await this.lease(
        conn,
        "call_tool",
        (client) => {
          const signal = signalFor();
          const send = () =>
            client.callTool(
              {
                name: this.restore(name),
                arguments: args,
                ...(_meta ? { _meta } : {}),
              },
              undefined,
              {
                timeout: this.opts.timeoutMs,
                ...(signal
                  ? {
                      ...(ctx?.signal ? { signal: ctx.signal } : {}),
                      // Always set on a confirmed call: it is what makes the SDK
                      // put a progressToken on the request, and the bundle only
                      // sends keepalives against one.
                      onprogress: (p: CallProgress) => ctx?.onProgress?.(p),
                    }
                  : {}),
              },
            );
          return signal ? callSignal.run(signal, send) : send();
        },
        callerGone,
      );
      return res as unknown as CallToolResult;
    });
  }

  /**
   * The channel with this slug's `confirmationHeaders:` on it. A header that
   * cannot be resolved refuses the channel rather than sending the approval
   * request without it: Access would answer 401, and the reason would be lost.
   * The names are config-authored; no value reaches the refusal.
   */
  private async withConfirmationHeaders(
    channel: ElicitationChannel,
  ): Promise<ElicitationChannel> {
    if ("refused" in channel || !this.opts.confirmationHeaders) return channel;
    try {
      const headers = await this.opts.confirmationHeaders();
      return Object.keys(headers).length > 0
        ? { ...channel, headers }
        : channel;
    } catch (err) {
      const missing =
        err instanceof ServerUnconfiguredError
          ? err.names
          : err instanceof SecretNotFoundError
            ? [err.secretName]
            : [];
      const names =
        missing.length > 0 ? ` (${missing.join(", ")} not seeded)` : "";
      return {
        refused: `strad could not resolve this slug's confirmationHeaders${names}`,
      };
    }
  }

  /**
   * List this upstream's resources (e.g. an MCP App's `ui://` template).
   *
   * Whether a server HAS resources is answered by its handshake, not by asking
   * and reading the refusal. Most servers strad proxies are tools-only: they
   * advertise `{ tools: {} }`, have no `resources/list` handler, and answer the
   * call with `-32601 Method not found`. Sending it anyway costs a round trip
   * per client listing and produces a failure for something that is not one.
   *
   * `-32601` is tolerated as well, for a server that advertises the capability
   * and does not implement it. That is a protocol CODE, not a phrase. The SDK's
   * own client-side capability check is gated on `enforceStrictCapabilities`,
   * which the gateway does not set, so no refusal is ever raised locally and the
   * answer has to come from the handshake or from the code on the wire.
   */
  async listResources(): Promise<Resource[]> {
    return this.settled("resources", () =>
      this.transient("resources", () =>
        this.authorized(() => this.listResourcesOnce()),
      ),
    );
  }

  private async listResourcesOnce(): Promise<Resource[]> {
    try {
      return await this.listing("resources", async (conn, timeout) => {
        if (!conn.client.getServerCapabilities()?.resources) {
          // Nothing was sent, so there is nothing to release but the lease.
          conn.release();
          return [];
        }
        const res = await this.lease(
          conn,
          "list_resources",
          (client) => client.listResources({}, { timeout }),
          undefined,
          timeout,
        );
        return res.resources;
      });
    } catch (err) {
      if (isMethodNotFound(err)) return [];
      throw err;
    }
  }

  /**
   * Read one resource by URI from this upstream.
   *
   * Gated on the same advertised capability as `listResources`, because the
   * router SWEEPS: a read whose URI hint misses tries every other selected
   * server in turn. Without the gate that sweep spends a round trip on each
   * tools-only slug — most of them — to be told `-32601` every time.
   */
  async readResource(uri: string): Promise<ReadResourceResult> {
    return this.authorized(() => this.readResourceOnce(uri));
  }

  private async readResourceOnce(uri: string): Promise<ReadResourceResult> {
    const conn = await this.leased();
    if (!conn.client.getServerCapabilities()?.resources) {
      conn.release();
      throw new UpstreamError(
        this.slug,
        new Error("this server does not serve resources"),
      );
    }
    // The URI is NOT recorded as an attribute. A `ui://` app template is
    // harmless, but readResource is a general-purpose read and a URI can name
    // a file path or an object key. Identifier-shaped is not the same as
    // safe-to-export, and this one is not worth the argument.
    return this.lease(conn, "read_resource", (client) =>
      client.readResource({ uri }, { timeout: this.opts.timeoutMs }),
    );
  }

  // --- MCP Events (draft SEP-3415, poll mode; see src/gateway/events.ts) ------

  /**
   * Whether this upstream advertised the events extension in its handshake.
   * Free once connected: the handshake is cached with the connection.
   */
  async supportsEvents(): Promise<boolean> {
    // A local-tunnel upstream is a machine somebody owns, off much of the
    // time, and nothing on one serves events. Asking would put its connect
    // timeout in front of every `initialize` and `events/list`.
    if (this.kind === "local-tunnel") return false;
    const conn = await this.leased();
    try {
      return this.advertisesEvents(conn);
    } finally {
      conn.release();
    }
  }

  private advertisesEvents(conn: Conn): boolean {
    const extensions = (
      conn.client.getServerCapabilities() as
        { extensions?: Record<string, unknown> } | undefined
    )?.extensions;
    return (
      extensions !== undefined && Object.hasOwn(extensions, EVENTS_EXTENSION)
    );
  }

  /**
   * The upstream's event types. Gated on the advertised extension, the way
   * `listResources` is gated on `resources`: most upstreams have none, and
   * asking each of them would be a round trip per listing to be told `-32601`.
   */
  async listEvents(): Promise<EventDescriptor[]> {
    if (this.kind === "local-tunnel") return [];
    return this.transient("events", () =>
      this.authorized(async () => {
        const conn = await this.leased();
        if (!this.advertisesEvents(conn)) {
          conn.release();
          return [];
        }
        const res = await this.lease(conn, "list_events", (client) =>
          client.request(
            { method: "events/list", params: {} },
            ResultSchema.passthrough(),
            { timeout: this.opts.timeoutMs },
          ),
        );
        const events = (res as { events?: unknown }).events;
        return Array.isArray(events)
          ? (events as EventDescriptor[]).map((e) => ({
              ...e,
              name: this.strip(e.name),
            }))
          : [];
      }),
    );
  }

  /**
   * One poll, forwarded whether or not the upstream advertised the extension:
   * an upstream that registers the handlers while it is not configured answers
   * with WHY (a missing credential, by name), and that answer is worth more to
   * the caller than core's own "serves no events". One that has no handlers
   * answers `-32601`, which src/gateway/events.ts turns into NotFound.
   */
  async pollEvents(params: PollEventsParams): Promise<PollEventsResult> {
    if (this.kind === "local-tunnel") {
      throw new McpError(ErrorCode.MethodNotFound, "events/poll");
    }
    return this.authorized(async () => {
      const conn = await this.leased();
      const res = await this.lease(conn, "poll_events", (client) =>
        client.request(
          {
            method: "events/poll",
            params: { ...params, name: this.restore(params.name) },
          },
          ResultSchema.passthrough(),
          { timeout: this.opts.timeoutMs },
        ),
      );
      const out = res as unknown as PollEventsResult;
      return {
        ...out,
        events: (Array.isArray(out.events) ? out.events : []).map((e) => ({
          ...e,
          name: this.strip(e.name),
        })),
      };
    });
  }

  /**
   * Webhook mode. Forwarded like a poll, whether or not the upstream
   * advertised the extension, so an upstream that is not configured says why.
   * The answer is relayed as the upstream gave it: `id`, `refreshBefore`,
   * `cursor`, `truncated`, `deliveryStatus` carry no event names.
   */
  async subscribeEvents(
    params: WebhookSubscribeParams,
  ): Promise<Record<string, unknown>> {
    return this.forwardEvents("events/subscribe", "subscribe_events", params);
  }

  async unsubscribeEvents(params: WebhookUnsubscribeParams): Promise<void> {
    await this.forwardEvents(
      "events/unsubscribe",
      "unsubscribe_events",
      params,
    );
  }

  private async forwardEvents(
    method: "events/subscribe" | "events/unsubscribe",
    span: string,
    params: WebhookSubscribeParams | WebhookUnsubscribeParams,
  ): Promise<Record<string, unknown>> {
    if (this.kind === "local-tunnel") {
      throw new McpError(ErrorCode.MethodNotFound, method);
    }
    return this.authorized(async () => {
      const conn = await this.leased();
      const res = await this.lease(conn, span, (client) =>
        client.request(
          { method, params: { ...params, name: this.restore(params.name) } },
          ResultSchema.passthrough(),
          { timeout: this.opts.timeoutMs },
        ),
      );
      return res as Record<string, unknown>;
    });
  }

  async postRaw(
    path: string,
    req: Request,
    res: Response,
    opts: PostRawOptions = {},
  ): Promise<void> {
    const endpoint = await this.opts.endpoint();
    const url = new URL(endpoint.url);
    url.pathname = joinPath(url.pathname, path);
    url.search = "";

    const headers = new Headers(endpoint.headers);
    const contentType = req.get("content-type");
    if (contentType) headers.set("content-type", contentType);
    const contentLength = req.get("content-length");
    if (contentLength && !opts.body)
      headers.set("content-length", contentLength);
    for (const name of opts.forwardHeaders ?? []) {
      const value = req.get(name);
      if (value !== undefined) headers.set(name, value);
    }

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      opts.timeoutMs ?? this.opts.timeoutMs,
    );
    try {
      const upstream = await this.hop("post_raw", () =>
        fetch(url, {
          method: "POST",
          headers,
          body: opts.body ?? req,
          duplex: "half",
          signal: controller.signal,
        } as RequestInit & { duplex: "half" }),
      );
      // Reported, not retried: the body is the caller's request stream, and it
      // has been read. The next operation mints.
      if (upstream.status === 401) this.opts.onUnauthorized?.(endpoint);
      res.status(upstream.status);
      upstream.headers.forEach((value, key) => {
        if (key.toLowerCase() === "transfer-encoding") return;
        res.setHeader(key, value);
      });
      const buffer = Buffer.from(await upstream.arrayBuffer());
      res.send(buffer);
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Stream a non-MCP GET from this upstream to the caller.
   *
   * WHY THIS IS NOT `postRaw` WITH A VERB PARAMETER. `postRaw` ends in
   * `await upstream.arrayBuffer()` and a single `res.send`, which is fine for an
   * upload the store already bounds at 100MB. A download is not bounded — a
   * Slack attachment may be hundreds of megabytes — so the body is piped and the
   * gateway's memory stays flat regardless of size.
   *
   * AND WHY THE TIMEOUT IS DIFFERENT. `postRaw` aborts the whole operation after
   * `timeoutMs`. Applied here that would be a SIZE limit wearing a clock's
   * clothes: at the 120s default, any artifact needing more than 120s of
   * transfer would fail partway through no matter how healthy the connection.
   * The timer below is reset on every chunk, so it bounds a transfer that has
   * STOPPED MOVING and lets a large, healthy one run as long as it keeps going.
   *
   * "Stopped moving" is the honest phrasing rather than "an upstream that has
   * gone quiet", because the timer is driven from inside the pipeline: when the
   * CALLER stops reading, backpressure stops the chunks reaching the Transform
   * and the timer runs too. A client paused longer than `timeoutMs` is dropped.
   * That is the intended bound — it is what stops a stalled reader holding an
   * upstream connection open indefinitely — but it is a bound on both ends, not
   * just the far one.
   */
  async getRaw(path: string, req: Request, res: Response): Promise<void> {
    const endpoint = await this.opts.endpoint();
    const url = new URL(endpoint.url);
    url.pathname = joinPath(url.pathname, path);
    url.search = "";

    const headers = new Headers(endpoint.headers);
    const controller = new AbortController();
    let idle: NodeJS.Timeout | undefined;
    const touch = (): void => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => controller.abort(), this.opts.timeoutMs);
    };
    touch();

    try {
      const upstream = await this.hop("get_raw", () =>
        fetch(url, { method: "GET", headers, signal: controller.signal }),
      );
      if (upstream.status === 401) this.opts.onUnauthorized?.(endpoint);

      // `fetch` DECOMPRESSES a body it asked for, so on an encoded response the
      // upstream's `content-encoding` and `content-length` both describe bytes
      // this hop is no longer carrying. Passing them on would declare a length
      // the caller's file never reaches, and Node stops writing at it — a
      // truncated artifact under a 200 whose length header agrees with it, which
      // nothing downstream can detect.
      const encoded = upstream.headers.has("content-encoding");
      res.status(upstream.status);
      upstream.headers.forEach((value, key) => {
        const name = key.toLowerCase();
        // Properties of THIS hop's connection rather than of the artifact.
        if (name === "transfer-encoding" || name === "connection") return;
        if (
          encoded &&
          (name === "content-encoding" || name === "content-length")
        ) {
          return;
        }
        res.setHeader(key, value);
      });

      if (!upstream.body) {
        res.end();
        return;
      }

      // A Transform rather than a `data` listener: attaching one would put the
      // stream in flowing mode and discard backpressure, which is the whole
      // reason this path streams at all.
      const heartbeat = new Transform({
        transform(chunk, _enc, cb) {
          touch();
          cb(null, chunk);
        },
      });

      await pipeline(Readable.fromWeb(upstream.body), heartbeat, res);
    } catch (err) {
      // Stop pulling from the upstream if the caller went away or the pipe broke;
      // without this the fetch would run to completion into nothing.
      controller.abort();
      // A caller that hung up mid-download is not a strad fault, and reporting it
      // as one is actively harmful: `strad.route_failed` exports are throttled to
      // one per route per minute, so a Ctrl-C would swallow a real
      // `mcp_download` failure arriving in the same minute. There is also no
      // response left to write. Anything else still raises.
      if (req.destroyed || res.destroyed) return;
      throw err;
    } finally {
      if (idle) clearTimeout(idle);
    }
  }

  /** `bundled__whoami` -> `whoami`, for a strad-bundle upstream. */
  private strip(name: string): string {
    const prefix = this.opts.innerPrefix;
    if (!prefix) return name;
    const full = `${prefix}__`;
    return name.startsWith(full) ? name.slice(full.length) : name;
  }

  /** `whoami` -> `bundled__whoami`, for a strad-bundle upstream. */
  private restore(name: string): string {
    const prefix = this.opts.innerPrefix;
    return prefix ? `${prefix}__${name}` : name;
  }

  /**
   * Take a specific connection out of service after a transport failure.
   *
   * Scoped to the connection the failing call actually used: by the time a slow
   * request fails, another caller may already have installed a fresh, healthy
   * connection, and evicting THAT one would make each failure cost the next
   * request a handshake it did not need.
   *
   * Deliberately does NOT touch the fingerprint. A dead socket says nothing
   * about the credential, and clearing it would manufacture a phantom rotation:
   * an in-flight connect would see its epoch check fail, close a working
   * connection, and handshake again for no reason.
   */
  private retire(conn: Conn): void {
    if (this.conn === conn) this.conn = null;
    conn.retire();
  }

  private clock(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** See `HANDSHAKE_MAX_AGE_MS`. */
  private handshakeExpired(conn: Conn): boolean {
    return (
      this.kind === "supplementary-image" &&
      this.clock() - conn.checkedAt >= HANDSHAKE_MAX_AGE_MS
    );
  }

  /** Retire whatever is cached, if anything. */
  private retireCurrent(): void {
    const conn = this.conn;
    this.conn = null;
    conn?.retire();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.conn = null;
    this.fingerprint = null;
    // Abandon any in-flight attempt too. Without this it completes after the
    // adapter is shut, and would open a fresh connection on a closed adapter.
    this.connecting = null;
    // Every live connection, not just the cached one: a retired connection
    // waiting on its last request is exactly the socket a shutdown must not
    // leave behind.
    const live = [...this.live];
    this.live.clear();
    await Promise.all(live.map((conn) => conn.closeHard()));
  }
}

function joinPath(base: string, path: string): string {
  return `${base.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;
}

/**
 * A stable digest of an endpoint, used ONLY to detect that it changed.
 *
 * It is a hash, not the values, and it never leaves this process — but it is
 * derived from a live credential, so it is treated as one: it is never logged,
 * never a span attribute, and never returned. Header NAMES are sorted so that a
 * map with the same content in a different insertion order does not read as a
 * rotation and force a pointless reconnect on every request.
 */
function fingerprintOf(endpoint: HttpEndpoint): string {
  const headers = Object.entries(endpoint.headers).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return createHash("sha256")
    .update(JSON.stringify([endpoint.url, headers]))
    .digest("hex");
}

/**
 * Why a listing's retry loop let its error escape. A closed set, exported on
 * the `_failed` records: `budget` is a transient failure that outlasted every
 * try, `deadline` one that outlasted the wall clock, `not_transient` a failure
 * that was never retried, and `closed` an adapter torn down under it. A
 * `local-tunnel` listing that got silence at every look, from a machine that
 * answers a handshake, is `deadline`.
 */
export type ListRetryStop = "budget" | "deadline" | "not_transient" | "closed";

/**
 * The escaping error -> what the loop did with it. Weak, and keyed on the error
 * object, because an adapter's `listTools()` signature is shared with every
 * other kind and has nowhere else to say it. Read once, synchronously, by the
 * catch that emits `_failed`.
 */
const LIST_RETRY_OUTCOMES = new WeakMap<
  object,
  { attempts: number; retry: ListRetryStop }
>();

/** An error out of `listing()` -> how many times it had sent the listing. */
const LISTINGS_SENT = new WeakMap<object, number>();

/** What the listing retry did before `err` escaped, or undefined if it never ran. */
export function listRetryOutcome(
  err: unknown,
): { attempts: number; retry: ListRetryStop } | undefined {
  return typeof err === "object" && err !== null
    ? LIST_RETRY_OUTCOMES.get(err)
    : undefined;
}

/**
 * The error classes a `_failed` listing record may name. Every one is a class
 * this process constructs — an upstream can make a listing fail, but it cannot
 * choose the class of the object that says so. Anything else is `other`, so the
 * exported value is always one of the words below. `UpstreamError` and the
 * `LocalHostUnavailableError` family are absent on purpose: they are unwrapped
 * to their cause, or never reach a `_failed` record.
 */
const LIST_FAILURE_CLASSES = new Set([
  "StreamableHTTPError",
  "McpError",
  "SseError",
  "TypeError",
  "Error",
  "DeadlineError",
  "TimeoutError",
  "AbortError",
  "TokenRefreshError",
  "SecretNotFoundError",
]);

/**
 * WHAT KIND of failure escaped a listing, in fields the exporter may ship
 * (#475).
 *
 * The `_failed` records page, and their `error` text is dropped on export
 * because an upstream wrote it. That left `error.kind = upstream_error` as the
 * only clue, and it covers a `404`, a JSON-RPC `-32603` and an unrecognised
 * network error alike — a page nobody could triage from the record. These
 * three can be told apart, and none of them is prose:
 *
 * - `status`: the HTTP status a `StreamableHTTPError` carries, when it is
 *   one — the SDK also throws that class with `-1` for a response it could not
 *   parse, and that is not a status.
 * - `rpc_code`: the JSON-RPC error code an `McpError` carries. An integer —
 *   the upstream picks it, but it can only pick a number.
 * - `error_class`: the class of the error under strad's own `UpstreamError`
 *   wrapper, from `LIST_FAILURE_CLASSES` or `other`.
 */
export function listFailureDetail(err: unknown): {
  status?: number;
  rpc_code?: number;
  error_class: string;
} {
  const cause = err instanceof UpstreamError ? err.cause : err;
  const name =
    cause instanceof Error
      ? cause.constructor.name === "DOMException"
        ? cause.name
        : cause.constructor.name
      : "";
  const detail: { status?: number; rpc_code?: number; error_class: string } = {
    error_class: LIST_FAILURE_CLASSES.has(name) ? name : "other",
  };
  if (
    cause instanceof StreamableHTTPError &&
    cause.code !== undefined &&
    Number.isInteger(cause.code) &&
    cause.code >= 100 &&
    cause.code <= 599
  ) {
    detail.status = cause.code;
  }
  if (cause instanceof McpError && Number.isInteger(cause.code)) {
    detail.rpc_code = cause.code;
  }
  return detail;
}

/**
 * The listing retry's budget: three tries, at most ~750ms of sleep.
 *
 * `totalDelayMs` never binds: it is the ceiling a `Retry-After` is measured
 * against, and a `StreamableHTTPError` carries no headers to read one from.
 *
 * Sized for a blip, not an outage — one bad second at an upstream's edge. An
 * upstream that is still failing after that is failing, and the `_failed`
 * record that pages is the right answer. Small against the 60s a client's SDK
 * gives a `tools/list` by default, because every listing a client makes fans
 * out to every selected slug and waits for the slowest.
 */
const LIST_RETRY_BUDGET: RetryBudget = {
  attempts: 3,
  baseDelayMs: 250,
  maxDelayMs: 1_000,
  totalDelayMs: 1_500,
};

/**
 * No second or later retry STARTS once a listing has spent this long, sleeps
 * and earlier attempts included.
 *
 * Under the 10s deadline the reachability probe and the troubleshoot probe put
 * around `listTools()`, so a retry does not turn an upstream's `503` into
 * their deadline error. It bounds when a retry may start, not how long the one
 * it starts may take — that is `timeoutMs`, as it is for any listing.
 */
const LIST_RETRY_DEADLINE_MS = 5_000;

/**
 * The FIRST retry's bound: it may start until the listing has spent this long.
 *
 * Longer than `LIST_RETRY_DEADLINE_MS` because the clock includes the first
 * attempt, and a socket to a component being replaced can hang for seconds
 * before it is reset or refused. Measured against the shorter deadline, that
 * transient failure gets zero retries and pages with `retry: deadline` (#494).
 * Equal to the probes' 10s, so a probe is never still waiting when a first
 * retry starts past it, and a first attempt that hung for minutes before its
 * reset is not doubled. A first retry that starts between 5s and 10s can still
 * be cut by a probe's deadline, which reports the slug unreachable either way.
 * When the first attempt fails past 5s, the listing stops after the second:
 * two attempts, each bounded by `timeoutMs`, and one backoff.
 */
const LIST_FIRST_RETRY_DEADLINE_MS = 10_000;

/**
 * How long a `local-tunnel` listing waits at each look before it checks that the
 * machine is still there. See `listing()`.
 *
 * The FIRST asks whether the cached connection still reaches the machine. Being
 * wrong costs one handshake and one repeated read, so it is short. With the
 * default 5s `connectTimeoutMs` it settles a machine that has gone inside the
 * 10s that the reachability probe and `troubleshoot_host` wait.
 *
 * The SECOND is the long one, for a server that is up and slow. The request from
 * the first look is still running beside it.
 *
 * The LAST is there because running out of looks is what pages. A laptop whose
 * network comes and goes can lose the second request and be back in time to
 * answer the handshake after it, which is not a server that cannot list.
 *
 * With four handshakes at the default bound, one pass is at most 53s, under the
 * 60s an MCP client's SDK gives a request by default. A handshake answered with
 * a transient `5xx` in the first 10s starts a second pass (`transient()`). A
 * `timeoutMs` shorter than a look ends that look, not the listing.
 */
const LOCAL_LISTING_MS = [4_000, 25_000, 4_000] as const;

/**
 * Is this listing failure worth one more look?
 *
 * Positive matches only, and narrow ones; anything unrecognised fails on the
 * first answer:
 *
 * - An HTTP status in `src/http/retry.ts`'s transient set (`429`, `500`,
 *   `502`, `503`, `504`), or `408` — the upstream timing out waiting for a
 *   request it never got, a connection-level blip and not a verdict on the
 *   listing. Every other status is a real answer, a `401` included —
 *   `authorized()` owns that one — and `403` / `404` with it.
 * - The connection closing under the request (`-32000`), which is also how a
 *   request on a connection a peer just retired ends, and what a response
 *   stream that dies after its headers is turned into (`cut-stream.ts`).
 * - An upstream's JSON-RPC `InternalError` (`-32603`): the server is up, it
 *   answered, and it threw. A hosted server answering one listing with it and
 *   the next one normally paged prod on one record (#475). Listings only — a
 *   `tools/call` that threw may have done half its work.
 * - A fetch that got no response because the socket went away or was refused:
 *   a reset, a hang up, a refused connect, or undici's "fetch failed" around
 *   one of those. A "fetch failed" around anything else — DNS, TLS, a connect
 *   timeout — is not.
 *
 * - A resolver that answered "try again" (`EAI_AGAIN`): a temporary DNS
 *   failure, which on App Platform is an internal component name blinking
 *   while its service is replaced. `ENOTFOUND` is a verdict, not a blip.
 *
 * NOT a timeout: a listing that already spent its whole deadline once would
 * spend it again. (A `local-tunnel` listing's timeout has had its further looks
 * by the time it gets here; see `listing()`.) NOT a `LocalHostUnavailableError`: a machine that is off is a
 * verdict the listing reports on at once, with its own remedy, and it does not
 * page. NOT a `ServerUnconfiguredError`: nothing a second later changes a
 * credential that has not been seeded.
 */
/**
 * A socket that went away under a request, a port nobody was listening on for
 * a moment, or a resolver that said to ask again — an upstream restarting
 * behind its edge.
 */
const SOCKET_DROPPED =
  /ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|other side closed|UND_ERR_SOCKET|EAI_AGAIN/i;

export function isTransientListFailure(err: unknown): boolean {
  if (err instanceof LocalHostUnavailableError) return false;
  const cause = err instanceof UpstreamError ? err.cause : err;
  if (cause instanceof StreamableHTTPError) {
    // `true`: the transport POSTs, but a listing is a read, so it may repeat.
    return (
      cause.code !== undefined &&
      (cause.code === 408 || isRetryableStatus(cause.code, true))
    );
  }
  if (cause instanceof McpError) {
    return (
      cause.code === ErrorCode.ConnectionClosed ||
      cause.code === ErrorCode.InternalError
    );
  }
  if (!(cause instanceof Error)) return false;
  if (cause.name === "TimeoutError" || cause.name === "AbortError") {
    return false;
  }
  if (
    SOCKET_DROPPED.test(cause.message) ||
    /every connection was retired/.test(cause.message)
  ) {
    return true;
  }
  // undici's "fetch failed" says only that no response came back, and it wraps
  // DNS failures, bad certificates and connect timeouts too — none of which a
  // second later fixes. So the verdict is read one level down, from the reason.
  const inner = (cause as { cause?: unknown }).cause;
  return (
    inner instanceof Error &&
    (SOCKET_DROPPED.test(inner.message) ||
      SOCKET_DROPPED.test(String((inner as { code?: unknown }).code ?? "")))
  );
}

/**
 * Does this failure mean the CONNECTION is unusable — as opposed to the request?
 *
 * The distinction is the whole reason one server's bad answer can no longer cost
 * another request its connection. An `McpError` carrying any code other than the
 * two the SDK raises locally ARRIVED, in a JSON-RPC error response, over a
 * transport that is by definition still working. A timeout, a closed connection,
 * a DNS failure or an aborted fetch is the opposite: the cached client is
 * suspect, and the next caller should get a fresh one.
 *
 * Unrecognised failures are treated as connection faults. Retiring a good
 * connection costs one handshake; keeping a dead one costs every subsequent
 * request until the process restarts.
 */
function isConnectionFault(err: unknown): boolean {
  if (err instanceof McpError) {
    return (
      err.code === ErrorCode.ConnectionClosed ||
      err.code === ErrorCode.RequestTimeout
    );
  }
  return true;
}

/**
 * HTTP statuses that mean "the edge is up, the machine behind it is not".
 *
 * A tunnel is two hops, and the far one is the machine. When the machine goes,
 * the near hop stays up and answers on its behalf: Cloudflare says 530 (or 521
 * / 522 / 523 / 524), a plain reverse proxy says 502 / 503 / 504. This is the
 * COMMONEST offline shape in practice — the hostname still resolves, still
 * terminates TLS, and still answers — and reading it as an ordinary HTTP error
 * would mean the one failure this kind exists for is the one it misses.
 *
 * 4xx is deliberately absent. A 404 means something answered and did not have
 * that path, which is a config error and not a closed lid; a 500 means the
 * server itself is running and threw. Calling either of those "your machine is
 * off" sends someone to check a laptop that was never the problem.
 */
const ORIGIN_UNREACHABLE_STATUSES = new Set([
  502, 503, 504, 521, 522, 523, 524, 530,
]);

/**
 * How long a `local-tunnel` listing has to keep failing ambiguously before it is
 * a fault. See `settled()`.
 *
 * Several probes long, so one unlucky minute cannot fill it. In the incident
 * behind it, listings got through again every one to five minutes.
 */
export const LISTING_FAULT_AFTER_MS = 5 * 60_000;

/**
 * Cloudflare's "the origin answered with something I could not use": empty,
 * reset or malformed. A tunnel dropping mid-request produces it and so does a
 * server that crashes on the request, which is why it is not in
 * `ORIGIN_UNREACHABLE_STATUSES`.
 */
const ORIGIN_ANSWER_UNUSABLE = 520;

/**
 * Could this listing failure be either a broken server or a flapping network?
 *
 * Silence after a handshake that worked, a response cut short, or a `520`. Any
 * other answer ARRIVED and says what it is: a `404`, a `500` and a refusal are
 * faults the first time.
 */
function isAmbiguousListFailure(err: unknown): boolean {
  if (err instanceof LocalHostUnavailableError) return false;
  const cause = err instanceof UpstreamError ? err.cause : err;
  return (
    isRequestTimeout(cause) ||
    isStreamCut(cause) ||
    (cause instanceof StreamableHTTPError &&
      cause.code === ORIGIN_ANSWER_UNUSABLE)
  );
}

/**
 * Is this handshake failure a machine that is not there?
 *
 * Returns why, or null for "not an offline verdict". Null is the safe answer
 * and the default for anything unrecognised: an ordinary upstream error is
 * merely unhelpful, while a false offline verdict both misdescribes the fault
 * and lets `listToolsFor` drop the slug from a listing in silence.
 */
function offlineVerdict(
  err: unknown,
  phase: "connect" | "request",
): "timeout" | "unreachable" | null {
  if (err instanceof McpError) {
    // A deadline expiring during the HANDSHAKE means "nobody answered". During
    // a request it is not a verdict either way: the machine was there when the
    // handshake this request runs on completed, which on a cached connection
    // can be hours ago, and the tool may simply be slow. A listing settles it
    // with a fresh handshake (`listing()`); anything else stays a timeout.
    if (err.code === ErrorCode.RequestTimeout) {
      return phase === "connect" ? "timeout" : null;
    }
    // A response stream cut short is the same question: the machine answered
    // this request's headers, and the tool may have run. "It is off" would send
    // the caller to retry something that worked.
    if (isStreamCut(err) && phase === "request") return null;
    if (err.code === ErrorCode.ConnectionClosed) return "unreachable";
    // Any other code ARRIVED, in a JSON-RPC response, over a working
    // transport. The machine is up and said no.
    return null;
  }
  if (err instanceof StreamableHTTPError) {
    // `code` is the HTTP status, and -1 for "unexpected content type" — which
    // is a response, so not an offline verdict either.
    return err.code !== undefined && ORIGIN_UNREACHABLE_STATUSES.has(err.code)
      ? "unreachable"
      : null;
  }
  // An abort — ours, from the connect deadline — or a fetch that never got a
  // response at all: DNS failure, connection refused, TLS failure.
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError")
      return "timeout";
    if (
      /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up/i.test(
        err.message,
      )
    ) {
      return "unreachable";
    }
    // `fetch` wraps the real reason in `cause`, and the message above is often
    // just "fetch failed" with everything useful one level down.
    const cause = (err as { cause?: unknown }).cause;
    if (
      cause instanceof Error &&
      /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i.test(cause.message)
    ) {
      return "unreachable";
    }
  }
  return null;
}

/**
 * An HTTP `401` from the upstream, through the `UpstreamError` wrapper or raw.
 * `StreamableHTTPError.code` is the HTTP status.
 */
function isUnauthorized(err: unknown): boolean {
  const cause = err instanceof UpstreamError ? err.cause : err;
  return cause instanceof StreamableHTTPError && cause.code === 401;
}

/** A request that outlived its deadline, through the wrapper or raw. */
function isRequestTimeout(err: unknown): boolean {
  const cause = err instanceof UpstreamError ? err.cause : err;
  return cause instanceof McpError && cause.code === ErrorCode.RequestTimeout;
}

/** A JSON-RPC `-32601`, through the `UpstreamError` wrapper or raw. */
function isMethodNotFound(err: unknown): boolean {
  const cause = err instanceof UpstreamError ? err.cause : err;
  return cause instanceof McpError && cause.code === ErrorCode.MethodNotFound;
}

export class UpstreamError extends Error {
  constructor(
    readonly slug: string,
    readonly cause: unknown,
    message?: string,
  ) {
    super(
      message ?? `upstream MCP server "${slug}" failed: ${errorText(cause)}`,
    );
  }
}

/**
 * A `local-tunnel` server that is not serving because of its HOST — the machine
 * is not there, or it is there and said no.
 *
 * The distinction from a plain `UpstreamError` is not decoration. For every
 * other kind, "the upstream did not answer" is a fault worth investigating; for
 * this one it is a condition with a named owner and a known remedy, and the only
 * useful thing to tell anyone is WHICH machine and WHAT TO RUN ON IT. It
 * subclasses `UpstreamError` so that every existing catch, retire and telemetry
 * path treats it identically — only the words differ.
 *
 * TELEMETRY is the one place it must NOT be identical, and for a while it was.
 * `errorKind()` reads a message when it has nothing better, and these messages
 * are strad's own reassurance rather than an upstream's stack, so they matched
 * nothing and exported as `unknown` — the same word an unclassified fault gets.
 * Hence `telemetryKind`: the constructor knows what this is, so it says so
 * instead of leaving the exporter to guess. See `SelfClassifyingError` in
 * redact.ts.
 *
 * Offline and refused declare DIFFERENT kinds, and that is the point. A machine
 * that is off is the one upstream failure this repo documents as expected. A
 * machine that REFUSES is an ordinary fault that happens to have a friendly
 * remedy attached — a credential has gone stale and somebody must act — so it
 * keeps `upstream_error` and keeps paging.
 *
 * It is also the licence `listToolsFor` needs: an error of this class is what
 * lets a slug be replaced by its troubleshooting tool rather than failing a
 * listing. That is why the subclasses below are the ONLY things that may
 * produce it, and why each is narrow.
 *
 * The message is strad's OWN, built from the slug, a duration and the config's
 * `recovery:` block. It relays no upstream prose, which is what makes it safe to
 * hand to a client verbatim — see the note in gateway/mcpServer.ts.
 */
export abstract class LocalHostUnavailableError
  extends UpstreamError
  implements SelfClassifyingError
{
  /** Which shape of unavailable, for the troubleshooting surface. */
  abstract readonly state: HostState;
  abstract readonly telemetryKind: ErrorKind;
}

/** The machine is not there: asleep, shut down, or its tunnel is stopped. */
export class LocalMachineOfflineError extends LocalHostUnavailableError {
  readonly state: HostState = "offline";
  readonly telemetryKind = "local_machine_offline" as const;

  constructor(
    slug: string,
    cause: unknown,
    waitedMs: number | undefined,
    remedy?: string,
  ) {
    super(
      slug,
      cause,
      `the machine hosting "${slug}" is not reachable` +
        (waitedMs === undefined ? "" : ` (no answer within ${waitedMs}ms)`) +
        `. "${slug}" is a local-tunnel server: it works only while that machine ` +
        `is running the server and its tunnel is up. Nothing is wrong with strad.` +
        (remedy ? `\n\n${remedy}` : ""),
    );
  }
}

/**
 * The machine answered a handshake and a listing of it still failed, in a way a
 * flapping network and a broken server share, and it has not lasted long enough
 * to say which. See `HttpServerAdapter.settled()`, its only source.
 *
 * It extends the offline error because everything that treats a machine being off
 * as no fault must treat this the same way. Only the words differ: telling
 * somebody their laptop is switched off while they type on it helps nobody.
 */
export class LocalMachineUnsteadyError extends LocalMachineOfflineError {
  override readonly state = "unsteady" as const;

  constructor(slug: string, cause: unknown, remedy?: string) {
    super(slug, cause, undefined);
    this.message =
      `the machine hosting "${slug}" answered strad and then did not finish a ` +
      `listing. Either its network is dropping in and out or the server on it is ` +
      `stuck, and strad cannot tell which yet.` +
      (remedy ? `\n\n${remedy}` : "");
  }
}

/**
 * The machine is there and refused strad: a `401` or a `403`.
 *
 * Deliberately NOT an "offline" verdict, however similar the symptom looks from
 * a listing. The machine is up, so telling its owner to restart a tunnel wastes
 * their time — an access token expired, or an app bearer stopped matching. The
 * two states exist to carry exactly that difference into the remedy.
 */
export class LocalHostRefusedError extends LocalHostUnavailableError {
  readonly state = "refused" as const;
  // NOT `local_machine_offline`. That kind exempts one condition from being a
  // fault — a laptop that is switched off — and this is not it: the machine is
  // answering, a credential has gone stale, and it will not clear until
  // somebody rotates it. It should page like any other upstream error.
  readonly telemetryKind = "upstream_error" as const;

  constructor(slug: string, cause: unknown, remedy?: string) {
    super(
      slug,
      cause,
      `the machine hosting "${slug}" refused strad's credentials. It is ANSWERING — ` +
        `this is not a machine that is switched off — so what is stale is a credential: ` +
        `the access token in front of the tunnel, or the server's own bearer.` +
        (remedy ? `\n\n${remedy}` : ""),
    );
  }
}

/**
 * A `401`/`403` from the far side of a tunnel.
 *
 * `StreamableHTTPError.code` is the HTTP status. Only these two: a `404` is a
 * wrong path in strad's own config and a `500` is the server running and
 * throwing, and neither is fixed by anyone at the machine.
 */
function refusedByHost(err: unknown): boolean {
  return (
    err instanceof StreamableHTTPError && (err.code === 401 || err.code === 403)
  );
}
