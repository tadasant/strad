/**
 * A GitHub, over HTTP, for the parts this server uses. It verifies the App's
 * JWT with the public key, and enforces what a real installation token does:
 * one hour, the repositories and the permissions it was minted for. The shapes
 * and the quirks were read off api.github.com (see `src/events/normalize.ts`).
 */
import { createHash, createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const PRIVATE_KEY = pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
export const APP_ID = "424242";
export const APP_SLUG = "strad-events";

export interface User {
  login: string;
  type: string;
}
export const ADA: User = { login: "Ada", type: "User" };
export const GRACE: User = { login: "grace", type: "User" };
export const MALLORY: User = { login: "mallory", type: "User" };
export const CI_BOT: User = { login: "ci[bot]", type: "Bot" };
export const SELF: User = { login: `${APP_SLUG}[bot]`, type: "Bot" };

export interface FakeIssue extends Record<string, any> {
  number: number;
  repo: string;
}
interface Token {
  token: string;
  repos: string[];
  permissions: Record<string, string>;
  expires: number;
}
export interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  auth: string;
  status: number;
}
interface Canned {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

export class FakeGitHub {
  origin = "";
  readonly requests: Seen[] = [];
  /** Repository (lowercase) → installation id. */
  readonly installed = new Map<string, number>();
  readonly suspended = new Set<number>();
  /** What the App was granted. */
  granted: Record<string, string> = { metadata: "read", issues: "read", pull_requests: "read" };
  readonly tokens: Token[] = [];
  readonly issues: FakeIssue[] = [];
  readonly issueEvents: Record<string, any>[] = [];
  readonly comments: Record<string, any>[] = [];
  readonly reviewComments: Record<string, any>[] = [];
  readonly reviews: Record<string, any>[] = [];
  readonly renamed = new Set<string>();
  /** Answers for the next requests whose path matches, before anything else. */
  readonly fail: { match: RegExp; answer: Canned }[] = [];
  /** What is younger than this is not listed yet: replication lag. */
  lagMs = 0;
  slug = APP_SLUG;
  private nextId = 1_000;
  private server: Server | null = null;

  constructor(private readonly clock: () => number) {}

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((r) => this.server?.close(r));
  }

  // --- things that happen ---------------------------------------------------------

  issue(repo: string, over: Record<string, unknown> = {}, user: User | null = ADA): FakeIssue {
    const number = this.issues.filter((i) => i.repo === repo).length + 1;
    const pr = over.pull_request !== undefined;
    const issue: FakeIssue = {
      repo,
      number,
      html_url: `https://github.com/${repo}/${pr ? "pull" : "issues"}/${number}`,
      title: `Title ${number}`,
      body: `Body ${number}`,
      user,
      labels: [],
      state: "open",
      state_reason: null,
      created_at: iso(this.clock()),
      updated_at: iso(this.clock()),
      closed_at: null,
      closed_by: null,
      assignees: [],
      milestone: null,
      ...over,
    };
    this.issues.push(issue);
    return issue;
  }
  pull(repo: string, over: Record<string, unknown> = {}, user: User | null = ADA): FakeIssue {
    return this.issue(repo, { pull_request: { merged_at: null }, ...over }, user);
  }

