/**
 * The App's identity, and a token for each repository.
 *
 * A TOKEN IS FOR ONE REPOSITORY AND THREE READ PERMISSIONS. The App signs a JWT
 * with its private key, asks which installation covers the repository, and mints
 * a token there narrowed to that repository and {@link PERMISSIONS}. So an App
 * that was given more, or installed on more, still hands out nothing else, and
 * repositories under different accounts need nothing special: each finds its own
 * installation, and one that is missing breaks no other.
 *
 * Tokens last an hour. One is replaced in its last {@link RENEW_BEFORE_MS}, and
 * when GitHub refuses it early. Everything here lives in memory.
 *
 * THE KEY NEVER LEAVES THE PROCESS. What goes to GitHub is a signature good for
 * ten minutes. {@link AppAuth.scrub} removes the key, the JWTs and the tokens
 * from any text on its way out.
 */
import { createSign } from "node:crypto";
import { API_ORIGIN, ENV, MAX_REPOS, type GitHubConfig, type Repo } from "./config.js";
import { GitHubApiError, GitHubAuthError } from "./errors.js";

export const PERMISSIONS = { metadata: "read", issues: "read", pull_requests: "read" } as const;
export const RENEW_BEFORE_MS = 5 * 60_000;
export const REQUEST_TIMEOUT_MS = 20_000;
/** GitHub allows ten minutes, and refuses an `iat` in its future: hence a minute back. */
const JWT_BACKDATE_S = 60;
const JWT_LIFE_S = 9 * 60;
/** Tokens scrubbed: every live one ({@link MAX_REPOS}), and the ones they replaced. */
const REMEMBERED_TOKENS = 3 * MAX_REPOS;
/** One is good for ten minutes. Kept apart, so a burst of them cannot push out a live token. */
const REMEMBERED_JWTS = 3 * MAX_REPOS;
const RATE_LIMIT_DEFAULT_MS = 60_000;
export const REDACTED = "[redacted]";

export interface HttpDeps {
  fetch?: typeof fetch;
  clock?: () => number;
  /** Tests only. */
  apiOrigin?: string;
  timeoutMs?: number;
}

export interface AppIdentity {
  id: number;
  slug: string;
}

export interface Answer {
  status: number;
  headers: Headers;
  body: unknown;
}

interface RepoAuth {
  installationId: number | null;
  token: string | null;
  expiresAt: number;
  pending: Promise<string> | null;
}

export class AppAuth {
  private readonly byRepo = new Map<string, RepoAuth>();
  private readonly tokens: string[] = [];
  private readonly jwts: string[] = [];
  private readonly clock: () => number;

  constructor(
    readonly config: GitHubConfig,
    private readonly deps: HttpDeps = {},
  ) {
    this.clock = deps.clock ?? Date.now;
  }

  /** Which App this is. Its comments are by the user `<slug>[bot]`. */
  async identity(): Promise<AppIdentity> {
    const { status, body, headers } = await this.asApp("GET", "/app");
    const app = body as Partial<AppIdentity> | null;
    if (status !== 200 || typeof app?.id !== "number" || typeof app.slug !== "string") {
      throw this.failure(status, headers, body, "GitHub would not say which App this is");
    }
    return { id: app.id, slug: app.slug };
  }

  async token(repo: Repo): Promise<string> {
    const held = this.entry(repo);
    if (held.token !== null && this.clock() < held.expiresAt - RENEW_BEFORE_MS) return held.token;
    // Everyone waiting on one repository's token shares one request for it.
    held.pending ??= this.mint(repo, held).finally(() => {
      held.pending = null;
    });
    return held.pending;
  }

  /** GitHub refused `token`. A no-op when another caller has already replaced it. */
  invalidate(repo: Repo, token: string): void {
    const held = this.entry(repo);
    if (held.token === token) held.token = null;
  }

  private entry(repo: Repo): RepoAuth {
    let held = this.byRepo.get(repo.key);
    if (!held) this.byRepo.set(repo.key, (held = { installationId: null, token: null, expiresAt: 0, pending: null }));
    return held;
  }

  private async mint(repo: Repo, held: RepoAuth): Promise<string> {
    const known = held.installationId;
    try {
      return await this.mintIn(known ?? (await this.findInstallation(repo)), repo, held);
    } catch (err) {
      held.installationId = null;
      // The App was uninstalled and installed again, which is another installation.
      if (known === null || !(err instanceof GitHubAuthError) || err.status !== 404) throw err;
      return this.mintIn(await this.findInstallation(repo), repo, held);
    }
  }

  private async findInstallation(repo: Repo): Promise<number> {
    const { status, body, headers } = await this.asApp("GET", `/repos/${repo.owner}/${repo.name}/installation`);
    const found = body as { id?: unknown; suspended_at?: unknown } | null;
    if (status === 301) throw renamed(repo);
    if (status === 404) {
      throw new GitHubAuthError(
        `The GitHub App is not installed on ${repo.fullName}, or was not granted that repository. An owner of ` +
          `"${repo.owner}" installs it from the App's page, or adds the repository to its installation.`,
        404,
      );
    }
    if (status !== 200 || typeof found?.id !== "number") {
      throw this.failure(status, headers, body, `GitHub would not say where the App is installed for ${repo.fullName}`);
    }
    if (found.suspended_at) {
      throw new GitHubAuthError(`The GitHub App's installation on "${repo.owner}" is suspended.`, 403);
    }
    return found.id;
  }

