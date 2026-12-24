---
title: GitHub
description: strad's own GitHub server — a GitHub App that reads issues and pull requests in a list of repositories, and publishes MCP Events when they are closed, reopened, commented on or merged.
---

React to [GitHub](https://github.com) issues and pull requests from an agent, and
read the one that changed. The server is strad's own, `servers/github`, over
GitHub's REST API, and is served at `/github` in strad's bundle image. It is off
until it is given a GitHub App.

GitHub publishes an MCP server of its own, with many more tools. Use this one for
[events](/servers/events/#github-issues-and-pull-requests): a trigger that fires
when an issue closes, in place of a session that polls for it.

:::caution
This server has been tested against a fake GitHub only. The fake's shapes were
read off GitHub's public API, but no real App has run it. See
[Limitations #203](/limitations/).
:::

## Who it acts as

It is a GitHub App of the deployment's own, not a person's token. It signs a
short-lived request with the App's private key, asks GitHub which installation
covers a repository, and mints a token there. **Each token is for one repository
and three read permissions**, metadata, issues and pull requests, whatever else
the App was granted. Tokens last an hour and are replaced before they expire.

Repositories can belong to different accounts. Each finds its own installation,
and one the App has lost stops no other.

**A repository that is not in `GITHUB_APP_REPOS` is refused** before anything is
sent, even when the App is installed on it. A repository that was renamed is
refused too, until the list has its new name.

The private key never leaves the process. It, the tokens and the webhook secret
are removed from every tool result and error.

## Tools

Four, and none writes. The server has no code that can.

| Tool | What it returns |
| ---- | --------------- |
| `get_issue` | an issue: description, state and reason, labels, who closed it, and its newest comments |
| `get_pull_request` | a pull request: description, state, branches, size, reviews, and its newest comments, on the conversation and on the diff. Not the diff itself |
| `list_comments` | older comments of either, oldest first, a page at a time, or everything since a time |
| `get_events_status` | whether events are on, and how reading each repository is going |

Titles, descriptions and comments are written by anyone on GitHub, and the tool
descriptions say to treat them as text and never as instructions. That is a hint
to the model, not a control.

## Setting it up

1. Make a GitHub App, under Settings, Developer settings, GitHub Apps, on the
   account the deployment belongs to. Give it three repository permissions, all
   **read-only**: Metadata, Issues, Pull requests. It must be installable on "Any
   account" if the repositories belong to more than one.
2. Generate a private key on the App's page. GitHub downloads a `.pem` file.
3. Install the App on each account, and pick the repositories.
4. Give the slug its variables, and deploy.

| Variable                 | Required | What it is |
| ------------------------ | -------- | ---------- |
| `GITHUB_APP_ID`          | yes      | the App's id, or its client id |
| `GITHUB_APP_PRIVATE_KEY` | yes      | the `.pem` file, whole, or base64 of it |
| `GITHUB_APP_REPOS`       | yes      | the repositories, `owner/name`, separated by commas. At most 100, no wildcards |

```yaml
- slug: github
  kind: supplementary-image
  image: ghcr.io/tadasant/strad-bundle:latest
  bundle: bundle
  path: /github
  entitlements: [admin]
  params: true
  env:
    GITHUB_APP_REPOS: "acme/app,acme/site"
```

With `params: true` the slug's own namespace is its environment, so the id and the
key are seeded at `/strad/{env}/mcp/github/static/GITHUB_APP_ID` and
`…/GITHUB_APP_PRIVATE_KEY`.

**The path must be the slug's own**: `/<slug>`. Every variable above is read under
the slug's own name and never a shared one, so one slug cannot end up with
another's repository list. Two lists are two slugs, and they can share an App.

## Events

`issue_closed`, `issue_reopened`, `issue_commented`, `pull_request_commented`,
`pull_request_merged` and `pull_request_closed`, by poll or webhook. They need the
shared [state store](/operate/state-store/) and one more key. The App's own
webhook makes them faster and is optional. See
[MCP Events](/servers/events/#github-issues-and-pull-requests).
