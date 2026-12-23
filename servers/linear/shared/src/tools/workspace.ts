import { z } from "zod";
import { InputError } from "../errors.js";
import {
  applied,
  colorArg,
  cursorArg,
  dateArg,
  given,
  isUuid,
  jsonObject,
  limitArg,
  page,
  PAGE_INFO,
  priorityArg,
  projectId,
  teamId,
  tool,
  userId,
  type Page,
  type ToolContext,
} from "./shared.js";

const PROJECT = `
  id name url description priority progress health startDate targetDate createdAt updatedAt
  status { id name type } lead { id name } teams(first: 20) { nodes { id key name } }`;
const LABEL = `id name color description isGroup parent { id name } team { id key }`;
const VIEW = `
  id name description icon color shared modelName slugId createdAt updatedAt
  team { id key } owner { id name } filterData projectFilterData`;

export const WORKSPACE_DOCUMENTS = {
  viewer: `query GetViewer { viewer { id name displayName app active } organization { id name urlKey } }`,
  teams: `query ListTeams($first: Int!, $after: String) {
    teams(first: $first, after: $after) {
      nodes { id key name description defaultIssueState { id } states(first: 50) { nodes { id name type position } } }
      ${PAGE_INFO}
    }
  }`,
  users: `query ListUsers($filter: UserFilter, $first: Int!, $after: String, $disabled: Boolean) {
    users(filter: $filter, first: $first, after: $after, includeDisabled: $disabled) {
      nodes { id name displayName email app active guest } ${PAGE_INFO}
    }
  }`,
  labels: `query ListLabels($filter: IssueLabelFilter, $first: Int!, $after: String) {
    issueLabels(filter: $filter, first: $first, after: $after) { nodes { ${LABEL} } ${PAGE_INFO} }
  }`,
  labelCreate: `mutation CreateLabel($input: IssueLabelCreateInput!) {
    issueLabelCreate(input: $input) { success issueLabel { ${LABEL} } }
  }`,
  labelUpdate: `mutation UpdateLabel($id: String!, $input: IssueLabelUpdateInput!) {
    issueLabelUpdate(id: $id, input: $input) { success issueLabel { ${LABEL} } }
  }`,
  projects: `query ListProjects($filter: ProjectFilter, $first: Int!, $after: String) {
    projects(filter: $filter, first: $first, after: $after) { nodes { ${PROJECT} } ${PAGE_INFO} }
  }`,
  project: `query GetProject($id: String!) {
    project(id: $id) {
      ${PROJECT}
      content
      members(first: 50) { nodes { id name } }
      projectMilestones(first: 50) { nodes { id name targetDate } }
    }
  }`,
  projectStatuses: `query ListProjectStatuses { projectStatuses(first: 100) { nodes { id name type } } }`,
  projectCreate: `mutation CreateProject($input: ProjectCreateInput!) {
    projectCreate(input: $input) { success project { ${PROJECT} } }
  }`,
  projectUpdate: `mutation UpdateProject($id: String!, $input: ProjectUpdateInput!) {
    projectUpdate(id: $id, input: $input) { success project { ${PROJECT} } }
  }`,
  views: `query ListViews($filter: CustomViewFilter, $first: Int!, $after: String) {
    customViews(filter: $filter, first: $first, after: $after) { nodes { ${VIEW} } ${PAGE_INFO} }
  }`,
  viewCreate: `mutation CreateView($input: CustomViewCreateInput!) {
    customViewCreate(input: $input) { success customView { ${VIEW} } }
  }`,
  viewUpdate: `mutation UpdateView($id: String!, $input: CustomViewUpdateInput!) {
    customViewUpdate(id: $id, input: $input) { success customView { ${VIEW} } }
  }`,
  preferenceFields: `query PreferenceFields {
    __type(name: "ViewPreferencesValues") { fields(includeDeprecated: true) { name type { ...T } } }
    projectColumn: __type(name: "ViewPreferencesProjectLabelGroupColumn") { fields { name } }
    initiativeColumn: __type(name: "ViewPreferencesInitiativeLabelGroupColumn") { fields { name } }
  }
  fragment T on __Type { kind name ofType { kind name ofType { kind name ofType { kind name } } } }`,
  preferencesCreate: `mutation CreatePreferences($input: ViewPreferencesCreateInput!) {
    viewPreferencesCreate(input: $input) { success viewPreferences { id } }
  }`,
  preferencesUpdate: `mutation UpdatePreferences($id: String!, $input: ViewPreferencesUpdateInput!) {
    viewPreferencesUpdate(id: $id, input: $input) { success viewPreferences { id } }
  }`,
} as const;