  private async mintIn(installationId: number, repo: Repo, held: RepoAuth): Promise<string> {
    const { status, body, headers } = await this.asApp("POST", `/app/installations/${installationId}/access_tokens`, {
      repositories: [repo.name],
      permissions: PERMISSIONS,
    });
    const made = body as { token?: unknown; expires_at?: unknown } | null;
    if (typeof made?.token === "string") remember(this.tokens, made.token, REMEMBERED_TOKENS);
    if (status !== 201 || typeof made?.token !== "string") {
      throw this.failure(
        status,
        headers,
        body,
        `GitHub would not issue a token for ${repo.fullName}` +
          (status === 422 ? ". The App needs read access to metadata, issues and pull requests" : ""),
      );
    }
    const expires = Date.parse(String(made.expires_at));
    held.installationId = installationId;
    held.token = made.token;
    held.expiresAt = Number.isFinite(expires) ? expires : this.clock() + 60 * 60_000;
    return made.token;
  }

  private jwt(): string {
    const now = Math.floor(this.clock() / 1000);
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const signed = `${part({ alg: "RS256", typ: "JWT" })}.${part({
      iat: now - JWT_BACKDATE_S,
      exp: now + JWT_LIFE_S,
      iss: this.config.appId,
    })}`;
    const jwt = `${signed}.${createSign("RSA-SHA256").update(signed).sign(this.config.privateKey, "base64url")}`;
    remember(this.jwts, jwt, REMEMBERED_JWTS);
    return jwt;
  }

  private asApp(method: string, path: string, body?: unknown): Promise<Answer> {
    return this.send(method, path, this.jwt(), {}, body);
  }

  /** One request to GitHub's own origin. A redirect is an answer, never followed. */
  async send(
    method: string,
    path: string,
    bearer: string,
    extra: Record<string, string> = {},
    body?: unknown,
  ): Promise<Answer> {
    const timeoutMs = this.deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
    try {
      const res = await (this.deps.fetch ?? fetch)(`${this.deps.apiOrigin ?? API_ORIGIN}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "strad-github",
          authorization: `Bearer ${bearer}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...extra,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = text === "" ? null : JSON.parse(text);
      } catch {
        // Not JSON: a proxy's page. The status is what is worth saying.
      }
      return { status: res.status, headers: res.headers, body: parsed };
    } catch (err) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      throw new GitHubApiError(
        timedOut
          ? `GitHub did not answer within ${Math.round(timeoutMs / 1000)}s. Safe to retry.`
          : `GitHub could not be reached: ${this.scrub(err instanceof Error ? err.message : String(err))}`,
        0,
      );
    }
  }

  /** The error for an answer to a request the App itself made. */
  private failure(status: number, headers: Headers, body: unknown, what: string): GitHubApiError {
    const said = this.said(body);
    const wait = rateLimitMs(status, headers, said, this.clock());
    if (wait !== null) return rateLimited(status, wait, said);
    const check = status === 401 ? ` Check that ${ENV.appId} and ${ENV.privateKey} belong to the same App.` : "";
    return new GitHubAuthError(`${what} (HTTP ${status}${said ? `: ${said}` : ""}).${check}`, status);
  }

  /** GitHub's own message, scrubbed and THEN cut: cut first, half a secret could survive. */
  said(body: unknown): string {
    const message = (body as { message?: unknown } | null)?.message;
    return typeof message === "string" ? this.scrub(message).slice(0, 300) : "";
  }

  scrub(text: string): string {
    return scrubValues(text, [...this.config.privateKeyTexts, ...this.tokens, ...this.jwts]);
  }
}

function remember(list: string[], secret: string, most: number): void {
  list.unshift(secret);
  list.length = Math.min(list.length, most);
}

export function renamed(repo: Repo): GitHubAuthError {
  return new GitHubAuthError(
    `${repo.fullName} was renamed or moved. Put its new name in ${ENV.repos}: this server does not follow it, ` +
      "because the new name is not in the configuration.",
    301,
  );
}

export function rateLimited(status: number, waitMs: number, said: string): GitHubApiError {
  return new GitHubApiError(
    `GitHub's rate limit is reached; retry in ${Math.ceil(waitMs / 1000)}s.${said ? ` ${said}` : ""}`,
    status,
    waitMs,
  );
}

/** How long to wait, when the answer is a rate limit (primary or secondary), or null. */
export function rateLimitMs(status: number, headers: Headers, said: string, now: number): number | null {
  if (status !== 403 && status !== 429) return null;
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null && /^\d+$/.test(retryAfter)) return Math.max(1, Number(retryAfter)) * 1000;
  if (headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
    return Number.isFinite(reset) && reset > now ? reset - now : RATE_LIMIT_DEFAULT_MS;
  }
  return status === 429 || /rate limit/i.test(said) ? RATE_LIMIT_DEFAULT_MS : null;
}

/**
 * Replaces each literal value, and what it looks like inside JSON: a PEM's
 * newlines are escaped by the time a result is text. Too short a value would
 * shred every message.
 */
export function scrubValues(text: string, values: readonly (string | undefined)[]): string {
  let out = text;
  for (const value of values) {
    if (value === undefined || value.length < 8) continue;
    for (const form of new Set([value, JSON.stringify(value).slice(1, -1)])) out = out.split(form).join(REDACTED);
  }
  return out;
}
