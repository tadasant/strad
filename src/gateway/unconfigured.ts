import { SecretNotFoundError } from "../secrets/provider/index.ts";
import type { ErrorKind, SelfClassifyingError } from "../telemetry/index.ts";
import type {
  PollEventsParams,
  ServerAdapter,
  WebhookSubscribeParams,
  WebhookUnsubscribeParams,
} from "./adapters/types.ts";

/** Which deferral a {@link ServerUnconfiguredError} is. See its `reason`. */
export type UnconfiguredReason =
  | "unseeded"
  | "unconnected"
  | "unmounted"
  | "placeholder"
  | "awaiting_redeploy";

/**
 * A slug that is waiting for a credential nobody has seeded yet.
 *
 * ## Why this is not just "the upstream is down"
 *
 * The deploy stopped failing on a `${NAME}` a human deliberately deferred (see
 * src/deploy/unseeded.ts), which means the gateway now boots with slugs it
 * cannot resolve a credential for. That is a supported state, and it is the ONE
 * state where nothing is broken, nothing is down, and nothing will fix itself:
 * it clears the moment a value lands in the store, and not before.
 *
 * Reporting it as an ordinary upstream failure would put it in the same bucket
 * as a bundle that will not start — so a fleet with one slug awaiting a token
 * would never read as healthy, `/healthz` would report it degraded, and the
 * deploy gate that asserts on `degraded` would red the deploy that this whole
 * feature exists to let through. The distinction is carried, once, from here to
 * `/healthz`, the console and the MCP error a client sees.
 *
 * ## It never carries a value, and it never sends one upstream
 *
 * The alternative to throwing is substituting the literal `${APIFY_TOKEN}` into
 * an `Authorization:` header and sending it to a third party, which is worse
 * than a failed request in every way. The message is built from the SLUG and the
 * NAMES — both of which strad's own config authored — and from nothing else.
 */
export class ServerUnconfiguredError
  extends Error
  implements SelfClassifyingError
{
  readonly slug: string;
  /**
   * The `${NAME}`s this slug declared and has no usable value for.
   *
   * Through `resolvingFor`, in practice ONE: resolution runs the names
   * concurrently through `Promise.all`, so the first rejection wins and the
   * others are never reported — a slug short of two credentials names the
   * second on the next probe. `deferredOnFailure` reports every name it found.
   * A plural field because a caller should not have to care which it was.
   */
  readonly names: string[];
  /**
   * Which deferral this is. Same state to every consumer — the only difference
   * is the sentence, which sends a human to the right place.
   *
   *   unseeded    — a `mayBeUnseeded` name nobody has seeded, missed by core's
   *                 own resolution.
   *   unconnected — an `oauth:` slug whose refresh token nobody has minted,
   *                 because nobody has clicked Connect.
   *   unmounted   — a `bundle:` slug whose waived per-slug `env:` variable the
   *                 bundle was deployed without, so it mounted nothing there.
   *                 Seeding it takes a REDEPLOY: the value is baked.
   *   placeholder — a waived name that holds filler, not a credential, which
   *                 its upstream refused.
   *   awaiting_redeploy — a `bundle:` `oauth:` slug that HAS been connected
   *                 (the store holds its refresh token) on a bundle deployed
   *                 before its connector was seeded, so the running container
   *                 holds no per-slug OAuth app pair — what the bundle host
   *                 mounts the slug by — and mounted nothing. Connector
   *                 variables are baked at render: the next deploy activates it.
   */
  readonly reason: UnconfiguredReason;

  constructor(
    slug: string,
    names: string[],
    reason: UnconfiguredReason = "unseeded",
  ) {
    const list = [...new Set(names)].sort();
    const are = `${list.join(", ")} ${list.length === 1 ? "is" : "are"}`;
    super(
      reason === "unconnected"
        ? `server "${slug}" is not connected yet: the store holds no ` +
            `${list.join(", ")} for its oauth: connector. Complete Connect for ` +
            `it in the console; until then it stays inactive, and there is ` +
            `nothing to restart.`
        : reason === "awaiting_redeploy"
          ? `server "${slug}" is connected; redeploy to activate it. The ` +
            `store holds its oauth: connector's refresh token, but the bundle ` +
            `holding this slug was deployed before the connector was seeded: ` +
            `it does not hold ${list.join(", ")}, which it mounts this slug ` +
            `by, so it mounted nothing here. Connector variables are baked ` +
            `onto the bundle at render, so the next deploy activates it. ` +
            `Nothing is broken.`
          : reason === "unmounted"
            ? `server "${slug}" is not configured yet: ${are} declared ` +
              `mayBeUnseeded, and the bundle holding this slug was deployed ` +
              `without it, so it mounted nothing here. Seed the value and ` +
              `redeploy — it is baked onto the bundle at render. Nothing is broken.`
            : reason === "placeholder"
              ? `server "${slug}" is not configured yet: ${are} declared ` +
                `mayBeUnseeded and ${list.length === 1 ? "holds" : "hold"} ` +
                `placeholder text rather than a credential, which its upstream ` +
                `refused. Seed the real value; nothing else is broken.`
              : `server "${slug}" is not configured yet: ${are} declared ` +
                `mayBeUnseeded and no value has been seeded. The server deploys and ` +
                `stays inactive until one is; nothing is broken and there is nothing ` +
                `to restart.`,
    );
    this.name = "ServerUnconfiguredError";
    this.slug = slug;
    this.names = list;
    this.reason = reason;
  }

  /**
   * Its own telemetry kind, declared rather than pattern-matched. Without it
   * this message ("...is not configured yet...") matches none of `errorKind()`'s
   * patterns and exports as `unknown` — into the same bucket an alert rule uses
   * to find real faults, which is exactly the mistake `LocalMachineOfflineError`
   * already made once.
   */
  readonly telemetryKind: ErrorKind = "server_unconfigured";
}

