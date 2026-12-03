import { presenceOf } from "../secrets/presence.ts";
import {
  SecretNotFoundError,
  type SecretProvider,
} from "../secrets/provider/index.ts";
import type { ErrorKind, SelfClassifyingError } from "../telemetry/index.ts";
import type {
  PollEventsParams,
  ServerAdapter,
  WebhookSubscribeParams,
  WebhookUnsubscribeParams,
} from "./adapters/types.ts";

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
   * The `${NAME}`s this slug declared and the store does not hold.
   *
   * In practice ONE, and that is worth knowing rather than inferring: resolution
   * runs the names concurrently through `Promise.all`, so the first rejection
   * wins and the others are never reported. A plural field because a caller
   * should not have to care, and because reporting one at a time is a property
   * of how resolution happens rather than of what is missing — a slug short of
   * two credentials will name the second one on the next probe.
   */
  readonly names: string[];
  /**
   * Which deferral this is. `unseeded` is a `mayBeUnseeded` name nobody has
   * seeded; `unconnected` is an `oauth:` slug whose refresh token nobody has
   * minted, because nobody has clicked Connect. Same state to every consumer —
   * the only difference is the sentence, which sends a human to the right place.
   */
  readonly reason: "unseeded" | "unconnected";

  constructor(
    slug: string,
    names: string[],
    reason: "unseeded" | "unconnected" = "unseeded",
  ) {
    const list = [...new Set(names)].sort();
    super(
      reason === "unconnected"
        ? `server "${slug}" is not connected yet: the store holds no ` +
            `${list.join(", ")} for its oauth: connector. Complete Connect for ` +
            `it in the console; until then it stays inactive, and there is ` +
            `nothing to restart.`
        : `server "${slug}" is not configured yet: ` +
            `${list.join(", ")} ${list.length === 1 ? "is" : "are"} declared ` +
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
    if (present) return err;
    return new ServerUnconfiguredError(adapter.slug, [variable], "unconnected");
  });
}

/**
 * A `bundle:` slug whose waived `env:` credential was never seeded is
 * unconfigured, not broken.
 *
 * ## Why this is not `resolvingFor`
 *
 * A supplementary image's `env:` is resolved by the RENDER, not by core: a
 * waived name the store does not hold is dropped from the spec (see
 * `unseededRefs` in src/deploy/appspec.ts), and the bundle host, which keys a
 * mount on its credential, then mounts nothing at the slug's path. Core resolves
 * none of those names, so nothing on its side misses, and the only symptom is
 * the bundle answering 404 — an `upstream_error` that pages (tadasant/strad#573).
 *
 * ## Why at the failure, and only on a 404
 *
 * NOT before the probe. A waiver is also how a mount declares an OPTIONAL
 * credential (`nutrition-facts` answers locally without FatSecret's), and
 * deciding "unconfigured" up front would take a working slug's tools away.
 *
 * And only a 404 (`isMissingMount`), because a 404 is the one answer a bundle
 * gives for a path it holds no mount at. A bundle that is down, slow, or 500ing
 * is down whatever the store holds, and must keep paging. So must a 404 from a
 * slug whose waived names ARE held: that mount should exist and does not.
 *
 * ## It must never silence a real fault
 *
 * `missing` answers which of the slug's waived `env:` names the store does not
 * hold (or holds only as evident filler). Any name answered is a deferral; none
 * leaves the original error untouched, and so does a store that cannot be read,
 * because "I could not check" is not evidence that nobody seeded.
 */
export function awaitingSeed(
  adapter: ServerAdapter,
  missing: () => Promise<string[]>,
  isMissingMount: (err: unknown) => boolean,
): ServerAdapter {
  return translatingFailures(adapter, async (err) => {
    if (!isMissingMount(err)) return err;
    let names: string[];
    try {
      names = await missing();
    } catch {
      return err;
    }
    if (names.length === 0) return err;
    return new ServerUnconfiguredError(adapter.slug, names);
  });
}

/**
 * A provider that reads a WAIVED name holding evident filler as absent.
 *
 * A placeholder seeded so that a deploy would go green (`GRANOLA_TOKEN`'s case,
 * from before `mayBeUnseeded:` existed) is the same deferral as an unseeded
 * name, and sending it upstream as `Bearer placeholder` earns a 401 that pages
 * exactly like a revoked token. Reading it as `null` routes it through the
 * ordinary miss — `resolvingFor` names it, `awaitingSeed` counts it.
 *
 * Narrow on both axes, on purpose. Only names this slug WAIVED: a filler value
 * under a name nobody deferred is a mistake somebody should hear about. And only
 * filler in `presence.ts`'s vocabulary, which is restricted to shapes no
 * credential issuer emits — the one shared definition of "this is not a
 * credential" the console's presence badges already use. A real token that has
 * been revoked or has expired is not filler, is sent, and still pages.
 */
export function waivingFiller(
  provider: SecretProvider,
  waived: ReadonlySet<string>,
): SecretProvider {
  if (waived.size === 0) return provider;
  return {
    name: provider.name,
    get: async (name) => {
      const value = await provider.get(name);
      if (value === null || !waived.has(name)) return value;
      return presenceOf(value).presence === "present" ? value : null;
    },
    invalidate: (name) => provider.invalidate(name),
  };
}

/**
 * Rebuild `adapter` with every failing operation passed through `translate`.
 *
 * The one place an adapter is re-wrapped, so `awaitingConsent` and
 * `awaitingSeed` cannot disagree about which methods survive the wrapper.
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
