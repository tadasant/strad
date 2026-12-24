/** The deployment is not configured, or is configured wrong. No request was made. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/** The caller asked for something malformed. No request was made for it. */
export class InputError extends Error {
  override name = "InputError";
}

/** Outside the guild or channel allowlist, or a DM. */
export class RefusedError extends Error {
  override name = "RefusedError";
}

/** Discord refused, failed, or answered in a way that cannot be used. */
export class DiscordApiError extends Error {
  override name = "DiscordApiError";
  constructor(
    message: string,
    readonly status: number,
    /** Discord's JSON error code, e.g. 50001 for "Missing Access". */
    readonly code?: number,
  ) {
    super(message);
  }
}
