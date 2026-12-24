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

/** GitHub did not answer a request with what was asked for. */
export class GitHubApiError extends Error {
  constructor(
    message: string,
    /** The HTTP status, or 0 when there was no answer. */
    readonly status: number,
    /** Milliseconds GitHub asked for before another request. Set only on a rate limit. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GitHubApiError";
  }
}

/** GitHub would not let the App act: its key, its installation, or its permissions. */
export class GitHubAuthError extends GitHubApiError {
  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message, status, retryAfterMs);
    this.name = "GitHubAuthError";
  }
}
