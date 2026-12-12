import type { NextFunction, Request, RequestHandler, Response } from "express";
import { secretEquals } from "../auth/credential.ts";
import type { StradConfig } from "../config/schema.ts";
import { ORIGIN_SECRET_ENV } from "../secrets/provider/hydrate.ts";
import { event } from "../telemetry/index.ts";
import { instruments } from "../telemetry/instruments.ts";

/**
 * `gateway.originAuth` — did this request come through the edge proxy?
 *
 * A gateway behind a CDN or edge Worker is still reachable at the platform's
 * own ingress name, and a request sent there skips whatever the edge does (its
 * WAF, its rate limits, its access rules). The edge adds a header carrying a
 * shared secret and strips any copy a client sent; this checks it.
 *
 * Three modes, decided by config and one boot key:
 *
 *   - OFF — no `gateway.originAuth`. Nothing is installed; behaviour is
 *     exactly what it is without this module.
 *   - LOG — `enforce: false` and `STRAD_ORIGIN_SECRET` set. Every request is
 *     served; one without the right header is counted and logged. This is the
 *     cutover's verification step: watch `missing` fall to the direct probes
 *     before turning enforcement on.
 *   - ENFORCE — `enforce: true`. A request without the right header is
 *     refused with a 403. Without a secret to compare against, enforcement
 *     refuses every checked request rather than none; boot refuses that
 *     configuration first (`originAuthBootProblem`), so a deploy fails its
 *     health check instead of serving a gateway that answers no one.
 *
 * Never checked, in any mode:
 *
 *   - `/healthz`. App Platform's health check and the deploy workflows' gates
 *     poll it on the platform's own ingress, where no edge is in the path. It
 *     carries no credential and nothing a caller could act on.
 *   - `/_strad/…`. Core's own components (bundles, supplementary images) call
 *     most of these over the private network at `STRAD_CORE_URL`, which no
 *     edge is in front of. Each route has its own authentication (a derived
 *     internal token, or the deposit token strad-hostd presents over the
 *     public URL) or is a public document (`/_strad/oauth/client/{slug}.json`,
 *     fetched by authorization servers), so a request that skips the edge
 *     still has to prove what it would have had to prove through it.
 *
 * The header's VALUE is never logged, counted or echoed. What is recorded is a
 * closed set: `reason` (missing | mismatch) and `mode` (log | enforce), the
 * same shape `mcp.auth_failed` takes, with the caller's address.
 */

export { ORIGIN_SECRET_ENV };

export type OriginAuthMode = "off" | "log" | "enforce";

/** Paths the check never applies to. See the module comment. */
export function originAuthExempt(path: string): boolean {
  return path === "/healthz" || path.startsWith("/_strad/");
}

function secretFrom(env: NodeJS.ProcessEnv): string | undefined {
  // Trimmed: a value seeded with a trailing newline would otherwise refuse
  // every request the edge sends.
  const value = env[ORIGIN_SECRET_ENV]?.trim();
  return value ? value : undefined;
}

/** Which mode a config and environment put the check in. */
export function originAuthMode(
  config: StradConfig,
  env: NodeJS.ProcessEnv,
): OriginAuthMode {
  const cfg = config.gateway.originAuth;
  if (!cfg) return "off";
  if (cfg.enforce) return "enforce";
  return secretFrom(env) ? "log" : "off";
}

/**
 * A reason this configuration must not boot, or null.
 *
 * Enforcement with no secret would refuse every request but `/healthz`, and a
 * health check that stays green is exactly how such a gateway would ship.
 * Refusing to boot fails the deploy, and the previous release keeps serving.
 */
export function originAuthBootProblem(
  config: StradConfig,
  env: NodeJS.ProcessEnv,
): string | null {
  if (config.gateway.originAuth?.enforce && !secretFrom(env)) {
    return (
      `gateway.originAuth.enforce is true and ${ORIGIN_SECRET_ENV} is not set. ` +
      "Refusing to start a gateway that would refuse every request but /healthz."
    );
  }
  return null;
}

/**
 * The boot-time note for a check that is configured but not running: log mode
 * with no secret. Emitted once per boot by the caller.
 */
export function originAuthBootNote(
  config: StradConfig,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> | null {
  const cfg = config.gateway.originAuth;
  if (cfg && !cfg.enforce && !secretFrom(env)) {
    return {
      evt: "gateway.origin_auth_unconfigured",
      key: ORIGIN_SECRET_ENV,
    };
  }
  return null;
}

/**
 * The middleware, or null when the check is off. Install it ahead of every
 * route, so nothing answers a request the check would refuse.
 */
export function originAuthGuard(
  config: StradConfig,
  env: NodeJS.ProcessEnv,
): RequestHandler | null {
  const cfg = config.gateway.originAuth;
  const mode = originAuthMode(config, env);
  if (!cfg || mode === "off") return null;
  const header = cfg.header;
  const secret = secretFrom(env);

  return (req: Request, res: Response, next: NextFunction) => {
    if (originAuthExempt(req.path)) {
      next();
      return;
    }
    const presented = req.get(header);
    const outcome =
      presented === undefined || presented === ""
        ? "missing"
        : secret !== undefined && secretEquals(presented, secret)
          ? "ok"
          : "mismatch";
    instruments().originAuth.add(1, { outcome, mode });
    if (outcome === "ok") {
      next();
      return;
    }
    event({
      evt: "gateway.origin_auth_failed",
      reason: outcome,
      mode,
      ip: req.ip,
    });
    if (mode === "enforce") {
      res.status(403).json({ error: "forbidden" });
      return;
    }
    next();
  };
}
