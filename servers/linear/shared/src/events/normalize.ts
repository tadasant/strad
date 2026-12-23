/**
 * What the ingest reads from Linear, and what an event says.
 *
 * WHO DID IT decides two things: the author a trigger can filter on, and
 * whether it is an event at all. The app's own comments and changes never are,
 * so a trigger cannot fire on its own reply.
 *
 * AN ISSUE UPDATE IS A HISTORY ENTRY. Linear records who changed what in
 * `issue.history`, and that is the only place a poll can read it: an issue
 * itself carries only its latest `updatedAt`. Linear GROUPS edits made close
 * together into one entry and revises it, so an entry's event id carries its
 * `updatedAt` too: a revised entry is a new event, and an unrevised one,
 * however often it is read, is the same event.
 */

export const COMMENT_CREATED = "comment_created";
export const ISSUE_CREATED = "issue_created";
export const ISSUE_UPDATED = "issue_updated";
export const EVENT_TYPES = [COMMENT_CREATED, ISSUE_CREATED, ISSUE_UPDATED] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const isEventType = (name: unknown): name is EventType => (EVENT_TYPES as readonly unknown[]).includes(name);

export const MAX_BODY_CHARS = 4_000;
export const MAX_TITLE_CHARS = 300;
/** History entries read with each issue. More than this in one window are paged separately. */
export const HISTORY_PAGE = 5;

// --- what is read -----------------------------------------------------------------

const ISSUE_REF = `id identifier url title team { id } project { id } state { type }`;
const ACTORS = `botActor { id type subType name }`;
const HISTORY = `
  nodes {
    id createdAt updatedAt
    actor { id name app }
    ${ACTORS}
    descriptionUpdatedBy { id name app }
    fromTitle toTitle updatedDescription
    fromStateId toStateId fromAssigneeId toAssigneeId
    fromDelegate { id } toDelegate { id }
    fromPriority toPriority fromEstimate toEstimate fromDueDate toDueDate
    fromProjectId toProjectId fromProjectMilestone { id } toProjectMilestone { id }
    fromCycleId toCycleId fromTeamId toTeamId fromParentId toParentId
    addedLabelIds removedLabelIds archived trashed
    fromSlaBreachesAt toSlaBreachesAt
    relationChanges { type }
    attachmentId addedToReleaseIds removedFromReleaseIds toConvertedProjectId
  }
  pageInfo { hasNextPage endCursor }`;

