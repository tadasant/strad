/**
 * What this server runs on: a Linear OAuth app's client id and secret, and the
 * scopes to ask for.
 *
 * THE APP, NOT A PERSON. The `client_credentials` grant always yields an
 * app-actor token, so what this server writes is authored by the app and a
 * reader of the workspace, or a trigger, can tell it from anyone's own words.
 *
 * ABSENT IS A SUPPORTED STATE. The tools still list; every call then fails
 * naming the variables that are missing.
 */
import { ConfigError } from "./errors.js";

export { ConfigError };
export type EnvLike = Readonly<Record<string, string | undefined>>;

export const ENV = {
  clientId: "LINEAR_CLIENT_ID",
  clientSecret: "LINEAR_CLIENT_SECRET",
  /** Optional. Comma-separated. Default {@link DEFAULT_SCOPES}. */
  scopes: "LINEAR_SCOPES",
} as const;

/** The variables that make one instance. Per-slug discovery keys on both. */
export const LINEAR_ENV_NAMES: readonly string[] = [ENV.clientId, ENV.clientSecret];

export const DEFAULT_SCOPES = "read,write";
export const API_ORIGIN = "https://api.linear.app";

export interface LinearConfig {
  clientId: string;
  clientSecret: string;
  /** Sorted, unique, comma-joined. See {@link normalizeScopes}. */
  scopes: string;
}

export function readVar(env: EnvLike, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

export function missingCredentials(env: EnvLike): string[] {
  return LINEAR_ENV_NAMES.filter((name) => readVar(env, name) === undefined);
}

/**
 * One spelling per scope set. Linear REVOKES an app's existing tokens when a
 * token is requested with a different set, so two processes that write the
 * same scopes in another order, or leave out the always-present `read`, must
 * still send the same string.
 */
export function normalizeScopes(raw: string): string {
  const scopes = new Set(raw.split(/[\s,]+/).filter((s) => s !== ""));
  scopes.add("read");
  for (const scope of scopes) {
    if (!/^[A-Za-z]+(:[A-Za-z]+)?$/.test(scope)) {
      throw new ConfigError(
        `${ENV.scopes}="${raw}" is not a comma-separated list of Linear scopes, like "read,write".`,
      );
    }
  }
  return [...scopes].sort().join(",");
}

export function loadConfig(env: EnvLike): LinearConfig {
  const missing = missingCredentials(env);
  if (missing.length > 0) {
    throw new ConfigError(
      `Linear is not configured: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set. ` +
        `They are a Linear OAuth app's client id and secret, from Linear's Settings, API, with client ` +
        `credentials tokens switched on for the app. A workspace admin makes the app; the values go into ` +
        `this deployment's secrets, never into a tool call.`,
    );
  }
  return {
    clientId: readVar(env, ENV.clientId)!,
    clientSecret: readVar(env, ENV.clientSecret)!,
    scopes: normalizeScopes(readVar(env, ENV.scopes) ?? DEFAULT_SCOPES),
  };
}
