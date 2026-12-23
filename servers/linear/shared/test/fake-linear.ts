/**
 * A fake Linear on a real port: the token endpoint and the GraphQL endpoint.
 *
 * GraphQL is executed for real, by graphql-js, against the part of Linear's
 * published schema in `linear-schema.graphql`. So a document is parsed,
 * validated and coerced as Linear would, and what is faked is the data.
 */
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { buildSchema, graphql } from "graphql";

const schema = buildSchema(readFileSync(new URL("./linear-schema.graphql", import.meta.url), "utf8"));

export const uuid = (n: number, kind = 0): string =>
  `${kind.toString(16).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

export const APP_USER = uuid(1, 0xa);
export const APP_RECORD = uuid(2, 0xa);
export const ADA = uuid(3, 0xa);
export const GRACE = uuid(4, 0xa);
export const OTHER_APP = uuid(5, 0xa);
export const ENG = uuid(1, 0xb);
export const OPS = uuid(2, 0xb);
export const CLIENT_ID = "client-id-0000000001";
export const CLIENT_SECRET = "client-secret-ffffffffffffffff";

type Rec = Record<string, any>;

/** Linear's comparators, as far as this server uses them. */
function test(value: any, cmp: Rec): boolean {
  return Object.entries(cmp).every(([op, want]) => {
    switch (op) {
      case "eq":
        return value === want;
      case "eqIgnoreCase":
        return String(value ?? "").toLowerCase() === want.toLowerCase();
      case "in":
        return want.includes(value);
      case "contains":
        return String(value ?? "").includes(want);
      case "containsIgnoreCase":
        return String(value ?? "").toLowerCase().includes(want.toLowerCase());
      case "gte":
        return Date.parse(value) >= Date.parse(want);
      case "gt":
        return Date.parse(value) > Date.parse(want);
      default:
        throw new Error(`the fake has no comparator ${op}`);
    }
  });
}

const COMPARED = new Set(["id", "key", "name", "email", "displayName", "type", "createdAt", "updatedAt", "searchableContent"]);

function matches(node: Rec | null | undefined, filter: Rec | null | undefined): boolean {
  if (!filter) return true;
  return Object.entries(filter).every(([key, want]) => {
    if (key === "and") return want.every((f: Rec) => matches(node, f));
    if (key === "or") return want.some((f: Rec) => matches(node, f));
    if (key === "null") return (node === null || node === undefined) === want;
    if (key === "some") throw new Error("some needs a list");
    if (!node) return false;
    const value = node[key];
    if (want.some) return (value ?? []).some((v: Rec) => matches(v, want.some));
    if (COMPARED.has(key)) return test(value, want);
    return matches(value, want);
  });
}

export class FakeLinear {
  private server: Server | null = null;
  origin = "";
  clock: () => number;

  /** What the token endpoint does. */
  tokenLife = 2_592_000;
  minted: { token: string; scope: string; expiresAt: number }[] = [];
  tokenRequests: URLSearchParams[] = [];
  refuseTokens: { status: number; body: unknown } | null = null;
  /** Answer the next GraphQL requests with this instead. */
  failNext: { status: number; body: unknown; headers?: Record<string, string> }[] = [];
  graphqlRequests: { query: string; variables: Rec; operationName?: string; token: string }[] = [];

  users: Rec[] = [
    { id: APP_USER, name: "Agent", displayName: "agent", email: "agent@oauthapp.linear.app", app: true, active: true, guest: false },
    { id: ADA, name: "Ada Lovelace", displayName: "ada", email: "ada@example.com", app: false, active: true, guest: false },
    { id: GRACE, name: "Grace Hopper", displayName: "grace", email: "grace@example.com", app: false, active: true, guest: false },
    { id: OTHER_APP, name: "Other bot", displayName: "bot", email: "bot@oauthapp.linear.app", app: true, active: true, guest: false },
  ];
  teams: Rec[] = [
    { id: ENG, key: "ENG", name: "Engineering", description: null },
    { id: OPS, key: "OPS", name: "Operations", description: null },
  ];
  states: Rec[] = [
    { id: uuid(1, 0xc), name: "Todo", type: "unstarted", position: 1, team: this.teams[0] },
    { id: uuid(2, 0xc), name: "In Progress", type: "started", position: 2, team: this.teams[0] },
    { id: uuid(3, 0xc), name: "Done", type: "completed", position: 3, team: this.teams[0] },
    { id: uuid(4, 0xc), name: "Done", type: "completed", position: 1, team: this.teams[1] },
  ];
  labels: Rec[] = [
    { id: uuid(1, 0xd), name: "Bug", color: "#ff0000", description: null, isGroup: false, parent: null, team: null },
    { id: uuid(2, 0xd), name: "Infra", color: "#00ff00", description: null, isGroup: false, parent: null, team: this.teams[0] },
    { id: uuid(3, 0xd), name: "Infra", color: "#0000ff", description: null, isGroup: false, parent: null, team: this.teams[1] },
  ];
  projectStatuses: Rec[] = [
    { id: uuid(1, 0xe), name: "Backlog", type: "backlog" },
    { id: uuid(2, 0xe), name: "In Progress", type: "started" },
  ];
  projects: Rec[] = [];
  issues: Rec[] = [];
  comments: Rec[] = [];
  views: Rec[] = [];
  reactions: Rec[] = [];
  /** Replication lag: nothing newer than this much ago is readable yet. */
  lagMs = 0;
  private seq = 100;

  constructor(clock: () => number = Date.now) {
    this.clock = clock;
  }

  private next(kind = 0xf): string {
    return uuid(this.seq++, kind);
  }
  private iso(ms = this.clock()): string {
    return new Date(ms).toISOString();
  }
  user(id: string): Rec {
    return this.users.find((u) => u.id === id)!;
  }

  // --- things that happen in the workspace ------------------------------------------

  issue(input: Rec = {}, by: string | null = ADA): Rec {
    const team = this.teams.find((t) => t.id === (input.teamId ?? ENG))!;
    const number = this.issues.length + 1;
    const at = this.iso();
    const issue: Rec = {
      id: this.next(),
      identifier: `${team.key}-${number}`,
      title: input.title ?? `Issue ${number}`,
      url: `https://linear.app/acme/issue/${team.key}-${number}`,
      description: input.description ?? null,
      priority: input.priority ?? 0,
      priorityLabel: "No priority",
      createdAt: at,
      updatedAt: at,
      team,
      state: this.states.find((s) => s.id === (input.stateId ?? uuid(1, 0xc)))!,
      project: this.projects.find((p) => p.id === input.projectId) ?? null,
      assignee: input.assigneeId ? this.user(input.assigneeId) : null,
      labelIds: input.labelIds ?? [],
      creator: by ? this.user(by) : null,
      botActor: null,
      externalUserCreator: null,
      history: [] as Rec[],
      branchName: "b",
      dueDate: input.dueDate ?? null,
      parentId: input.parentId ?? null,
    };
    this.issues.push(issue);
    return issue;
  }

  /** A change to an issue, with the history entry Linear records for it. */
  change(issue: Rec, entry: Rec, by: string | null = ADA, more: Rec = {}): Rec {
    const at = this.iso();
    const h: Rec = {
      id: this.next(),
      createdAt: at,
      updatedAt: at,
      actor: by ? this.user(by) : null,
      botActor: null,
      descriptionUpdatedBy: null,
      ...entry,
      ...more,
    };
    issue.history.push(h);
    issue.updatedAt = at;
    if (entry.toStateId) issue.state = this.states.find((s) => s.id === entry.toStateId)!;
    return h;
  }

  /** A comment about a passage of `issue`'s description: Linear hangs it off the text, not the issue. */
  passageComment(issue: Rec | null, body: string, by: string | null = ADA, more: Rec = {}): Rec {
    return this.comment(null, body, by, {
      documentContent: { id: uuid(1, 9), issue },
      documentContentId: uuid(1, 9),
      ...more,
    });
  }

  comment(issue: Rec | null, body: string, by: string | null = ADA, more: Rec = {}): Rec {
    const at = this.iso();
    const c: Rec = {
      id: this.next(),
      parentId: null,
      url: `${issue?.url ?? "https://linear.app/acme/doc"}#comment`,
      body,
      createdAt: at,
      updatedAt: at,
      user: by ? this.user(by) : null,
      botActor: null,
      externalUser: null,
      issue,
      issueId: issue?.id ?? null,
      documentContent: null,
      documentContentId: null,
      reactions: [],
      ...more,
    };
    this.comments.push(c);
    return c;
  }

  // --- the API ----------------------------------------------------------------------

  private visible(nodes: Rec[], key: "createdAt" | "updatedAt"): Rec[] {
    const horizon = this.clock() - this.lagMs;
    return this.lagMs === 0 ? nodes : nodes.filter((n) => Date.parse(n[key]) <= horizon);
  }

  /** Newest first, as Linear orders a connection read with `first`. */
  private connection(nodes: Rec[], args: Rec): Rec {
    const by = args.orderBy ?? "createdAt";
    const all = nodes
      .filter((n) => matches(n, args.filter))
      .map((n, i) => ({ n, i }))
      .sort((a, b) => Date.parse(b.n[by] ?? 0) - Date.parse(a.n[by] ?? 0) || b.i - a.i)
      .map(({ n }) => n);
    const from = args.after ? all.findIndex((n) => n.id === args.after) + 1 : 0;
    const slice = all.slice(from, from + (args.first ?? 50));
    return {
      nodes: slice,
      pageInfo: { hasNextPage: from + slice.length < all.length, endCursor: slice[slice.length - 1]?.id ?? null },
    };
  }

  private findIssue(id: string): Rec {
    const issue = this.issues.find((i) => i.id === id || i.identifier === id);
    if (!issue) throw new Error("Entity not found: Issue");
    return issue;
  }

  private shownIssue(i: Rec): Rec {
    return {
      ...i,
      labels: (a: Rec) => this.connection(this.labels.filter((l) => i.labelIds.includes(l.id)), a),
      history: (a: Rec) => this.connection(this.visible(i.history, "updatedAt"), a),
      comments: (a: Rec) => this.connection(this.comments.filter((c) => c.issueId === i.id), a),
      children: (a: Rec) => this.connection(this.issues.filter((x) => x.parentId === i.id || x.parentId === i.identifier), a),
      relations: { nodes: [] },
      attachments: { nodes: [] },
    };
  }
  private shownTeam = (t: Rec): Rec => ({
    ...t,
    states: (a: Rec) => this.connection(this.states.filter((s) => s.team.id === t.id), a),
    defaultIssueState: this.states.find((s) => s.team.id === t.id),
  });
  private shownProject = (p: Rec): Rec => ({
    ...p,
    teams: (a: Rec) => this.connection(this.teams.filter((t) => p.teamIds.includes(t.id)), a),
    members: { nodes: [] },
    projectMilestones: { nodes: [] },
  });
  private shownView = (v: Rec): Rec => {
    const effective = { layout: "list", fieldPriority: true, ...v.organization?.preferences, ...v.own?.preferences };
    return { ...v, viewPreferencesValues: effective, organizationViewPreferences: v.organization, userViewPreferences: v.own };
  };
  private mapped(connection: Rec, f: (n: Rec) => Rec): Rec {
    return { ...connection, nodes: connection.nodes.map(f) };
  }

  private root(): Rec {
    const me = () => this.user(APP_USER);
    return {
      viewer: me,
      organization: { id: uuid(1), name: "Acme", urlKey: "acme" },
      applicationInfo: ({ clientId }: Rec) => {
        if (clientId !== CLIENT_ID) throw new Error("Entity not found: Application");
        return { id: APP_RECORD, name: "Agent", clientId };
      },
      issues: (a: Rec) => {
        const nodes = this.visible(this.issues, "updatedAt").map((i) => ({
          ...i,
          labels: this.labels.filter((l) => i.labelIds.includes(l.id)),
          searchableContent: `${i.title} ${i.description ?? ""}`,
        }));
        return this.mapped(this.connection(nodes, a), (n) => this.shownIssue(this.findIssue(n.id)));
      },
      issue: ({ id }: Rec) => this.shownIssue(this.findIssue(id)),
      comments: (a: Rec) => this.connection(this.visible(this.comments, "createdAt"), a),
      comment: ({ id }: Rec) => {
        const c = this.comments.find((x) => x.id === id);
        if (!c) throw new Error("Entity not found: Comment");
        return c;
      },
      teams: (a: Rec) => this.mapped(this.connection(this.teams, a), this.shownTeam),
      users: (a: Rec) => this.connection(this.users, a),
      workflowStates: (a: Rec) => this.connection(this.states, a),
      issueLabels: (a: Rec) => this.connection(this.labels, a),
      projectStatuses: (a: Rec) => this.connection(this.projectStatuses, a),
      projects: (a: Rec) =>
        this.mapped(
          this.connection(
            this.projects.map((p) => ({ ...p, accessibleTeams: this.teams.filter((t) => p.teamIds.includes(t.id)) })),
            a,
          ),
          this.shownProject,
        ),
      project: ({ id }: Rec) => this.shownProject(this.projects.find((p) => p.id === id)!),
      customViews: (a: Rec) => this.connection(this.views, a),
      customView: ({ id }: Rec) => {
        const v = this.views.find((x) => x.id === id);
        if (!v) throw new Error("Entity not found: CustomView");
        return this.shownView(v);
      },
      cycles: { nodes: [] },
      webhooks: { nodes: [{ id: uuid(9), secret: this.webhookSecret }] },

      issueCreate: ({ input }: Rec) => ({ success: true, issue: this.shownIssue(this.issue(input, APP_USER)) }),
      issueUpdate: ({ id, input }: Rec) => {
        const issue = this.findIssue(id);
        const entry: Rec = {};
        if ("title" in input) Object.assign(entry, { fromTitle: issue.title, toTitle: (issue.title = input.title) });
        if ("stateId" in input) Object.assign(entry, { fromStateId: issue.state.id, toStateId: input.stateId });
        if ("assigneeId" in input) {
          entry.toAssigneeId = input.assigneeId;
          issue.assignee = input.assigneeId ? this.user(input.assigneeId) : null;
        }
        if (input.addedLabelIds) issue.labelIds = [...issue.labelIds, ...input.addedLabelIds];
        if (input.removedLabelIds) issue.labelIds = issue.labelIds.filter((l: string) => !input.removedLabelIds.includes(l));
        this.change(issue, entry, APP_USER);
        return { success: true, issue: this.shownIssue(issue) };
      },
      issueArchive: ({ id }: Rec) => {
        this.findIssue(id).archivedAt = this.iso();
        return { success: true };
      },
      commentCreate: ({ input }: Rec) => ({
        success: true,
        comment: this.comment(input.issueId ? this.findIssue(input.issueId) : null, input.body, input.createAsUser ? null : APP_USER, {
          parentId: input.parentId ?? null,
          documentContentId: input.documentContentId ?? null,
          ...(input.createAsUser
            ? { botActor: { id: "an-id-of-no-documented-kind", type: "oauthClient", subType: null, name: "Agent" } }
            : {}),
        }),
      }),
      commentUpdate: ({ id, input }: Rec) => {
        const c = this.comments.find((x) => x.id === id)!;
        Object.assign(c, input, { editedAt: this.iso() });
        return { success: true, comment: c };
      },
      commentDelete: ({ id }: Rec) => {
        this.comments = this.comments.filter((c) => c.id !== id);
        return { success: true, entityId: id };
      },
      reactionCreate: ({ input }: Rec) => {
        const r = { id: this.next(), emoji: input.emoji, user: me() };
        this.comments.find((c) => c.id === input.commentId)?.reactions.push(r);
        return { success: true, reaction: r };
      },
      reactionDelete: ({ id }: Rec) => {
        for (const c of this.comments) c.reactions = c.reactions.filter((r: Rec) => r.id !== id);
        return { success: true, entityId: id };
      },
      issueLabelCreate: ({ input }: Rec) => {
        const l = {
          id: this.next(),
          color: "#cccccc",
          description: null,
          isGroup: false,
          parent: null,
          ...input,
          team: this.teams.find((t) => t.id === input.teamId) ?? null,
        };
        this.labels.push(l);
        return { success: true, issueLabel: l };
      },
      issueLabelUpdate: ({ id, input }: Rec) => {
        const l = this.labels.find((x) => x.id === id)!;
        return { success: true, issueLabel: Object.assign(l, input) };
      },
      projectCreate: ({ input }: Rec) => {
        const p = {
          id: this.next(),
          url: "https://linear.app/acme/project/p",
          description: "",
          priority: 0,
          progress: 0,
          createdAt: this.iso(),
          updatedAt: this.iso(),
          ...input,
          status: this.projectStatuses.find((s) => s.id === input.statusId) ?? this.projectStatuses[0],
        };
        this.projects.push(p);
        return { success: true, project: this.shownProject(p) };
      },
      projectUpdate: ({ id, input }: Rec) => {
        const p = this.projects.find((x) => x.id === id)!;
        Object.assign(p, input);
        if (input.statusId) p.status = this.projectStatuses.find((s) => s.id === input.statusId);
        return { success: true, project: this.shownProject(p) };
      },
      customViewCreate: ({ input }: Rec) => {
        const v = {
          id: this.next(),
          slugId: "s",
          modelName: input.projectFilterData ? "Project" : "Issue",
          createdAt: this.iso(),
          updatedAt: this.iso(),
          owner: me(),
          shared: false,
          filterData: {},
          organization: null,
          own: null,
          ...input,
          team: null,
        };
        this.views.push(v);
        return { success: true, customView: v };
      },
      customViewUpdate: ({ id, input }: Rec) => {
        const v = this.views.find((x) => x.id === id)!;
        return { success: true, customView: Object.assign(v, input) };
      },
      viewPreferencesCreate: ({ input }: Rec) => {
        const saved = { id: this.next(), preferences: input.preferences };
        const v = this.views.find((x) => x.id === input.customViewId)!;
        v[input.type === "organization" ? "organization" : "own"] = saved;
        return { success: true, viewPreferences: saved };
      },
      // Replaces the stored set, as Linear documents.
      viewPreferencesUpdate: ({ id, input }: Rec) => {
        const saved = this.views.flatMap((v) => [v.organization, v.own]).find((p) => p?.id === id)!;
        saved.preferences = input.preferences;
        return { success: true, viewPreferences: saved };
      },
    };
  }

  webhookSecret = "whsec-of-the-fake-linear-0123456789";

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        void this.answer(req.url ?? "", req.headers.authorization ?? "", Buffer.concat(chunks).toString("utf8")).then((a) => {
          res.writeHead(a.status, { "content-type": "application/json", ...a.headers });
          res.end(JSON.stringify(a.body));
        });
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.origin = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((r) => this.server?.close(r));
  }

  /** Every token now held is refused from here on. */
  revokeAll(): void {
    this.minted = [];
  }

  private async answer(
    url: string,
    authorization: string,
    body: string,
  ): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
    if (url === "/oauth/token") {
      const form = new URLSearchParams(body);
      this.tokenRequests.push(form);
      if (this.refuseTokens) return this.refuseTokens;
      if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== CLIENT_SECRET) {
        return { status: 401, body: { error: "invalid_client", error_description: "Invalid client credentials" } };
      }
      const scope = form.get("scope")!;
      // Linear's rule: another scope set revokes what was issued before.
      if (this.minted.some((m) => m.scope !== scope)) this.minted = [];
      const token = `lin_oauth_${"x".repeat(20)}${this.tokenRequests.length}`;
      this.minted.push({ token, scope, expiresAt: this.clock() + this.tokenLife * 1000 });
      return {
        status: 200,
        body: { access_token: token, token_type: "Bearer", expires_in: this.tokenLife, scope: scope.replace(/,/g, " ") },
      };
    }
    if (url !== "/graphql") return { status: 404, body: {} };
    const token = authorization.replace(/^Bearer /, "");
    const { query, variables, operationName } = JSON.parse(body) as { query: string; variables: Rec; operationName?: string };
    this.graphqlRequests.push({ query, variables, token, ...(operationName ? { operationName } : {}) });
    const failure = this.failNext.shift();
    if (failure) return failure;
    if (!this.minted.some((m) => m.token === token && m.expiresAt > this.clock())) {
      return {
        status: 401,
        body: { errors: [{ message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR" } }] },
      };
    }
    const result = await graphql({ schema, source: query, variableValues: variables, operationName, rootValue: this.root() });
    return { status: result.data === undefined ? 400 : 200, body: result };
  }
}
