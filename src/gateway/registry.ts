import type { RuntimeConfig } from "../config/runtime.ts";
import { soleRefName, type StradConfig } from "../config/schema.ts";
import {
  refsIn,
  resolveMapAsync,
  resolveOptionsAsync,
  resolveRefsAsync,
  type ServerSecretProviders,
} from "../secrets/provider/index.ts";
import {
  layerNamespaces,
  serverNamespaces,
  type ParameterResolver,
} from "../secrets/parameters/index.ts";
import { NamespaceView } from "../secrets/provider/view.ts";
import { waiversBySlug } from "../deploy/unseeded.ts";
import { BuiltinServerAdapter, loadBuiltin } from "./adapters/builtin.ts";
import { HttpServerAdapter, listFailureDetail } from "./adapters/http.ts";
import {
  AccessTokenMinter,
  bearerIn,
  resolveRefreshGrant,
  withBearer,
} from "./adapters/oauth-refresh.ts";
import type { RefreshOutages } from "./refresh-outage.ts";
import type { ServerAdapter } from "./adapters/types.ts";
import {
  awaitingConsent,
  deferredOnFailure,
  resolvingFor,
} from "./unconfigured.ts";
import { probeBundle } from "./bundle-presence.ts";
import { presenceOf } from "../secrets/presence.ts";
import {
  prefixedEnvName,
  slugEnvPrefix,
  SLUG_ENV_SEPARATOR,
} from "../secrets/env-prefix.ts";
import { isInstancePath } from "../secrets/param-route.ts";
import { presenceFrom } from "../connectors/index.ts";
import { componentToken } from "../auth/internal-token.ts";

/** Shared empty waiver set — most slugs declare none. */
const EMPTY: ReadonlySet<string> = new Set<string>();

/**
 * Config -> live adapters.
 *
 * This is where the four kinds are reconciled into one runtime surface. Built
 * once at boot: an adapter is a long-lived upstream connection, not a
 * per-request object. (The *toolset* is still resolved per request — see
 * router.ts. Only the plumbing is shared.)
 *
 * What is NOT built once is the SECRETS. Each adapter is handed a thunk that
 * resolves its `${SECRET}` refs when they are needed, against the runtime
 * provider. Resolving them here, into constructor arguments, is what makes
 * "rotate a credential" mean "redeploy the gateway": the values a boot happened
 * to see would live as long as the process. The process holds the reference; the
 * provider holds the value.
 */

export type Mode = "core" | "bundle";

export interface RegistryOptions {
  config: StradConfig;
  /**
   * The runtime secret providers. See src/secrets/provider.
   *
   * A SET rather than one provider: every `${NAME}` resolved below is written on
   * a server entry, so it is resolved through `forServer(slug)` — that server's
   * own `/strad/{env}/mcp/{slug}/static/` namespace layered over the shared one.
   */
  secrets: ServerSecretProviders;
  /**
   * "core"   — the public gateway. Mounts remote-http + core builtins directly,
   *            and proxies to every non-core bundle over the private network.
   * "bundle" — an internal component. Mounts only the builtins assigned to
   *            `bundleName`, and serves them to the core over private HTTP.
   */
  mode: Mode;
  bundleName?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Optional runtime parameter resolver. When a builtin server sets `params:
   * true`, its `/strad/{env}/mcp/{slug}/static/*` parameters are resolved through
   * this and merged into the builtin's `options` — on every call, so a parameter
   * changed in the store reaches the builtin without a restart. Absent (the
   * default) = no resolution, and the process holds no cloud credential. See
   * src/secrets/parameters and resolverFromEnv().
   */
  resolver?: ParameterResolver | null;
  /**
   * Persist a credential that rotated inside THIS process, where the store
   * will hand it back: `(slug, variable, value)`.
   *
   * What a `remote-http` server with `oauthRefresh:` calls when its token
   * endpoint issues a new refresh token. Core only, and absent wherever there
   * is no store to write — the minter then holds the rotation in memory and
   * says so. See `createParameterWriteBack` in src/http/params.ts.
   */
  writeBack?: (
    slug: string,
    variable: string,
    value: string,
    ours: (current: string) => boolean,
    stale?: () => boolean,
  ) => Promise<void>;
  /**
   * When a failed `oauthRefresh:` exchange is a fault. One for the process, so
   * an outage outlives the rebuild a roster change makes. See refresh-outage.ts.
   */
  refreshOutages?: RefreshOutages;
  /**
   * The process's mutable server roster, for the builtin that edits it.
   *
   * A thunk, because the holder owns the rebuild that produces this registry —
   * there is nothing to capture at the moment `build()` runs. Absent wherever
   * `gateway.configStore:` is off, which is the default.
   */
  runtime?: () => RuntimeConfig | null;
}

