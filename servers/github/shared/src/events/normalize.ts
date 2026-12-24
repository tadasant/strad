/**
 * What the ingest reads from GitHub, and what an event says.
 *
 * AN EVENT'S ID IS GITHUB'S OWN: the issue event, the comment, or the review
 * comment it is about. Reading the same change twice, by the poll or because the
 * App's webhook asked for it, is therefore one event.
 *
 * MEASURED ON PUBLIC REPOSITORIES (2026-12), and not what the documentation says:
 *   - A close as "completed" has `state_reason: null` on its issue event. The
 *     other reasons are named there.
 *   - A merge is two issue events, `merged` and then `closed`, up to a second
 *     apart, with `merged_at` never later than the `closed` one.
 *   - A review comment's `created_at` is when it was DRAFTED. It is visible to
 *     others only once its review is submitted, which can be much later, so the
 *     review's `submitted_at` is when it happened.
 */
import type { AppIdentity } from "../auth.js";
import type { Repo } from "../config.js";

export const ISSUE_CLOSED = "issue_closed";
export const ISSUE_REOPENED = "issue_reopened";
export const ISSUE_COMMENTED = "issue_commented";
export const PULL_REQUEST_COMMENTED = "pull_request_commented";
export const PULL_REQUEST_MERGED = "pull_request_merged";
export const PULL_REQUEST_CLOSED = "pull_request_closed";
export const EVENT_TYPES = [
  ISSUE_CLOSED,
  ISSUE_REOPENED,
  ISSUE_COMMENTED,
  PULL_REQUEST_COMMENTED,
  PULL_REQUEST_MERGED,
  PULL_REQUEST_CLOSED,
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const isEventType = (name: unknown): name is EventType => (EVENT_TYPES as readonly unknown[]).includes(name);

export const MAX_BODY_CHARS = 4_000;
export const MAX_TITLE_CHARS = 300;

// --- what is read -----------------------------------------------------------------

export interface UserNode {
  login: string;
  /** `User`, `Bot`, `Organization` or `Mannequin`. */
  type: string;
}
export interface IssueNode {
  number: number;
  html_url: string;
  title: string;
  user: UserNode | null;
  labels: (string | { name?: string | null })[];
  state: string;
  state_reason?: string | null;
  /** Present on a pull request, which is an issue too. */
  pull_request?: { merged_at?: string | null } | null;
}
export interface IssueEventNode {
  id: number;
  event: string;
  created_at: string;
  actor: UserNode | null;
  state_reason?: string | null;
  issue?: IssueNode | null;
}
interface CommentFields {
  id: number;
  html_url: string;
  user: UserNode | null;
  body?: string | null;
  created_at: string;
  updated_at: string;
}
export interface IssueCommentNode extends CommentFields {
  issue_url: string;
  performed_via_github_app?: { id: number } | null;
}
export interface ReviewCommentNode extends CommentFields {
  pull_request_url: string;
  pull_request_review_id: number | null;
}

// --- who did it -------------------------------------------------------------------

/**
 * True for the App's own comment. It writes as `<slug>[bot]`; written for a
 * person who authorized it, the comment is theirs and names the App beside
 * them, and it is still what the App said.
 *
 * GitHub names the App on conversation comments only. A comment on a DIFF that
 * the App wrote with a person's authorization is that person's, and nothing in
 * GitHub's REST API tells it from their own (`HACKS.md` #203).
 */
export function isOwn(c: IssueCommentNode | ReviewCommentNode, app: AppIdentity): boolean {
  const via = "performed_via_github_app" in c ? c.performed_via_github_app : null;
  return via?.id === app.id || c.user?.login.toLowerCase() === `${app.slug}[bot]`.toLowerCase();
}

// --- events -----------------------------------------------------------------------

export interface EventData {
  repository: string;
  number: number;
  url: string;
  title: string;
  author_login: string | null;
  author_type: string | null;
  actor_login: string | null;
  actor_type: string | null;
  labels: string[];
  state: string;
  state_reason: string | null;
  occurred_at: string;
  /** Pull request events only. */
  merged?: boolean;
  /** Comment events only, from here down. */
  comment_id?: number;
  comment_url?: string;
  comment_kind?: "conversation" | "review";
  body?: string;
  body_truncated?: boolean;
}

export interface StoredEvent {
  eventId: string;
  name: EventType;
  timestamp: string;
  data: EventData;
  seq: number;
}
export type NewEvent = Omit<StoredEvent, "seq">;

/** Cuts on a code point, so a surrogate pair is never split. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const at = /[\uD800-\uDBFF]/.test(text[max - 1]!) ? max - 1 : max;
  return text.slice(0, at);
}

export const labelNames = (labels: IssueNode["labels"]): string[] =>
  labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter((l) => l !== "");

function fields(repo: Repo, issue: IssueNode, actor: UserNode | null, at: string): EventData {
  return {
    repository: repo.fullName,
    number: issue.number,
    url: issue.html_url,
    title: cut(issue.title, MAX_TITLE_CHARS),
    author_login: issue.user?.login ?? null,
    author_type: issue.user?.type ?? null,
    actor_login: actor?.login ?? null,
    actor_type: actor?.type ?? null,
    labels: labelNames(issue.labels),
    state: issue.state,
    state_reason: issue.state_reason ?? null,
    occurred_at: at,
    ...(issue.pull_request ? { merged: Boolean(issue.pull_request.merged_at) } : {}),
  };
}

export const issueEventId = (id: number): string => `github:issue_event:${id}`;
export const commentEventId = (id: number): string => `github:issue_comment:${id}`;
export const reviewCommentEventId = (id: number): string => `github:review_comment:${id}`;

/**
 * Null for everything but a close, a reopened ISSUE and a merge. `merged` is the
 * numbers of the pull requests with a `merged` event in the same read.
 */
export function stateEvent(repo: Repo, e: IssueEventNode, merged: ReadonlySet<number>): NewEvent | null {
  const { issue } = e;
  if (!issue) return null;
  const pr = issue.pull_request;
  let name: EventType;
  let state: Partial<EventData>;
  if (e.event === "merged" && pr) {
    name = PULL_REQUEST_MERGED;
    state = { state: "closed", state_reason: null, merged: true };
  } else if (e.event === "closed" && pr) {
    // The merge's own close. Nothing reopens a merged pull request, so a close
    // from before the merge is a real one that was reopened since.
    const mergedAt = pr.merged_at;
    if (mergedAt ? Date.parse(e.created_at) >= Date.parse(mergedAt) : merged.has(issue.number)) return null;
    name = PULL_REQUEST_CLOSED;
    state = { state: "closed", state_reason: null, merged: false };
  } else if (e.event === "closed") {
    name = ISSUE_CLOSED;
    state = { state: "closed", state_reason: e.state_reason ?? "completed" };
  } else if (e.event === "reopened" && !pr) {
    name = ISSUE_REOPENED;
    state = { state: "open", state_reason: "reopened" };
  } else {
    return null;
  }
  return {
    eventId: issueEventId(e.id),
    name,
    timestamp: e.created_at,
    // The state the event says, not the one at the time of reading.
    data: { ...fields(repo, issue, e.actor, e.created_at), ...state },
  };
}

export function commentEvent(
  repo: Repo,
  issue: IssueNode,
  c: CommentFields,
  kind: "conversation" | "review",
  at: string,
): NewEvent {
  const text = c.body ?? "";
  const body = cut(text, MAX_BODY_CHARS);
  return {
    eventId: kind === "review" ? reviewCommentEventId(c.id) : commentEventId(c.id),
    name: issue.pull_request ? PULL_REQUEST_COMMENTED : ISSUE_COMMENTED,
    timestamp: at,
    data: {
      ...fields(repo, issue, c.user, at),
      comment_id: c.id,
      comment_url: c.html_url,
      comment_kind: kind,
      body,
      body_truncated: body.length < text.length,
    },
  };
}

/** The number at the end of an issue or pull request API URL. */
export function numberIn(url: string): number | null {
  const m = /\/(\d+)$/.exec(url);
  return m ? Number(m[1]) : null;
}