const D = WORKSPACE_DOCUMENTS;

// --- who and where -----------------------------------------------------------------------

export const getViewer = tool({
  name: "get_viewer",
  title: "Who this app is",
  kind: "read",
  description: `Say who this server acts as in Linear, and in which workspace.

Returns {"viewer": {"id": "…", "name": "Agent", "app": true}, "organization": {"name": "Acme", "urlKey": "acme"}}. Everything this server writes is authored by that user, which is an app and not a person.

Use it to recognise this app's own comments, or to check that the connection works.`,
  input: {},
  handler: async (_a, { client }) => client.request(D.viewer),
});

export const listTeams = tool({
  name: "list_teams",
  title: "List teams and their states",
  kind: "read",
  description: `List the teams this app can see, each with its workflow states.

Returns {"teams": [{"id": "…", "key": "ENG", "name": "Engineering", "defaultIssueState": {"id": "…"}, "states": [{"id": "…", "name": "In Progress", "type": "started"}]}], "next_cursor": null}. An app sees public teams, and a private team only once an admin adds it.

Use it before create_issue, or to learn what a team calls its states.`,
  input: { limit: limitArg, cursor: cursorArg },
  handler: async (a, { client }) => {
    type Team = Record<string, unknown> & { states: { nodes: unknown[] } };
    const { teams } = await client.request<{ teams: Page<Team> }>(D.teams, { first: a.limit, after: a.cursor });
    return page("teams", { ...teams, nodes: teams.nodes.map((t) => ({ ...t, states: t.states.nodes })) });
  },
});

export const listUsers = tool({
  name: "list_users",
  title: "List users",
  kind: "read",
  description: `List the workspace's members and apps.

Returns {"users": [{"id": "…", "name": "Ada Lovelace", "displayName": "ada", "email": "…", "app": false, "active": true}], "next_cursor": null}. \`app: true\` is an app's user, not a person.

Use it to find who to assign, or to turn an author id from an event into a name.`,
  input: {
    query: z.string().min(1).optional().describe("Part of a name, display name or email. Any case."),
    ids: z.array(z.string().min(1)).min(1).max(100).optional().describe("Only these user ids."),
    include_disabled: z.boolean().default(false).describe("Include suspended users. Default false."),
    limit: limitArg,
    cursor: cursorArg,
  },
  handler: async (a, { client }) => {
    const and: Record<string, unknown>[] = [];
    if (a.query) {
      const has = { containsIgnoreCase: a.query };
      and.push({ or: [{ name: has }, { displayName: has }, { email: has }] });
    }
    if (a.ids) and.push({ id: { in: a.ids } });
    const { users } = await client.request<{ users: Page<unknown> }>(D.users, {
      filter: and.length > 0 ? { and } : undefined,
      first: a.limit,
      after: a.cursor,
      disabled: a.include_disabled,
    });
    return page("users", users);
  },
});

// --- labels ---------------------------------------------------------------------------------

