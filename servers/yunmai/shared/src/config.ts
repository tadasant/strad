/**
 * What this server runs on, and the error a human gets when it is missing.
 *
 * A YUNMAI ACCOUNT IS A USERNAME AND A PASSWORD. Yunmai issues no API key: the
 * server signs in the way the YUNMAI phone app does (`client.ts`), with the
 * email address or phone number and the password the app signs in with. An
 * account created through Google, Apple or Facebook has no password, and the
 * app's own settings are where one is set.
 *
 * READ AT CALL TIME, NEVER AT BOOT. A missing credential is one failed tool
 * call, not a failed bundle; `tools/list` works with nothing configured.
 *
 * THE TIME ZONE IS CONFIGURATION. Yunmai stores a weigh-in's time as the
 * phone's wall clock, with no offset (`createTime: "2026-12-06 07:05:11"`),
 * and the app reads it back in the phone's zone. `YUNMAI_TZ` is that zone.
 */

export const ENV = {
  username: "YUNMAI_USERNAME",
  password: "YUNMAI_PASSWORD",
  timeZone: "YUNMAI_TZ",
} as const;

/** The variables that MAKE this server work. */
export const YUNMAI_ENV_NAMES = [ENV.username, ENV.password] as const;

export const DEFAULT_TIME_ZONE = "America/Los_Angeles";

export interface YunmaiConfig {
  /** The email address or phone number the app signs in with. */
  username: string;
  /** Secret. */
  password: string;
  /** 2 for an email address, 1 for a phone number: the app's `loginType`. */
  loginType: 1 | 2;
  timeZone: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Repeated in every credential error: the error is all an agent mid-call sees. */
export const HOW_TO_GET_IT =
  `${ENV.username} is the email address (or phone number) the YUNMAI app signs in with, and ` +
  `${ENV.password} its password. An account created with Google, Apple or Facebook has no ` +
  `password until one is set in the app. Both go into this deployment's secrets, not into a ` +
  `tool call.`;

type Env = Readonly<Record<string, string | undefined>>;

function value(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v === undefined || v === "" ? undefined : v;
}

/** The required variables this deployment is missing, in declaration order. */
export function missingCredentials(env: Env = process.env): string[] {
  return YUNMAI_ENV_NAMES.filter((name) => value(env, name) === undefined);
}

export function loadConfig(env: Env = process.env): YunmaiConfig {
  const missing = missingCredentials(env);
  if (missing.length > 0) {
    throw new ConfigError(
      `Yunmai is not configured: ${missing.join(" and ")} ` +
        `${missing.length === 1 ? "is" : "are"} not set. ${HOW_TO_GET_IT}`,
    );
  }
  const username = value(env, ENV.username)!;
  // The password is used as given: a trailing space could be part of it.
  const password = env[ENV.password]!;
  const timeZone = value(env, ENV.timeZone) ?? DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new ConfigError(`${ENV.timeZone} is ${JSON.stringify(timeZone)}, which is not an IANA time zone such as America/Los_Angeles.`);
  }
  return { username, password, loginType: username.includes("@") ? 2 : 1, timeZone };
}