  private stateChange(issue: FakeIssue, event: string, actor: User | null, reason?: string | null) {
    const e = {
      id: this.nextId++,
      repo: issue.repo,
      number: issue.number,
      event,
      actor,
      created_at: iso(this.clock()),
      at: this.clock(),
      ...(reason !== undefined ? { state_reason: reason } : {}),
    };
    this.issueEvents.unshift(e);
    return e;
  }
  /** GitHub names the reason on the issue, and on the event only when it is not "completed". */
  close(issue: FakeIssue, actor: User | null = ADA, reason = "completed") {
    const pr = Boolean(issue.pull_request);
    Object.assign(issue, { state: "closed", state_reason: pr ? null : reason, closed_by: actor });
    return this.stateChange(issue, "closed", actor, pr || reason === "completed" ? null : reason);
  }
  reopen(issue: FakeIssue, actor: User | null = ADA) {
    Object.assign(issue, { state: "open", state_reason: issue.pull_request ? null : "reopened", closed_by: null });
    return this.stateChange(issue, "reopened", actor, "reopened");
  }
  /** Two events: the merge, and then its close. */
  merge(pull: FakeIssue, actor: User | null = ADA) {
    pull.pull_request = { merged_at: iso(this.clock()) };
    Object.assign(pull, { state: "closed", closed_by: actor });
    const merged = this.stateChange(pull, "merged", actor);
    this.stateChange(pull, "closed", actor, null);
    return merged;
  }
  other(issue: FakeIssue, event: string) {
    return this.stateChange(issue, event, ADA);
  }
  comment(issue: FakeIssue, body: string, user: User | null = ADA, over: Record<string, unknown> = {}) {
    const id = this.nextId++;
    const c = {
      id,
      repo: issue.repo,
      number: issue.number,
      body,
      user,
      html_url: `${issue.html_url}#issuecomment-${id}`,
      issue_url: `${this.origin}/repos/${issue.repo}/issues/${issue.number}`,
      created_at: iso(this.clock()),
      updated_at: iso(this.clock()),
      at: this.clock(),
      performed_via_github_app: null,
      ...over,
    };
    this.comments.unshift(c);
    return c;
  }
  /** Drafted now, seen by nobody until {@link submit}. */
  draft(pull: FakeIssue, body: string, user: User = ADA) {
    const review = { id: this.nextId++, repo: pull.repo, number: pull.number, user, state: "PENDING", submitted_at: null as string | null, body: "", html_url: "r" };
    this.reviews.push(review);
    const id = this.nextId++;
    const c = {
      id,
      repo: pull.repo,
      number: pull.number,
      body,
      user,
      path: "src/a.ts",
      line: 3,
      html_url: `${pull.html_url}#discussion_r${id}`,
      pull_request_url: `${this.origin}/repos/${pull.repo}/pulls/${pull.number}`,
      pull_request_review_id: review.id,
      created_at: iso(this.clock()),
      updated_at: iso(this.clock()),
      at: this.clock(),
    };
    return { review, comment: c };
  }
  submit(d: { review: any; comment: any }, state = "COMMENTED", body = "") {
    Object.assign(d.review, { submitted_at: iso(this.clock()), state, body });
    Object.assign(d.comment, { updated_at: iso(this.clock()), at: this.clock() });
    this.reviewComments.unshift(d.comment);
    return d.comment;
  }
  reviewComment(pull: FakeIssue, body: string, user: User = ADA) {
    return this.submit(this.draft(pull, body, user));
  }
  edit(c: Record<string, any>, body: string) {
    Object.assign(c, { body, updated_at: iso(this.clock()) });
  }
  revokeAll(): void {
    for (const t of this.tokens) t.expires = 0;
  }
  reads(match: RegExp = /^\/repos\/[^/]+\/[^/]+\/(issues|pulls)/): Seen[] {
    return this.requests.filter((r) => match.test(r.path));
  }

