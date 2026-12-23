/** What every tool is made of, and the lookups that let one take a name for an id. */
import { z } from "zod";
import type { LinearClient } from "../client.js";
import { InputError, LinearApiError } from "../errors.js";

export interface ToolContext {
  client: LinearClient;
  /** The events ingest's status, for get_events_status. */
  eventsStatus: () => Record<string, unknown>;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { title: string; readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  handler: (args: unknown, ctx: ToolContext) => Promise<unknown>;
}

type Shape = z.ZodRawShape;

/**
 * Arguments are strict: an unknown one is refused by name, because a filter
 * dropped in silence widens a read, and a field dropped in silence is a write
 * that did less than the caller believes.
 */
export function tool<S extends Shape>(spec: {
  name: string;
  title: string;
  description: string;
  input: S;
  /** `read`, `write`, or `destructive` when it removes or overwrites something. */
  kind: "read" | "write" | "destructive";
  idempotent?: boolean;
  handler: (args: z.output<z.ZodObject<S, z.core.$strict>>, ctx: ToolContext) => Promise<unknown>;
}): Tool {
  const schema = z.strictObject(spec.input);
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return {
    name: spec.name,
    description: spec.description,
    inputSchema,
    annotations: {
      title: spec.title,
      readOnlyHint: spec.kind === "read",
      destructiveHint: spec.kind === "destructive",
      idempotentHint: spec.kind === "read" || spec.idempotent === true,
      openWorldHint: true,
    },
    handler: async (raw, ctx) => {
      const parsed = schema.safeParse(raw ?? {});
      if (!parsed.success) {
        const said = parsed.error.issues.map((i) => `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`);
        throw new InputError(`Invalid arguments for ${spec.name}: ${said.join("; ")}`);
      }
      return spec.handler(parsed.data, ctx);
    },
  };
}

// --- shared arguments ------------------------------------------------------------------

export const limitArg = z
  .number()
  .int()
  .min(1)
  .max(100)
  .default(25)
  .describe("How many to return, 1 to 100. Default 25.");
export const cursorArg = z.string().min(1).optional().describe("`next_cursor` from the previous page.");
export const issueArg = z.string().min(1).describe('The issue: its identifier ("ENG-123") or its UUID.');
export const priorityArg = z
  .number()
  .int()
  .min(0)
  .max(4)
  .describe("0 none, 1 urgent, 2 high, 3 medium, 4 low.");
export const dateArg = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD");
export const colorArg = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a hex color like "#5E6AD2"');
export const jsonObject = z.record(z.string(), z.unknown());

// --- pages ------------------------------------------------------------------------------

export interface Page<T> {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}
export const PAGE_INFO = "pageInfo { hasNextPage endCursor }";

export function page<T>(key: string, connection: Page<T>): Record<string, unknown> {
  return {
    [key]: connection.nodes,
    next_cursor: connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null,
  };
}

/** Linear answers a mutation it did not apply with `success: false` and no error. */
export function applied<T extends { success: boolean }>(payload: T, what: string): T {
  if (!payload.success) throw new LinearApiError(`Linear did not ${what}, and gave no reason.`, 200);
  return payload;
}

/** The entries whose value was given; `null` is a value: it clears a field. */
export function given(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
}

// --- names for ids -------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string): boolean => UUID.test(value);

function only<T extends { id: string }>(found: T[], what: string, value: string, label: (t: T) => string): string {
  if (found.length === 1) return found[0]!.id;
  if (found.length === 0) throw new InputError(`No ${what} matches "${value}".`);
  throw new InputError(
    `"${value}" matches ${found.length} ${what}s; pass one's id: ` +
      found.slice(0, 10).map((f) => `${label(f)} (${f.id})`).join(", "),
  );
}

export const LOOKUPS = {
  team: `query FindTeam($value: String!) {
    teams(first: 10, filter: { or: [{ key: { eqIgnoreCase: $value } }, { name: { eqIgnoreCase: $value } }] }) {
      nodes { id key name }
    }
  }`,
  user: `query FindUser($value: String!) {
    users(first: 10, filter: { or: [
      { email: { eqIgnoreCase: $value } }, { name: { eqIgnoreCase: $value } }, { displayName: { eqIgnoreCase: $value } }
    ] }) { nodes { id name email } }
  }`,
  project: `query FindProject($value: String!) {
    projects(first: 10, filter: { name: { eqIgnoreCase: $value } }) { nodes { id name } }
  }`,
  states: `query FindState($team: ID!, $value: String!) {
    workflowStates(first: 10, filter: { team: { id: { eq: $team } }, name: { eqIgnoreCase: $value } }) {
      nodes { id name }
    }
  }`,
  /** A team's own labels and the workspace's, which every team can use. */
  labels: `query FindLabels($team: ID!, $names: [IssueLabelFilter!]!) {
    issueLabels(first: 100, filter: { and: [
      { or: $names }, { or: [{ team: { id: { eq: $team } } }, { team: { null: true } }] }
    ] }) { nodes { id name } }
  }`,
  issueTeam: `query FindIssueTeam($id: String!) { issue(id: $id) { id team { id } } }`,
} as const;

type Found = { id: string; name: string; key?: string; email?: string };

export async function teamId(client: LinearClient, value: string): Promise<string> {
  if (isUuid(value)) return value;
  const { teams } = await client.request<{ teams: { nodes: Found[] } }>(LOOKUPS.team, { value });
  // A key is what people mean by "ENG", even when another team is named that.
  const byKey = teams.nodes.filter((t) => t.key?.toLowerCase() === value.toLowerCase());
  return only(byKey.length > 0 ? byKey : teams.nodes, "team", value, (t) => `${t.key} ${t.name}`);
}

export async function userId(client: LinearClient, value: string): Promise<string> {
  if (isUuid(value)) return value;
  const { users } = await client.request<{ users: { nodes: Found[] } }>(LOOKUPS.user, { value });
  return only(users.nodes, "user", value, (u) => `${u.name} <${u.email}>`);
}

export async function projectId(client: LinearClient, value: string): Promise<string> {
  if (isUuid(value)) return value;
  const { projects } = await client.request<{ projects: { nodes: Found[] } }>(LOOKUPS.project, { value });
  return only(projects.nodes, "project", value, (p) => p.name);
}

export async function stateId(client: LinearClient, team: string, value: string): Promise<string> {
  if (isUuid(value)) return value;
  const { workflowStates } = await client.request<{ workflowStates: { nodes: Found[] } }>(LOOKUPS.states, {
    team,
    value,
  });
  return only(workflowStates.nodes, "workflow state in that team", value, (s) => s.name);
}

export async function labelIds(client: LinearClient, team: string, values: string[]): Promise<string[]> {
  const names = values.filter((v) => !isUuid(v));
  if (names.length === 0) return values;
  const { issueLabels } = await client.request<{ issueLabels: { nodes: Found[] } }>(LOOKUPS.labels, {
    team,
    names: names.map((name) => ({ name: { eqIgnoreCase: name } })),
  });
  return values.map((value) =>
    isUuid(value)
      ? value
      : only(
          issueLabels.nodes.filter((l) => l.name.toLowerCase() === value.toLowerCase()),
          "label usable in that team",
          value,
          (l) => l.name,
        ),
  );
}