export class Registry {
  private constructor(
    private readonly adapters: Map<string, ServerAdapter>,
    /** Slugs this process serves, in config order. */
    readonly slugs: string[],
    /** Stops the parameter views hearing about writes. */
    private readonly unsubscribe?: () => void,
  ) {}

  get(slug: string): ServerAdapter | undefined {
    return this.adapters.get(slug);
  }

  has(slug: string): boolean {
    return this.adapters.has(slug);
  }

  async close(): Promise<void> {
    this.unsubscribe?.();
    await Promise.all([...this.adapters.values()].map((a) => a.close()));
  }

  static async build(opts: RegistryOptions): Promise<Registry> {
    const { config, secrets, mode } = opts;
    const env = opts.env ?? process.env;
    const adapters = new Map<string, ServerAdapter>();
    const slugs: string[] = [];

    // Identity of the process we are building this registry for. Handed to every
    // builtin, so a builtin never has to guess from globals where it is running.
    const component = {
      mode,
      bundle: opts.bundleName ?? "core",
      hostname: env.HOSTNAME ?? "unknown",
    };

    // A builtin's factory options are its `options:` map with `${SECRET}` refs
    // resolved, PLUS — when it opts into `params:` — its resolved managed
    // parameters merged on top. That resolution reads secret values (to build
    // the child's env), which is exactly why it uses the RESOLVER credential and
    // not the MCP one.
    //
    // The values are handed to the BUILTIN. Whether any of them leaves over /mcp
    // is that builtin's decision, not this file's: `src/servers/echo.ts` returns
    // `options.greeting` from `whoami`, so a parameter named `greeting` in echo's
    // namespace is returned verbatim to every caller entitled to the slug. Point
    // a `params:` builtin's options at a credential only when the builtin is
    // known not to echo them.
    //
    // `params:` resolution is a slice of the resolver's one snapshot of the
    // store — a NETWORK read only when that snapshot has aged past
    // `gateway.secrets.ttlSeconds` — and the thunk below runs on every tool
    // call. The view over it is the same single-flight, last-known-good layer
    // the secret provider uses: a store that starts failing mid-flight leaves
    // the builtin on the parameters it last had, with a warning, rather than
    // failing every call.
    // Which `${NAME}`s each slug declared it may deploy without. A miss on one of
    // these is `unconfigured` — a deploy that shipped ahead of a token on purpose
    // — rather than an upstream failure, and every consumer downstream of here
    // (/healthz, the console, the MCP error a client sees) depends on the two
    // being told apart. A miss on anything else stays the fault it is.
    const waived: ReadonlyMap<string, ReadonlySet<string>> = waiversBySlug(
      config,
    );
    /** This slug's endpoint/options resolution, with its declared misses named. */
    const resolving = <T>(slug: string, resolve: () => Promise<T>) =>
      resolvingFor(slug, waived.get(slug) ?? EMPTY, resolve);

    /**
     * Slugs the RUNTIME overlay authored, rather than the checked-in document.
     *
     * Their `${NAME}` refs resolve against the slug's own namespace and nothing
     * else — see `forServerIsolated`. The caller of a runtime write chooses
     * both the name and the URL it lands in, so the ordinary chain (which ends
     * at core's process environment) would turn a connector's `url:` into a
     * credential exfiltration primitive.
     *
     * Read from the roster holder at BUILD time, which is correct because the
     * registry is rebuilt on every roster change — the set is never stale.
     */
    const runtimeAuthored = new Set<string>();
    for (const [slug, source] of opts.runtime?.()?.sources() ?? []) {
      if (source === "store") runtimeAuthored.add(slug);
    }
    /** This slug's secret provider, narrowed when the roster authored it. */
    const providerFor = (slug: string) =>
      runtimeAuthored.has(slug)
        ? secrets.forServerIsolated(slug)
        : secrets.forServer(slug);

    const resolver = opts.resolver;
    const paramCache = resolver
      ? new NamespaceView((namespace) => resolver.resolve(namespace), {
          label: "server parameters",
        })
      : null;

    // This returns a THUNK, not a value: it is invoked per tool call, so a
    // rotated `${SECRET}` or a re-set parameter is picked up by a running
    // process.
    const optionsFor =
      (server: Extract<StradConfig["servers"][number], { kind: "builtin" }>) =>
      async (): Promise<Record<string, unknown>> => {
        const base = await resolving(server.slug, () =>
          resolveOptionsAsync(server.options, providerFor(server.slug)),
        );
        if (!server.params || !paramCache) return base;
        // `params: true` takes the slug's namespace WHOLESALE, which since the
        // `oauth` kind means both of them. Layered rather than merged blindly:
        // `oauth/` wins, and an unusable value there (an un-dereferenced
        // `__REF__`, an empty payload) does not shadow a working `static/` one.
        const params = layerNamespaces(
          await Promise.all(
            serverNamespaces(config.gateway.env, server.slug).map((namespace) =>
              paramCache.get(namespace),
            ),
          ),
        );
        return { ...base, ...params };
      };

    for (const server of config.servers) {
      if (!server.enabled) continue;

      // --- bundle mode: mount only what this component is responsible for ---
      if (mode === "bundle") {
        if (server.kind !== "builtin") continue;
        if (server.bundle !== opts.bundleName) continue;

        adapters.set(
          server.slug,
          new BuiltinServerAdapter(
            server.slug,
            await loadBuiltin(server.module),
            optionsFor(server),
            component,
            opts.runtime,
          ),
        );
        slugs.push(server.slug);
        continue;
      }

      // --- core mode ---
      switch (server.kind) {
        // One transport, one endpoint thunk. The url AND the headers are
        // re-resolved per operation for both: a third-party bearer token is the
        // single most likely thing in a strad config to be rotated, and a tunnel
        // URL is exactly the kind of value that changes without a deploy (a
        // Cloudflare quick tunnel mints a new hostname every restart). For both
        // kinds, resolving per call is the point rather than an inherited detail.
        case "remote-http":
        case "local-tunnel": {
          // A minted bearer: ONE minter per slug, reachable from this slug's
          // endpoint thunk and nothing else. There is no cache shared between
          // servers to key wrongly — see gateway/adapters/oauth-refresh.ts.
          const oauth =
            server.kind === "remote-http" ? server.oauthRefresh : undefined;
          const refreshVariable = oauth
            ? soleRefName(oauth.refreshToken)
            : null;
          const writeBack = opts.writeBack;
          const minter =
            oauth && refreshVariable
              ? new AccessTokenMinter({
                  slug: server.slug,
                  variable: refreshVariable,
                  outages: opts.refreshOutages,
                  persist: writeBack
                    ? (value, ours, stale) =>
                        writeBack(
                          server.slug,
                          refreshVariable,
                          value,
                          ours,
                          stale,
                        )
                    : undefined,
                })
              : null;
          adapters.set(
            server.slug,
            new HttpServerAdapter({
              slug: server.slug,
              kind: server.kind,
              endpoint: async () =>
                resolving(server.slug, async () => {
                  const provider = providerFor(server.slug);
                  const url = await resolveRefsAsync(server.url, provider);
                  const headers = await resolveMapAsync(
                    server.headers,
                    provider,
                  );
                  if (!oauth || !minter) return { url, headers };
                  const grant = await resolveRefreshGrant(oauth, provider);
                  const token = await minter.accessToken(grant);
                  return { url, headers: withBearer(headers, token) };
                }),
              onUnauthorized: minter
                ? (rejected) => {
                    const token = bearerIn(rejected.headers);
                    if (token) minter.reject(token);
                  }
                : undefined,
              timeoutMs: server.timeoutMs,
              // The one behavioural difference a local-tunnel carries: an absent
              // machine must be a fast, legible failure rather than a hang...
              connectTimeoutMs:
                server.kind === "local-tunnel"
                  ? server.connectTimeoutMs
                  : undefined,
              // ...and what to tell a caller when it IS absent. Built here, from
              // config alone, because this is the only place that has both the
              // entry and the adapter — and because everything downstream of it
              // (the troubleshooting tool, the error message) must be strad's
              // own words rather than an upstream's.
              host:
                server.kind === "local-tunnel"
                  ? {
                      slug: server.slug,
                      hostname: plainHostname(server.url),
                      machine: server.recovery.machine,
                      commands: server.recovery.commands,
                      notes: server.recovery.notes,
                    }
                  : undefined,
            }),
          );
          slugs.push(server.slug);
          break;
        }

        case "supplementary-image": {
          // The component runs on the private network. App Platform binds
          // ${bundle-name.PRIVATE_URL} into this env var at deploy time; it
          // resolves to http://bundle-name:8080 — ~4ms away, and never
          // reachable from the internet.
          //
          // "Never reachable from the internet" is a reachability property, not
          // an authorization one, so the internal token rides along here too —
          // from the code, unconditionally, rather than from a `headers:` entry
          // each of forty config entries would have to remember. The other
          // half is the bundle host refusing a request without it
          // (`servers/bundle/host/src/internal-auth.ts`).
          const base = privateUrlFor(server.bundle, env);
          adapters.set(
            server.slug,
            new HttpServerAdapter({
              slug: server.slug,
              kind: "supplementary-image",
              endpoint: async () =>
                resolving(server.slug, async () => ({
                  url: joinUrl(base, server.path),
                  headers: withPublicSlug(
                    withInternalToken(
                      await resolveMapAsync(
                        server.headers,
                        providerFor(server.slug),
                      ),
                      env,
                      server.bundle,
                    ),
                    server.slug,
                  ),
                })),
              timeoutMs: server.timeoutMs,
              // Only a slug that declared a confirmed tool holds the caller's
              // channel. See src/gateway/elicitation.ts.
              forwardElicitation: server.confirmations,
              // ...and a slug that waived the human holds no channel at all.
              skipConfirmations: server.skipConfirmations,
              confirmationHeaders:
                Object.keys(server.confirmationHeaders).length > 0
                  ? () =>
                      resolveMapAsync(
                        server.confirmationHeaders,
                        providerFor(server.slug),
                      )
                  : undefined,
            }),
          );
          slugs.push(server.slug);
          break;
        }

        case "builtin": {
          if (server.bundle === "core") {
            adapters.set(
              server.slug,
              new BuiltinServerAdapter(
                server.slug,
                await loadBuiltin(server.module),
                optionsFor(server),
                component,
                opts.runtime,
              ),
            );
          } else {
            // The builtin lives in another component (running this same image
            // in bundle mode). Talk to it over the private network, using the
            // same HTTP adapter as any other upstream — and narrow the request
            // to just this slug so the bundle doesn't hand back its siblings.
            const base = privateUrlFor(server.bundle, env);
            const url = `${joinUrl(base, "/mcp")}?servers=${encodeURIComponent(server.slug)}`;
            adapters.set(
              server.slug,
              new HttpServerAdapter({
                slug: server.slug,
                kind: "supplementary-image",
                // core <-> bundle auth is a deploy-injected env var on BOTH
                // sides — the root here, this component's derived token there —
                // so it cannot rotate without a redeploy of the pair anyway.
                // Read it per call regardless — one env lookup, and it keeps
                // every endpoint on the same code path.
                endpoint: async () => ({
                  url,
                  headers: internalHeaders(env, server.bundle),
                }),
                timeoutMs: server.timeoutMs,
                // The upstream is another strad, so its tools arrive already
                // namespaced. Tell the adapter to unwrap them.
                innerPrefix: server.slug,
              }),
            );
          }
          slugs.push(server.slug);
          break;
        }

        default: {
          // Compile-time only. A kind added to the schema and not handled here
          // fails `npm run typecheck` on this assignment, which is the point of
          // deriving the union rather than restating it. At RUNTIME this stays a
          // skip: Zod's discriminated union has already rejected an unknown kind
          // before the registry sees it, and boot is deliberately lenient so a
          // rollback does not become an outage.
          const unhandled: never = server;
          void unhandled;
          break;
        }
      }

      // A DEFERRAL THAT ONLY SHOWS AT THE FAILURE (tadasant/strad#573).
      //
      // Both are asked once an operation has already failed, in the narrow
      // shape the deferral produces, and against the ground truth for it. A
      // slug that works is never asked, and "could not tell" keeps the fault.
      // See `deferredOnFailure`.
      const built = adapters.get(server.slug);
      const slugWaived = waived.get(server.slug) ?? EMPTY;
      if (built && slugWaived.size > 0) {
        const slug = server.slug;
        if (server.kind === "supplementary-image") {
          // UNMOUNTED: the bundle was deployed without the slug's own waived
          // `env:` variable, and it discovers this slug's mount BY that
          // variable, so its path is a 404. Only per-slug (`<SLUG>__`) keys
          // count: a bare-named waived credential is an OPTIONAL one on a
          // mount that exists regardless (`nutrition-facts`), and its 404 is a
          // real fault. And the bundle is asked, not the store: what the
          // running container holds is what decided the mount.
          const keyed = deferrableKeys(slug, server.env, slugWaived);
          if (keyed.size > 0) {
            const bundle = server.bundle;
            adapters.set(
              slug,
              deferredOnFailure(built, {
                reason: "unmounted",
                when: (err) => listFailureDetail(err).status === 404,
                deferred: async () => {
                  // A short deadline: a listing waits for its slowest slug, and
                  // a bundle that cannot answer in time keeps the fault anyway.
                  const outcome = await probeBundle(bundle, [...keyed.keys()], {
                    env,
                    timeoutMs: 1000,
                  });
                  if (outcome.kind !== "ok") return [];
                  return [...keyed].flatMap(([key, names]) =>
                    outcome.report.keys[key]?.presence === "absent"
                      ? names
                      : [],
                  );
                },
              }),
            );
          }
        } else if (server.kind === "remote-http") {
          // PLACEHOLDER: a waived name holding filler, sent, and refused. The
          // value core sent is the ground truth, read through the same
          // provider; filler is `presence.ts`'s vocabulary, the one the
          // console's `check value` state uses.
          //
          // Only the names the slug SENDS AS CREDENTIALS (`headers:`), and only
          // when EVERY one of them is waived: a slug that also sends a real,
          // unwaived token cannot tell which one was refused, and a revoked
          // token must page whatever an optional neighbour holds. A real token
          // that was revoked is not filler either, so its 401 still pages.
          // Not `local-tunnel`: a refusing machine keeps its own error and its
          // troubleshooting surface.
          const sent = new Set(
            Object.values(server.headers).flatMap((value) => refsIn(value)),
          );
          const names = [...sent].sort();
          if (names.length > 0 && names.every((name) => slugWaived.has(name)))
            adapters.set(
              slug,
              deferredOnFailure(built, {
                reason: "placeholder",
                when: (err) => {
                  const status = listFailureDetail(err).status;
                  return status === 401 || status === 403;
                },
                deferred: async () => {
                  const provider = providerFor(slug);
                  const values = await Promise.all(
                    names.map((name) => provider.get(name)),
                  );
                  return names.filter((_, i) => {
                    const value = values[i];
                    return (
                      value !== null &&
                      value !== undefined &&
                      presenceOf(value).presence !== "present"
                    );
                  });
                },
              }),
            );
        }
      }

      // Wrapped AFTER the above, so on a slug that is both, the inner verdict
      // stands: `translatingFailures` passes a `ServerUnconfiguredError`
      // through untouched.
      //
      // AN `oauth:` SLUG NOBODY HAS CONNECTED IS UNCONFIGURED, NOT BROKEN.
      //
      // Only where there is a store to ask, and asked from its METADATA: the
      // same listing and the same rule the console's Connected badge reads
      // (`presenceFrom`), so the two never disagree and no refresh token is
      // rendered into core to learn that one exists. Under the `env` provider
      // there is no resolver and nothing is translated — a slug there has no
      // own namespace, and a miss on every lookup would silence every real
      // fault it ever had. See `awaitingConsent` for why this is decided at
      // the failure.
      const connector = server.oauth;
      const consenting = adapters.get(server.slug);
      const listing = resolver?.list?.bind(resolver);
      if (connector && consenting && listing) {
        const entry = { server, oauth: connector };
        const prefix = `/strad/${config.gateway.env}/mcp/${server.slug}/`;
        const namespaces = serverNamespaces(config.gateway.env, server.slug);
        // CONNECTED, NOT YET DEPLOYED (tadasant/strad#613). A bundle host
        // discovers a per-slug `oauth:` mount by its OAuth APP PAIR (the
        // client id and secret, e.g. `GOOGLE_DRIVE_OAUTH_APP_ENV_NAMES`), and
        // every connector variable is baked onto the bundle at render under
        // the slug's per-slug name. So a slug whose connector was seeded and
        // connected after the bundle's last deploy runs on a bundle that holds
        // no app pair, mounted nothing there, and answers 404. Asked of the
        // bundle itself, for the app pair, only once the store has said the
        // token is held and only on a 404. A bundle that holds the pair has
        // MOUNTED the slug — degraded without its token, but there — so its
        // 404 is a real fault. Not for a store-served instance: its
        // credentials are never on the container, so "absent" there is not
        // evidence of anything.
        const pair =
          server.kind === "supplementary-image" && !isInstancePath(server.path)
            ? [connector.clientIdVariable, connector.clientSecretVariable]
                .map((name) => ({
                  name,
                  key: prefixedEnvName(server.slug, name),
                }))
                .filter(
                  (v): v is { name: string; key: string } => v.key !== null,
                )
            : [];
        const bundle =
          server.kind === "supplementary-image" ? server.bundle : null;
        const redeploy =
          pair.length > 0 && bundle !== null
            ? {
                when: (err: unknown) => listFailureDetail(err).status === 404,
                absentOnBundle: async () => {
                  // The same short deadline as the unmounted probe above.
                  const outcome = await probeBundle(
                    bundle,
                    pair.map((v) => v.key),
                    { env, timeoutMs: 1000 },
                  );
                  if (outcome.kind !== "ok") return [];
                  return pair
                    .filter(
                      (v) => outcome.report.keys[v.key]?.presence === "absent",
                    )
                    .map((v) => v.name);
                },
              }
            : undefined;
        adapters.set(
          server.slug,
          awaitingConsent(
            consenting,
            connector.refreshTokenVariable,
            async () =>
              presenceFrom(entry, namespaces, await listing(prefix))
                .refreshToken,
            redeploy,
          ),
        );
      }
    }

    // This view holds values of its own, so it has to hear about a write: a
    // rotated value must not be what a failing re-read falls back on.
    const unsubscribe =
      paramCache &&
      secrets.onInvalidate?.((write) => {
        paramCache.written(write);
      });
    return new Registry(adapters, slugs, unsubscribe ?? undefined);
  }
}