export const listLabels = tool({
  name: "list_labels",
  title: "List issue labels",
  kind: "read",
  description: `List issue labels. A label with \`team: null\` belongs to the workspace and any team can use it.

Returns {"labels": [{"id": "…", "name": "Bug", "color": "#EB5757", "isGroup": false, "parent": null, "team": null}], "next_cursor": null}. A group (\`isGroup\`) holds labels and is not put on an issue itself.

Use it to see what labels exist before you make one or put one on an issue.`,
  input: {
    team: z.string().min(1).optional().describe("A team's key, name or UUID: its own labels and the workspace's."),
    query: z.string().min(1).optional().describe("Part of the name. Any case."),
    limit: limitArg,
    cursor: cursorArg,
  },
  handler: async (a, { client }) => {
    const and: Record<string, unknown>[] = [];
    if (a.team) {
      and.push({ or: [{ team: { id: { eq: await teamId(client, a.team) } } }, { team: { null: true } }] });
    }
    if (a.query) and.push({ name: { containsIgnoreCase: a.query } });
    const { issueLabels } = await client.request<{ issueLabels: Page<unknown> }>(D.labels, {
      filter: and.length > 0 ? { and } : undefined,
      first: a.limit,
      after: a.cursor,
    });
    return page("labels", issueLabels);
  },
});

export const createLabel = tool({
  name: "create_label",
  title: "Create a label",
  kind: "write",
  description: `Create an issue label, in one team or for the whole workspace. Returns {"label": {"id": "…", "name": "…"}}.

Check list_labels first: a label people already use is better than a second one that means the same.`,
  input: {
    name: z.string().min(1).describe("The label's name."),
    team: z.string().min(1).optional().describe("A team's key, name or UUID. Absent: the whole workspace."),
    color: colorArg.optional().describe('Hex, like "#5E6AD2".'),
    description: z.string().optional().describe("What the label is for."),
    parent_id: z.string().min(1).optional().describe("The UUID of a label group to put it in."),
  },
  handler: async (a, { client }) => {
    const { issueLabelCreate } = await client.request<{ issueLabelCreate: { success: boolean; issueLabel: unknown } }>(
      D.labelCreate,
      {
        input: given({
          name: a.name,
          teamId: a.team && (await teamId(client, a.team)),
          color: a.color,
          description: a.description,
          parentId: a.parent_id,
        }),
      },
    );
    return { label: applied(issueLabelCreate, "create the label").issueLabel };
  },
});

export const updateLabel = tool({
  name: "update_label",
  title: "Update a label",
  kind: "destructive",
  idempotent: true,
  description: `Rename, recolor, describe or regroup a label. Returns {"label": {…}} as it is afterwards.

The change shows on every issue that has the label. Only what you pass changes.`,
  input: {
    label_id: z.string().min(1).describe("The label's UUID, from list_labels."),
    name: z.string().min(1).optional().describe("The new name."),
    color: colorArg.optional().describe('Hex, like "#5E6AD2".'),
    description: z.string().nullable().optional().describe("null clears it."),
    parent_id: z.string().min(1).nullable().optional().describe("A label group's UUID. null takes it out of its group."),
  },
  handler: async (a, { client }) => {
    const input = given({ name: a.name, color: a.color, description: a.description, parentId: a.parent_id });
    if (Object.keys(input).length === 0) throw new InputError("Nothing to change: pass at least one field.");
    const { issueLabelUpdate } = await client.request<{ issueLabelUpdate: { success: boolean; issueLabel: unknown } }>(
      D.labelUpdate,
      { id: a.label_id, input },
    );
    return { label: applied(issueLabelUpdate, "update the label").issueLabel };
  },
});

// --- projects ---------------------------------------------------------------------------------

type ProjectShape = Record<string, unknown> & { teams: { nodes: unknown[] } };
const flatProject = (p: ProjectShape) => ({ ...p, teams: p.teams.nodes });
const statusTypes = z.enum(["backlog", "planned", "started", "paused", "completed", "canceled"]);

