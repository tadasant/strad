/**
 * One GraphQL request to Linear, as the app.
 *
 * A REFUSED TOKEN IS REPLACED ONCE. Linear can revoke a token before its 30
 * days are up. It refuses the request before running it, so sending it again
 * with a new token cannot apply a mutation twice. Nothing else is retried
 * here: a timeout on a mutation may have been applied.
 */
import { API_ORIGIN } from "./config.js";
import { LinearApiError } from "./errors.js";
import type { TokenSource } from "./token.js";

export const REQUEST_TIMEOUT_MS = 30_000;

export interface GraphqlError {
  message: string;
  path?: unknown;
  extensions?: Record<string, unknown>;
}

export interface GraphqlResult<T = Record<string, unknown>> {
  data: T | null;
  errors?: GraphqlError[];
}

export interface LinearClientDeps {
  tokens: TokenSource;
  fetch?: typeof fetch;
  /** Tests only. */
  apiOrigin?: string;
  timeoutMs?: number;
}

export class LinearClient {
  constructor(private readonly deps: LinearClientDeps) {}

  /** The data, or a throw naming what Linear said. For documents this server wrote. */
  async request<T>(document: string, variables: Record<string, unknown> = {}): Promise<T> {
    const result = await this.execute<T>(document, variables);
    if (result.errors?.length || result.data === null) throw this.graphqlFailure(200, result.errors ?? []);
    return result.data;
  }

  /** The whole answer, partial data and errors included. For documents a caller wrote. */
  async execute<T = Record<string, unknown>>(
    document: string,
    variables: Record<string, unknown> = {},
    operationName?: string,
  ): Promise<GraphqlResult<T>> {
    const token = await this.deps.tokens.get();
    const first = await this.post<T>(token, document, variables, operationName);
    if (!first.refused) return first.result;
    this.deps.tokens.invalidate(token);
    const second = await this.post<T>(await this.deps.tokens.get(), document, variables, operationName);
    if (second.refused) {
      throw new LinearApiError(
        "Linear refused a token it had just issued. The app may have been removed from the workspace, or another " +
          "process may be asking for tokens for the same app with different scopes, which revokes these.",
        401,
        "AUTHENTICATION_ERROR",
      );
    }
    return second.result;
  }

  private async post<T>(
    token: string,
    query: string,
    variables: Record<string, unknown>,
    operationName: string | undefined,
  ): Promise<{ refused: true } | { refused: false; result: GraphqlResult<T> }> {
    const timeoutMs = this.deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
    let res: Response;
    let text: string;
    try {
      res = await (this.deps.fetch ?? fetch)(`${this.deps.apiOrigin ?? API_ORIGIN}/graphql`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ query, variables, ...(operationName !== undefined ? { operationName } : {}) }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      throw new LinearApiError(
        timedOut
          ? `Linear did not answer within ${Math.round(timeoutMs / 1000)}s. A read is safe to retry. A write may ` +
              "still have been applied: read it back before sending it again."
          : `Linear could not be reached: ${this.deps.tokens.scrub(err instanceof Error ? err.message : String(err))}`,
        0,
      );
    }
    if (res.status === 401) return { refused: true };
    let body: { data?: unknown; errors?: unknown } | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") body = parsed as { data?: unknown; errors?: unknown };
    } catch {
      body = null;
    }
    const errors = Array.isArray(body?.errors) ? (body.errors as GraphqlError[]) : [];
    const data = (body?.data ?? null) as T | null;
    if (data === null && errors.some((e) => e?.extensions?.code === "AUTHENTICATION_ERROR")) return { refused: true };
    if (body === null || (!res.ok && data === null) || errors.some((e) => e?.extensions?.code === "RATELIMITED")) {
      throw this.graphqlFailure(res.status, errors, res.headers.get("retry-after"));
    }
    return { refused: false, result: { data, ...(errors.length > 0 ? { errors } : {}) } };
  }

  private graphqlFailure(status: number, errors: GraphqlError[], retryAfter: string | null = null): LinearApiError {
    const code = errors.map((e) => e?.extensions?.code).find((c): c is string => typeof c === "string");
    const said = errors.map(describe).filter((m) => m !== "").slice(0, 5).join("; ");
    // Scrubbed, THEN cut: cut first, half a secret could survive.
    const text = this.deps.tokens.scrub(said).slice(0, 1_000);
    if (status === 429 || code === "RATELIMITED") {
      const seconds = Number(retryAfter);
      const known = retryAfter !== null && Number.isFinite(seconds) && seconds >= 0;
      return new LinearApiError(
        `Linear's rate limit is reached${known ? `; retry in ${Math.ceil(seconds)}s` : ""}.${text ? ` ${text}` : ""}`,
        status,
        "RATELIMITED",
        known ? seconds * 1000 : 60_000,
      );
    }
    return new LinearApiError(
      `Linear answered with an error${status === 200 ? "" : ` (HTTP ${status})`}: ${text || "no details"}`,
      status,
      code,
    );
  }
}

/** Linear's message for a person when it sends one; it says more than `message`. */
function describe(e: GraphqlError): string {
  const shown = e?.extensions?.userPresentableMessage;
  const message = typeof e?.message === "string" ? e.message : "";
  return typeof shown === "string" && shown !== "" && shown !== message ? `${message} (${shown})` : message;
}