/**
 * Run a resolution, and translate the misses this slug declared.
 *
 * The waiver list is the whole discriminator: a `SecretNotFoundError` for a name
 * in it is the deferral a human wrote down, and one for any other name is a
 * fault that reaches the caller unchanged. That is the runtime half of the same
 * rule the deploy gate holds — a marked name degrades, an unmarked one does not
 * — so a config that would have failed the render still fails the request.
 *
 * Wrapped around the ENDPOINT THUNK rather than around the adapter, because the
 * thunk is what resolves: an adapter-level catch would also swallow a genuine
 * upstream 404 that happened to mention a secret name.
 */
export async function resolvingFor<T>(
  slug: string,
  waived: ReadonlySet<string>,
  resolve: () => Promise<T>,
): Promise<T> {
  try {
    return await resolve();
  } catch (err) {
    if (err instanceof SecretNotFoundError && waived.has(err.secretName)) {
      throw new ServerUnconfiguredError(slug, [err.secretName]);
    }
    throw err;
  }
}

/**
 * An `oauth:` slug that has never been connected says so, instead of failing as
 * its upstream.
 *
 * ## Why at the failure, and not before resolution like `resolvingFor`
 *
 * A connector's refresh token is never a `${NAME}` (see `OAuthConnector` in
 * src/config/schema.ts): the renderer injects it onto the slug's own container
 * only if the store holds it, so core resolves nothing that could miss, and the
 * upstream is what fails — an ordinary `upstream_error`, which pages. The log
 * record cannot tell "never connected" from "connected and broken", so the
 * distinction has to be made here, where the store can be asked.
 *
 * Asked ONLY once an operation has already failed. A connected slug that works
 * costs nothing, and a slug whose server is built to survive an absent token
 * (Google Sheets lists its tools unconnected) keeps doing so.
 *
 * ## It must never silence a real fault
 *
 * The translation fires on exactly one answer: the store was reached and holds
 * no refresh token in this slug's namespaces. A token that IS held — revoked,
 * expired, or fine behind a bundle that will not start — leaves the original
 * error untouched, and so does a store that cannot be read, because "I could not
 * check" is not evidence that nobody connected.
 *
 * `held` answers from the slug's own `oauth/` and `static/` namespaces and
 * nothing else, from metadata: the caller builds it on the same listing and
 * rule as the console's Connected badge, so a parameter that exists but will
 * not render counts as HELD and its fault stands.
 */
