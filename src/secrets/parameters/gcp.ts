import {
  mintAccessToken,
  parseServiceAccount,
  SCOPE_CLOUD_PLATFORM,
  ServiceAccountAuthError,
  type FetchLike,
  type MintedToken,
  type ServiceAccount,
} from "./service-account.ts";
import {
  DEFAULT_RETRY_BUDGET,
  isIdempotentMethod,
  isRetryableStatus,
  parseRetryAfter,
  retryDelayMs,
  sleep,
  type RetryBudget,
} from "../../http/retry.ts";
import {
  decodeEnvelope,
  decodeEnvelopeValue,
  encodeEnvelope,
} from "./namespace.ts";
import {
  decodeStoredValue,
  encodeSecretValue,
  isReadableManaged,
  MANAGED_BY_LABEL,
  MANAGED_BY_STRAD,
  parameterId,
  idMayBeUnder,
  secretRef,
  SECRET_VALUE_ENCODING,
  variableOf,
  type ParameterEnvelope,
} from "./wire.ts";
import {
  nextVersionId,
  rankVersions,
  supersededSecretVersions,
  versionIdOf,
  withSecretAccessor,
  type IamPolicy,
  type ListedSecretVersion,
} from "./write-rules.ts";
import {
  ParameterStoreError,
  UnreadablePayloadError,
  UnrenderableParameterError,
  type ConsoleReadGrant,
  type CreateParameterInput,
  type ParameterListing,
  type ParameterMeta,
  type ParameterStore,
  type ResolvedNamespace,
  type StoreWrite,
} from "./types.ts";
import { errorSummary } from "../../util/error-text.ts";
import { event } from "../../telemetry/index.ts";

/**
 * The GCP implementation of the parameter store: Parameter Manager as the index
 * of everything, Secret Manager backing the secret parts.
 *
 * A non-secret parameter is a Parameter Manager parameter whose latest version's
 * payload IS the value (inside a small JSON envelope — see namespace.ts). A
 * secret parameter is the same Parameter Manager parameter, but its envelope
 * `value` is a `__REF__(…)` pointer at a Secret Manager version, and the real
 * value lives in Secret Manager. `:render` dereferences the pointer — for a
 * credential that can reach Secret Manager.
 *
 * This is the ADMIN + RESOLVER client (src/, core gateway). Its credential can
 * read secret values (admin: for the console reveal, behind SSO; resolver: to
 * build a child's env). The MCP viewer is a DIFFERENT credential in a DIFFERENT
 * process (servers/secrets) and cannot. No SDK: fetch + node:crypto.
 */

export interface GcpParameterStoreConfig {
  projectId: string;
  /** Parameter Manager location. `global` unless a deployment says otherwise. */
  location?: string;
  account: ServiceAccount;
  /** Test seams. Default to the real APIs. */
  pmApiBase?: string;
  smApiBase?: string;
  tokenUrl?: string;
  fetchImpl?: FetchLike;
  /**
   * Per-request deadline. Default 10s.
   *
   * A request that HANGS is worse than one that fails, and it is the case a
   * caller cannot defend against on its own: the runtime provider serves stale
   * values when a refresh REJECTS, but a never-settling promise gives it nothing
   * to react to — the single-flight it shares would pin every concurrent reader
   * behind it, and `/mcp` would stop answering because a secret store went quiet.
   * The whole "a store outage must not take the gateway down" property rests on
   * every read eventually settling, so it is enforced here, at the one place
   * every read passes through.
   */
  timeoutMs?: number;
  /**
   * How hard a refused call is tried again. Defaults to
   * `DEFAULT_RETRY_BUDGET`; see `src/http/retry.ts` for what each ceiling holds
   * and why the default is small.
   */
  retry?: Partial<RetryBudget>;
  /**
   * How long one reading of the whole store may be reused, in ms.
   *
   * `0` — the default — means never: every `list()` and `resolve()` reaches
   * the store.
   *
   * The runtime resolver, the two deploy-time readers and the console's admin
   * client set it. A write through a client that holds a reading re-reads the
   * parameter it touched, so a client that writes and re-lists in one breath
   * still sees its own write. See `snapshot()` for what is held and what
   * changes it.
   */
  snapshotTtlMs?: number;
  /** Injected in tests so the snapshot's age is not measured on the wall clock. */
  now?: () => number;
}

const DEFAULT_PM_BASE = "https://parametermanager.googleapis.com";
const DEFAULT_SM_BASE = "https://secretmanager.googleapis.com";
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * How many times a READ refused with a `400` is asked again before the refusal
 * is believed.
 *
 * A `400` reads like a settled answer and usually is one, but Parameter Manager
 * has answered one for a parameter it rendered before and after with no write in
 * between (strad#618). Two more tries cost about a second on the default budget
 * when the refusal is real, and nothing is lost when it is not. Only a `GET`: a refused write is not
 * repeated.
 */
const BAD_REQUEST_RETRIES = 2;

/**
 * How long a failed render is remembered before the parameter is asked again:
 * fifteen seconds, doubling, up to five minutes.
 *
 * The floor bounds how long a stray refusal can disable a slug. The ceiling
 * bounds two things: how long a parameter that heals stays broken here, and the
 * billed reads of one that never does (strad#239) — under three hundred probes
 * a day, of at most three tries each, however often it is asked for.
 */
const RENDER_RETRY_FLOOR_MS = 15_000;
const RENDER_RETRY_CEILING_MS = 300_000;

/**
 * How long a parameter that stopped rendering is answered with the value it
 * last rendered, counted from the first failure.
 *
 * A bound, because nothing this client can read separates a store that is
 * misbehaving from a secret somebody destroyed or rotated with `gcloud`: both
 * are a refusal on an unchanged parameter version. Past it the refusal is
 * reported, which is what pages.
 */
export const STALE_RENDER_WINDOW_MS = 900_000;

/**
 * How long a parameter whose version could not be read waits before it is asked
 * for again: not at all after the first failure, so one bad answer costs the
 * next read a request and nothing else; then five seconds, doubling, to thirty.
 *
 * The ceiling is how long its own namespace can stay down after the store has
 * recovered, so it is short. What it bounds is the other direction: a
 * per-minute quota is not helped by a client that asks again on every request.
 */
const UNREADABLE_RETRY_FLOOR_MS = 5_000;
const UNREADABLE_RETRY_CEILING_MS = 30_000;

/**
 * How long every read may go unanswered before it is said at ERROR, and how
 * often it is said again.
 *
 * Reads that fail are mostly answered from what is held, which is right and is
 * also why a store that is down, or a key that has been revoked, can go
 * unnoticed until something is written or the process restarts. The same bound
 * a single refused render is covered for.
 */
export const STORE_OUTAGE_MS = STALE_RENDER_WINDOW_MS;
const STORE_OUTAGE_REPEAT_MS = 300_000;

/** How many store requests one enumeration or render keeps in flight. */
const FANOUT = 10;

/**
 * `fn` over every item, at most `width` at a time, results in input order.
 *
 * A pool, not fixed batches: a batch waits for its slowest member before the
 * next one starts, so a single read that backs off for a second on a `429`
 * idles the other nine lanes for that second.
 */
async function pooled<T, R>(
  items: readonly T[],
  width: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, lane),
  );
  return out;
}

/**
 * The HTTP status behind a failure, for the two error types this client raises.
 *
 * `undefined` means the failure was not an HTTP answer at all — an aborted
 * request, a socket reset, a `JSON.parse` on a truncated body. Those are NOT
 * retried, except an attempt that ran out its own deadline — see
 * `isOwnTimeout()`.
 */
function statusOf(err: unknown): number | undefined {
  if (err instanceof ParameterStoreError) return err.status;
  if (err instanceof ServiceAccountAuthError) return err.status;
  return undefined;
}

/**
 * Did this attempt run out its OWN `timeoutMs`?
 *
 * Matched by NAME: `AbortSignal.timeout` rejects with a `DOMException` named
 * `TimeoutError`, not an `Error` subclass. An `AbortError` is a caller
 * cancelling and is not matched — repeating a request somebody withdrew is not
 * a retry.
 *
 * One slow answer from Google is a blip, and it failed a production deploy:
 * `render-spec` fans out over the whole store and a single read that hung for
 * the full deadline threw out of the render. So an expired attempt is tried
 * again — but at most ONCE per call. A slow `429` or `503` already costs up to
 * a deadline per attempt, and `budget.attempts` is what bounds that; capping
 * expiries at two keeps a store that has gone silent from spending the whole
 * attempt budget waiting on it, rather than reporting the silence.
 */
function isOwnTimeout(err: unknown): boolean {
  return err instanceof Error && err.name === "TimeoutError";
}