export const EVENT_DOCUMENTS = {
  /** Who the app is, so its own writes can be left out. */
  viewer: `query EventsViewer { viewer { id name } }`,
  /** The app's record id and name: how Linear credits a write made with \`createAsUser\`. */
  application: `query EventsApplication($clientId: String!) { applicationInfo(clientId: $clientId) { id name } }`,
  comments: `query EventsComments($since: DateTimeOrDuration!, $after: String) {
    comments(filter: { createdAt: { gte: $since }, or: [{ issue: { null: false } }, { documentContent: { null: false } }] }, first: 25, after: $after, orderBy: createdAt) {
      nodes {
        id parentId url createdAt body
        user { id name app }
        ${ACTORS}
        externalUser { id name }
        issue { ${ISSUE_REF} }
        documentContent { issue { ${ISSUE_REF} } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  issues: `query EventsIssues($since: DateTimeOrDuration!, $after: String) {
    issues(filter: { updatedAt: { gte: $since } }, first: 10, after: $after, orderBy: updatedAt, includeArchived: true) {
      nodes {
        ${ISSUE_REF}
        createdAt
        creator { id name app }
        ${ACTORS}
        externalUserCreator { id name }
        history(first: ${HISTORY_PAGE}, orderBy: updatedAt) { ${HISTORY} }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  history: `query EventsHistory($id: String!, $after: String) {
    issue(id: $id) { history(first: 50, after: $after, orderBy: updatedAt) { ${HISTORY} } }
  }`,
} as const;

export interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}
export interface Connection<T> {
  nodes: T[];
  pageInfo: PageInfo;
}
export interface UserRef {
  id: string;
  name: string;
  app: boolean;
}
export interface BotRef {
  id: string | null;
  type: string;
  subType: string | null;
  name: string | null;
}
export interface IssueRef {
  id: string;
  identifier: string;
  url: string;
  title: string;
  team: { id: string };
  project: { id: string } | null;
  state: { type: string };
}
export interface CommentNode {
  id: string;
  parentId: string | null;
  url: string;
  createdAt: string;
  body: string;
  user: UserRef | null;
  botActor: BotRef | null;
  externalUser: { id: string; name: string } | null;
  issue: IssueRef | null;
  /** Set instead of `issue` on a comment about a passage: an issue's description, or a document. */
  documentContent: { issue: IssueRef | null } | null;
}
export interface HistoryNode extends Record<string, unknown> {
  id: string;
  createdAt: string;
  updatedAt: string;
  actor: UserRef | null;
  botActor: BotRef | null;
  descriptionUpdatedBy: UserRef[] | null;
}
export interface IssueNode extends IssueRef {
  createdAt: string;
  creator: UserRef | null;
  botActor: BotRef | null;
  externalUserCreator: { id: string; name: string } | null;
  history: Connection<HistoryNode>;
}

// --- who did it -------------------------------------------------------------------

/** How Linear may name this app: its user, its OAuth record, its client id, or its name. */
export interface AppIdentity {
  ids: ReadonlySet<string>;
  name: string | null;
}

export type ActorType = "user" | "app" | "integration";
export interface Actor {
  id: string | null;
  type: ActorType | null;
  name: string | null;
}

interface Credited {
  user: UserRef | null;
  bot: BotRef | null;
  external?: { id: string; name: string } | null;
}

export function actorOf({ user, bot, external }: Credited): Actor {
  if (user) return { id: user.id, type: user.app ? "app" : "user", name: user.name };
  if (external) return { id: external.id, type: "integration", name: external.name };
  if (bot) return { id: bot.id, type: bot.type === "oauthClient" ? "app" : "integration", name: bot.name };
  return { id: null, type: null, name: null };
}

/**
 * True when this app is credited. Linear documents that a bot's id means
 * different things for different sources, so every id the app is known by is
 * compared, and an OAuth client that carries the app's own name counts too:
 * missing one of our own writes is a loop, and excluding another app of the
 * same name is not.
 */
export function isOwn({ user, bot }: Credited, app: AppIdentity): boolean {
  if (user) return app.ids.has(user.id);
  if (!bot) return false;
  if (bot.id !== null && app.ids.has(bot.id)) return true;
  return bot.type === "oauthClient" && app.name !== null && bot.name === app.name;
}

// --- events -----------------------------------------------------------------------

interface IssueFields {
  issue_id: string;
  issue_identifier: string;
  issue_url: string;
  issue_title: string;
  team_id: string;
  project_id: string | null;
  /** `triage`, `backlog`, `unstarted`, `started`, `completed`, `canceled`, `duplicate`: when read, not when it happened. */
  state_type: string;
}

export interface CommentCreatedData extends IssueFields {
  comment_id: string;
  parent_comment_id: string | null;
  comment_url: string;
  author_id: string | null;
  author_type: ActorType | null;
  author_name: string | null;
  created_at: string;
  body: string;
  body_truncated: boolean;
}

export interface IssueEventData extends IssueFields {
  actor_id: string | null;
  actor_type: ActorType | null;
  actor_name: string | null;
  changed_at: string;
  changed_fields: string[];
}

export interface StoredEvent {
  eventId: string;
  name: EventType;
  timestamp: string;
  data: CommentCreatedData | IssueEventData;
  seq: number;
}
export type NewEvent = Omit<StoredEvent, "seq">;

/** Cuts on a code point, so a surrogate pair is never split. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const at = /[\uD800-\uDBFF]/.test(text[max - 1]!) ? max - 1 : max;
  return text.slice(0, at);
}

function issueFields(issue: IssueRef): IssueFields {
  return {
    issue_id: issue.id,
    issue_identifier: issue.identifier,
    issue_url: issue.url,
    issue_title: cut(issue.title, MAX_TITLE_CHARS),
    team_id: issue.team.id,
    project_id: issue.project?.id ?? null,
    state_type: issue.state.type,
  };
}

/** Null for the app's own comment, and for a comment that is not on an issue. */
export function commentEvent(c: CommentNode, app: AppIdentity): NewEvent | null {
  const credited = { user: c.user, bot: c.botActor, external: c.externalUser };
  const issue = c.issue ?? c.documentContent?.issue;
  if (!issue || isOwn(credited, app)) return null;
  const author = actorOf(credited);
  const body = cut(c.body, MAX_BODY_CHARS);
  return {
    eventId: `linear:comment:${c.id}`,
    name: COMMENT_CREATED,
    timestamp: c.createdAt,
    data: {
      comment_id: c.id,
      parent_comment_id: c.parentId,
      comment_url: c.url,
      ...issueFields(issue),
      author_id: author.id,
      author_type: author.type,
      author_name: author.name,
      created_at: c.createdAt,
      body,
      body_truncated: body.length < c.body.length,
    },
  };
}

export function issueCreatedEvent(issue: IssueNode, app: AppIdentity): NewEvent | null {
  const credited = { user: issue.creator, bot: issue.botActor, external: issue.externalUserCreator };
  if (isOwn(credited, app)) return null;
  const actor = actorOf(credited);
  return {
    eventId: `linear:issue:${issue.id}`,
    name: ISSUE_CREATED,
    timestamp: issue.createdAt,
    data: {
      ...issueFields(issue),
      actor_id: actor.id,
      actor_type: actor.type,
      actor_name: actor.name,
      changed_at: issue.createdAt,
      changed_fields: [],
    },
  };
}

const PAIRS: readonly [string, string, string][] = [
  ["title", "fromTitle", "toTitle"],
  ["state", "fromStateId", "toStateId"],
  ["assignee", "fromAssigneeId", "toAssigneeId"],
  ["delegate", "fromDelegate", "toDelegate"],
  ["priority", "fromPriority", "toPriority"],
  ["estimate", "fromEstimate", "toEstimate"],
  ["due_date", "fromDueDate", "toDueDate"],
  ["project", "fromProjectId", "toProjectId"],
  ["project_milestone", "fromProjectMilestone", "toProjectMilestone"],
  ["cycle", "fromCycleId", "toCycleId"],
  ["team", "fromTeamId", "toTeamId"],
  ["parent", "fromParentId", "toParentId"],
  ["sla", "fromSlaBreachesAt", "toSlaBreachesAt"],
];

/** Every value `changed_fields` can hold. */
export const CHANGED_FIELDS: readonly string[] = [
  ...PAIRS.map(([name]) => name),
  "description",
  "labels",
  "archived",
  "trashed",
  "relations",
  "attachment",
  "releases",
  "converted_to_project",
];

export function changedFields(h: HistoryNode): string[] {
  const set = (key: string) => h[key] !== null && h[key] !== undefined;
  const some = (key: string) => Array.isArray(h[key]) && (h[key] as unknown[]).length > 0;
  const out = PAIRS.filter(([, from, to]) => set(from) || set(to)).map(([name]) => name);
  if (h.updatedDescription === true) out.push("description");
  if (some("addedLabelIds") || some("removedLabelIds")) out.push("labels");
  if (set("archived")) out.push("archived");
  if (set("trashed")) out.push("trashed");
  if (some("relationChanges")) out.push("relations");
  if (set("attachmentId")) out.push("attachment");
  if (some("addedToReleaseIds") || some("removedFromReleaseIds")) out.push("releases");
  if (set("toConvertedProjectId")) out.push("converted_to_project");
  return out;
}

/** An entry this soon after the issue describes the creation, which `issue_created` already said. */
const CREATION_WINDOW_MS = 1_000;

/** Null for a change the app had any part in, for the creation's own entry, and for an entry with no named field. */
export function issueUpdatedEvent(issue: IssueNode, h: HistoryNode, app: AppIdentity): NewEvent | null {
  if (Date.parse(h.updatedAt) <= Date.parse(issue.createdAt) + CREATION_WINDOW_MS) return null;
  const fields = changedFields(h);
  if (fields.length === 0) return null;
  const editors = h.descriptionUpdatedBy ?? [];
  // A description edit can be credited only to its editors.
  const credited: Credited = { user: h.actor ?? (h.botActor ? null : (editors[0] ?? null)), bot: h.botActor };
  // Linear groups one person's edit and ours into one entry and revises it, so
  // an entry we are anywhere in is ours: read as theirs, each of our edits would
  // be a new event in their name, and a trigger would answer itself.
  if (isOwn(credited, app) || editors.some((u) => app.ids.has(u.id))) return null;
  const actor = actorOf(credited);
  return {
    eventId: `linear:issue_history:${h.id}:${Date.parse(h.updatedAt)}`,
    name: ISSUE_UPDATED,
    timestamp: h.updatedAt,
    data: {
      ...issueFields(issue),
      actor_id: actor.id,
      actor_type: actor.type,
      actor_name: actor.name,
      changed_at: h.updatedAt,
      changed_fields: fields,
    },
  };
}