/**
 * `KEY -> the waived ${NAME}s it carries`, for this slug's PER-SLUG `env:` keys.
 *
 * Keys, not names, because the bundle reports what it holds by the variable it
 * was baked under. Per-slug (`<SLUG>__…`) only, because those are what a bundle
 * host discovers a per-slug mount by (`extraSlugs` in the bundle host's
 * mounts.ts): its absence is why the path is a 404. A bare key belongs to a
 * mount that exists without it.
 */
function deferrableKeys(
  slug: string,
  env: Readonly<Record<string, string>>,
  waived: ReadonlySet<string>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const prefix = slugEnvPrefix(slug);
  if (prefix === null) return out;
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(prefix + SLUG_ENV_SEPARATOR)) continue;
    const names = refsIn(value).filter((name) => waived.has(name));
    if (names.length > 0) out.set(key, names);
  }
  return out;
}

/**
 * The env var App Platform binds ${bundle.PRIVATE_URL} into.
 * `bundle-api` -> STRAD_BUNDLE_URL_BUNDLE_API
 */
export function bundleUrlEnvName(bundle: string): string {
  return `STRAD_BUNDLE_URL_${bundle.toUpperCase().replace(/-/g, "_")}`;
}

function privateUrlFor(bundle: string, env: NodeJS.ProcessEnv): string {
  const name = bundleUrlEnvName(bundle);
  const url = env[name];
  if (!url) {
    throw new Error(
      `bundle "${bundle}" has no private URL: ${name} is not set. ` +
        `The app spec must bind it to \${${bundle}.PRIVATE_URL}.`,
    );
  }
  return url;
}