export function createGcpParameterStore(
  cfg: GcpParameterStoreConfig,
): ParameterStore {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const location = cfg.location ?? "global";
  const pmBase = cfg.pmApiBase ?? DEFAULT_PM_BASE;
  const smBase = cfg.smApiBase ?? DEFAULT_SM_BASE;
  const pmParent = `projects/${cfg.projectId}/locations/${location}`;
  const smParent = `projects/${cfg.projectId}`;
  /**
   * This client's OWN service account, as an IAM member string.
   *
   * The same identity every call below authenticates as — derived from the key
   * rather than configured separately, because a second source of truth for "who
   * are we" would bind read access to a principal that is not the one doing the
   * reading, and the grant would look right and do nothing.
   */
  const CONSOLE_MEMBER = `serviceAccount:${cfg.account.client_email}`;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const budget: RetryBudget = { ...DEFAULT_RETRY_BUDGET, ...cfg.retry };
  const snapshotTtlMs = cfg.snapshotTtlMs ?? 0;
  const now = cfg.now ?? Date.now;
  let cached: MintedToken | undefined;
  let held: Snapshot | undefined;
  /**
   * Parameters a write has touched since `held` was taken — one through this
   * client, or one through another that was announced by name (`forget`).
   * The next read re-reads exactly these and splices them into the held roster,
   * instead of enumerating the whole project again. See `snapshot()`.
   */
  const dirty = new Set<string>();
  /**
   * Every envelope this process has read, keyed by parameter id, with the
   * version it was read from.
   *
   * A Parameter Manager version is immutable — its payload cannot be edited,
   * only a new version written — so once a version has been read, reading it
   * again can only return the same bytes. An enumeration still LISTS every
   * parameter's versions to learn which one is current, but it only GETs the
   * ones that moved. That halves what a re-read costs, and it takes the billed
   * verb (`GetParameterVersion`) out of a re-read entirely when nothing changed.
   *
   * The key is the version id AND its `createTime`, because a parameter deleted
   * and re-created under the same path starts again at `v1`. A listing that
   * reports no `createTime` is never cached. Bounded by the parameter count:
   * an id the last enumeration did not see is dropped. What it holds is the
   * envelope, so a non-secret parameter's value lives in this process's memory
   * for as long as the version is current; a secret one's envelope holds only
   * its `__REF__` pointer.
   */
  const envelopes = new Map<
    string,
    {
      key: string;
      read: {
        envelope: ParameterEnvelope;
        versionId: string;
        createTime?: string;
      };
    }
  >();

  /**
   * What this process remembers about each parameter's renders, by id: the last
   * good value, and the run of failures since. Outlives a snapshot — a re-read
   * that fails is exactly when the last good value is wanted — and only exists
   * on a client that holds snapshots at all.
   *
   * `good` is a SECRET, held in memory like the snapshot's own rendered values.
   * Four things end it:
   *
   *   - a write that touched the parameter (`touched`, `forget`). This is the
   *     one that matters, and the version cannot stand in for it: a secret's
   *     envelope points at `versions/latest`, so rotating it leaves the
   *     parameter version exactly as it was;
   *   - a new parameter version, or the same path re-created (`key`);
   *   - an answer that the credential may not read it or it is gone
   *     (`401`/`403`/`404`);
   *   - `STALE_RENDER_WINDOW_MS` of continuous failure.
   */
  const renders = new Map<string, RenderState>();

  /**
   * The bearer every call carries, minted once per hour and shared.
   *
   * Bounded and retried exactly like the calls it authorizes. It is on the same
   * critical path — `call()` awaits it before it has a `Response` to abort — so
   * a token endpoint that hangs or throttles takes down every read regardless of
   * what the per-request signal below promises. The mint carries a default
   * deadline of its own, and the wrapper below REPLACES it: this store's
   * `timeoutMs` is a deployment's choice about its own reads, and a bearer
   * fetched on the way to one is part of that read rather than a call with a
   * bound of its own.
   */
  async function token(): Promise<string> {
    if (cached && cached.expiresAt - 60_000 > Date.now()) return cached.token;
    // Idempotent despite being a POST: minting a token creates no resource and
    // changes nothing, so a refused exchange is safe to repeat.
    cached = await retrying(true, () =>
      mintAccessToken(cfg.account, {
        scope: SCOPE_CLOUD_PLATFORM,
        tokenUrl: cfg.tokenUrl,
        fetchImpl: (input, init) =>
          fetchImpl(input, { ...init, signal: AbortSignal.timeout(timeoutMs) }),
      }),
    );
    return cached.token;
  }

  /**
   * Run `attempt` until it stops failing in a way worth repeating.
   *
   * Both callers reach a Google API and both can be refused by the same
   * per-project quota, but they report it differently — `call()` raises a
   * `ParameterStoreError`, `mintAccessToken` a `ServiceAccountAuthError`. What
   * they share is a status and a budget, so the loop lives here and the status
   * is read off whichever error arrived.
   *
   * Nothing is logged. A retry that succeeded is not news, and a retry that gave
   * up throws the original error — the status a caller switches on (`404` to
   * `null`, `409` to "already exists") must survive the loop exactly. The one
   * thing added is to a store call that WAS retried: a `ParameterStoreError`
   * with the same status and `retryAfterMs`, whose message also says how many
   * attempts and how much backoff it spent. A deploy log that reads only
   * "429 Too Many Requests" cannot tell a store that refused for two minutes
   * from one that was never asked twice.
   *
   * A server-named `Retry-After` is honoured for a store call, which is where
   * one has ever been seen. `mintAccessToken` raises a `ServiceAccountAuthError`,
   * which carries no such field, so a throttled token endpoint is backed off
   * with the blind exponential instead.
   *
   * An attempt that hit its own deadline is retried at most once per call, and
   * only when the call is idempotent — see `isOwnTimeout()`.
   *
   * `read` marks a call that changes nothing, whose `400` is asked again up to
   * `BAD_REQUEST_RETRIES` times. Each of those IS recorded, at Info and without
   * naming the resource: a refusal the retry absorbed leaves no other trace,
   * and Google's code for it is the only evidence of why it happened.
   */
  async function retrying<T>(
    idempotent: boolean,
    attempt: () => Promise<T>,
    read = false,
  ): Promise<T> {
    let spentMs = 0;
    let badRequests = 0;
    let timedOut = false;
    for (let n = 0; ; n++) {
      try {
        return await attempt();
      } catch (err) {
        const status = statusOf(err);
        if (isOwnTimeout(err)) {
          if (!idempotent || timedOut) throw err;
          timedOut = true;
        } else if (read && status === 400) {
          if (badRequests++ >= BAD_REQUEST_RETRIES)
            throw gaveUp(err, n + 1, spentMs);
        } else if (
          status === undefined ||
          !isRetryableStatus(status, idempotent)
        )
          throw err;
        const delay = retryDelayMs({
          attempt: n,
          spentMs,
          retryAfterMs:
            err instanceof ParameterStoreError ? err.retryAfterMs : undefined,
          budget,
        });
        if (delay === undefined) throw gaveUp(err, n + 1, spentMs);
        if (read && status === 400) {
          event({
            evt: "strad.store_read_retry",
            status,
            ...(apiStatusOf(err) ? { store_status: apiStatusOf(err) } : {}),
            attempt: n + 1,
            delay_ms: delay,
          });
        }
        await sleep(delay);
        spentMs += delay;
      }
    }
  }

  /**
   * The error a retried store call gives up with: the same status, the same
   * `retryAfterMs`, and a message that says what was spent before giving up.
   * A call that failed on its first answer, and any error that is not a
   * `ParameterStoreError`, is passed through untouched.
   */
  function gaveUp(err: unknown, attempts: number, spentMs: number): unknown {
    if (!(err instanceof ParameterStoreError) || attempts < 2) return err;
    const out = new ParameterStoreError(
      `${err.message} (gave up after ${attempts} attempts and ` +
        `${(spentMs / 1_000).toFixed(1)}s of backoff)`,
      err.status,
      err.retryAfterMs,
      err.apiStatus,
    );
    // Keep the frames of the attempt that was refused, under the new message.
    if (err.stack)
      out.stack = err.stack.replace(err.message, () => out.message);
    return out;
  }

  async function call(
    base: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    // The path names a resource; it never carries a value (values travel in the
    // body, which is not echoed here). Strip the query and any `:verb`.
    const resource = (path.split("?")[0] ?? path).split(":")[0];
    const idempotent = isIdempotentMethod(method);
    // The bearer is resolved OUTSIDE the loop. `token()` carries a retry budget
    // of its own, and nesting the two would multiply them into sixteen attempts
    // at one throttled token endpoint.
    const bearer = await token().catch((err: unknown) => {
      readFailed(err);
      throw err;
    });
    const answer = retrying(
      idempotent,
      async () => {
        const res = await fetchImpl(`${base}/v1/${path}`, {
          method,
          headers: {
            authorization: `Bearer ${bearer}`,
            "content-type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          // Bound every ATTEMPT — a fresh signal each time round, because an
          // AbortSignal that has already fired aborts the next request instantly.
          // See `timeoutMs` above: an unbounded read is the one failure the
          // runtime provider cannot degrade around, and retrying widens that bound
          // rather than removing it (see `src/http/retry.ts` for the ceiling).
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          if (isRetryableStatus(res.status, idempotent)) {
            // Release the socket before sleeping on it. The body of a refused
            // request is a Google error payload we never read, and leaving it
            // undrained holds the connection open for the whole backoff.
            await res.body?.cancel().catch(() => {});
          }
          const code = isRetryableStatus(res.status, idempotent)
            ? undefined
            : await canonicalCode(res);
          throw new ParameterStoreError(
            `${method} ${resource} failed: ${res.status} ${res.statusText}` +
              (code ? ` [${code}]` : ""),
            res.status,
            parseRetryAfter(res.headers.get("retry-after")),
            code,
          );
        }
        if (res.status === 204) return {};
        const text = await res.text();
        return text ? (JSON.parse(text) as unknown) : {};
      },
      method === "GET",
    );
    if (method !== "GET" || base !== pmBase) return answer;
    return answer.then(
      (value) => {
        unanswered = undefined;
        return value;
      },
      (err: unknown) => {
        readFailed(err);
        throw err;
      },
    );
  }

  /** Since when no Parameter Manager read has succeeded, and when that was last said. */
  let unanswered: { since: number; saidAt: number } | undefined;

  /** A confirming read is in flight. See `readFailed`. */
  let confirming = false;

  /**
   * One read failed for good.
   *
   * A refusal that is about the parameter — a `404`, a `400` — is an answer,
   * and says nothing about the store. A refused TOKEN is never about a
   * parameter, whatever its status: Google answers a deleted key with a `400`.
   *
   * Before it is said, the store is asked for something else. While a reading
   * is held, the only requests may be retries of one parameter that will never
   * read, and a client that is rarely used may fail twice hours apart; neither
   * is an outage. An answer resets `unanswered` like any other.
   */
  function readFailed(err: unknown): void {
    const status = statusOf(err);
    if (
      !(err instanceof ServiceAccountAuthError) &&
      !isTransient(err) &&
      status !== 401 &&
      status !== 403
    )
      return;
    const at = now();
    unanswered ??= { since: at, saidAt: -Infinity };
    if (
      confirming ||
      at - unanswered.since < STORE_OUTAGE_MS ||
      at - unanswered.saidAt < STORE_OUTAGE_REPEAT_MS
    )
      return;
    confirming = true;
    void pm("GET", `${pmParent}/parameters?pageSize=1`)
      .then(
        () => {},
        (again: unknown) => {
          // Another read may have been answered while this one was out.
          if (!unanswered) return;
          const code = statusOf(again);
          unanswered.saidAt = now();
          event({
            evt: "strad.store_reads_failed",
            ...(code !== undefined ? { status: code } : {}),
            since_ms: now() - unanswered.since,
            error: errorSummary(again),
          });
        },
      )
      .finally(() => {
        confirming = false;
      });
  }

  const pm = (m: string, p: string, b?: unknown) => call(pmBase, m, p, b);
  const sm = (m: string, p: string, b?: unknown) => call(smBase, m, p, b);

  // --- Parameter Manager version plumbing ---------------------------------

  /**
   * One parameter as an enumeration sees it: the id, plus everything its latest
   * version says about it. The envelope carries the path, so this is what a
   * namespace filter is applied to.
   */
  interface RosterEntry {
    id: string;
    envelope: ParameterEnvelope;
    versionId: string;
    createTime?: string;
  }

  /**
   * One enumeration's outcome: what was read, and what could not be.
   *
   * A parameter whose version read failed is kept apart rather than failing the
   * whole enumeration. The strict readers — `list()`, and through it `resolve()`
   * — still throw on any of them, because a parameter they cannot see may be one
   * a child process needs. The console's `listDetailed()` shows the rest and
   * names the ones it could not read, so one throttled request out of a hundred
   * no longer renders an empty namespace.
   */
  interface Roster {
    entries: RosterEntry[];
    unreadable: { id: string; error: unknown }[];
  }

  /**
   * One reading of the store, as this process holds it.
   *
   * `roster` is the enumeration — every managed parameter's envelope, which is
   * what a namespace filter runs over. `rendered` memoises the render of each
   * namespace that has been asked for against THIS roster, so a namespace read
   * twice inside the TTL costs no second `:render` per parameter. `at` is when
   * the enumeration began, and it is the age every reader of the snapshot
   * reports: a value served from here is a claim about the store as of `at`.
   */
  interface Snapshot {
    at: number;
    roster: Promise<Roster>;
    rendered: Map<string, RenderMemo>;
    /**
     * The parameters `roster` could not read, by id, with the run of failures
     * and when each is asked for again. Filled in when `roster` settles.
     */
    unread: Map<string, { count: number; retryAt: number }>;
    /** Whether `roster` has settled, so `unread` says what this reading lacks. */
    settled: boolean;
    /**
     * While `roster` is a re-read of some parameters: which, and the reading it
     * is spliced into. See `listFrom`.
     */
    splicing?: { base: Promise<Roster>; ids: ReadonlySet<string> };
  }

  /**
   * One namespace's render, held on its snapshot until `retryAt` — forever, for
   * a clean one, and `Infinity` while it is in flight so concurrent readers
   * share it. `good` is what rendered, so reading again asks only for the
   * parameters that did not.
   */
  interface RenderMemo {
    pending: Promise<ResolvedNamespace>;
    good: Map<string, RenderedValue>;
    retryAt: number;
  }

  interface RenderState {
    /** Path, version and version `createTime`: what `good` was rendered from. */
    key: string;
    good?: RenderedValue;
    failing?: {
      since: number;
      count: number;
      retryAt: number;
      outcome: RenderFailure;
      /** This run replaced an older one nobody had asked about for a while. */
      restarted: boolean;
    };
    /**
     * A write was announced, or a new version appeared, since this parameter
     * last rendered: any older value, held here or above, is known to be wrong.
     */
    replaced?: boolean;
  }

  interface RawVersion {
    name?: string;
    payload?: { data?: string };
    createTime?: string;
    disabled?: boolean;
  }

  /**
   * The greatest `v{n}` among a parameter's enabled versions, or undefined.
   *
   * The paging is this client's; the RANKING is `write-rules.ts`, vendored into
   * `servers/secrets` so the half that writes versions cannot disagree with the
   * three halves that read them.
   */
  async function currentVersionId(id: string): Promise<string | undefined> {
    return (await currentVersion(id))?.vid;
  }

  /**
   * The current version's id, and the `createTime` the listing reported for it.
   *
   * The `createTime` is what makes the version a cache key (see `envelopes`):
   * a version id alone is not one, because a parameter deleted and re-created
   * under the same path starts again at `v1`.
   */
  async function currentVersion(
    id: string,
  ): Promise<{ vid: string; createTime?: string } | undefined> {
    const versions: RawVersion[] = [];
    let pageToken: string | undefined;
    do {
      const qs = new URLSearchParams({ pageSize: "100" });
      if (pageToken) qs.set("pageToken", pageToken);
      const page = (await pm(
        "GET",
        `${pmParent}/parameters/${id}/versions?${qs}`,
      )) as { parameterVersions?: RawVersion[]; nextPageToken?: string };
      versions.push(...(page.parameterVersions ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);

    const ranked = rankVersions(versions);
    if (!ranked) return undefined;
    const raw = versions.find((v) => versionIdOf(v.name) === ranked.vid);
    return { vid: ranked.vid, createTime: raw?.createTime };
  }

  async function addVersion(
    id: string,
    envelope: ParameterEnvelope,
  ): Promise<string> {
    const vid = nextVersionId(await currentVersionId(id));
    await pm(
      "POST",
      `${pmParent}/parameters/${id}/versions?parameter_version_id=${vid}`,
      {
        payload: {
          data: Buffer.from(encodeEnvelope(envelope), "utf8").toString(
            "base64",
          ),
        },
      },
    );
    return vid;
  }

  /**
   * The id-collision guard, matching the one the MCP write client applies.
   *
   * `parameterId` is a lossy fold, so two distinct paths can name one resource.
   * The envelope carries the EXACT path it was written with, so comparing them
   * turns "this id resolves" into "this is the parameter you asked for". Without
   * it a rotate or a delete under a differently-spelled path acts on someone
   * else's parameter, and a reveal returns its value.
   */
  function assertSamePath(envelope: ParameterEnvelope, path: string): void {
    if (envelope.path !== path) {
      throw new ParameterStoreError(
        `"${path}" does not exist (the id it folds to belongs to another parameter)`,
        404,
      );
    }
  }

  /**
   * The current envelope (raw — a secret one still holds a `__REF__`, not a value).
   *
   * The decode is wrapped for the same reason `renderOne`'s is, and it is the
   * console that makes it matter. Five store methods start here — `list`,
   * `rotate`, `setNote`, `reveal` and `destroy` — and between them they are
   * reached from `GET /ui/:server` and from four of its six `POST` actions,
   * every one of which renders a failure into an HTML page. An unwrapped `decodeEnvelope` throws `JSON.parse`'s own
   * `SyntaxError`, and that message embeds a window of the payload it choked on
   * — which on a non-secret parameter IS the value, and on a secret one is the
   * envelope around its pointer.
   *
   * So the thrown error is DROPPED rather than chained as a `cause`: a `cause`
   * travels, and anything that stringifies the chain puts the window back. What
   * replaces it names the resource and nothing else, in the `method + resource`
   * shape every other `ParameterStoreError` from this file uses, which is
   * exactly the shape `errorSummary` is allowed to pass through to a human.
   */
  async function currentEnvelope(id: string): Promise<{
    envelope: ParameterEnvelope;
    versionId: string;
    createTime?: string;
  } | null> {
    const cur = await currentVersion(id);
    if (!cur) return null;
    const { vid } = cur;
    // A version's payload never changes once written, so a version this
    // process has already read is not read again. See `envelopes`.
    const key = cur.createTime ? `${vid}@${cur.createTime}` : undefined;
    const known = key ? envelopes.get(id) : undefined;
    if (known && known.key === key) return { ...known.read };
    const resource = `${pmParent}/parameters/${id}/versions/${vid}`;
    const raw = (await pm("GET", resource)) as RawVersion;
    const data = raw.payload?.data;
    if (data == null) return null;
    let envelope: ParameterEnvelope;
    try {
      envelope = decodeEnvelope(Buffer.from(data, "base64").toString("utf8"));
    } catch {
      throw new UnreadablePayloadError(resource);
    }
    const read = {
      envelope,
      versionId: vid,
      // Either answer may carry it, and it is the same version's.
      createTime: raw.createTime ?? cur.createTime,
    };
    if (key) envelopes.set(id, { key, read });
    return { ...read };
  }

  /**
   * Make a secret parameter's `__REF__` actually resolvable.
   *
   * Parameter Manager dereferences a reference as the PARAMETER's own principal,
   * not as whoever called `:render`. So a secret parameter is born unresolvable:
   * the secret exists, the pointer at it exists, and every `:render` fails with
   * `400 SECRET_REFERENCE_ERROR` until this binding is added. No amount of grant
   * on the RESOLVER fixes it, which is what makes the failure so confusing — the
   * credential that gets the 400 holds every permission the error implicates.
   *
   * Two reads plus a write, rather than a blind overwrite: the policy is
   * read-modify-written so an etag guards a concurrent change, and a policy that
   * already carries this member is left alone. A fresh secret's policy is empty
   * — `create()` makes the secret itself, so the idempotent branch is
   * defence-in-depth here and the live path for a re-run over an existing secret.
   */
  async function grantRenderAccess(
    id: string,
    alsoConsole: boolean,
  ): Promise<void> {
    const param = (await pm("GET", `${pmParent}/parameters/${id}`)) as {
      policyMember?: { iamPolicyUidPrincipal?: string };
    };
    const principal = param.policyMember?.iamPolicyUidPrincipal;
    if (!principal) {
      // Fail rather than proceed. A parameter whose principal we cannot name is
      // one whose reference we cannot make resolvable, and finishing `create()`
      // would report success for a secret that can never be read back.
      throw new ParameterStoreError(
        `parameter "${id}" reported no policyMember.iamPolicyUidPrincipal, so its secret reference could not be made resolvable`,
        502,
      );
    }

    // ONE read-modify-write for both members when both are wanted. They are the
    // same binding on the same secret, and two round trips would be two audit
    // entries, two etags to lose a race on, and a window in which the parameter
    // is renderable and the connector still is not.
    await bindSecretAccessors(
      id,
      alsoConsole ? [principal, CONSOLE_MEMBER] : [principal],
    );
  }

  /**
   * Give every one of `principals` `secretAccessor` on ONE secret, in one
   * read-modify-write.
   *
   * `requestedPolicyVersion=3` on the read is REQUIRED, not a refinement.
   * Without it IAM answers with a version-1 VIEW of the policy that omits every
   * CONDITIONAL binding — and writing that view back deletes them. A
   * read-modify-write that cannot see part of what it is rewriting is a
   * destructive one.
   *
   * The edit itself is `write-rules.ts` — the same bytes the `secrets` server's
   * write client applies, because both of them write parameters this policy
   * decides the renderability of. `null` from it is "already a member", and a
   * policy that already says everything asked for is not written back at all: a
   * `setIamPolicy` that changes nothing is still a write, and still an audit
   * line. The return says which it was.
   */
  async function bindSecretAccessors(
    id: string,
    principals: readonly string[],
  ): Promise<boolean> {
    const policy = (await sm(
      "GET",
      `${smParent}/secrets/${id}:getIamPolicy?options.requestedPolicyVersion=3`,
    )) as IamPolicy;

    let next: IamPolicy | null = null;
    for (const principal of principals) {
      const edited = withSecretAccessor(next ?? policy, principal);
      if (edited) next = edited;
    }
    if (!next) return false;

    await sm("POST", `${smParent}/secrets/${id}:setIamPolicy`, {
      policy: next,
    });
    return true;
  }

  // --- ParameterStore surface ---------------------------------------------

  /**
   * Every parameter in the project that strad reads as managed — labelled
   * `managed-by` with one of `READABLE_MANAGERS` (`strad`, `zimmer`) — with its
   * envelope. Zimmer writes the same envelope into the same stores, and a
   * listing that skips its parameters shows a namespace without them while
   * `create()` still collides with them.
   *
   * The namespace is INSIDE the envelope, not on a label, so there is no way to
   * ask the store for one namespace: enumerating means reading a version of
   * every parameter and filtering afterwards. That is what makes this expensive
   * — one `ListParameterVersions` per parameter to find its current version,
   * plus one `GetParameterVersion` for each whose current version this process
   * has not read before (see `envelopes`) — and why `snapshot()` exists.
   * `strad#308` is the redesign that would take the per-parameter read away.
   */
  async function enumerate(): Promise<Roster> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const qs = new URLSearchParams({ pageSize: "100" });
      if (pageToken) qs.set("pageToken", pageToken);
      const page = (await pm("GET", `${pmParent}/parameters?${qs}`)) as {
        parameters?: { name?: string; labels?: Record<string, string> }[];
        nextPageToken?: string;
      };
      for (const raw of page.parameters ?? []) {
        if (!isReadableManaged(raw.labels)) continue;
        const id = raw.name?.split("/").pop();
        if (id) ids.push(id);
      }
      pageToken = page.nextPageToken;
    } while (pageToken);

    const roster = await readEntries(ids);
    // Bound the envelope cache by what the store holds: a parameter deleted
    // elsewhere stops being remembered at the next enumeration.
    const seen = new Set(ids);
    for (const id of envelopes.keys()) if (!seen.has(id)) envelopes.delete(id);
    for (const id of renders.keys()) if (!seen.has(id)) renders.delete(id);
    return roster;
  }

  /**
   * Read the current envelope of each of `ids`, keeping failures apart.
   *
   * A `404` is a parameter deleted between the listing and the read, and is
   * simply absent. Anything else is UNREADABLE — carried with its error, so a
   * strict reader can throw exactly what it would have thrown, and the console
   * can show the rest.
   *
   * Bounded fan-out: a store of 500 parameters must not open 500 connections to
   * render one page. A pool rather than fixed batches, so one slow read holds up
   * one lane instead of the nine requests queued behind it.
   */
  async function readEntries(ids: string[]): Promise<Roster> {
    const roster: Roster = { entries: [], unreadable: [] };
    await pooled(ids, FANOUT, async (id) => {
      try {
        const cur = await currentEnvelope(id);
        if (cur) roster.entries.push({ id, ...cur });
      } catch (err) {
        if (err instanceof ParameterStoreError && err.status === 404) return;
        roster.unreadable.push({ id, error: err });
      }
    });
    // Info, not a fault: what it costs is decided per namespace (`listFrom`),
    // and the read that fails says so there. This is the CAUSE, which
    // otherwise reaches only stderr at whichever call site it fails. On a
    // spliced re-read (`patched`) it counts only the parameters re-read.
    const [first] = roster.unreadable;
    if (first) {
      const status = statusOf(first.error);
      const storeStatus = apiStatusOf(first.error);
      event({
        evt: "strad.store_parameters_unreadable",
        count: roster.unreadable.length,
        ...(status !== undefined ? { status } : {}),
        ...(storeStatus ? { store_status: storeStatus } : {}),
        id: first.id,
        error: errorSummary(first.error),
      });
    }
    return roster;
  }

  /**
   * The held roster with `ids` re-read and spliced in — what a write through
   * this client costs the next reader, instead of a whole enumeration.
   *
   * A write knows exactly which parameter it touched, so that parameter is the
   * only thing the held reading can be wrong about BECAUSE of the write. A
   * create appears, a delete disappears (its read is a `404`), a rotate or a
   * note moves to its new version.
   */
  async function patched(
    base: Promise<Roster>,
    ids: string[],
  ): Promise<Roster> {
    const [old, fresh] = await Promise.all([base, readEntries(ids)]);
    const drop = new Set(ids);
    return {
      entries: [
        ...old.entries.filter((e) => !drop.has(e.id)),
        ...fresh.entries,
      ],
      unreadable: [
        ...old.unreadable.filter((u) => !drop.has(u.id)),
        ...fresh.unreadable,
      ],
    };
  }

  /**
   * The one reading of the store this process works from, for `snapshotTtlMs`.
   *
   * ONE per process, whatever the namespace count. The runtime provider reads a
   * namespace per `${NAME}`-referencing slug plus the gateway's own, the
   * registry reads one per `params: true` builtin, and the console's diagnosis
   * reads the gateway's again — six or seven namespaces on the production
   * config — and every one of them used to enumerate the project on its own
   * timer. With 34 parameters and a minute's TTL that was 388 billed reads a
   * minute (`test/secrets.read-accounting.test.ts`), around the clock, to
   * re-learn values that change a few times a month. Everything now slices
   * this: one enumeration per TTL, plus one render per parameter in each
   * namespace actually asked for.
   *
   * What changes it, in order of how often it happens:
   *
   *   - a WRITE through this client (`writing()` below) that succeeded marks
   *     the parameter it touched, and the next read re-reads that one parameter
   *     and keeps the rest — the console's admin client writes and re-lists in
   *     one breath, and a whole enumeration per click is what made every
   *     console action slow. Its rendered value goes with it (`carried`). A
   *     write that FAILED drops the reading outright: it may have half-landed,
   *     on more than the one parameter;
   *   - `forget()`, which the runtime provider calls on `invalidate()` — the
   *     path a console write takes to reach the resolver, which is a different
   *     client instance holding a different credential. A write it names is the
   *     case above; one it does not drops the reading. So does a MISS, so a
   *     name seeded outside strad is found within `negativeTtlSeconds`;
   *   - the TTL, on the next read after it elapses.
   *
   * Nothing refreshes it on its own. A process that is never asked never reads.
   *
   * The PROMISE is held, not its result, so namespaces resolved concurrently
   * share one enumeration instead of racing to start several. A rejected
   * enumeration is evicted: a refused read must not be the answer for the
   * whole TTL.
   *
   * One that could not read EVERY parameter is kept, and only the parameters it
   * lacks are asked for again, on a backoff (`UNREADABLE_RETRY_*`). Until one
   * reads, `listFrom` throws its error for the namespace it belongs to on every
   * read — nothing is papered over — and every other namespace is answered from
   * what was read. Dropping the whole reading instead made one unreadable
   * parameter cost an enumeration per request, against the quota that was
   * usually why it could not be read (strad#736).
   *
   * With the TTL off, every call is a fresh snapshot, and the memo it carries
   * lives exactly as long as the call.
   */
  function snapshot(): Snapshot {
    if (snapshotTtlMs > 0 && held && now() - held.at < snapshotTtlMs) {
      const ids = new Set(dirty);
      if (held.settled)
        for (const [id, { retryAt }] of held.unread)
          if (now() >= retryAt) ids.add(id);
      if (ids.size === 0) return held;
      dirty.clear();
      // `at` is kept: everything but the re-read parameters is still a claim
      // about the store as of the original enumeration.
      return hold(
        {
          at: held.at,
          roster: patched(held.roster, [...ids]),
          rendered: carried(held.rendered, ids),
          unread: new Map(held.unread),
          settled: false,
          // Over one still being spliced, both sets are in flight, and the
          // reading under both is the one that is not waiting on anything.
          splicing: {
            base: held.splicing?.base ?? held.roster,
            ids: new Set([...(held.splicing?.ids ?? []), ...ids]),
          },
        },
        ids,
      );
    }
    dirty.clear();
    const fresh: Snapshot = {
      at: now(),
      roster: enumerate(),
      rendered: new Map(),
      unread: new Map(),
      settled: false,
    };
    return snapshotTtlMs > 0 ? hold(fresh) : fresh;
  }

  /**
   * The render memos a spliced reading starts with: every value already
   * rendered, except those of the parameters being re-read.
   *
   * Each memo is due at once, so its namespace is sliced from the new roster —
   * a created parameter appears, a deleted one goes — and only what `good` does
   * not hold is rendered. `good` is COPIED: a render still in flight on the old
   * reading may yet add the value a write has just replaced to the old map.
   */
  function carried(
    rendered: Map<string, RenderMemo>,
    reread: ReadonlySet<string>,
  ): Map<string, RenderMemo> {
    const out = new Map<string, RenderMemo>();
    for (const [namespace, memo] of rendered) {
      const good = new Map(
        [...memo.good].filter(([path]) => !reread.has(parameterId(path))),
      );
      out.set(namespace, { ...memo, good, retryAt: -Infinity });
    }
    return out;
  }

  /** Hold `snap`. `reread` is what a spliced reading asked for; absent, all. */
  function hold(snap: Snapshot, reread?: ReadonlySet<string>): Snapshot {
    held = snap;
    snap.roster.then(
      (r) => {
        const before = snap.unread;
        snap.unread = new Map();
        for (const { id } of r.unreadable) {
          const last = before.get(id);
          // Not asked for this time: its backoff stands.
          if (last && reread && !reread.has(id)) {
            snap.unread.set(id, last);
            continue;
          }
          const count = (last?.count ?? 0) + 1;
          const wait =
            count === 1
              ? 0
              : Math.min(
                  UNREADABLE_RETRY_CEILING_MS,
                  UNREADABLE_RETRY_FLOOR_MS * 2 ** Math.min(count - 2, 10),
                );
          snap.unread.set(id, { count, retryAt: now() + wait });
        }
        snap.settled = true;
        snap.splicing = undefined;
      },
      () => {
        if (held === snap) held = undefined;
      },
    );
    return snap;
  }

  /**
   * A write this client did not make, or a reason to doubt what it holds.
   *
   * A write that NAMES its parameters gets what a write through this client
   * gets: those are re-read and the rest of the reading stands. The runtime
   * provider passes one on for every console write, deposit and OAuth
   * write-back, and a fresh core makes several of those in its first seconds —
   * enumerating the store for each spent the quota its own token store then
   * needed (strad#736).
   *
   * Anything else drops the snapshot, so the next read reaches the store: no
   * argument (the write could have been anywhere — a failed one through this
   * client, `refresh_gateway`, the console's "Re-read the store", which reaches
   * it through `forgetConsoleStores` in `src/ui/store-client.ts`), and an empty
   * list (a `${NAME}` that is absent, where the reading itself is in doubt).
   *
   * What a parameter last rendered to goes with the write that may have moved
   * it: the named ones, or with no argument all of them.
   */
  function forget(write?: StoreWrite): void {
    if (write && write.written.length > 0) {
      for (const path of write.written) touched(parameterId(path));
      return;
    }
    held = undefined;
    dirty.clear();
    if (!write) for (const id of [...renders.keys()]) replaced(id);
  }

  /** The value `id` last rendered to may no longer be its value. See `renders`. */
  function replaced(id: string): void {
    // A new object, so a render in flight notices it is out of date; and a key
    // no version matches, so nothing recorded under it is ever reused.
    renders.set(id, { key: "", replaced: true });
  }

  /** A write landed on `id`. See `snapshot()`. */
  function touched(id: string): void {
    replaced(id);
    if (held) dirty.add(id);
  }

  /** How old the held snapshot is, in ms. `Infinity` when nothing is held. */
  function snapshotAgeMs(): number {
    return held ? now() - held.at : Infinity;
  }

  /** The roster's slice under `namespace`, as the console sees it. */
  function slice(entries: RosterEntry[], namespace: string): ParameterMeta[] {
    const out: ParameterMeta[] = [];
    for (const { envelope, versionId, createTime } of entries) {
      const { path, secret, note } = envelope;
      if (!path.startsWith(namespace)) continue;
      out.push({
        path,
        variable: variableOf(path),
        secret,
        note,
        hasValue: true,
        latestVersion: versionId,
        updatedAt: createTime,
      });
    }
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  /**
   * Whether an unreadable parameter may be one under `namespace`.
   *
   * Its path is inside the envelope nobody could read, but its ID is the fold
   * of that path, and a path under the namespace folds to an id that starts
   * with the namespace's own fold (`idMayBeUnder`). So an id that does not
   * is somebody else's — unless this process has read that parameter before
   * and its path says otherwise, which is a parameter written under an id that
   * is not its path's fold, and is answered as the path says.
   */
  function mayHold(namespace: string, id: string): boolean {
    if (idMayBeUnder(namespace, id)) return true;
    const known = envelopes.get(id)?.read.envelope.path;
    return known !== undefined && known.startsWith(namespace);
  }

  /**
   * The STRICT slice: any parameter the enumeration could not read that may
   * belong to this namespace fails it, with that parameter's own error — the
   * resolver must not start a child without a parameter it may need.
   *
   * A parameter that CANNOT belong to it does not: one throttled read of
   * somebody else's parameter is not a reason to fail the system-token store
   * and every instance's credentials with it (strad#662). That parameter
   * still fails its own namespace, which is where it pages.
   */
  async function listFrom(
    snap: Snapshot,
    namespace: string,
  ): Promise<ParameterMeta[]> {
    // A namespace none of the parameters being re-read can belong to reads the
    // same from the reading before, so it does not wait: a parameter that
    // hangs to its deadline holds up its own namespace, and any other with a
    // re-read outstanding, but nobody else.
    const { splicing } = snap;
    const roster =
      splicing && ![...splicing.ids].some((id) => mayHold(namespace, id))
        ? splicing.base
        : snap.roster;
    const { entries, unreadable } = await roster;
    const mine = unreadable.find((u) => mayHold(namespace, u.id));
    if (mine) throw mine.error;
    return slice(entries, namespace);
  }

  async function list(namespace: string): Promise<ParameterMeta[]> {
    return listFrom(snapshot(), namespace);
  }

  /**
   * The console's listing: the slice, plus the parameters that could not be
   * read and plausibly belong to it.
   *
   * "Plausibly" is `mayHold`, the same rule the strict read applies. That can
   * over-report a sibling namespace that folds alike; it cannot under-report
   * one under this namespace, which is the direction that matters for a page
   * claiming to be the whole list.
   */
  async function listDetailed(namespace: string): Promise<ParameterListing> {
    const snap = snapshot();
    const { entries, unreadable } = await snap.roster;
    return {
      parameters: slice(entries, namespace),
      unreadable: unreadable
        .filter((u) => mayHold(namespace, u.id))
        .map((u) => ({ id: u.id, error: u.error }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      readAt: snap.at,
    };
  }

  async function create(input: CreateParameterInput): Promise<ParameterMeta> {
    const id = parameterId(input.path);

    // A secret parameter's value goes to Secret Manager FIRST, so the Parameter
    // Manager envelope can point at a version that already exists.
    let envelopeValue = input.value;
    if (input.secret) {
      await sm("POST", `${smParent}/secrets?secretId=${id}`, {
        replication: { automatic: {} },
        labels: { [MANAGED_BY_LABEL]: MANAGED_BY_STRAD },
      });
      try {
        await sm("POST", `${smParent}/secrets/${id}:addVersion`, {
          payload: {
            // base64url of the value, THEN base64 for the wire. The inner
            // encoding is what `:render` will substitute into a JSON payload, so
            // it is the one that has to be inert — see `encodeSecretValue`. A PEM
            // key, a service-account blob or a JSON array of token records is
            // rejected outright without it.
            data: Buffer.from(encodeSecretValue(input.value), "utf8").toString(
              "base64",
            ),
          },
        });
      } catch (err) {
        // Roll the empty secret back so a retry is not met with "already exists".
        await sm("DELETE", `${smParent}/secrets/${id}`).catch(() => {});
        throw err;
      }
      envelopeValue = secretRef(cfg.projectId, id);
    }

    // Both Parameter Manager writes — the parameter and its first version — are
    // inside the rollback, along with the Secret Manager secret written above.
    // A failure at ANY of them must leave nothing behind, or a retry meets a 409
    // ("already exists") on whichever resource did get created. In particular the
    // parameter-create itself can fail (transient 5xx, a leftover) AFTER the
    // secret exists, which would otherwise orphan the secret.
    try {
      await pm("POST", `${pmParent}/parameters?parameter_id=${id}`, {
        format: "JSON",
        labels: {
          [MANAGED_BY_LABEL]: MANAGED_BY_STRAD,
          secret: String(input.secret),
        },
      });
    } catch (err) {
      // A 409 here is the ONE failure that must not roll back the parameter: it
      // means a parameter with this id already exists, and it is not this call's
      // to delete. `parameterId` collapses a path into a flat id, so two distinct
      // paths CAN share one — `gcs/static/FOO` and `GCS/Static/FOO` do — and the
      // rollback would then destroy the parameter that was already there, and
      // every version of it, in response to a typo.
      if (!(err instanceof ParameterStoreError && err.status === 409)) {
        await pm("DELETE", `${pmParent}/parameters/${id}`).catch(() => {});
      }
      if (input.secret)
        await sm("DELETE", `${smParent}/secrets/${id}`).catch(() => {});
      throw err;
    }

    try {
      // BEFORE the version, so there is never a moment where a complete-looking
      // secret parameter exists whose reference cannot render. The grant needs
      // the parameter to exist (its principal is minted with it) and does not
      // need the version, so this is the earliest point it can be made.
      if (input.secret)
        await grantRenderAccess(id, input.consoleReadable === true);
      await addVersion(id, {
        path: input.path,
        secret: input.secret,
        note: input.note,
        value: envelopeValue,
        ...(input.secret ? { encoding: SECRET_VALUE_ENCODING } : {}),
      });
    } catch (err) {
      // The parameter above is ours — this call created it — so rolling it back
      // is right. Each DELETE is 404-tolerant. Deleting the secret drops the
      // binding with it; an IAM policy does not outlive its resource.
      await pm("DELETE", `${pmParent}/parameters/${id}`).catch(() => {});
      if (input.secret)
        await sm("DELETE", `${smParent}/secrets/${id}`).catch(() => {});
      throw err;
    }

    return {
      path: input.path,
      variable: variableOf(input.path),
      secret: input.secret,
      note: input.note,
      hasValue: true,
      latestVersion: "v1",
    };
  }

  /**
   * Destroy every Secret Manager version a rotate just superseded. Best effort:
   * it never throws, and the write it follows has already succeeded.
   *
   * Every `__REF__` points at `versions/latest`, so nothing reads a superseded
   * version — but Secret Manager bills every version that is not `DESTROYED`,
   * and a self-refreshing connector rotates its refresh token on every
   * exchange. Without this, each refresh is one more billed version forever,
   * and the rotated-away credential stays readable through
   * `versions/{n}:access`.
   *
   * WHICH versions is `supersededSecretVersions` (write-rules.ts, vendored into
   * `servers/secrets`): strictly below the one this rotate added, never it and
   * never above it, so two racing rotates cannot destroy each other's live
   * version.
   *
   * WHY IT CANNOT FAIL THE WRITE: the new value is already live. Throwing here
   * would report a rotate as failed whose value every reader is already being
   * served — and a write-back caller would then report a credential as dead
   * that is not. So a failure is a stderr line and a
   * `strad.secret_versions_pruned` event with `failed` and `status`, and the
   * rotate returns as it would have. A 403 stops the loop on the first version:
   * it means the credential lacks `secretmanager.versions.destroy`
   * (`docs/operate/secrets-iam.md`), and every later call would 403 the same
   * way.
   */
  async function pruneSupersededSecretVersions(
    id: string,
    added: string,
  ): Promise<void> {
    let destroyed = 0;
    let failed = 0;
    let status: number | undefined;
    let unlisted = false;
    try {
      const listed: ListedSecretVersion[] = [];
      let pageToken: string | undefined;
      do {
        const qs = new URLSearchParams({ pageSize: "100" });
        if (pageToken) qs.set("pageToken", pageToken);
        const page = (await sm(
          "GET",
          `${smParent}/secrets/${id}/versions?${qs}`,
        )) as { versions?: ListedSecretVersion[]; nextPageToken?: string };
        listed.push(...(page.versions ?? []));
        pageToken = page.nextPageToken;
      } while (pageToken);

      const superseded = supersededSecretVersions(listed, added);
      for (const n of superseded) {
        try {
          await sm(
            "POST",
            `${smParent}/secrets/${id}/versions/${n}:destroy`,
            {},
          );
          destroyed++;
        } catch (err) {
          // A racing rotate destroyed it first: Google answers a second destroy
          // 400 FAILED_PRECONDITION, and a version it cannot find 404. Either
          // way the version is gone, which is what this was for.
          if (
            err instanceof ParameterStoreError &&
            (err.status === 400 || err.status === 404)
          )
            continue;
          failed++;
          status ??=
            err instanceof ParameterStoreError ? err.status : undefined;
          console.warn(
            `[strad] could not destroy superseded version ${n} of secret ${id}: ${errorSummary(err)}`,
          );
          if (err instanceof ParameterStoreError && err.status === 403) {
            // The rest are counted as failed: none of them was destroyed.
            failed = superseded.length - destroyed;
            break;
          }
        }
      }
    } catch (err) {
      // `failed` counts versions not destroyed, and none was listed; the
      // status alone says the listing was refused.
      unlisted = true;
      status = err instanceof ParameterStoreError ? err.status : undefined;
      console.warn(
        `[strad] could not list the versions of secret ${id} to prune them: ${errorSummary(err)}`,
      );
    }
    if (destroyed > 0 || failed > 0 || unlisted) {
      event({
        evt: "strad.secret_versions_pruned",
        destroyed,
        failed,
        ...(status !== undefined ? { status } : {}),
      });
    }
  }

  async function rotate(
    path: string,
    value: string,
    opts: { keepSuperseded?: boolean } = {},
  ): Promise<{ valueVersion?: string }> {
    const id = parameterId(path);
    const cur = await currentEnvelope(id);
    if (!cur) throw new ParameterStoreError(`no such parameter: ${path}`, 404);
    assertSamePath(cur.envelope, path);

    if (cur.envelope.secret) {
      // A parameter written before strad encoded secret values carries no
      // `encoding`, and its readers would take the base64url about to be written
      // for the value itself. Declare the encoding BEFORE writing the bytes.
      //
      // The ordering is the whole point, and it is not the intuitive one. Neither
      // write can be rolled into the other, so one of them lands first and there
      // is a window. Bytes-first means the window reads an encoded value as a
      // literal: the child process gets base64 text as its credential, silently.
      // Envelope-first means the window reads the OLD literal value as base64url,
      // which `decodeStoredValue` refuses — so reads fail, loudly, and the
      // provider serves its last known good snapshot until the second write
      // lands. A rotate that half-fails should be visible, not plausible.
      //
      // "Loudly" is a strong claim and it deserves its limit stated: the guard
      // catches a stale literal only when that literal is not ITSELF canonical
      // base64url decoding to valid UTF-8. All five names seeded in prod fail
      // that test (verified), and a short value is likelier to pass it, so the
      // window is closed below rather than merely made improbable.
      const upgraded = cur.envelope.encoding !== SECRET_VALUE_ENCODING;
      if (upgraded) {
        await addVersion(id, {
          ...cur.envelope,
          encoding: SECRET_VALUE_ENCODING,
        });
      }
      let name: string;
      try {
        // The Secret Manager version is the value; the Parameter Manager `__REF__`
        // already points at `versions/latest`, so it needs no new version.
        const added = (await sm(
          "POST",
          `${smParent}/secrets/${id}:addVersion`,
          {
            payload: {
              data: Buffer.from(encodeSecretValue(value), "utf8").toString(
                "base64",
              ),
            },
          },
        )) as { name?: unknown } | undefined;
        name = typeof added?.name === "string" ? added.name : "";
      } catch (err) {
        // Put the envelope back. Without this the window above is not a window
        // at all — a 403 or a socket reset here strands the parameter declaring
        // an encoding its bytes do not have, permanently, and `resolve()` fails
        // for the WHOLE namespace until someone rotates it again. Same rollback
        // discipline `create()` applies, for the same reason.
        if (upgraded) await addVersion(id, cur.envelope).catch(() => {});
        throw err;
      }
      // Outside the try above, on purpose: the value is live from here, so
      // nothing the prune does may roll the envelope back or fail the rotate.
      if (!opts.keepSuperseded)
        await pruneSupersededSecretVersions(id, name).catch(() => {});
      const valueVersion = name.slice(name.lastIndexOf("/") + 1);
      return valueVersion ? { valueVersion } : {};
    } else {
      await addVersion(id, { ...cur.envelope, value });
      return {};
    }
  }

  async function setNote(path: string, note: string): Promise<void> {
    const id = parameterId(path);
    const cur = await currentEnvelope(id);
    if (!cur) throw new ParameterStoreError(`no such parameter: ${path}`, 404);
    assertSamePath(cur.envelope, path);
    // The note lives in the envelope, so a note change is a new version that
    // carries the SAME value pointer (or literal). A secret's value is untouched.
    await addVersion(id, { ...cur.envelope, note: note || undefined });
  }

  /**
   * Whether `path` is a secret parameter, read from its CURRENT envelope rather
   * than any held reading. `undefined` when the parameter does not exist.
   *
   * The console's reveal gate decides which posture applies from this, and a
   * held reading can be minutes old: a parameter deleted and re-created as a
   * secret outside this client would still read as non-secret there. One
   * version listing; the envelope itself usually comes from `envelopes`.
   */
  async function isSecret(path: string): Promise<boolean | undefined> {
    const cur = await currentEnvelope(parameterId(path)).catch((err) => {
      if (err instanceof ParameterStoreError && err.status === 404) return null;
      throw err;
    });
    if (!cur) return undefined;
    assertSamePath(cur.envelope, path);
    return cur.envelope.secret;
  }

  async function reveal(path: string): Promise<string> {
    const id = parameterId(path);
    const cur = await currentEnvelope(id);
    if (!cur) throw new ParameterStoreError(`no such parameter: ${path}`, 404);
    assertSamePath(cur.envelope, path);
    if (!cur.envelope.secret) return cur.envelope.value;
    // Secret: read the value from Secret Manager directly (the admin credential
    // can). Two callers, both on core and neither on /mcp: the console's reveal
    // button (a human, behind the SSO gate) and the parameter write-back route's
    // boot read (src/http/params.ts), which is bounded to the names a server's
    // own `paramsWritable:` allowlist already puts in that server's container.
    const res = (await sm(
      "GET",
      `${smParent}/secrets/${id}/versions/latest:access`,
    )) as { payload?: { data?: string } };
    const data = res.payload?.data;
    if (data == null) {
      throw new ParameterStoreError(
        `secret "${path}" has no version to reveal`,
        404,
      );
    }
    // `:access` is the DIRECT read — it hands back exactly the bytes that were
    // written, with no `:render` in the path to undo the encoding. So the
    // envelope's declared encoding has to be applied here too, or the console
    // shows a human base64 and calls it their credential.
    return decodeStoredValue(
      Buffer.from(data, "base64").toString("utf8"),
      cur.envelope.encoding,
      path,
    );
  }

  /**
   * One parameter's CURRENT value, read the way the gateway reads it: `:render`.
   *
   * `reveal` above is the console's read, and on prod the console holds no read
   * at all — secrets-iam.md §1 withholds `secretmanager.versions.access`, and
   * the `oauth/` kind is never granted back. This is the resolver's read, which
   * is the one a running gateway's `${NAME}` came through, so a caller comparing
   * against that value compares like with like. Live: the snapshot is never
   * consulted, because the question is what the store holds NOW.
   */
  async function renderPath(path: string): Promise<string> {
    const id = parameterId(path);
    // The raw envelope first, so a path whose id folds onto ANOTHER parameter
    // is the same 404 `reveal` gives, before anything is dereferenced.
    const cur = await currentEnvelope(id);
    if (!cur) throw new ParameterStoreError(`no such parameter: ${path}`, 404);
    assertSamePath(cur.envelope, path);
    const resource = `${pmParent}/parameters/${id}/versions/${cur.versionId}`;
    const rendered = (await pm("GET", `${resource}:render`)) as {
      renderedPayload?: string;
      payload?: { data?: string };
    };
    const data = rendered.renderedPayload ?? rendered.payload?.data;
    // Not a 404: the parameter exists, and a caller walking layers must not
    // read "rendered nothing" as "is not here".
    if (data == null) throw new UnreadablePayloadError(resource);
    try {
      // Dropped, not chained, for `renderOne`'s reason: the rendered payload is
      // the secret, and `JSON.parse` quotes a window of it.
      return decodeEnvelopeValue(
        decodeEnvelope(Buffer.from(data, "base64").toString("utf8")),
      );
    } catch {
      throw new UnreadablePayloadError(resource);
    }
  }

  async function destroy(path: string): Promise<void> {
    const id = parameterId(path);
    // Verify the id names THIS path before deleting anything. A delete is the
    // one action with no undo, so the collision guard has to run first — and it
    // is required, not best-effort: swallowing the read and deleting anyway is
    // what turns a spelling collision into data loss.
    const existing = await currentEnvelope(id);
    if (!existing)
      throw new ParameterStoreError(`no such parameter: ${path}`, 404);
    assertSamePath(existing.envelope, path);

    // Whether this is a secret parameter is read from the PARAMETER'S label OR
    // the envelope just read. The label survives even if the latest version is
    // unreadable, so a transient read glitch cannot make us skip the Secret
    // Manager delete and orphan the secret. The envelope is there for a
    // parameter Zimmer wrote: Zimmer stamps no `secret` label, and a delete that
    // trusted the label alone would leave its secret behind — and the next
    // create at that path would meet a 409 from Secret Manager for a parameter
    // nobody can see. If even the label is unreadable, we still attempt the
    // secret delete (it is 404-tolerant) rather than leave one behind.
    const isSecret =
      existing.envelope.secret === true ||
      (await pm("GET", `${pmParent}/parameters/${id}`)
        .then(
          (p) =>
            (p as { labels?: Record<string, string> }).labels?.secret ===
            "true",
        )
        .catch(() => true));

    // Delete the Parameter Manager parameter's versions, then the parameter,
    // then (for a secret parameter) its Secret Manager secret.
    await deleteAllVersions(id);
    await pm("DELETE", `${pmParent}/parameters/${id}`).catch((err) => {
      if (err instanceof ParameterStoreError && err.status === 404) return;
      throw err;
    });
    if (isSecret) {
      await sm("DELETE", `${smParent}/secrets/${id}`).catch((err) => {
        if (err instanceof ParameterStoreError && err.status === 404) return;
        throw err;
      });
    }
  }

  async function deleteAllVersions(id: string): Promise<void> {
    let pageToken: string | undefined;
    do {
      const qs = new URLSearchParams({ pageSize: "100" });
      if (pageToken) qs.set("pageToken", pageToken);
      const page = (await pm(
        "GET",
        `${pmParent}/parameters/${id}/versions?${qs}`,
      ).catch((err) => {
        if (err instanceof ParameterStoreError && err.status === 404) {
          return { parameterVersions: [] };
        }
        throw err;
      })) as { parameterVersions?: RawVersion[]; nextPageToken?: string };
      for (const v of page.parameterVersions ?? []) {
        const vid = versionIdOf(v.name);
        if (vid) {
          await pm(
            "DELETE",
            `${pmParent}/parameters/${id}/versions/${vid}`,
          ).catch(() => {});
        }
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
  }

  /**
   * Render every parameter in a namespace, keeping the failures apart from the
   * values.
   *
   * `resolve()` is fail-fast on purpose — a child process must not be started
   * with half its environment — but it still needs the full failure set for a
   * useful diagnostic. One bad parameter fails the namespace; the error names
   * every hard failure so the caller does not have to bisect the store.
   *
   * The console needs the other half of that fact. A parameter that exists and
   * cannot be dereferenced is neither seeded-and-healthy nor absent, and naming
   * it is the difference between "rotate this one value" and "the secret backend
   * is down". So the loop is written once, here, and the two callers differ only
   * in what they do with `unrenderable`.
   *
   * The reason attached to a failure is `errorSummary`-shaped — method and
   * resource, never a body. A `:render` failure's payload IS the dereferenced
   * secret, and a raw message is how it would reach a page.
   *
   * Memoised on the snapshot, per namespace. The second reader of a namespace
   * inside the TTL — the provider's next `${NAME}`, the console's diagnosis,
   * the registry's next tool call — gets the render already made.
   *
   * A FAILED render is never kept for the TTL, whatever its status. `400` was
   * once, as the store's settled answer, and one stray `400` disabled a slug
   * until the process restarted (strad#618). One rule covers every failure, in
   * `renderTracked`: retry, then the last good value, then a loud error. Only
   * the parameters that failed are asked again; the rest of the namespace keeps
   * what it rendered.
   */
  async function renderAll(namespace: string): Promise<ResolvedNamespace> {
    const snap = snapshot();
    const memo = snap.rendered.get(namespace);
    if (memo && now() < memo.retryAt) return memo.pending;
    const good = new Map(memo?.good);
    const next: RenderMemo = {
      good,
      retryAt: Infinity,
      pending: renderFrom(snap, namespace, good).then(
        ({ resolved, retryAt }) => {
          next.retryAt = retryAt;
          return resolved;
        },
        (err: unknown) => {
          if (snap.rendered.get(namespace) === next)
            snap.rendered.delete(namespace);
          throw err;
        },
      ),
    };
    snap.rendered.set(namespace, next);
    return next.pending;
  }

  /** Renders what `good` does not already hold, and adds to it what rendered. */
  async function renderFrom(
    snap: Snapshot,
    namespace: string,
    good: Map<string, RenderedValue>,
  ): Promise<{ resolved: ResolvedNamespace; retryAt: number }> {
    const metas = await listFrom(snap, namespace);
    const values: Record<string, string> = {};
    const unrenderable: ResolvedNamespace["unrenderable"] = [];

    // Bounded fan-out, the same shape `list()` uses and for the same reason: a
    // namespace of 500 parameters must not open 500 connections. Sequential was
    // tolerable while the loop stopped at the first failure; it is not now that
    // every parameter is rendered on its own, because a namespace-wide 403 would
    // otherwise cost N round trips end to end on the deploy path.
    const outcomes = await pooled(metas, FANOUT, async (meta) => {
      const known = good.get(meta.path);
      if (known) return { outcome: known, retryAt: Infinity };
      const tracked = await renderTracked(meta);
      if ("value" in tracked.outcome && tracked.retryAt === Infinity)
        good.set(meta.path, tracked.outcome);
      return tracked;
    });
    let retryAt = Infinity;
    let readAt = snap.at;
    for (const { outcome, retryAt: at } of outcomes) {
      retryAt = Math.min(retryAt, at);
      if ("value" in outcome) {
        values[outcome.variable] = outcome.value;
        readAt = Math.min(readAt, outcome.readAt ?? readAt);
      } else unrenderable.push(outcome.failure);
    }
    return { resolved: { values, unrenderable, readAt }, retryAt };
  }

  interface RenderedValue {
    variable: string;
    value: string;
    /** When it rendered, on a value served from memory after a failure. */
    readAt?: number;
  }
  interface RenderFailure {
    failure: ResolvedNamespace["unrenderable"][number];
    /** The HTTP status and Google's code behind it, when there was an answer. */
    status?: number;
    storeStatus?: string;
  }
  type RenderOutcome = RenderedValue | RenderFailure;

  /**
   * One parameter's render, under the rule every failure gets: RETRY, then the
   * LAST GOOD VALUE, then a LOUD ERROR.
   *
   * The retry is the store call's own (`retrying`). When that is spent, a
   * parameter whose version has not moved since it last rendered is answered
   * with that value for up to `STALE_RENDER_WINDOW_MS`; one with nothing to
   * fall back on is the failure itself, which `resolve()` throws. `renders`
   * says what ends a last good value.
   *
   * `retryAt` is when the parameter is asked for again. A failure is held with
   * backoff, so a parameter that will never render costs a bounded number of
   * billed reads — except a transient one with no value to serve, which the
   * next read tries again at once, because somebody is waiting on it.
   *
   * `final` on a failure is what the layer above needs to know: a namespace's
   * whole map may be held there too (`NamespaceView`), and it must not outlast
   * the rule. So it is set at once when the value is known to have been
   * replaced, and once the window is spent otherwise. A TRANSIENT failure is
   * the exception to the second: a store that is down is ridden out on what is
   * held for as long as it is down, which is that layer's job.
   *
   * Without a snapshot TTL there is no memory to keep any of this in, and the
   * render is the store's answer as it stands.
   */
  async function renderTracked(
    meta: ParameterMeta,
  ): Promise<{ outcome: RenderOutcome; retryAt: number }> {
    if (snapshotTtlMs <= 0)
      return {
        outcome: await renderOne(meta.path, meta.latestVersion),
        retryAt: Infinity,
      };

    const id = parameterId(meta.path);
    const key = `${meta.path}@${meta.latestVersion ?? ""}@${meta.updatedAt ?? ""}`;
    let state = renders.get(id);
    if (!state || state.key !== key) {
      state = { key, ...(state ? { replaced: true } : {}) };
      renders.set(id, state);
    }
    if (state.failing && now() < state.failing.retryAt)
      return {
        outcome: state.good ?? state.failing.outcome,
        retryAt: state.failing.retryAt,
      };

    const startedAt = now();
    const outcome = await renderOne(meta.path, meta.latestVersion);
    // A write was announced while this was in flight, so what it captured may
    // predate it: hand it to this caller, and remember nothing.
    if (renders.get(id) !== state) return { outcome, retryAt: now() };

    if ("value" in outcome) {
      state.failing = undefined;
      state.replaced = undefined;
      // With no `createTime` the version alone cannot tell a re-created
      // parameter from the one that rendered, so nothing is kept to fall back on.
      state.good = meta.updatedAt
        ? { ...outcome, readAt: startedAt }
        : undefined;
      return { outcome, retryAt: Infinity };
    }

    // Another reader's render started later and succeeded: this is the older
    // answer, arriving last.
    if (state.good?.readAt !== undefined && state.good.readAt > startedAt)
      return { outcome: state.good, retryAt: Infinity };

    const at = now();
    // A run of failures nobody asked about for longer than the window is not
    // evidence about now: this failure starts a new one. ONCE, with no render in
    // between — a parameter read less often than the window would otherwise
    // start over on every read, and never be loud.
    const last = state.failing;
    const restarted =
      last !== undefined &&
      !last.restarted &&
      at - last.retryAt >= STALE_RENDER_WINDOW_MS;
    const prev = restarted ? undefined : last;
    const since = prev?.since ?? at;
    const count = (prev?.count ?? 0) + 1;
    const windowEnd = since + STALE_RENDER_WINDOW_MS;
    const spent = at >= windowEnd;
    if (
      outcome.status === 401 ||
      outcome.status === 403 ||
      outcome.status === 404 ||
      spent
    )
      state.good = undefined;

    const serving = state.good !== undefined;
    const { failure } = outcome;
    failure.final =
      !serving && (state.replaced === true || (spent && !failure.transient));
    const backoff = Math.min(
      RENDER_RETRY_CEILING_MS,
      RENDER_RETRY_FLOOR_MS * 2 ** Math.min(count - 1, 10),
    );
    // Asked again AT the window's end, so it ends when it says it does.
    let retryAt = spent ? at + backoff : Math.min(at + backoff, windowEnd);
    if (!serving && failure.transient) retryAt = at;
    state.failing = {
      since,
      count,
      retryAt,
      outcome,
      restarted: restarted || prev?.restarted === true,
    };
    // Once per run of failures, and once more when it becomes final. Info: what pages is the error this becomes when there is
    // nothing to serve (`mcp.list_tools_failed`).
    if (!prev || (failure.final && !prev.outcome.failure.final))
      event({
        evt: "strad.param_render_refused",
        variable: failure.variable,
        ...(outcome.status !== undefined ? { status: outcome.status } : {}),
        ...(outcome.storeStatus ? { store_status: outcome.storeStatus } : {}),
        serving: serving ? "last_good" : "nothing",
      });
    return { outcome: state.good ?? outcome, retryAt };
  }

  /**
   * One parameter: its value, or the shape of why it has none.
   *
   * `hard` is what `resolve()` throws on. A `:render` that errors and an envelope
   * that will not decode are hard; an empty payload is soft, so `resolve()` keeps
   * returning the rest.
   *
   * The versionless case is soft too and is now unreachable from `renderAll`,
   * which only ever passes paths `list()` returned — and `list()` drops a
   * parameter with no readable version before it becomes a meta. The branch
   * stays because `knownVid` is optional, not because anything reaches it.
   */
  async function renderOne(
    path: string,
    knownVid?: string,
  ): Promise<RenderOutcome> {
    const id = parameterId(path);
    const variable = variableOf(path);

    // `list()` already read the latest version to recover the envelope, so
    // re-deriving it here is a versions LIST per parameter that answers a
    // question the caller holds the answer to. On a deploy that is one wasted
    // request for every parameter in every namespace resolved.
    const vid = knownVid ?? (await currentVersionId(id));
    if (!vid) {
      return {
        failure: {
          variable,
          hard: false,
          reason:
            "the parameter exists but has no version, so there is nothing to render",
        },
      };
    }

    // `:render` returns the payload with every `__REF__` dereferenced against
    // Secret Manager. For a non-secret parameter it is the raw payload; for a
    // secret one it carries the actual value. Either way we parse the envelope
    // and take `.value`.
    let data: string | undefined;
    try {
      const rendered = (await pm(
        "GET",
        `${pmParent}/parameters/${id}/versions/${vid}:render`,
      )) as { renderedPayload?: string; payload?: { data?: string } };
      data = rendered.renderedPayload ?? rendered.payload?.data;
    } catch (err) {
      return {
        failure: {
          variable,
          hard: true,
          reason: renderFailureReason(err),
          transient: isTransient(err),
        },
        status: statusOf(err),
        storeStatus: apiStatusOf(err),
      };
    }
    if (data == null) {
      return {
        failure: {
          variable,
          hard: false,
          reason: "the render returned no payload",
        },
      };
    }

    try {
      // The one place on the RESOLVE path where a rendered payload becomes the
      // string a child process runs with. Every consumer funnels through here:
      // `resolveServerParams` (baked component env), the registry's param cache
      // (a builtin's options) and `StoreSecretProvider` (`${REF}` resolution).
      //
      // `decodeEnvelopeValue` undoes the storage encoding a secret value is
      // written with, so `:render` cannot splice raw bytes into the JSON text it
      // returns. Reading `.value` raw would hand a base64url-shaped string to a
      // server, which would boot with a credential no upstream accepts and fail
      // nowhere until the first real call.
      return {
        variable,
        value: decodeEnvelopeValue(
          decodeEnvelope(Buffer.from(data, "base64").toString("utf8")),
        ),
      };
    } catch {
      // The reason is a CLASS, and the thrown error is DROPPED rather than
      // chained. `JSON.parse` embeds a window of its input in the `SyntaxError`
      // it throws, and the input here is a rendered payload — it holds the
      // secret. That message must not travel, not even as a `cause`.
      return {
        failure: {
          variable,
          hard: true,
          reason: "the rendered payload did not decode into a usable value",
        },
      };
    }
  }

  async function resolve(namespace: string): Promise<Record<string, string>> {
    const { values, unrenderable } = await renderAll(namespace);
    // FAIL FAST on exactly what used to throw, and no more. A `:render` that
    // errored or an envelope that would not decode propagated out of the old loop
    // on the first occurrence; a versionless parameter or empty payload was
    // skipped and the call succeeded. Widening the set here would break deploys
    // that work today, which is why `hard` exists.
    const hard = unrenderable.filter((u) => u.hard);
    if (hard.length > 0) {
      const details = hard.map((u) => `${u.variable}: ${u.reason}`).join("; ");
      throw new UnrenderableParameterError(
        `${hard.length} parameter(s) under ${namespace} could not be rendered ` +
          `(${details})`,
        hard.every((u) => u.transient === true),
        hard.some((u) => u.final === true),
      );
    }
    // A copy: the map is memoised on the snapshot and handed to several
    // callers, and one of them spreading its own keys over it must not be
    // visible to the next.
    return { ...values };
  }

  async function resolveDetailed(
    namespace: string,
  ): Promise<ResolvedNamespace> {
    return renderAll(namespace);
  }

  /**
   * A write, and what it does to the snapshot.
   *
   * A write that SUCCEEDED changed one known parameter, so it marks that one
   * for re-reading (`touched`). A write that THREW may still have landed —
   * `create()` rolls back with best-effort DELETEs that are allowed to fail —
   * so the only safe assumption after it is that the whole snapshot is stale.
   */
  function writing<A extends unknown[], T>(
    fn: (...args: A) => Promise<T>,
    pathOf: (...args: A) => string,
  ): (...args: A) => Promise<T> {
    return async (...args: A) => {
      let out: T;
      try {
        out = await fn(...args);
      } catch (err) {
        forget();
        throw err;
      }
      touched(parameterId(pathOf(...args)));
      return out;
    };
  }

  /**
   * Bind the console's own credential `secretAccessor` on ONE parameter's
   * secret, then find out whether that actually made the value readable.
   *
   * The repair half of `create({ consoleReadable: true })`, for every parameter
   * seeded before that existed. Same member, same single secret, never the
   * project — see `CONSOLE_MEMBER`.
   *
   * THE READ-BACK IS THE POINT, not a belt-and-braces check. §1 of
   * docs/operate/secrets-iam.md recommends closing the console's self-grant
   * escalation with an IAM DENY policy, which is evaluated before any allow and
   * cannot be granted around; on such a deployment this `setIamPolicy` returns
   * 200 and the value stays unreadable. Reporting the write as success there
   * would move the failure to after the consent screen, which is strictly worse
   * than the manual grant it replaces. So the value is read and dropped, and
   * `readable` says what actually happened.
   *
   * A NON-SECRET parameter has no Secret Manager secret to bind anything on, and
   * the console can already read it. Nothing is written and `readable` is still
   * measured — the honest answer for a store that may be refusing for some other
   * reason entirely.
   *
   * The read's rejection is carried out unclassified and the VALUE is not: an
   * error raised while reading a value can quote it, which is why the caller
   * (`clientReadFailure`, src/ui/connector.ts) reduces it to a closed word.
   */
  async function grantConsoleRead(path: string): Promise<ConsoleReadGrant> {
    const id = parameterId(path);
    // Establish that this id names THIS path before writing an IAM binding
    // against it. `parameterId` folds a path into a flat id and two paths can
    // collide (see `create`), so without this a grant could be written onto a
    // secret belonging to a different parameter entirely.
    const cur = await currentEnvelope(id);
    if (!cur) throw new ParameterStoreError(`no such parameter: ${path}`, 404);
    assertSamePath(cur.envelope, path);

    const changed = cur.envelope.secret
      ? await bindSecretAccessors(id, [CONSOLE_MEMBER])
      : false;

    try {
      await reveal(path);
      return { changed, readable: true };
    } catch (err) {
      return { changed, readable: false, error: err };
    }
  }

  return {
    backend: "gcp",
    projectId: cfg.projectId,
    list,
    listDetailed,
    isSecret,
    create: writing(create, (input) => input.path),
    rotate: writing(rotate, (path) => path),
    setNote: writing(setNote, (path) => path),
    reveal,
    renderPath,
    destroy: writing(destroy, (path) => path),
    // `writing`, even though it writes no parameter: it changes whether this
    // namespace RENDERS, and a resolver-configured client holds a failed render
    // with backoff (`renderTracked`). Dropping that is what stops a grant landing
    // and the next read still reporting the refusal it just fixed. The
    // verification read inside is live either way — `reveal` never consults the
    // snapshot.
    grantConsoleRead: writing(grantConsoleRead, (path) => path),
    resolve,
    resolveDetailed,
    forget,
    snapshotAgeMs,
  };
}

/**
 * Is this failure one the next reader might not meet?
 *
 * A throttle, a server error and a request that never answered are moments;
 * a `400` (the reference will not dereference) and a `403` (the credential may
 * not) are an answer about that parameter, usually a lasting one — so those are
 * held, briefly and with backoff, while a moment is asked again on the next
 * read (`renderTracked`). Deliberately WIDER than `isRetryableStatus`, and the
 * difference is the point: that partition decides what is worth trying AGAIN,
 * this one decides what is worth REMEMBERING. A `501` is not worth a retry —
 * the server will not start implementing it in 400ms — but it is equally not an
 * answer about that parameter, so holding it would answer a later read with an
 * outage that had already passed.
 */
function isTransient(err: unknown): boolean {
  const status = statusOf(err);
  return status === undefined || status === 429 || status >= 500;
}

/**
 * Google's canonical error codes (`google.rpc.Code`), the closed set
 * `error.status` is drawn from.
 */
const CANONICAL_CODES: ReadonlySet<string> = new Set([
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "UNAUTHENTICATED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
]);

/**
 * The one field of a refusal's body that may leave this function.
 *
 * The rest can quote the payload that was refused, which on a `:render` is the
 * dereferenced secret. So the code is matched against the closed set rather
 * than copied out, and a body that cannot be read or parsed is `undefined` —
 * the parse error is dropped, because its message quotes its input.
 */
async function canonicalCode(res: Response): Promise<string | undefined> {
  try {
    const body = JSON.parse(await res.text()) as {
      error?: { status?: unknown };
    } | null;
    const code = body?.error?.status;
    return typeof code === "string" && CANONICAL_CODES.has(code)
      ? code
      : undefined;
  } catch {
    return undefined;
  }
}

/** Google's canonical code behind a failure, when the refusal named one. */
function apiStatusOf(err: unknown): string | undefined {
  return err instanceof ParameterStoreError ? err.apiStatus : undefined;
}

/**
 * Why one `:render` failed, in a form safe to print.
 *
 * `errorSummary` is the base and it is the whole defence: a `ParameterStoreError`
 * is method + resource with the query and `:verb` stripped, so its message is
 * known value-free and passes through, and anything else is reduced to its class
 * name — a `SyntaxError` from a malformed response body embeds a window of that
 * body, and on THIS path the body is the dereferenced secret.
 *
 * What this function adds is per-surface SHAPING on top of that base, never a
 * second derivation of the string. The 400 is called out by name because an
 * operator can act on it: the causes strad knows are listed, as candidates and
 * not as the diagnosis, because Parameter Manager has also refused a parameter
 * that had nothing wrong with it (strad#618).
 */
function renderFailureReason(err: unknown): string {
  if (err instanceof ParameterStoreError) {
    return err.status === 400
      ? `Parameter Manager refused to dereference this parameter (${err.message}). ` +
          `Known causes: a raw stored value carrying a quote, a brace or a newline ` +
          `(a service-account key, a PEM), or a secret the parameter's own principal ` +
          `may not read. If neither applies, the refusal may be momentary.`
      : err.message;
  }
  return errorSummary(err);
}

/** Parse an admin service-account key; report malformed keys by shape, not content. */
export function parseAdminAccount(raw: string | undefined): {
  account: ServiceAccount | null;
  reason?: string;
} {
  return parseServiceAccount(raw);
}