export const listProjects = tool({
  name: "list_projects",
  title: "List projects",
  kind: "read",
  description: `List projects, newest first.

Returns {"projects": [{"id": "…", "name": "…", "url": "…", "description": "one line", "status": {"name": "In Progress", "type": "started"}, "progress": 0.4, "health": "onTrack", "lead": {…}, "teams": [{"key": "ENG"}]}], "next_cursor": null}. The long write-up is in get_project.

Use it to see what is under way, or to find the project an issue belongs in.`,
  input: {
    query: z.string().min(1).optional().describe("Part of the name. Any case."),
    team: z.string().min(1).optional().describe("A team's key, name or UUID."),
    status_types: z.array(statusTypes).min(1).optional().describe("Kinds of project status."),
    limit: limitArg,
    cursor: cursorArg,
  },
  handler: async (a, { client }) => {
    const and: Record<string, unknown>[] = [];
    if (a.query) and.push({ name: { containsIgnoreCase: a.query } });
    if (a.team) and.push({ accessibleTeams: { some: { id: { eq: await teamId(client, a.team) } } } });
    if (a.status_types) and.push({ status: { type: { in: a.status_types } } });
    const { projects } = await client.request<{ projects: Page<ProjectShape> }>(D.projects, {
      filter: and.length > 0 ? { and } : undefined,
      first: a.limit,
      after: a.cursor,
    });
    return page("projects", { ...projects, nodes: projects.nodes.map(flatProject) });
  },
});

export const getProject = tool({
  name: "get_project",
  title: "Get a project",
  kind: "read",
  description: `Read one project in full: its summary, its Markdown write-up (\`content\`), status, dates, lead, members and milestones.

Returns {"id": "…", "name": "…", "description": "…", "content": "…", "status": {…}, "members": […], "projectMilestones": […]}. Its issues: list_issues with \`project\`.`,
  input: { project: z.string().min(1).describe("The project's name or UUID.") },
  handler: async (a, { client }) => {
    type Full = ProjectShape & { members: { nodes: unknown[] }; projectMilestones: { nodes: unknown[] } };
    const { project } = await client.request<{ project: Full }>(D.project, { id: await projectId(client, a.project) });
    return {
      ...flatProject(project),
      members: project.members.nodes,
      projectMilestones: project.projectMilestones.nodes,
    };
  },
});

const projectFields = {
  description: z.string().max(255).optional().describe("One line, at most 255 characters."),
  content: z
    .string()
    .min(1, "Linear ignores an empty write-up and keeps the old one")
    .optional()
    .describe("The write-up, in Markdown. It can be replaced but not emptied."),
  status: z.string().min(1).optional().describe('A project status, by name ("In Progress") or UUID.'),
  lead: z.string().min(1).nullable().optional().describe("A user's email, name or UUID."),
  priority: priorityArg.optional(),
  start_date: dateArg.nullable().optional().describe("YYYY-MM-DD."),
  target_date: dateArg.nullable().optional().describe("YYYY-MM-DD."),
};

async function projectInput(
  client: ToolContext["client"],
  a: {
    name?: string | undefined;
    description?: string | undefined;
    content?: string | undefined;
    status?: string | undefined;
    lead?: string | null | undefined;
    priority?: number | undefined;
    start_date?: string | null | undefined;
    target_date?: string | null | undefined;
    teams?: string[] | undefined;
  },
): Promise<Record<string, unknown>> {
  let statusId = a.status;
  if (a.status !== undefined && !isUuid(a.status)) {
    const wanted = a.status.toLowerCase();
    const { projectStatuses } = await client.request<{
      projectStatuses: { nodes: { id: string; name: string }[] };
    }>(D.projectStatuses);
    const found = projectStatuses.nodes.find((s) => s.name.toLowerCase() === wanted);
    if (!found) {
      throw new InputError(
        `No project status is named "${a.status}". This workspace has: ${projectStatuses.nodes.map((s) => s.name).join(", ")}.`,
      );
    }
    statusId = found.id;
  }
  return given({
    name: a.name,
    description: a.description,
    content: a.content,
    statusId,
    leadId: a.lead && (await userId(client, a.lead)),
    priority: a.priority,
    startDate: a.start_date,
    targetDate: a.target_date,
    teamIds: a.teams && (await Promise.all(a.teams.map((t) => teamId(client, t)))),
  });
}