  // --- HTTP -------------------------------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url!, this.origin);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const auth = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const seen: Seen = { method: req.method!, path: url.pathname, query: url.searchParams, auth, status: 0 };
    this.requests.push(seen);
    const i = this.fail.findIndex((f) => f.match.test(url.pathname));
    let out: Canned;
    if (i >= 0) out = this.fail.splice(i, 1)[0]!.answer;
    else {
      try {
        out = this.route(req.method!, url, auth, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null);
      } catch (err) {
        out = { status: 599, body: { message: `fake: ${String(err)}` } };
      }
    }
    const text = out.body === undefined ? "" : JSON.stringify(out.body);
    const headers: Record<string, string> = { "content-type": "application/json", ...out.headers };
    if (out.status === 200 && req.method === "GET") {
      headers.etag = `W/"${createHash("sha256").update(text).digest("hex")}"`;
      if (req.headers["if-none-match"] === headers.etag) {
        seen.status = 304;
        res.writeHead(304, headers).end();
        return;
      }
    }
    seen.status = out.status;
    res.writeHead(out.status, headers).end(text);
  }

  private route(method: string, url: URL, auth: string, body: any): Canned {
    const no = (status: number, message: string): Canned => ({ status, body: { message } });
    const jwt = auth.split(".");
    if (jwt.length === 3 && !auth.startsWith("ghs_")) {
      const claims = JSON.parse(Buffer.from(jwt[1]!, "base64url").toString());
      const now = this.clock() / 1000;
      const good =
        createVerify("RSA-SHA256").update(`${jwt[0]}.${jwt[1]}`).verify(pair.publicKey, jwt[2]!, "base64url") &&
        claims.iss === APP_ID && claims.iat <= now && claims.exp > now && claims.exp - claims.iat <= 600;
      if (!good) return no(401, "A JSON web token could not be decoded");
      if (url.pathname === "/app") return { status: 200, body: { id: Number(APP_ID), slug: this.slug, name: "Strad Events" } };
      const where = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url.pathname)?.[1];
      if (where) {
        if (this.renamed.has(where.toLowerCase())) return { status: 301, headers: { location: `${this.origin}/repositories/1/installation` } };
        const id = this.installed.get(where.toLowerCase());
        if (id === undefined) return no(404, "Not Found");
        return { status: 200, body: { id, suspended_at: this.suspended.has(id) ? iso(this.clock()) : null } };
      }
      const into = Number(/^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname)?.[1]);
      if (method === "POST" && into) {
        if (![...this.installed.values()].includes(into)) return no(404, "Not Found");
        const account = [...this.installed].find(([, id]) => id === into)![0].split("/")[0]!;
        const repos = (body.repositories as string[]).map((r) => `${account}/${r}`.toLowerCase());
        if (repos.some((r) => this.installed.get(r) !== into)) return no(422, "There is at least one repository that does not exist or is not accessible to the parent installation.");
        const over = Object.keys(body.permissions).find((p) => this.granted[p] === undefined);
        if (over) return no(422, "The permissions requested are not granted to this installation.");
        const token = { token: `ghs_${randomBytes(18).toString("hex")}`, repos, permissions: body.permissions, expires: this.clock() + 3_600_000 };
        this.tokens.push(token);
        return { status: 201, body: { token: token.token, expires_at: iso(token.expires) } };
      }
      return no(404, "Not Found");
    }

    const token = this.tokens.find((t) => t.token === auth);
    if (!token || token.expires <= this.clock()) return no(401, "Bad credentials");
    if (method !== "GET") return no(403, "Resource not accessible by integration");
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)$/.exec(url.pathname);
    if (!m) return no(404, "Not Found");
    const repo = m[1]!.toLowerCase();
    if (!token.repos.includes(repo)) return no(404, "Not Found");
    if (this.renamed.has(repo)) return { status: 301, headers: { location: `${this.origin}/repositories/1` }, body: { message: "Moved Permanently" } };
    const mine = (x: Record<string, any>) => x.repo.toLowerCase() === repo && !(x.at > this.clock() - this.lagMs);
    const path = m[2]!;
    const q = url.searchParams;
    const page = (all: unknown[]): Canned => {
      const per = Number(q.get("per_page") ?? 30);
      const at = Number(q.get("page") ?? 1);
      const more = all.length > per * at;
      return {
        status: 200,
        body: all.slice(per * (at - 1), per * at),
        headers: more ? { link: `<${this.origin}/x?page=${at + 1}>; rel="next", <${this.origin}/x?page=9>; rel="last"` } : {},
      };
    };
    const find = (n: string) => this.issues.find((i) => i.repo.toLowerCase() === repo && i.number === Number(n));
    const count = (list: Record<string, any>[], i: FakeIssue) => list.filter((c) => c.repo === i.repo && c.number === i.number).length;
    const shown = (i: FakeIssue) => ({ ...i, comments: count(this.comments, i) });
    const byUpdate = (a: any, b: any) => Date.parse(b.updated_at) - Date.parse(a.updated_at);

    if (path === "/issues/events") {
      return page(
        this.issueEvents.filter(mine).map((e) => {
          const issue = find(String(e.number));
          return { ...e, issue: issue ? shown(issue) : null };
        }),
      );
    }
    // The lists honour the order they are asked for, and GitHub's default is another.
    const ordered = (list: any[]) => {
      if (q.get("direction") !== "desc") return [...list].reverse();
      return q.get("sort") === "updated" ? [...list].sort(byUpdate) : list;
    };
    if (path === "/issues/comments") return page(ordered(this.comments.filter(mine)));
    if (path === "/pulls/comments") return page(ordered(this.reviewComments.filter(mine)));
    let hit: RegExpExecArray | null;
    if ((hit = /^\/issues\/(\d+)$/.exec(path))) {
      const issue = find(hit[1]!);
      if (issue?.transferred) return { status: 301, headers: { location: `${this.origin}/repositories/2/issues/1` }, body: { message: "Moved Permanently" } };
      return issue ? { status: 200, body: shown(issue) } : no(404, "Not Found");
    }
    if ((hit = /^\/(issues|pulls)\/(\d+)\/comments$/.exec(path))) {
      if (!find(hit[2]!)) return no(404, "Not Found");
      const from = Date.parse(q.get("since") ?? "1970-01-01T00:00:00Z");
      const list = (hit[1] === "issues" ? this.comments : this.reviewComments).filter(
        (c) => mine(c) && c.number === Number(hit![2]) && Date.parse(c.updated_at) >= from,
      );
      // An issue's own comments have no order but oldest first.
      return page(hit[1] === "pulls" ? ordered(list) : [...list].reverse());
    }
    if ((hit = /^\/pulls\/(\d+)(\/reviews(?:\/(\d+))?)?$/.exec(path))) {
      const pull = find(hit[1]!);
      if (!pull?.pull_request) return no(404, "Not Found");
      if (hit[3]) {
        const review = this.reviews.find((r) => r.id === Number(hit![3]) && r.number === pull.number);
        return review ? { status: 200, body: review } : no(404, "Not Found");
      }
      if (hit[2]) return page(this.reviews.filter((r) => r.repo === pull.repo && r.number === pull.number && r.submitted_at));
      const { pull_request, ...rest } = shown(pull);
      return {
        status: 200,
        body: {
          ...rest,
          merged: Boolean(pull_request.merged_at),
          merged_at: pull_request.merged_at,
          merged_by: pull_request.merged_at ? pull.closed_by : null,
          base: { ref: "main" },
          head: { ref: "fix", sha: "abc123", repo: { full_name: pull.repo } },
          commits: 1, additions: 2, deletions: 3, changed_files: 1,
          review_comments: count(this.reviewComments, pull),
        },
      };
    }
    return no(404, "Not Found");
  }
}
