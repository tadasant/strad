import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { READ_TOOL_NAMES } from "../src/tools.js";
import { ADA, APP_USER, ENG, GRACE, uuid } from "./fake-linear.js";
import { APP_ENV, ok, refused, stopFakes, world, type World } from "./harness.js";

afterAll(stopFakes);

describe("the surface", () => {
  it("lists 28 tools, 13 of them reads, with or without credentials", async () => {
    for (const env of [APP_ENV, {}]) {
      const { mcp } = await world({ env });
      const { tools } = await mcp.listTools();
      expect(tools).toHaveLength(28);
      expect(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name)).toEqual([...READ_TOOL_NAMES]);
      for (const t of tools) {
        expect(t.inputSchema.additionalProperties, t.name).toBe(false);
        expect(t.name.length, t.name).toBeLessThan(25);
      }
    }
    expect(READ_TOOL_NAMES).toHaveLength(13);
    expect(READ_TOOL_NAMES).not.toContain("mutate_graphql");
  });

  it("names what is missing when it is not configured", async () => {
    const { mcp, mount } = await world({ env: { LINEAR_CLIENT_ID: "x" } });
    expect(mount.missing).toEqual(["LINEAR_CLIENT_SECRET"]);
    expect(await refused(mcp, "list_issues")).toContain("LINEAR_CLIENT_SECRET is not set");
    expect((await ok(mcp, "get_events_status")).state).toBe("not_configured");
  });

  it("refuses an argument it does not know, by name", async () => {
    const { mcp, fake } = await world();
    expect(await refused(mcp, "list_issues", { assigned_to: "ada" })).toContain("assigned_to");
    expect(fake.graphqlRequests).toHaveLength(0);
  });
});

