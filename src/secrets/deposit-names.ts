/**
 * Names a deposit may never create, on any slug: the ones a process reads as
 * an instruction rather than as a credential. A `params: true` server loads
 * its whole `static/` namespace into its environment, so `NODE_OPTIONS` there
 * is code execution and `HTTPS_PROXY` is every request it makes, read by
 * someone else. A list rather than a rule, so it errs by refusing.
 *
 * Shared by the route (src/http/deposit.ts), which refuses the name at write
 * time, and the config schema, which refuses a `deposit.paramsVariables:`
 * entry that names one — an allowlist entry the route would refuse anyway is
 * a config that says something it does not do.
 */
export const DEPOSIT_PROCESS_CONTROL =
  /^(NODE_|LD_|DYLD_|STRAD_|OTEL_|NPM_CONFIG_|GIT_|PYTHON|SSL_|SENTRY_|GOOGLE_APPLICATION_CREDENTIALS$|(HTTPS?|ALL|NO)_PROXY$|(PATH|HOME|SHELL|TMPDIR|PORT|HOST|TZ|LANG|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE)$)/i;

/**
 * Names that switch a CAPABILITY on rather than carry a credential: a write
 * opt-in (`GLITCHTIP_ALLOW_WRITE`, `GRAFANA_ALLOW_WRITE`), an SSRF-guard
 * bypass (`STRAD_FETCH_ALLOW_PRIVATE_HOSTS`), a tool surface
 * (`GCS_ENABLED_TOOLS`), a read-only flag. A deposit supplies a secret; it
 * never widens what a server may do. Refused on the slug and gateway routes.
 */
export const DEPOSIT_CAPABILITY_SWITCH =
  /(^|_)ALLOW_|_(ENABLED|DISABLED)_TOOLS$|(^|_)READ_?ONLY$/i;

/**
 * Why `name` may never be deposited into one of strad's own namespaces as a
 * credential, or undefined. `stradNames` says whether `STRAD_*` names pass:
 * they do in the gateway namespace, which nothing loads wholesale, and never
 * on a slug, whose namespace a `params: true` server loads into its
 * environment.
 */
export function depositNameRefusal(
  name: string,
  stradNames: boolean,
): string | undefined {
  if (
    !(stradNames && /^STRAD_/i.test(name)) &&
    DEPOSIT_PROCESS_CONTROL.test(name)
  )
    return "it is a name a process reads as configuration, not a credential";
  if (DEPOSIT_CAPABILITY_SWITCH.test(name))
    return "it is a switch that widens what a server may do, not a credential";
  return undefined;
}
