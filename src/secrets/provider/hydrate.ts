import type { SecretProvider } from "./types.ts";

/**
 * Boot-time hydration: the bridge between a runtime provider and the parts of
 * strad that can only read an environment variable.
 *
 * Most secrets are `${NAME}` references resolved on the request path, and those
 * rotate live. A handful are not references at all — they are env vars read once,
 * by code that has no provider in scope and no meaningful way to change its mind
 * later:
 *
 *   - `STRAD_TOKENS`        the static token store, built once at boot
 *   - `STRAD_INTERNAL_TOKEN` the ROOT core derives every component's internal
 *                            token from (src/auth/internal-token.ts); both sides
 *                            must agree, so a live rotation would need a
 *                            coordinated rollout
 *   - `ADMIN_BOOTSTRAP_TOKEN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
 *     `CONSOLE_SESSION_SECRET`  console sign-in and the key that signs its
 *                            session cookie, read when the auth layer is built
 *   - `OTEL_EXPORTER_OTLP_HEADERS`  read by the OpenTelemetry SDK, from env, on
 *                            the SDK's own terms
 *   - `SENTRY_DSN`          the GlitchTip ingest credential, read once when the
 *                            exception reporter starts (telemetry/errors.ts)
 *
 * Hydrating these from the provider is what lets the deploy renderer stop baking
 * them, which is what leaves the app spec holding one credential for the gateway
 * itself: the one that reaches the store.
 *
 * ## Where this runs, and where it CANNOT
 *
 * In the strad image: the core, and a bundle component running that image in
 * `STRAD_MODE=bundle`. Both hold the resolver credential (see
 * `STRAD_IMAGE_ONLY_SECRET_KEYS` in deploy/appspec.ts), and holding it is what
 * makes hydration possible at all.
 *
 * NOT in a `supplementary-image` component. That is a third-party container: it
 * does not run strad, it deliberately holds no store credential, and giving it
 * one would not help because nothing in it knows how to ask. Its share of these
 * names — `BUNDLE_BOOT_ENV_KEYS` — is read from the store by the RENDERER and
 * baked onto that component, which is the only place it can come from. Assuming
 * otherwise is what took a store-backed bundle off telemetry 44 seconds after a
 * green deploy; see `bundleBootEnvVars` in deploy/appspec.ts.
 *
 * ## What is deliberately NOT hydrated
 *
 * A server's `consoleEnv:` — the SSO console's store-ADMIN credential, which can
 * write and reveal. It stays deploy-time baked, onto the core component only
 * (see deploy/appspec.ts `consoleEnvVars`). Two reasons, and both are load
 * bearing:
 *
 *   1. Hydration runs in every process running the strad image, bundles
 *      included. The whole point of `consoleEnv:` is that the admin key never
 *      enters the container an agent talks to. Hydrating it would put it there.
 *   2. It is a credential FOR the store, not a secret managed BY it. Filing it
 *      inside the store would let the weaker resolver credential read the
 *      stronger admin one, and the three-role IAM split would be theatre.
 *
 * The trade is stated plainly rather than hidden: **a hydrated value is read
 * once, at boot.** Rotating one of these names takes effect on the next restart,
 * not within the TTL — and on a component that was BAKED instead, on the next
 * deploy. That is not a shortcut — a token store and an internal-token root are
 * boot-scoped by nature, and pretending otherwise would mean claiming a rotation
 * had landed when half the fleet still trusted the old value. The consequence
 * that follows: rotating `STRAD_INTERNAL_TOKEN` is a REDEPLOY, not a restart,
 * because core hydrates the root and every other component is baked the token
 * derived from it — and a restart of core alone would leave the two
 * disagreeing. The table in
 * docs/operate/secrets.md says which names land where.
 *
 * An existing env var is never overwritten. A value injected by the platform is
 * the more specific instruction, and this must not fight it.
 */

/**
 * The edge proxy's shared secret, for `gateway.originAuth`
 * (src/http/origin-auth.ts). A core boot key, but one the deploy gates expect
 * only from a config that declares the check: see `requiredSecretNames` in
 * src/deploy/preflight.ts.
 */
export const ORIGIN_SECRET_ENV = "STRAD_ORIGIN_SECRET";

