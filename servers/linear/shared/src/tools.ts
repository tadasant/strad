/**
 * Every tool, reads first.
 *
 * The bundle serves all of them on every mount, and strad's per-slug `tools:`
 * policy decides what a slug may call. {@link READ_TOOL_NAMES} is what a
 * read-only slug allows: `query_graphql` is on it because it refuses every
 * document that contains anything but queries (`guard.ts`).
 */
import * as comments from "./tools/comments.js";
import * as graphql from "./tools/graphql.js";
import * as issues from "./tools/issues.js";
import * as workspace from "./tools/workspace.js";
import type { Tool } from "./tools/shared.js";

export const TOOLS: readonly Tool[] = [
  workspace.getViewer,
  issues.listIssues,
  issues.getIssue,
  comments.listComments,
  workspace.listProjects,
  workspace.getProject,
  workspace.listLabels,
  workspace.listUsers,
  workspace.listTeams,
  workspace.listCustomViews,
  workspace.getCustomView,
  graphql.queryGraphql,
  graphql.getEventsStatus,
  issues.createIssue,
  issues.updateIssue,
  comments.createComment,
  comments.updateComment,
  comments.deleteComment,
  comments.addReaction,
  comments.removeReaction,
  workspace.createProject,
  workspace.updateProject,
  workspace.createLabel,
  workspace.updateLabel,
  workspace.createCustomView,
  workspace.updateCustomView,
  workspace.setViewPreferences,
  graphql.mutateGraphql,
];

export const READ_TOOL_NAMES: readonly string[] = TOOLS.filter((t) => t.annotations.readOnlyHint).map((t) => t.name);
