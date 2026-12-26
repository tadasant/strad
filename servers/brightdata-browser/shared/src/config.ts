/**
 * What this server signs in to BrightData with, and the error a human gets when
 * it is missing.
 *
 * A BROWSER API ZONE HAS ITS OWN LOGIN, a username and a password, and that is
 * what the browser endpoint takes. An account API key is not accepted there. So
 * there are two ways to configure this server:
 *
 *  - the zone's login itself (`BRIGHTDATA_BROWSER_USERNAME` and `_PASSWORD`),
 *    which can open browsers on one zone and do nothing else; or
 *  - `BRIGHTDATA_API_KEY`, with which it asks BrightData's API for the login of
 *    `BRIGHTDATA_BROWSER_ZONE`, as BrightData's own MCP server does.
 *
 * The zone's login wins when it is set, because it is the narrower credential.
 *
 * READ AT CALL TIME. A missing credential is one failed tool call, not a failed
 * bundle; `tools/list` works with nothing configured.
 */

export const ENV = {
  username: "BRIGHTDATA_BROWSER_USERNAME",
  password: "BRIGHTDATA_BROWSER_PASSWORD",
  apiKey: "BRIGHTDATA_API_KEY",
  zone: "BRIGHTDATA_BROWSER_ZONE",
} as const;

/** The name BrightData's own MCP server gives the zone it creates. */
export const DEFAULT_ZONE = "mcp_browser";

export const API_BASE = "https://api.brightdata.com";
export const BROWSER_ENDPOINT = "wss://brd.superproxy.io:9222";

export type Env = Readonly<Record<string, string | undefined>>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export type Config =
  | { kind: "zone-login"; username: string; password: string }
  | { kind: "api-key"; apiKey: string; zone: string };

export interface ZoneLogin {
  username: string;
  password: string;
}

function value(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v === undefined || v === "" ? undefined : v;
}

/** What is absent, in the words of the shorter route to a working server. */
export function missingCredentials(env: Env = process.env): string[] {
  const username = value(env, ENV.username);
  const password = value(env, ENV.password);
  if (username && password) return [];
  // Half a login is a mistake to report, not a reason to use the other route.
  if (username) return [ENV.password];
  if (password) return [ENV.username];
  return value(env, ENV.apiKey) ? [] : [ENV.apiKey];
}

export function loadConfig(env: Env = process.env): Config {
  const missing = missingCredentials(env);
  if (missing.length > 0) {
    throw new ConfigError(
      `The BrightData browser is not configured: ${missing.join(" and ")} is not set. It needs ` +
        `either ${ENV.username} and ${ENV.password} (the login on a Browser API zone's Overview ` +
        `tab), or ${ENV.apiKey} with ${ENV.zone} naming a Browser API zone (default ` +
        `${DEFAULT_ZONE}). They go into this deployment's secrets, not into a tool call.`,
    );
  }
  const username = value(env, ENV.username);
  const password = value(env, ENV.password);
  if (username && password) return { kind: "zone-login", username, password };
  const zone = value(env, ENV.zone) ?? DEFAULT_ZONE;
  if (!/^[A-Za-z0-9_-]+$/.test(zone)) {
    throw new ConfigError(`${ENV.zone} is not a BrightData zone name: letters, digits, "_" and "-" only.`);
  }
  return { kind: "api-key", apiKey: value(env, ENV.apiKey)!, zone };
}

const LOOKUP_TIMEOUT_MS = 15_000;

/** The zone's login: as configured, or asked for with the API key. */
export async function zoneLogin(config: Config, fetchImpl: typeof fetch = fetch): Promise<ZoneLogin> {
  if (config.kind === "zone-login") return { username: config.username, password: config.password };

  const get = async (path: string, what: string): Promise<Record<string, unknown>> => {
    let res: Response;
    try {
      res = await fetchImpl(`${API_BASE}${path}`, {
        headers: { authorization: `Bearer ${config.apiKey}` },
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
    } catch {
      throw new ConfigError(`BrightData's API did not answer when asked for ${what}. Try again.`);
    }
    // The body is never quoted: one of these answers is a password.
    if (res.status === 401 || res.status === 403) {
      throw new ConfigError(
        `BrightData refused ${ENV.apiKey} (HTTP ${res.status}) when asked for ${what}. The key is wrong, or its ` +
          `permission does not cover reading zones. Set ${ENV.username} and ${ENV.password} from the zone's ` +
          `Overview tab instead.`,
      );
    }
    if (res.status === 404 || res.status === 422) {
      throw new ConfigError(
        `BrightData has no zone named "${config.zone}". Create a "Browser API" zone with that name in ` +
          `BrightData's control panel, or set ${ENV.zone} to the one that exists.`,
      );
    }
    if (!res.ok) throw new ConfigError(`BrightData answered HTTP ${res.status} when asked for ${what}. Try again.`);
    const body: unknown = await res.json().catch(() => null);
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  };

  const [status, passwords] = await Promise.all([
    get("/status", "the account id"),
    get(`/zone/passwords?zone=${encodeURIComponent(config.zone)}`, "the zone's login"),
  ]);
  const customer = status.customer;
  const password: unknown = Array.isArray(passwords.passwords) ? passwords.passwords[0] : undefined;
  if (typeof customer !== "string" || customer === "" || typeof password !== "string" || password === "") {
    throw new ConfigError(
      `BrightData's answer did not carry the login of zone "${config.zone}". Set ${ENV.username} and ` +
        `${ENV.password} from the zone's Overview tab instead.`,
    );
  }
  return { username: `brd-customer-${customer}-zone-${config.zone}`, password };
}