export const createProject = tool({
  name: "create_project",
  title: "Create a project",
  kind: "write",
  description: `Create a project in one or more teams. Returns {"project": {"id": "…", "name": "…", "url": "…"}}.

Each call makes a new project: after a timeout, look for it with list_projects before trying again.`,
  input: {
    name: z.string().min(1).describe("The project's name."),
    teams: z.array(z.string().min(1)).min(1).describe("The teams it belongs to: keys, names or UUIDs."),
    ...projectFields,
  },
  handler: async (a, { client }) => {
    const { projectCreate } = await client.request<{ projectCreate: { success: boolean; project: ProjectShape } }>(
      D.projectCreate,
      { input: await projectInput(client, a) },
    );
    return { project: flatProject(applied(projectCreate, "create the project").project) };
  },
});

export const updateProject = tool({
  name: "update_project",
  title: "Update a project",
  kind: "destructive",
  idempotent: true,
  description: `Change a project. Only what you pass changes. Returns {"project": {…}} as it is afterwards.

\`content\` replaces the whole write-up and \`teams\` the whole list of teams, so read the project first. null clears lead, start_date or target_date.`,
  input: {
    project: z.string().min(1).describe("The project's name or UUID."),
    name: z.string().min(1).optional().describe("The new name."),
    teams: z.array(z.string().min(1)).min(1).optional().describe("The full list of teams: keys, names or UUIDs."),
    ...projectFields,
  },
  handler: async (a, { client }) => {
    const { project, ...changes } = a;
    const input = await projectInput(client, changes);
    if (Object.keys(input).length === 0) throw new InputError("Nothing to change: pass at least one field.");
    const { projectUpdate } = await client.request<{ projectUpdate: { success: boolean; project: ProjectShape } }>(
      D.projectUpdate,
      { id: await projectId(client, project), input },
    );
    return { project: flatProject(applied(projectUpdate, "update the project").project) };
  },
});

// --- custom views ------------------------------------------------------------------------------

const viewId = z.string().min(1).describe("The view's UUID, from list_custom_views.");

export const listCustomViews = tool({
  name: "list_custom_views",
  title: "List custom views",
  kind: "read",
  description: `List the saved views this app can see. Views that belong to one project or initiative are not listed.

Returns {"views": [{"id": "…", "name": "Triage board", "modelName": "Issue", "shared": true, "team": {"key": "ENG"}, "filterData": {…}}], "next_cursor": null}. \`filterData\` is the view's saved issue filter. How the view looks is in get_custom_view.

An app may need the \`customView:read\` scope to see shared views.`,
  input: {
    query: z.string().min(1).optional().describe("Part of the name. Any case."),
    limit: limitArg,
    cursor: cursorArg,
  },
  handler: async (a, { client }) => {
    const { customViews } = await client.request<{ customViews: Page<unknown> }>(D.views, {
      filter: a.query ? { name: { containsIgnoreCase: a.query } } : undefined,
      first: a.limit,
      after: a.cursor,
    });
    return page("views", customViews);
  },
});

/**
 * Every display setting Linear's schema has, asked of the schema itself.
 *
 * Saving preferences REPLACES the stored set, so changing one means reading
 * all of them first, and a list written down here would silently delete each
 * setting Linear adds later. Deprecated ones are asked for too, and nothing is
 * remembered between calls, for the same reason.
 */

interface TypeRef {
  kind: string;
  name: string | null;
  ofType: TypeRef | null;
}

async function readPreferenceSelection(client: ToolContext["client"]): Promise<string> {
  const schema = await client.request<{
    __type: { fields: { name: string; type: TypeRef }[] } | null;
    projectColumn: { fields: { name: string }[] } | null;
    initiativeColumn: { fields: { name: string }[] } | null;
  }>(D.preferenceFields);
  const nested: Record<string, { fields: { name: string }[] } | null> = {
    ViewPreferencesProjectLabelGroupColumn: schema.projectColumn,
    ViewPreferencesInitiativeLabelGroupColumn: schema.initiativeColumn,
  };
  const fields = schema.__type?.fields ?? [];
  if (fields.length === 0) throw new InputError("Linear's schema no longer describes view preferences.");
  return fields
    .map(({ name, type }) => {
      let t: TypeRef = type;
      while (t.ofType) t = t.ofType;
      if (t.kind !== "OBJECT") return name;
      const inner = nested[t.name ?? ""]?.fields;
      if (!inner) {
        throw new InputError(
          `Linear's view preferences have a setting this server cannot read whole (${name}), and saving would drop it. ` +
            "Set the preferences with viewPreferencesUpdate through mutate_graphql.",
        );
      }
      return `${name} { ${inner.map((f) => f.name).join(" ")} }`;
    })
    .join(" ");
}