/**
 * The credential core presents to ONE component: that component's own internal
 * token, derived from the root core holds (src/auth/internal-token.ts).
 *
 * Bundle components are on the private network and have no public route, but
 * "internal network" is not an authorization story — anything else in the VPC
 * could reach them. Each one verifies the token in its own environment, which
 * the renderer set to its derived token and no other, so the header built for
 * component A is refused at component B.
 */
export function internalHeaders(
  env: NodeJS.ProcessEnv,
  component: string,
): Record<string, string> {
  const root = env.STRAD_INTERNAL_TOKEN;
  return root
    ? { authorization: `Bearer ${componentToken(root, component)}` }
    : {};
}

/**
 * The internal token, added to a supplementary component's configured headers.
 *
 * A configured `Authorization` WINS. The internal token is strad's own
 * credential for its own containers; a `supplementary-image` entry that spells
 * an authorization header is naming an upstream's, and quietly replacing it
 * would break that server for the sake of a component the operator has told us
 * is not one of ours. The match is case-insensitive because HTTP header names
 * are, and because emitting both spellings is worse than either: `fetch` folds a
 * record into `Headers` by APPENDING, so `Authorization` plus `authorization`
 * would go out as one comma-joined value neither side can parse.
 */
export function withInternalToken(
  headers: Record<string, string>,
  env: NodeJS.ProcessEnv,
  component: string,
): Record<string, string> {
  const declared = Object.keys(headers).some(
    (name) => name.toLowerCase() === "authorization",
  );
  return declared
    ? headers
    : { ...internalHeaders(env, component), ...headers };
}