/**
 * Keys the CORE gateway reads directly from `process.env`.
 *
 * If you add an env var that holds a credential and is read at boot, add it
 * here, or a store-backed deployment will not have it.
 */
export const CORE_BOOT_ENV_KEYS = [
  "STRAD_TOKENS",
  "STRAD_INTERNAL_TOKEN",
  "ADMIN_BOOTSTRAP_TOKEN",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "CONSOLE_SESSION_SECRET",
  "STRAD_OAUTH_KEY",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "SENTRY_DSN",
  // `ORIGIN_SECRET_ENV`, above. Core-only: the edge sits in front of core.
  ORIGIN_SECRET_ENV,
] as const;

/**
 * The core boot keys a deployment with this config actually reads: every one,
 * less `ORIGIN_SECRET_ENV` when the config declares no `gateway.originAuth`.
 * What the deploy gates expect and what the console's roster lists, so a
 * deployment that never turned the check on is not shown a key it does not use.
 * Hydration still asks for every key — an absent one costs nothing there.
 */
export function coreBootKeysFor(config: {
  gateway: { originAuth?: unknown };
}): string[] {
  return CORE_BOOT_ENV_KEYS.filter(
    (key) => key !== ORIGIN_SECRET_ENV || config.gateway.originAuth,
  );
}

/**
 * The boot keys a deployment cannot function without.
 *
 * Under the `env` provider these are `secret(key, required)` in the renderer, so
 * a missing one fails the deploy. The store-backed path must hold the same line
 * or it is a fail-closed regression wearing a preflight: without `STRAD_TOKENS`
 * the gateway comes up with `/mcp` rejecting every request, and without
 * `STRAD_INTERNAL_TOKEN` core cannot authenticate to its own bundles. Both are
 * silent at deploy time and obvious only in production.
 *
 * Everything else in `CORE_BOOT_ENV_KEYS` is genuinely optional — a deployment
 * with no console has no `GOOGLE_CLIENT_SECRET`, and demanding one would fail
 * deploys that are correct. `CONSOLE_SESSION_SECRET` is optional twice over: the
 * session key falls back to deriving from `GOOGLE_CLIENT_SECRET`, which is
 * hydrated here, so a store-backed console signs people in without it.
 * `STRAD_OAUTH_KEY` is optional on the same terms and for the same reason — the
 * `/mcp` authorization server derives its keys from `CONSOLE_SESSION_SECRET`,
 * else `GOOGLE_CLIENT_SECRET`, when it is absent (src/auth/mcp-oauth/keys.ts).
 * Seed it when you want to invalidate every OAuth grant without signing every
 * human out of the console.
 */
export const REQUIRED_BOOT_ENV_KEYS = [
  "STRAD_TOKENS",
  "STRAD_INTERNAL_TOKEN",
] as const;

/**
 * The subset a BUNDLE component reads.
 *
 * A bundle answers the core over the private network and serves no console and
 * no public route. It has no use for the token store or the OAuth client, so it
 * is not given them — the same reasoning that keeps `consoleEnv:` off it. Least
 * privilege is cheap here; it is one array.
 *
 * It has a second reader: `deploy/appspec.ts` hands exactly these names to a
 * `supplementary-image` component, which cannot hydrate them — baked from the
 * store under the store provider, let through the broadcast under `env`. Same
 * list, because it is the same question — what a bundle needs and nothing more
 * — answered for a container that has to be handed it rather than fetching it.
 * Adding a name here therefore widens what a third-party image is given, under
 * EITHER provider; that is the review this array deserves.
 *
 * `STRAD_INTERNAL_TOKEN` is NOT here, though every bundle holds a variable by
 * that name. What a bundle holds under it is its OWN token, derived from the
 * root by the renderer (`componentTokenEnv` in deploy/appspec.ts); the root
 * itself is core's alone. Hydrating it here would put the root — every
 * component's token — into a bundle process, and it would never be used: the
 * baked derived value is already set, and hydration does not overwrite.
 */
export const BUNDLE_BOOT_ENV_KEYS = ["OTEL_EXPORTER_OTLP_HEADERS"] as const;