interface Preferences {
  id: string;
  preferences: Record<string, unknown>;
}
interface ViewWithPreferences extends Record<string, unknown> {
  viewPreferencesValues: Record<string, unknown> | null;
  organizationViewPreferences: Preferences | null;
  userViewPreferences: Preferences | null;
}

const set = (values: Record<string, unknown> | null | undefined) =>
  Object.fromEntries(Object.entries(values ?? {}).filter(([, v]) => v !== null && v !== undefined));

async function readView(client: ToolContext["client"], id: string): Promise<ViewWithPreferences> {
  const fields = await readPreferenceSelection(client);
  const { customView } = await client.request<{ customView: ViewWithPreferences }>(
    `query GetView($id: String!) {
      customView(id: $id) {
        ${VIEW}
        viewPreferencesValues { ...P }
        organizationViewPreferences { id preferences { ...P } }
        userViewPreferences { id preferences { ...P } }
      }
    }
    fragment P on ViewPreferencesValues { ${fields} }`,
    { id },
  );
  return customView;
}

function shownView({ viewPreferencesValues, organizationViewPreferences, userViewPreferences, ...view }: ViewWithPreferences) {
  return {
    ...view,
    display: {
      effective: set(viewPreferencesValues),
      workspace: organizationViewPreferences && set(organizationViewPreferences.preferences),
      own: userViewPreferences && set(userViewPreferences.preferences),
    },
  };
}

export const getCustomView = tool({
  name: "get_custom_view",
  title: "Get a view and how it looks",
  kind: "read",
  description: `Read one saved view: its filter, and its display settings.

Returns {"id": "…", "name": "…", "filterData": {…}, "display": {"effective": {"layout": "board", "issueGrouping": "workflowState", "fieldPriority": true}, "workspace": {"layout": "board"} or null, "own": null}}. \`workspace\` is what everyone gets by default, \`own\` is what this app's user overrides, and \`effective\` is the two over Linear's defaults. \`field…\` settings are what shows on a card.

Use it before set_view_preferences, or to copy how one view looks to another.`,
  input: { view_id: viewId },
  handler: async (a, { client }) => shownView(await readView(client, a.view_id)),
});

const viewFields = {
  description: z.string().optional().describe("What the view is for."),
  filter: jsonObject
    .optional()
    .describe('Linear\'s IssueFilter: {"state": {"type": {"in": ["started"]}}}. For a view of issues.'),
  project_filter: jsonObject.optional().describe("Linear's ProjectFilter, for a view of projects instead of issues."),
  shared: z.boolean().optional().describe("true: the workspace sees it. Otherwise only this app's user does."),
  color: colorArg.optional().describe('Hex, like "#5E6AD2".'),
  icon: z.string().min(1).optional().describe("One of Linear's icon names."),
};

export const createCustomView = tool({
  name: "create_custom_view",
  title: "Create a custom view",
  kind: "write",
  description: `Save a view of issues or of projects. Returns {"view": {"id": "…", "name": "…"}}.

Pass \`shared: true\` for one people should see: without it the view belongs to this app's user alone. How it looks is set afterwards with set_view_preferences.`,
  input: {
    name: z.string().min(1).describe("The view's name."),
    team: z.string().min(1).optional().describe("A team's key, name or UUID. Absent: a workspace view."),
    ...viewFields,
  },
  handler: async (a, { client }) => {
    if (a.filter && a.project_filter) throw new InputError("Pass `filter` or `project_filter`, and not both.");
    const { customViewCreate } = await client.request<{ customViewCreate: { success: boolean; customView: unknown } }>(
      D.viewCreate,
      {
        input: given({
          name: a.name,
          teamId: a.team && (await teamId(client, a.team)),
          description: a.description,
          filterData: a.filter,
          projectFilterData: a.project_filter,
          shared: a.shared,
          color: a.color,
          icon: a.icon,
        }),
      },
    );
    return { view: applied(customViewCreate, "create the view").customView };
  },
});