export function awaitingConsent(
  adapter: ServerAdapter,
  variable: string,
  held: () => Promise<boolean>,
  redeploy?: AwaitingRedeploy,
): ServerAdapter {
  // Asked on EVERY failure, transient ones included. A slice of the held
  // snapshot while it is fresh; one enumeration of the store when it is not.
  return translatingFailures(adapter, async (err) => {
    let present: boolean;
    try {
      present = await held();
    } catch {
      return err;
    }
    if (!present) {
      return new ServerUnconfiguredError(
        adapter.slug,
        [variable],
        "unconnected",
      );
    }
    if (!redeploy || !redeploy.when(err)) return err;
    let missing: string[];
    try {
      missing = await redeploy.absentOnBundle();
    } catch {
      return err;
    }
    if (missing.length === 0) return err;
    return new ServerUnconfiguredError(
      adapter.slug,
      missing,
      "awaiting_redeploy",
    );
  });
}

/**
 * The third answer `awaitingConsent` can give, for a `bundle:` slug only
 * (tadasant/strad#613): CONNECTED, NOT YET DEPLOYED.
 *
 * A bundle host mounts a per-slug `oauth:` instance when its environment
 * carries that slug's OAuth APP PAIR — the client id and secret, not the
 * refresh token, so an unconnected slug is still mounted and can be connected.
 * Every connector variable reaches the bundle baked at render, under the
 * slug's per-slug name (`connectorEnv` in src/deploy/appspec.ts). So a slug
 * whose connector was seeded and connected after the bundle's last deploy runs
 * on a bundle that holds no pair, mounted nothing at the slug's path, and
 * answers 404. That is the documented "seed, then redeploy" window, and it is
 * not a fault.
 *
 * Asked only AFTER the store has answered "held", and only on the failure
 * shape the window produces (`when`, a 404). `absentOnBundle` is the bundle's
 * own report over `/_strad/presence` for the pair, and names a variable ONLY
 * when the bundle answered and said `absent`. A bundle that holds the pair has
 * mounted the slug, so its 404 is a real fault; and a bundle that says
 * anything else, cannot be reached, predates the route or refuses core's token
 * keeps the original error too. Each of those still pages.
 */
export interface AwaitingRedeploy {
  when: (err: unknown) => boolean;
  absentOnBundle: () => Promise<string[]>;
}

/**
 * A deferral strad can only see once an operation has failed.
 *
 * Two of them, both from tadasant/strad#573, and both shaped like an ordinary
 * upstream fault — which pages:
 *
 *   - `unmounted`: a `bundle:` slug's waived per-slug `env:` variable was
 *     dropped by the render (`unseededRefs` in src/deploy/appspec.ts), the
 *     bundle host discovers that slug's mount BY that variable, so it mounted
 *     nothing, and core sees a 404. Core resolves none of a bundle's `env:`, so
 *     `resolvingFor` never had a miss to name.
 *   - `placeholder`: a waived name holds filler (`placeholder`, `change-me`),
 *     strad sends it, and the upstream answers 401.
 *
 * ## Why at the failure, and never before
 *
 * Deciding up front would judge slugs that work. A waiver is also how a mount
 * declares an OPTIONAL credential, and "filler" is a vocabulary for
 * credentials that a waived URL or option value can match by accident. Asked
 * only once an operation has failed, a slug that works costs nothing and is
 * never reclassified.
 *
 * ## It must never silence a real fault
 *
 * `when` is the narrow failure shape the deferral produces (a 404; a 401/403),
 * and `deferred` answers which of the slug's waived names are actually missing
 * — from the ground truth for each: the running bundle's own report of what it
 * holds, or the value core would send. An empty answer leaves the original
 * error untouched, and so does an answer that could not be had, because "I
 * could not check" is not evidence that nothing was seeded.
 */
