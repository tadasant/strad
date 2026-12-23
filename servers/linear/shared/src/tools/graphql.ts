import { z } from "zod";
import { checkMutation, checkQuery } from "../guard.js";
import { jsonObject, tool } from "./shared.js";

const variables = jsonObject.optional().describe('The document\'s variables: {"id": "ENG-123"}.');
const operation_name = z
  .string()
  .min(1)
  .optional()
  .describe("Which operation to run, when the document has several.");

export const queryGraphql = tool({
  name: "query_graphql",
  title: "Run a GraphQL query",
  kind: "read",
  description: `Run any read-only query against Linear's GraphQL API, for what no other tool here reads: cycles, initiatives, documents, attachments, history.

Returns {"data": {…}} and, when part of it failed, {"data": {…}, "errors": [{"message": "…"}]}.

A document that contains a mutation or a subscription is refused, even when \`operation_name\` picks a query beside it. To learn the schema, ask it: { __type(name: "Issue") { fields { name type { name } } } }. Lists take \`first\` (50 by default); ask for few, because Linear refuses a query that is too complex and limits how much an app reads in an hour.`,
  input: {
    query: z.string().min(1).describe("The GraphQL document."),
    variables,
    operation_name,
  },
  handler: async (a, { client }) => {
    const { document, operationName } = checkQuery(a.query, a.operation_name);
    return client.execute(document, a.variables, operationName);
  },
});

export const mutateGraphql = tool({
  name: "mutate_graphql",
  title: "Run a GraphQL mutation",
  kind: "destructive",
  description: `Run any mutation against Linear's GraphQL API, for what no other tool here writes: archiving or deleting an issue, relations, cycles, initiatives, documents.

Returns {"data": {"issueArchive": {"success": true}}} and any "errors". It can do whatever the app's scopes allow, deletions included, so prefer a tool made for the job when there is one. Select \`success\` in the mutation and check it.

Everything is written as the app. Nothing is retried: after a timeout, read the thing back before running the mutation again.`,
  input: {
    mutation: z.string().min(1).describe('The GraphQL document: mutation($id: String!) { issueArchive(id: $id) { success } }.'),
    variables,
    operation_name,
  },
  handler: async (a, { client }) => {
    const { document, operationName } = checkMutation(a.mutation, a.operation_name);
    return client.execute(document, a.variables, operationName);
  },
});

export const getEventsStatus = tool({
  name: "get_events_status",
  title: "Status of Linear events",
  kind: "read",
  description: `Say whether this server is publishing Linear events (comment_created, issue_created, issue_updated), and how that is going.

Returns {"state": "running", "events_served": true, "poll_every_seconds": 30, "last_read": {"at": "…", "added": 2}, "linear_webhook": {"configured": false}, "buffer": {…}, "webhook_subscriptions": […]}. When events are off, \`reason\` names the variables that are missing. No secret is ever shown.

States: not_configured, config_error, starting, running, degraded (the last read failed; it is retried), superseded (a newer process took over), stopped.

Use it when a trigger on a Linear event did not fire.`,
  input: {},
  handler: async (_a, { eventsStatus }) => eventsStatus(),
});