/**
 * The boot keys that stop at strad's own process: every `CORE_BOOT_ENV_KEYS`
 * name a bundle does not read.
 *
 * Derived rather than listed, because it is the array above answered from the
 * other side, and a second hand-written answer can drift from the first without
 * anything failing. Under the `env` provider every boot key is a SECRET in the
 * broadcast, so this set is what keeps the token store, the console's bypass
 * token, its OAuth client and its cookie-signing key out of every third-party
 * container. `deploy/appspec.ts` keeps it off every `supplementary-image`
 * component under both providers. So a name added to `CORE_BOOT_ENV_KEYS` is
 * core-only by default, and the one edit that puts it inside a third-party
 * image is adding it to `BUNDLE_BOOT_ENV_KEYS`.
 *
 * `SENTRY_DSN` is the member most likely to be mistaken for telemetry that
 * should travel with the OTLP header. It should not: only strad's own process
 * reports exceptions (telemetry/errors.ts), a supplementary image runs someone
 * else's code, and a DSN is a write credential for the ingestor — a third-party
 * container holding one could write into strad's issue tracker.
 */
export const CORE_ONLY_BOOT_ENV_KEYS: readonly string[] =
  CORE_BOOT_ENV_KEYS.filter(
    (k) => !(BUNDLE_BOOT_ENV_KEYS as readonly string[]).includes(k),
  );

export function bootEnvNames(mode: "core" | "bundle"): readonly string[] {
  return mode === "bundle" ? BUNDLE_BOOT_ENV_KEYS : CORE_BOOT_ENV_KEYS;
}

/**
 * What hydration found, key by key. NAMES only, in every field — a log line
 * saying which secrets a process found is operationally useful; one saying what
 * they are is a breach.
 *
 * The four outcomes are disjoint and together cover `bootEnvNames(mode)`:
 *
 *   - `present`  — already in the environment; the platform's value stands.
 *   - `hydrated` — read from the provider and set.
 *   - `absent`   — the provider ANSWERED, and has no such name (`null`). A
 *                  config fact: the deploy preflight is what holds the line
 *                  on a required one (src/deploy/preflight.ts). A parameter
 *                  that exists but holds no usable value (an undereferenced
 *                  `__REF__`, an empty payload) lands here too: the store's
 *                  `400` for a broken reference is a settled answer, and
 *                  retrying it would not change it.
 *   - `failed`   — the provider could NOT be read for it, after every retry.
 *                  An outage fact, and the one this report exists to surface.
 */
export interface BootEnvReport {
  present: string[];
  hydrated: string[];
  absent: string[];
  failed: string[];
  /** The `failed` names that are on `REQUIRED_BOOT_ENV_KEYS`. */
  requiredFailed: string[];
  /** Reads made per failing name, the first included. 1 when nothing failed. */
  attempts: number;
}

/**
 * The retry for a boot read that FAILED. Delays in ms, one per retry, so the
 * length of the array is the number of retries. `deadlineMs` bounds when a
 * retry may START, measured from the first read; it is not a bound on how long
 * that read then takes — every store read carries its own deadline
 * (parameters/gcp.ts).
 *
 * The default spends at most ~31s asleep across five retries, under a 45s
 * ceiling. That is long enough to ride out the store blips seen in production
 * (tadasant/tadasant-internal#3828: a core boot that lost the read and stayed
 * degraded for good) and short enough that a deploy whose store really is down
 * fails its health check and leaves the old pod serving.
 */
export interface BootEnvRetry {
  delaysMs: readonly number[];
  deadlineMs: number;
}

export const DEFAULT_BOOT_ENV_RETRY: BootEnvRetry = {
  delaysMs: [1_000, 2_000, 4_000, 8_000, 16_000],
  deadlineMs: 45_000,
};

export interface HydrateOptions {
  retry?: BootEnvRetry;
  /** Injected in tests so the backoff is not slept through. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected in tests so the deadline is not measured on the wall clock. */
  now?: () => number;
  /**
   * Called before each retry, with the names still failing. `src/index.ts`
   * writes it to stdout, because telemetry has not started yet — it cannot,
   * since one of the names this reads is the OTLP header.
   */
  onRetry?: (info: {
    keys: string[];
    attempt: number;
    delayMs: number;
  }) => void;
}

