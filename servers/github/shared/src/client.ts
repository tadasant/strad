/**
 * One GET to GitHub, as the App, about one configured repository.
 *
 * THERE IS NO OTHER VERB HERE, and no way to name a repository that is not
 * configured: a caller passes a {@link Repo}, and only `config.ts` makes one.
 */
import { rateLimited, rateLimitMs, renamed, type AppAuth } from "./auth.js";
import type { Repo } from "./config.js";
import { GitHubApiError, GitHubAuthError } from "./errors.js";

export interface Got<T> {
  /** True when GitHub answered 304 to `etag`: `data` is null. */
  unchanged: boolean;
  data: T | null;
  etag: string | null;
  /** GitHub says there is another page. */
  more: boolean;
}

export class GitHubClient {
  constructor(
    readonly auth: AppAuth,
    private readonly clock: () => number = Date.now,
  ) {}

  /** `path` is under the repository: `/issues/12`. */
  async get<T>(repo: Repo, path: string, query: Record<string, string | number> = {}): Promise<T> {
    return (await this.fetch<T>(repo, path, query)).data as T;
  }

  async fetch<T>(
    repo: Repo,
    path: string,
    query: Record<string, string | number> = {},
    etag: string | null = null,
  ): Promise<Got<T>> {
    const search = Object.entries(query)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join("&");
    const url = `/repos/${repo.owner}/${repo.name}${path}${search ? `?${search}` : ""}`;
    const extra: Record<string, string> = etag === null ? {} : { "if-none-match": etag };
    let token = await this.auth.token(repo);
    let answer = await this.auth.send("GET", url, token, extra);
    if (answer.status === 401) {
      this.auth.invalidate(repo, token);
      token = await this.auth.token(repo);
      answer = await this.auth.send("GET", url, token, extra);
    }
    const { status, headers, body } = answer;
    if (status === 304 && etag !== null) return { unchanged: true, data: null, etag, more: false };
    if (status === 200 && body !== null) {
      return {
        unchanged: false,
        data: body as T,
        etag: headers.get("etag"),
        more: /<[^>]*>;\s*rel="next"/.test(headers.get("link") ?? ""),
      };
    }
    const said = this.auth.said(body);
    const wait = rateLimitMs(status, headers, said, this.clock());
    if (wait !== null) throw rateLimited(status, wait, said);
    if (status === 401) {
      throw new GitHubAuthError(`GitHub refused a token it had just issued for ${repo.fullName}: ${said}`, status);
    }
    // An issue moved to another repository redirects too; that one has a number, and is `gone`.
    if (status === 301 && !/\/\d+/.test(path)) throw renamed(repo);
    throw new GitHubApiError(
      `GitHub answered HTTP ${status} for ${repo.fullName}${path}${said ? `: ${said}` : ""}`,
      status,
    );
  }
}

/** The thing asked for is not there: deleted, never there, or moved to another repository. */
export const gone = (err: unknown): boolean =>
  err instanceof GitHubApiError && !(err instanceof GitHubAuthError) && [301, 404, 410].includes(err.status);
