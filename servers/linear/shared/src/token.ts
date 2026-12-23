/**
 * The app's access token, minted and renewed here.
 *
 * Linear's `client_credentials` tokens last 30 days and come with no refresh
 * token, so renewal is minting another. Tokens with the SAME scopes coexist,
 * so a deploy overlap, or a second container, costs nothing. A request with
 * DIFFERENT scopes revokes the app's existing tokens, which is why one process
 * refuses to hold two scope sets for one app ({@link TokenSources}).
 *
 * WHEN ONE IS MINTED. On first use; once less than {@link RENEW_BEFORE_MS} is
 * left; and after Linear refuses the current one (`client.ts` calls
 * {@link TokenSource.invalidate}), because a token can be revoked early. A
 * renewal that fails while the current token still has life in it is retried
 * later and the current token is used.
 *
 * THE TOKEN AND THE CLIENT SECRET go to Linear's own origin and nowhere else.
 * {@link TokenSource.scrub} removes both from any text on its way out.
 */
import { createHash } from "node:crypto";
import { API_ORIGIN, ConfigError, ENV, type LinearConfig } from "./config.js";
import { LinearAuthError } from "./errors.js";

export const RENEW_BEFORE_MS = 24 * 60 * 60_000;
/** After a failed early renewal, the current token is used this long before another try. */
const RENEW_RETRY_MS = 5 * 60_000;
const TIMEOUT_MS = 20_000;
/** Past tokens still scrubbed: one can appear in an answer to a request that was in flight. */
const REMEMBERED_TOKENS = 5;
export const REDACTED = "[redacted]";

export interface TokenDeps {
  fetch?: typeof fetch;
  clock?: () => number;
  /** Tests only. */
  apiOrigin?: string;
}

interface Held {
  token: string;
  renewAt: number;
  expiresAt: number;
}

export class TokenSource {
  private held: Held | null = null;
  private minting: Promise<string> | null = null;
  private readonly minted: string[] = [];
  private readonly clock: () => number;

  constructor(
    readonly config: LinearConfig,
    private readonly deps: TokenDeps = {},
  ) {
    this.clock = deps.clock ?? Date.now;
  }

  /** When the held token expires, for status. Never the token. */
  get expiresAt(): number | null {
    return this.held?.expiresAt ?? null;
  }

  async get(): Promise<string> {
    const now = this.clock();
    const held = this.held;
    if (held && now < held.renewAt) return held.token;
    try {
      return await this.mint();
    } catch (err) {
      if (held && this.held === held && now < held.expiresAt) {
        held.renewAt = now + RENEW_RETRY_MS;
        return held.token;
      }
      throw err;
    }
  }

  /** Linear refused `token`. A no-op when another caller has already replaced it. */
  invalidate(token: string): void {
    if (this.held?.token === token) this.held = null;
  }

  /** Every caller waiting on a token shares one request for it. */
  private mint(): Promise<string> {
    this.minting ??= this.requestToken().finally(() => {
      this.minting = null;
    });
    return this.minting;
  }

  private async requestToken(): Promise<string> {
    const { clientId, clientSecret, scopes } = this.config;
    let res: Response;
    let text: string;
    try {
      res = await (this.deps.fetch ?? fetch)(`${this.deps.apiOrigin ?? API_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          scope: scopes,
          client_id: clientId,
          client_secret: clientSecret,
        }).toString(),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await res.text();
    } catch (err) {
      throw new LinearAuthError(
        this.scrub(`Linear's token endpoint could not be reached: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch {
      // Not JSON: a load balancer's page. The status is what is worth saying.
    }
    const token = body.access_token;
    if (!res.ok || typeof token !== "string" || token === "") {
      const said = [body.error_description, body.error].find((v) => typeof v === "string") as string | undefined;
      throw new LinearAuthError(
        this.scrub(
          `Linear refused to issue a token for the app (HTTP ${res.status}${said ? `: ${this.scrub(said).slice(0, 300)}` : ""}). ` +
            `Check ${ENV.clientId} and ${ENV.clientSecret}, that client credentials tokens are switched on for the ` +
            `app in Linear, and that ${ENV.scopes} ("${scopes}") lists only scopes an app may hold.`,
        ),
      );
    }
    const seconds = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3_600;
    const now = this.clock();
    const life = seconds * 1000;
    this.held = {
      token,
      expiresAt: now + life,
      // A short-lived token is renewed in its last tenth rather than at once.
      renewAt: now + life - Math.min(RENEW_BEFORE_MS, life / 10),
    };
    this.minted.unshift(token);
    this.minted.length = Math.min(this.minted.length, REMEMBERED_TOKENS);
    return token;
  }

  /** Removes the client secret and every remembered token from `text`. */
  scrub(text: string): string {
    return scrubValues(text, [this.config.clientSecret, ...this.minted]);
  }
}

/** Replaces each literal value. Too short a value would shred every message. */
export function scrubValues(text: string, values: readonly (string | undefined)[]): string {
  let out = text;
  for (const value of values) {
    if (value === undefined || value.length < 8) continue;
    out = out.split(value).join(REDACTED);
  }
  return out;
}

/**
 * The process's token sources: one per app, shared by every mount that uses
 * the app, so two slugs on one app mint one token.
 *
 * A SECOND SCOPE SET FOR ONE APP IS REFUSED. Each would revoke the other's
 * tokens on every mint, and both slugs would fail at random.
 */
export class TokenSources {
  private readonly byApp = new Map<string, { scopes: string; bySecret: Map<string, TokenSource> }>();

  for(config: LinearConfig, deps: TokenDeps = {}): TokenSource {
    let app = this.byApp.get(config.clientId);
    if (!app) {
      app = { scopes: config.scopes, bySecret: new Map() };
      this.byApp.set(config.clientId, app);
    }
    if (app.scopes !== config.scopes) {
      throw new ConfigError(
        `This Linear app is already used in this process with the scopes "${app.scopes}", and this server asks ` +
          `for "${config.scopes}". Linear revokes an app's tokens when its scope set changes, so every slug on ` +
          `one app needs the same ${ENV.scopes}.`,
      );
    }
    const key = createHash("sha256").update(config.clientSecret).digest("hex");
    let source = app.bySecret.get(key);
    if (!source) {
      source = new TokenSource(config, deps);
      app.bySecret.set(key, source);
    }
    return source;
  }
}
