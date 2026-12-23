/** Each class exists because its recovery differs. */

/** A variable is missing or malformed. Names variables, never values of secret ones. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** An argument this server refuses before spending a call on it. */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

/** Linear refused to mint a token: the app's credentials, its scopes, or its settings. */
export class LinearAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinearAuthError";
  }
}

/** Linear answered a GraphQL request with a failure. */
export class LinearApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Linear's `extensions.code`, e.g. `RATELIMITED`. */
    readonly code?: string,
    /** Milliseconds Linear asked for before another request. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "LinearApiError";
  }
}