export const updateCustomView = tool({
  name: "update_custom_view",
  title: "Update a custom view",
  kind: "destructive",
  idempotent: true,
  description: `Rename a view, or change its filter, sharing, color or icon. Returns {"view": {…}} as it is afterwards.

A filter replaces the view's whole filter: read it with get_custom_view first. Everyone who uses a shared view sees the change.`,
  input: { view_id: viewId, name: z.string().min(1).optional().describe("The new name."), ...viewFields },
  handler: async (a, { client }) => {
    if (a.filter && a.project_filter) throw new InputError("Pass `filter` or `project_filter`, and not both.");
    const input = given({
      name: a.name,
      description: a.description,
      filterData: a.filter,
      projectFilterData: a.project_filter,
      shared: a.shared,
      color: a.color,
      icon: a.icon,
    });
    if (Object.keys(input).length === 0) throw new InputError("Nothing to change: pass at least one field.");
    const { customViewUpdate } = await client.request<{ customViewUpdate: { success: boolean; customView: unknown } }>(
      D.viewUpdate,
      { id: a.view_id, input },
    );
    return { view: applied(customViewUpdate, "update the view").customView };
  },
});

export const setViewPreferences = tool({
  name: "set_view_preferences",
  title: "Set how a view looks",
  kind: "destructive",
  idempotent: true,
  description: `Change how a saved view looks: its layout, grouping, ordering, and which fields its cards show. Only the settings you pass change; null returns one to its default.

Returns the view as get_custom_view does, read back after the change.

The setting names are Linear's: "layout" ("list" or "board"), "issueGrouping", "viewOrdering", "showCompletedIssues", "showSubIssues", and one "field…" switch per card field: "fieldId", "fieldStatus", "fieldPriority", "fieldAssignee", "fieldLabels", "fieldProject", "fieldDueDate", "fieldEstimate", "fieldPullRequests". A name Linear does not have is refused. get_custom_view shows what a view uses.

\`scope\` "workspace" sets what everyone sees by default. "own" sets only what this app's user sees, which no person does.`,
  input: {
    view_id: viewId,
    preferences: jsonObject.describe('Settings to change: {"layout": "board", "fieldPriority": false}.'),
    scope: z.enum(["workspace", "own"]).default("workspace").describe('Whose settings. Default "workspace".'),
  },
  handler: async (a, { client }) => {
    if (Object.keys(a.preferences).length === 0) throw new InputError("Nothing to change: `preferences` is empty.");
    const view = await readView(client, a.view_id);
    // The effective values carry every setting's name, set or not.
    const known = Object.keys(view.viewPreferencesValues ?? {});
    const unknown = known.length > 0 ? Object.keys(a.preferences).filter((k) => !known.includes(k)) : [];
    if (unknown.length > 0) {
      throw new InputError(`Linear has no view setting named ${unknown.map((k) => `"${k}"`).join(", ")}.`);
    }
    const saved = a.scope === "workspace" ? view.organizationViewPreferences : view.userViewPreferences;
    const preferences = set({ ...saved?.preferences, ...a.preferences });
    if (saved) {
      const { viewPreferencesUpdate } = await client.request<{ viewPreferencesUpdate: { success: boolean } }>(
        D.preferencesUpdate,
        { id: saved.id, input: { preferences } },
      );
      applied(viewPreferencesUpdate, "save the view's settings");
    } else {
      const { viewPreferencesCreate } = await client.request<{ viewPreferencesCreate: { success: boolean } }>(
        D.preferencesCreate,
        {
          input: {
            type: a.scope === "workspace" ? "organization" : "user",
            viewType: "customView",
            customViewId: a.view_id,
            preferences,
          },
        },
      );
      applied(viewPreferencesCreate, "save the view's settings");
    }
    return shownView(await readView(client, a.view_id));
  },
});
