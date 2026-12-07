import { createGcpParameterStore } from "./gcp.ts";
import { parseServiceAccount } from "./service-account.ts";
import type { RetryBudget } from "../../http/retry.ts";
import type { ParameterStore } from "./types.ts";

/**
 * The runtime resolver: turn a server's managed parameters into the environment
 * variables its process runs with.
 *
 * When strad launches a baked server, it resolves everything under
 * `/strad/{env}/mcp/{slug}/static/*` — non-secret values from Parameter Manager,
 * secret values from Secret Manager (via `:render`) — into a `VARIABLE -> value`
 * map, and injects that map as the child's environment. The values are handed to
 * the child PROCESS only; they are NEVER returned over strad's own MCP channel.
 * That is what keeps the resolver's read-secret-values power from violating the
 * "no value crosses the agent channel" property: it is server→child injection,
 * not a tool result.
 *
 * The resolver credential is a THIRD role, distinct from the MCP viewer (which
 * cannot read secret values) and the console admin (which can read AND write).
 * This one reads both stores' values and writes neither.
 */

export const RESOLVER_ENV = {
  projectId: "STRAD_PARAMS_PROJECT_ID",
  location: "STRAD_PARAMS_LOCATION",
  keyJson: "STRAD_PARAMS_RESOLVER_SERVICE_ACCOUNT_KEY_JSON",
  pmApiBase: "STRAD_PARAMS_PM_API_BASE",
  smApiBase: "STRAD_PARAMS_SM_API_BASE",
  tokenUrl: "STRAD_PARAMS_TOKEN_URL",
} as const;

/**
 * Build a store client from the environment, or return null when it is not
 * configured. Null is not an error: a deployment that seeds a server's env the
 * old way (deploy-time `${REF}` secrets) simply does not set these, and the
 * caller falls back to whatever it had. This is what lets the resolver be wired
 * in ahead of the resolver service account existing.
 *
 * The return type is the FULL `ParameterStore`, not just `ParameterResolver`,
 * because two callers need more than `resolve()`: the runtime provider needs the
 * resolver half, and the deploy-time preflight needs `list()` — which reads
 * metadata and, for a secret parameter, an envelope holding a `__REF__` pointer
 * rather than a value. Widening the type does not widen the CREDENTIAL: what the
 * service account may do is still decided by IAM, and the resolver role has no
 * write permission whatever this interface offers.
 */
export interface ResolverOptions {
  /**
   * How long one reading of the store may be reused, in ms. `0` (the default)
   * means never.
   *
   * The running gateway sets it to `gateway.secrets.ttlSeconds`: every
   * namespace it reads — the gateway's own, each `${NAME}`-referencing slug's,
   * each `params: true` builtin's — slices ONE snapshot, so the store is read
   * once per TTL per process rather than once per TTL per namespace. The two
   * deploy-time readers, `render-spec` and `store:check`, set it too: each
   * resolves every namespace in one shot. The console's ADMIN client leaves it
   * off, because it writes and re-lists in the same breath.
   */
  snapshotTtlMs?: number;
  /**
   * How hard a refused read is tried again. Omitted, the store's own
   * `DEFAULT_RETRY_BUDGET`. The two deploy-time readers pass
   * `DEPLOY_READ_RETRY_BUDGET`.
   */
  retry?: Partial<RetryBudget>;
  /** Test seam: the clock the snapshot's age is measured on. */
  now?: () => number;
}

/**
 * The retry budget for a read that runs INSIDE a deploy step: `render-spec`
 * and `store:check`. Up to two minutes of backoff per call, and the last try
 * lands at least a minute after the first refusal.
 *
 * Parameter Manager's read quota is per project, per MINUTE. A refusal says the
 * minute's quota is spent, and nothing it does is answered until the minute
 * rolls over — up to sixty seconds away, and a `429` from it carries no
 * `Retry-After` to say how far. `DEFAULT_RETRY_BUDGET`'s 2.8 seconds of backoff
 * is sized for a request a person or the gateway is waiting on, and against an
 * exhausted minute it is four refusals in a row: a production deploy failed
 * that way while other sessions were reading the same project
 * (tadasant/tadasant-internal run 47717418181).
 *
 * Equal jitter puts each sleep in [term/2, term]. The terms are 2, 4, 8, 16,
 * 30, 30 and 30 seconds, so the seven sleeps before the eighth try sum to
 * between 60 and 120 seconds: whatever second of the window the burst was
 * refused in, the final attempt is at least a minute later, in a later window
 * (a short server-named `Retry-After` spends an attempt on less sleep, but
 * Parameter Manager has never sent one with a 429). Most lanes need far
 * fewer — the second or third retry of a call refused late in a window is
 * already past the boundary — and the jitter scatters the ten lanes of a pooled
 * read so they do not all come back on the same second and trip it again.
 *
 * A deploy step can afford this and a request cannot. It is also still a
 * BOUND: a quota that stays exhausted, or a project whose quota is far too small
 * for one render, still fails the step — eight refusals and at most two
 * minutes later, naming the status and how long it waited. `totalDelayMs` is
 * also the ceiling a server-named `Retry-After` is honoured against, so one
 * that fits what is left of the two minutes is waited out rather than given
 * up on.
 */
export const DEPLOY_READ_RETRY_BUDGET: RetryBudget = {
  attempts: 8,
  baseDelayMs: 2_000,
  maxDelayMs: 30_000,
  totalDelayMs: 120_000,
};

export function resolverFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: ResolverOptions = {},
): ParameterStore | null {
  const projectId = env[RESOLVER_ENV.projectId];
  const keyJson = env[RESOLVER_ENV.keyJson];
  if (!projectId || !keyJson) return null;

  const { account } = parseServiceAccount(keyJson);
  if (!account) return null;

  return createGcpParameterStore({
    projectId,
    location: env[RESOLVER_ENV.location],
    account,
    pmApiBase: env[RESOLVER_ENV.pmApiBase],
    smApiBase: env[RESOLVER_ENV.smApiBase],
    tokenUrl: env[RESOLVER_ENV.tokenUrl],
    snapshotTtlMs: opts.snapshotTtlMs,
    retry: opts.retry,
    now: opts.now,
  });
}