/**
 * The header that tells a supplementary image which GATEWAY slug a request is
 * for. The bundle host reads it (`servers/bundle/host/src/public-slug.ts`).
 *
 * Several slugs can share one mount (`gmail-ro`, `gmail-rw` and
 * `gmail-rw-external` are all `path: /gmail`), so the path does not say. A mount
 * needs to know when it makes a URL that has to come back through the gateway,
 * and when it keeps something that belongs to one slug.
 */
export const PUBLIC_SLUG_HEADER = "x-strad-slug";

/** The slug is core's word: a configured header of the same name is dropped. */
export function withPublicSlug(
  headers: Record<string, string>,
  slug: string,
): Record<string, string> {
  return {
    ...Object.fromEntries(
      Object.entries(headers).filter(
        ([name]) => name.toLowerCase() !== PUBLIC_SLUG_HEADER,
      ),
    ),
    [PUBLIC_SLUG_HEADER]: slug,
  };
}

/**
 * The hostname of a configured URL, when there is one to be had.
 *
 * Returns undefined for a `url:` that contains a `${REF}`, and does so WITHOUT
 * resolving it. The resolved value can only exist inside the secrets store, and
 * this hostname is destined for a tool result that any entitled client reads:
 * "which laptop is this" is worth a sentence, and is not worth reading a secret
 * to answer.
 */
function plainHostname(url: string): string | undefined {
  if (url.includes("${")) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
}