export function deferredOnFailure(
  adapter: ServerAdapter,
  opts: {
    when: (err: unknown) => boolean;
    deferred: () => Promise<string[]>;
    reason: "unmounted" | "placeholder";
  },
): ServerAdapter {
  return translatingFailures(adapter, async (err) => {
    if (!opts.when(err)) return err;
    let names: string[];
    try {
      names = await opts.deferred();
    } catch {
      return err;
    }
    if (names.length === 0) return err;
    return new ServerUnconfiguredError(adapter.slug, names, opts.reason);
  });
}

/**
 * Rebuild `adapter` with every failing operation passed through `translate`.
 *
 * The one place an adapter is re-wrapped, so `awaitingConsent` and
 * `deferredOnFailure` cannot disagree about which methods survive the wrapper.
 */
function translatingFailures(
  adapter: ServerAdapter,
  translate: (err: unknown) => Promise<unknown>,
): ServerAdapter {
  const rethrow = async (err: unknown): Promise<never> => {
    if (err instanceof ServerUnconfiguredError) throw err;
    throw await translate(err);
  };
  const guarded = <A extends unknown[], R>(
    op: (...args: A) => Promise<R>,
  ): ((...args: A) => Promise<R>) => {
    return (...args) => op(...args).catch(rethrow);
  };

  const wrapped: ServerAdapter = {
    slug: adapter.slug,
    kind: adapter.kind,
    ...(adapter.host ? { host: adapter.host } : {}),
    listTools: guarded(() => adapter.listTools()),
    callTool: guarded((name, args, ctx) => adapter.callTool(name, args, ctx)),
    close: () => adapter.close(),
  };
  // Not translated: it is synchronous, reads memory and cannot fail. Dropping it
  // would label every call on an `oauth:` slug `(unlisted)`.
  if (adapter.knowsTool) wrapped.knowsTool = adapter.knowsTool.bind(adapter);
  if (adapter.listResources) {
    wrapped.listResources = guarded(() => adapter.listResources!());
  }
  if (adapter.readResource) {
    wrapped.readResource = guarded((uri: string) => adapter.readResource!(uri));
  }
  if (adapter.postRaw) wrapped.postRaw = adapter.postRaw.bind(adapter);
  if (adapter.getRaw) wrapped.getRaw = adapter.getRaw.bind(adapter);
  // MCP EVENTS. An optional method this wrapper does not copy is a capability
  // the slug silently loses: core decides "does this slug serve events" from
  // `supportsEvents` alone, so an `oauth:` slug whose mount advertised the
  // extension answered `initialize` without it and `events/list` with nothing,
  // and nothing anywhere failed. `test/unconfigured.forwarding.test.ts` holds
  // every optional `ServerAdapter` method to being carried across.
  //
  // `supportsEvents` is NOT translated. It answers from the cached handshake,
  // its caller already reads any failure as "no", and it runs on every
  // `initialize` that selects the slug, so a translation would put a store
  // listing behind each one for an answer nobody sees.
  if (adapter.supportsEvents) {
    wrapped.supportsEvents = adapter.supportsEvents.bind(adapter);
  }
  if (adapter.listEvents) {
    wrapped.listEvents = guarded(() => adapter.listEvents!());
  }
  if (adapter.pollEvents) {
    wrapped.pollEvents = guarded((params: PollEventsParams) =>
      adapter.pollEvents!(params),
    );
  }
  if (adapter.subscribeEvents) {
    wrapped.subscribeEvents = guarded((params: WebhookSubscribeParams) =>
      adapter.subscribeEvents!(params),
    );
  }
  if (adapter.unsubscribeEvents) {
    wrapped.unsubscribeEvents = guarded((params: WebhookUnsubscribeParams) =>
      adapter.unsubscribeEvents!(params),
    );
  }
  return wrapped;
}