/**
 * Fill in missing boot env vars from the provider, and say what happened to
 * each one.
 *
 * ## A failed read is retried; an absent one is not
 *
 * `SecretProvider.get` returns `null` for a name the backend does not hold and
 * THROWS for a backend it could not consult, and that difference decides what
 * happens here. A `null` is final: asking again will not seed it. A throw is
 * retried with backoff (`DEFAULT_BOOT_ENV_RETRY`), dropping the provider's
 * cached reading before each attempt so the retry reaches the store rather than
 * the failure it remembers. Every name is read once per round, concurrently, so
 * a round is one reading of the store, not one per name.
 *
 * ## What still failing means
 *
 * This function does not decide, and never throws for a provider failure: it
 * reports. The caller holds the line — `src/index.ts` refuses to boot when a
 * name in `requiredFailed` is left, and logs the optional ones and carries on.
 *
 * That split is the answer to the crash-loop argument. A store blip turned into
 * a crash-loop is worse than a degraded gateway ONLY when the gateway is still
 * useful degraded, and without `STRAD_TOKENS` or `STRAD_INTERNAL_TOKEN` it is
 * not: core cannot authenticate to a single bundle without the internal-token
 * root, and under `auth.staticTokens.store: env` `/mcp` refuses every request
 * without the token store, while `/healthz` answers 200 and the deploy reports
 * success. (Under `store: parameter-store` the token store reads
 * `STRAD_TOKENS` live, but both names come from the same namespace read, so
 * they fail together.) A core that exits instead fails its deploy's health
 * check, so App Platform keeps the old pod serving; on a restart it is
 * restarted, and the next boot reads the store again, which a degraded process
 * that stays up never does. An
 * optional name (the OTLP header, the console's OAuth client) leaves a gateway
 * that serves, so a missing one is a degradation to report, not a reason to
 * stop.
 */
export async function hydrateBootEnv(
  provider: SecretProvider,
  mode: "core" | "bundle",
  env: NodeJS.ProcessEnv = process.env,
  opts: HydrateOptions = {},
): Promise<BootEnvReport> {
  const retry = opts.retry ?? DEFAULT_BOOT_ENV_RETRY;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;

  const report: BootEnvReport = {
    present: [],
    hydrated: [],
    absent: [],
    failed: [],
    requiredFailed: [],
    attempts: 1,
  };

  let pending: string[] = [];
  for (const name of bootEnvNames(mode)) {
    if (typeof env[name] === "string" && env[name] !== "") {
      report.present.push(name);
    } else {
      pending.push(name);
    }
  }

  /** One round: read every pending name, return the ones that threw. */
  const round = async (names: string[]): Promise<string[]> => {
    const failed: string[] = [];
    await Promise.all(
      names.map(async (name) => {
        let value: string | null;
        try {
          value = await provider.get(name);
        } catch {
          // The provider already warns on a failed read. Nothing here can carry
          // a value into a log, and the caller must not be handed one either —
          // so the error itself is dropped, and the NAME is what is kept.
          failed.push(name);
          return;
        }
        if (value === null) {
          report.absent.push(name);
          return;
        }
        env[name] = value;
        report.hydrated.push(name);
      }),
    );
    return failed;
  };

  const startedAt = now();
  pending = await round(pending);
  for (const delayMs of retry.delaysMs) {
    if (pending.length === 0) break;
    if (now() - startedAt + delayMs > retry.deadlineMs) break;
    opts.onRetry?.({
      keys: [...pending].sort(),
      attempt: report.attempts + 1,
      delayMs,
    });
    await sleep(delayMs);
    // Drop whatever the provider holds, so this attempt reaches the store. At
    // boot there is nothing worth keeping, and a provider that remembers the
    // failure for a few seconds would otherwise answer the retry from memory.
    provider.invalidate();
    report.attempts += 1;
    pending = await round(pending);
  }

  const required = new Set<string>(REQUIRED_BOOT_ENV_KEYS);
  report.failed = pending;
  report.requiredFailed = pending.filter((k) => required.has(k));
  for (const list of [
    report.present,
    report.hydrated,
    report.absent,
    report.failed,
    report.requiredFailed,
  ]) {
    list.sort();
  }
  return report;
}