describe("no read tool can write", () => {
  it("sends only queries, whatever it is given", async () => {
    const { mcp, fake } = await world();
    const issue = fake.issue();
    fake.views.push({ id: uuid(1, 7), slugId: "s", name: "V", modelName: "Issue", shared: true, filterData: {}, owner: fake.user(ADA), createdAt: issue.createdAt, updatedAt: issue.updatedAt });
    fake.projects.push({ id: uuid(1, 8), name: "P", url: "u", description: "", priority: 0, progress: 0, createdAt: issue.createdAt, updatedAt: issue.updatedAt, teamIds: [ENG], status: fake.projectStatuses[0] });
    const args: Record<string, Record<string, unknown>> = {
      get_issue: { issue: issue.identifier },
      list_comments: { issue: issue.identifier },
      get_project: { project: "P" },
      get_custom_view: { view_id: uuid(1, 7) },
      query_graphql: { query: "{ viewer { id } }" },
    };
    for (const name of READ_TOOL_NAMES) await ok(mcp, name, args[name] ?? {});
    expect(fake.graphqlRequests.length).toBeGreaterThan(10);
    for (const r of fake.graphqlRequests) expect(r.query.trim()).toMatch(/^(query|\{)/);
  });

  it("refuses a mutation through query_graphql before anything is sent", async () => {
    const { mcp, fake } = await world();
    const issue = fake.issue();
    const query = `query Safe { viewer { id } } mutation Not { issueArchive(id: "${issue.id}") { success } }`;
    for (const operation_name of ["Safe", "Not", undefined]) {
      expect(await refused(mcp, "query_graphql", { query, operation_name })).toContain("contains a mutation");
    }
    expect(fake.graphqlRequests).toHaveLength(0);
    expect(issue.archivedAt).toBeUndefined();
    // The same mutation, through the tool made for it.
    const done = await ok(mcp, "mutate_graphql", {
      mutation: "mutation($id: String!) { issueArchive(id: $id) { success } }",
      variables: { id: issue.id },
    });
    expect(done).toEqual({ data: { issueArchive: { success: true } } });
    expect(issue.archivedAt).toBeDefined();
  });

  it("returns partial data with its errors, and a wrong field as Linear's own message", async () => {
    const { mcp } = await world();
    const partial = await ok(mcp, "query_graphql", { query: '{ viewer { id } cycles(first: 1) { nodes { id } } }' });
    expect(partial.data.viewer.id).toBe(APP_USER);
    expect(await refused(mcp, "query_graphql", { query: "{ viewer { nope } }" })).toContain('Cannot query field "nope"');
  });
});

describe("issues", () => {
  let w: World;
  beforeAll(async () => {
    w = await world();
  });

  it("creates one by names, as the app", async () => {
    const { issue } = await ok(w.mcp, "create_issue", {
      team: "eng",
      title: "Broken login",
      description: "It is",
      state: "in progress",
      assignee: "ada@example.com",
      labels: ["bug", "Infra"],
      priority: 1,
    });
    expect(issue).toMatchObject({
      identifier: "ENG-1",
      state: { name: "In Progress" },
      assignee: { id: ADA },
      labels: [{ name: "Infra" }, { name: "Bug" }],
    });
    // The team's own Infra label, not the other team's.
    expect(w.fake.issues[0]!.labelIds).toEqual([uuid(1, 0xd), uuid(2, 0xd)]);
    expect(w.fake.issues[0]!.creator.id).toBe(APP_USER);
  });

  it("says what a name could be when it matches nothing", async () => {
    expect(await refused(w.mcp, "create_issue", { team: "NOPE", title: "x" })).toContain('No team matches "NOPE"');
    expect(await refused(w.mcp, "update_issue", { issue: "ENG-1", state: "Shipped" })).toContain("Shipped");
    expect(await refused(w.mcp, "update_issue", { issue: "ENG-1", add_labels: ["nope"] })).toContain("nope");
  });

  it("lists by filters that all have to hold", async () => {
    w.fake.issue({ title: "Another", assigneeId: GRACE }, GRACE);
    const list = async (args: Record<string, unknown>) =>
      (await ok(w.mcp, "list_issues", args)).issues.map((i: { identifier: string }) => i.identifier);
    expect(await list({})).toEqual(["ENG-2", "ENG-1"]);
    expect(await list({ team: "ENG", assignee: "Grace Hopper" })).toEqual(["ENG-2"]);
    expect(await list({ state_types: ["started"], label: "BUG" })).toEqual(["ENG-1"]);
    expect(await list({ text: "login", assignee: "none" })).toEqual([]);
    expect(await list({ filter: { title: undefined, id: { eq: w.fake.issues[0]!.id } } })).toEqual(["ENG-1"]);
    const first = await ok(w.mcp, "list_issues", { limit: 1 });
    expect(first.next_cursor).not.toBeNull();
    expect(await list({ limit: 1, cursor: first.next_cursor })).toEqual(["ENG-1"]);
  });

  it("updates only what is passed, and null clears", async () => {
    await ok(w.mcp, "update_issue", { issue: "ENG-1", state: "Done", assignee: null, remove_labels: ["Bug"] });
    const sent = w.fake.graphqlRequests.at(-1)!.variables;
    expect(sent).toEqual({
      id: "ENG-1",
      input: { stateId: uuid(3, 0xc), assigneeId: null, removedLabelIds: [uuid(1, 0xd)] },
    });
    expect(await refused(w.mcp, "update_issue", { issue: "ENG-1" })).toContain("Nothing to change");
  });

  it("reads one with its comments", async () => {
    w.fake.comment(w.fake.issues[0]!, "first");
    const got = await ok(w.mcp, "get_issue", { issue: "ENG-1" });
    expect(got).toMatchObject({ description: "It is", comments: [{ body: "first", user: { id: ADA } }], children: [] });
  });
});

describe("comments and reactions", () => {
  it("replies under the thread's first comment, whichever comment is answered", async () => {
    const { mcp, fake } = await world();
    const issue = fake.issue();
    const root = fake.comment(issue, "root");
    const reply = fake.comment(issue, "reply", GRACE, { parentId: root.id });
    const { comment } = await ok(mcp, "create_comment", { reply_to: reply.id, body: "me too" });
    expect(comment).toMatchObject({ parentId: root.id, issue: { identifier: "ENG-1" } });
    await ok(mcp, "create_comment", { issue: "ENG-1", body: "a new thread" });
    expect(fake.comments.at(-1)!.parentId).toBeNull();
    expect(await refused(mcp, "create_comment", { body: "x" })).toContain("reply_to");
    expect(await refused(mcp, "create_comment", { issue: "ENG-1", reply_to: root.id, body: "x" })).toContain("not both");
    const other = fake.comment(null, "on a project");
    expect(await refused(mcp, "create_comment", { reply_to: other.id, body: "x" })).toContain("mutate_graphql");
  });

  it("edits, deletes, reacts and takes a reaction back", async () => {
    const { mcp, fake } = await world();
    const c = fake.comment(fake.issue(), "hi", APP_USER);
    await ok(mcp, "update_comment", { comment_id: c.id, body: "hello" });
    const { reaction } = await ok(mcp, "add_reaction", { comment_id: c.id, emoji: ":eyes:" });
    expect(reaction.emoji).toBe("eyes");
    const { comments } = await ok(mcp, "list_comments", { issue: "ENG-1" });
    expect(comments).toMatchObject([{ body: "hello", reactions: [{ id: reaction.id }] }]);
    await ok(mcp, "remove_reaction", { reaction_id: reaction.id });
    expect(c.reactions).toEqual([]);
    expect(await ok(mcp, "delete_comment", { comment_id: c.id })).toEqual({ deleted: c.id });
    expect(fake.comments).toEqual([]);
  });
});

describe("projects, labels and users", () => {
  it("creates and updates a project by names", async () => {
    const { mcp, fake } = await world();
    const { project } = await ok(mcp, "create_project", { name: "Launch", teams: ["ENG", "OPS"], status: "in progress" });
    expect(project).toMatchObject({ status: { type: "started" }, teams: [{ key: "OPS" }, { key: "ENG" }] });
    await ok(mcp, "update_project", { project: "launch", lead: "ada", target_date: null });
    expect(fake.graphqlRequests.at(-1)!.variables.input).toEqual({ leadId: ADA, targetDate: null });
    expect(await refused(mcp, "update_project", { project: "launch", content: "" })).toContain("keeps the old one");
    expect(await refused(mcp, "update_project", { project: "launch", status: "Nope" })).toContain("In Progress, Backlog");
    expect((await ok(mcp, "list_projects", { team: "OPS", status_types: ["started"] })).projects).toHaveLength(1);
    expect((await ok(mcp, "list_projects", { status_types: ["paused"] })).projects).toHaveLength(0);
  });

  it("creates and updates a label", async () => {
    const { mcp } = await world();
    const { label } = await ok(mcp, "create_label", { name: "Flaky", team: "ENG", color: "#123456" });
    expect(label.team.key).toBe("ENG");
    expect((await ok(mcp, "update_label", { label_id: label.id, name: "Flake" })).label.name).toBe("Flake");
    const names = (await ok(mcp, "list_labels", { team: "OPS" })).labels.map((l: { name: string }) => l.name);
    expect(names.sort()).toEqual(["Bug", "Infra"]);
  });

  it("finds users by part of a name, and by id", async () => {
    const { mcp } = await world();
    expect((await ok(mcp, "list_users", { query: "HOP" })).users).toMatchObject([{ id: GRACE }]);
    expect((await ok(mcp, "list_users", { ids: [ADA] })).users).toMatchObject([{ id: ADA }]);
    expect((await ok(mcp, "get_viewer")).viewer).toMatchObject({ id: APP_USER, app: true });
    expect((await ok(mcp, "list_teams")).teams[1].states.map((s: { name: string }) => s.name)).toContain("In Progress");
  });
});

describe("custom views", () => {
  it("changes one setting and keeps every other, although Linear replaces the whole set", async () => {
    const { mcp, fake } = await world();
    const { view } = await ok(mcp, "create_custom_view", {
      name: "Board",
      shared: true,
      filter: { state: { type: { in: ["started"] } } },
    });
    const first = await ok(mcp, "set_view_preferences", { view_id: view.id, preferences: { layout: "board", hiddenColumns: ["x"] } });
    expect(first.display.workspace).toEqual({ layout: "board", hiddenColumns: ["x"] });
    fake.views[0]!.organization.preferences.projectLabelGroupColumns = [{ id: "g", active: true }];
    fake.views[0]!.organization.preferences.projectZoomLevel = "year"; // deprecated, and still stored

    const second = await ok(mcp, "set_view_preferences", { view_id: view.id, preferences: { fieldPriority: false } });
    expect(second.display.workspace).toEqual({
      layout: "board",
      hiddenColumns: ["x"],
      fieldPriority: false,
      projectLabelGroupColumns: [{ id: "g", active: true }],
      projectZoomLevel: "year",
    });
    expect(second.display.effective.fieldPriority).toBe(false);
    expect(second.display.own).toBeNull();

    const third = await ok(mcp, "set_view_preferences", { view_id: view.id, preferences: { hiddenColumns: null } });
    expect(third.display.workspace).not.toHaveProperty("hiddenColumns");
    expect(await refused(mcp, "set_view_preferences", { view_id: view.id, preferences: { fieldNope: true } })).toContain('"fieldNope"');

    await ok(mcp, "set_view_preferences", { view_id: view.id, preferences: { layout: "list" }, scope: "own" });
    expect(fake.views[0]!.own.preferences).toEqual({ layout: "list" });
    expect(fake.views[0]!.organization.preferences.layout).toBe("board");
  });

  it("renames a view and lists it", async () => {
    const { mcp } = await world();
    const { view } = await ok(mcp, "create_custom_view", { name: "Old" });
    await ok(mcp, "update_custom_view", { view_id: view.id, name: "New" });
    expect((await ok(mcp, "list_custom_views", { query: "ne" })).views).toMatchObject([{ name: "New" }]);
  });
});

describe("failures", () => {
  it("says when to come back at a rate limit", async () => {
    const { mcp, fake } = await world();
    fake.failNext = [
      { status: 429, headers: { "retry-after": "42" }, body: { errors: [{ message: "slow", extensions: { code: "RATELIMITED" } }] } },
    ];
    expect(await refused(mcp, "get_viewer")).toContain("retry in 42s");
  });

  it("does not send a mutation again when Linear breaks", async () => {
    const { mcp, fake } = await world();
    fake.issue();
    fake.failNext = [{ status: 502, body: {} }];
    expect(await refused(mcp, "create_comment", { issue: "ENG-1", body: "x" })).toContain("HTTP 502");
    expect(fake.graphqlRequests).toHaveLength(1);
  });

  it("cuts a result that is too long, and says so", async () => {
    const { mcp, fake } = await world();
    fake.issue({ description: "d".repeat(70_000) });
    const { callText } = await import("./harness.js");
    expect((await callText(mcp, "get_issue", { issue: "ENG-1" })).text).toContain("[cut at 60000 of");
  });
});
