---
title: Linear
description: strad's own Linear server — acts as a Linear OAuth app, with typed tools, a GraphQL query tool and a GraphQL mutation tool, and MCP Events for comments and issues.
---

Read and change [Linear](https://linear.app) from an agent, as an app. The server
is strad's own, `servers/linear`, over Linear's GraphQL API, and is served at
`/linear` in strad's bundle image. It is off until it is given an app's
credentials.

Linear publishes a remote MCP server, and strad can proxy it as a `remote-http`
slug. Use this one when you need any of three things that one lacks: events when
somebody comments, the whole API, or writes that are the agent's own and not
those of the person who connected it.

:::caution
This server has been tested against a fake Linear only. The fake executes real
GraphQL against Linear's published schema, so field names and arguments are
Linear's. What a live workspace does with them is unproven. See
[Limitations #199](/limitations/).
:::

## Who it acts as

It authenticates as a Linear OAuth app with the
[`client_credentials` grant](https://linear.app/developers/oauth-2-0-authentication#client-credentials-tokens).
That grant always yields the app actor, so a comment this server writes is
authored by the app. `get_viewer` says which user that is.

Tokens last 30 days and have no refresh token. The server mints one on its first
call, mints another in the last day of its life, and replaces one Linear refuses
early. Nobody seeds or rotates a token.

**Every process that shares an app must ask for the same scopes.** Linear revokes
an app's tokens when the scope set changes. Two slugs in one container that use
one app share one token, and a second scope set for that app is a configuration
error there. strad cannot see another deployment that uses the same app.

The client secret goes to `api.linear.app` and nowhere else. It, the tokens and
the webhook signing secret are removed from every tool result and error.

## Tools

Thirteen reads and fifteen writes. An issue is named by its identifier
(`ENG-123`) or UUID. Teams, users, projects, states and labels can be named too,
and an ambiguous name is refused with the choices.

| Read | What it returns |
| ---- | --------------- |
| `get_viewer` | the app's user, and the workspace |
| `list_issues` | issues, filtered by team, project, assignee, state, label, text or time, or by Linear's own `IssueFilter` |
| `get_issue` | one issue with its description, relations, sub-issues, attachments and newest comments |
| `list_comments` | an issue's comments, replies and reactions included |
| `list_projects`, `get_project` | projects, and one in full |
| `list_labels`, `list_users` | labels, and members and apps |
| `list_teams` | teams with their workflow states |
| `list_custom_views`, `get_custom_view` | saved views, and one with how it looks |
| `query_graphql` | any GraphQL query |
| `get_events_status` | whether events are on, and how the last read went |

| Write | What it does |
| ----- | ------------ |
| `create_issue`, `update_issue` | |
| `create_comment` | comments, or replies in a thread with `reply_to` |
| `update_comment`, `delete_comment` | |
| `add_reaction`, `remove_reaction` | |
| `create_project`, `update_project` | |
| `create_label`, `update_label` | |
| `create_custom_view`, `update_custom_view` | |
| `set_view_preferences` | layout, grouping, and which fields a board's cards show |
| `mutate_graphql` | any GraphQL mutation |

`set_view_preferences` changes only the settings you pass. Linear's API replaces
the whole stored set, so the tool reads every setting first, asking Linear's
schema for their names, and writes them all back.

### A read-only slug

Allow the thirteen reads:

```yaml
tools:
  allow:
    - get_viewer
    - list_issues
    - get_issue
    - list_comments
    - list_projects
    - get_project
    - list_labels
    - list_users
    - list_teams
    - list_custom_views
    - get_custom_view
    - query_graphql
    - get_events_status
```

`query_graphql` belongs on that list because it parses the whole document and
refuses it if any operation in it is a mutation or a subscription, whichever
one `operation_name` picks. What it sends is the parsed document printed back, so
Linear receives what was checked. `mutate_graphql` is the other half and takes
mutations only.

A second fence is Linear's own: give the read-only slug an app of its own with
`LINEAR_SCOPES: read`. It has to be a separate app, because of the rule about
scopes above.

## Configuring a slug

A workspace admin makes the app in Linear, under Settings, API, OAuth
applications, and switches on **client credentials tokens** for it. The app sees
every public team. An admin adds it to a private one.

| Variable               | Required | What it is |
| ---------------------- | -------- | ---------- |
| `LINEAR_CLIENT_ID`     | yes      | the app's client id |
| `LINEAR_CLIENT_SECRET` | yes      | the app's client secret |
| `LINEAR_SCOPES`        | no       | comma-separated, default `read,write`. An app may also need `customView:read` to see shared views, and `initiative:read` or `customer:read` for those. |

```yaml
- slug: linear
  kind: supplementary-image
  image: ghcr.io/tadasant/strad-bundle:latest
  bundle: bundle
  path: /linear
  entitlements: [admin]
  params: true
```

With `params: true` the slug's own namespace is its environment, so seeding
`/strad/{env}/mcp/linear/static/LINEAR_CLIENT_ID` and `…/LINEAR_CLIENT_SECRET`
and deploying is the whole step.

**One slug is one app.** A slug that carries both variables under its own name is
mounted at `/<slug>`, so two workspaces are two slugs, each on `path: /<its own
slug>`.

## Events

`comment_created`, `issue_created` and `issue_updated`, by poll or webhook. They
need the shared [state store](/operate/state-store/) and one more key. See
[MCP Events](/servers/events/#linear-comments-and-issues).
