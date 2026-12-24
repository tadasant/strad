---
title: VictoriaLogs
description: How strad hosts VictoriaMetrics' own MCP server for VictoriaLogs — a pinned Go binary in the bundle image, read-only, one instance per VictoriaLogs.
---

Query logs in a [VictoriaLogs](https://docs.victoriametrics.com/victorialogs/)
from an agent, in LogsQL: raw log lines, stats over time, hit counts, the most
frequent values of a field, and which streams and fields exist. The server is
VictoriaMetrics' own
[`VictoriaMetrics/mcp-victorialogs`](https://github.com/VictoriaMetrics/mcp-victorialogs)
(Apache-2.0), pinned at **v1.9.0**, running **inside strad's bundle image** at
`/victorialogs`.

It is the same shape as [Grafana](/servers/grafana/), and that page has the long
form of every choice below. VictoriaMetrics ships this server as a Go binary and
a Docker image and nothing else, and no strad server kind runs a local command,
so the binary is baked into the image: `servers/bundle/Dockerfile` fetches the
release, checks it against a SHA-256 digest committed in the repo, and installs
it at `/usr/local/bin/mcp-victorialogs`. `servers/victorialogs/` supervises it as
a stdio child, forwards `tools/list` and `tools/call`, and adds one tool of its
own, [`count_logs`](#counts-without-log-text).

## Tools

Fourteen, every one annotated `readOnlyHint: true`. Thirteen are the binary's. It wraps
VictoriaLogs' query API and nothing else, so there is no write to withhold and no
flag to pass:

| Tool                                                    | What it does                                                    |
| ------------------------------------------------------- | --------------------------------------------------------------- |
| `query`                                                 | Run a LogsQL query and return the matching log entries          |
| `stats_query`, `stats_query_range`                      | LogsQL `stats` at one instant, or over a range                  |
| `hits`                                                  | How many entries match, bucketed over time                      |
| `facets`                                                | The most frequent values of each field in the matching entries  |
| `field_names`, `field_values`                           | Which fields exist, and their values                            |
| `stream_field_names`, `stream_field_values`             | The same, for stream fields                                     |
| `streams`, `stream_ids`                                 | Which log streams match                                         |
| `flags`                                                 | The VictoriaLogs instance's non-default flags                   |
| `documentation`                                         | Search the VictoriaLogs docs embedded in the binary (no network) |
| `count_logs`                                            | strad's own: how many lines match, over time, and no log text   |

The binary's tools are read from it on every `tools/list`, not copied into this
repo. The binary also declares prompts and resources (the same embedded
docs); strad forwards tools only.

## Counts without log text

`count_logs` is for an agent that may know how many lines match and when, and may
not read them. Every query tool of the binary's, the stats and hits ones
included, takes any query and can return field values.

It takes exactly four arguments, and refuses any other: `filter` (a LogsQL
filter), `start` and `end` (RFC 3339 with a time zone) and `step` (`10m`, `1h`,
at most 500 steps). It answers with pairs of a time and a number:

```json
[["2026-01-31T09:00:00Z", 0], ["2026-01-31T09:10:00Z", 42]]
```

- **A bucket with no matches is `0`, not missing.** A query that could not be
  answered is an error. Zeros do not prove that logs are arriving, though: a
  filter on a field that does not exist counts 0 as well, and so does an empty
  answer from something between Grafana and VictoriaLogs. Counting `*` shows
  whether anything arrives. A VictoriaLogs cluster that is set to allow partial
  answers can count low, and nothing in the answer says so.
- **Buckets are whole**, cut at multiples of the step in UTC. The range is widened
  to fit, so the first and last can count lines just outside it.
- **The filter is only a filter.** A pipe, a comment or the word `options` outside
  quotes is refused, so subqueries that need a pipe are too. So are `$__interval`
  and `$__range`, which the Grafana plugin replaces even inside quotes. A `|` inside a quoted
  value or regular expression is fine. strad appends `| stats count() as n` on
  its own line.
- **The answer is rebuilt from numbers.** One series of whole numbers on the
  requested time grid is accepted; labels are dropped and anything else is
  refused.
- **Errors are fixed texts.** Grafana's and VictoriaLogs' errors quote the query
  and can quote log data, so they are neither returned nor logged.

It works only for a VictoriaLogs **behind Grafana**, with the entrypoint in the
datasource proxy form shown below. It does not use that proxy: it takes the
Grafana address and the datasource from the entrypoint and asks Grafana's query
API, `/api/ds/query`. A token with the Viewer role is enough. On any other
entrypoint, or with a tenant set (`VL_DEFAULT_TENANT_ID`, or an `AccountID` or
`ProjectID` in `VL_INSTANCE_HEADERS`; through Grafana the datasource chooses the
tenant), it says so and sends nothing.

To offer it alone, name it in the slug's `tools:` policy. The other tools are then
neither listed nor callable:

```yaml
tools:
  allow: [count_logs]
```

Two limits:

- **The boundary is the tool, not the token.** A Grafana token that may query the
  datasource can read log text when it is used directly, and no narrower
  permission exists for counting only. Keep the token in strad, and give the
  agent the slug.
- **Counts can confirm a guess.** Whoever can count can ask "does any line contain
  this word?", and with enough questions can work out a value character by
  character. Do not hand it to someone who must not learn anything about the
  content.

## Configuring a slug

| Variable                   | Required | What it is                                                                                     |
| -------------------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `VL_INSTANCE_ENTRYPOINT`   | yes      | The VictoriaLogs URL, or a proxy in front of one                                                |
| `VL_INSTANCE_BEARER_TOKEN` | no       | Sent as `Authorization: Bearer`                                                                |
| `VL_INSTANCE_HEADERS`      | no       | Extra headers, `Name=value,Name=value`, for a proxy that authenticates some other way           |
| `VL_DEFAULT_TENANT_ID`     | no       | `AccountID` or `AccountID:ProjectID`, for a multi-tenant VictoriaLogs                           |

A VictoriaLogs behind Grafana is reached through Grafana's datasource proxy, with
a Grafana service-account token as the bearer:

```yaml
- slug: victorialogs-example
  kind: supplementary-image
  image: ghcr.io/tadasant/strad-bundle:<version>
  bundle: bundle
  path: /victorialogs-example
  entitlements: [admin]
  env:
    VL_INSTANCE_ENTRYPOINT: https://grafana.example.com/api/datasources/proxy/uid/VictoriaLogs
    VL_INSTANCE_BEARER_TOKEN: "${GRAFANA_EXAMPLE_SERVICE_ACCOUNT_TOKEN}"
```

**The plugin decides who may use that proxy.** From v0.36.0 the VictoriaLogs
Grafana plugin answers it for the Admin role only
([changelog](https://github.com/VictoriaMetrics/victorialogs-datasource/blob/main/CHANGELOG.md)),
so the binary's tools need an Admin token there. `count_logs` does not.

**One instance per slug.** An entrypoint is one VictoriaLogs, so a slug on
`path: /<its own slug>` gets its own mount and its own child process, built from
its own `<SLUG>__VL_INSTANCE_*` variables (the
[per-slug variable mechanism](/operate/secrets/)). Production and staging logs
are two slugs. Adding one is config alone.

Only the entrypoint is required, because a VictoriaLogs on a private network
commonly takes no credential. That makes one rule matter: **a per-slug instance
never inherits a sibling's bare token or headers.** The renderer gives each bare
name to the first slug that declares it, and a slug that declares no token of
its own would otherwise send another VictoriaLogs' credential to its own
entrypoint. The host drops them unless the slug carries its own. The
conventional `/victorialogs` mount has the mirror-image guard: a bare token,
headers or tenant that some slug carries under its own name, beside an
entrypoint that is not the bare one, belongs to that slug's host, so the
conventional mount does not send it to the bare entrypoint.

## The child gets an allowlisted environment

The four variables above, `PATH`, `HOME`, `TMPDIR` and the two `SSL_CERT_*`
names, and nothing else from the container. `MCP_SERVER_MODE` is set to `stdio`
rather than inherited: a stray value would move the child onto a port and leave
the proxy waiting on a pipe. `MCP_DISABLED_TOOLS` is not passed, because the
gateway's `tools:` policy owns what a slug may call.

## Not configured is a supported state

The binary refuses to start without an entrypoint, and the mount still has to
list its tools so the console can show the slug. So an unconfigured mount starts
its child against `http://unconfigured.invalid`, a name that never resolves,
lists its tools, reports itself `degraded` on the bundle's
`/healthz`, and refuses every call except `documentation` by naming
`VL_INSTANCE_ENTRYPOINT`. See
[Limitations #153](/limitations/).

:::caution
Through strad, the binary's tools have met only a fake child and an entrypoint
that does not resolve. `count_logs` is tested against a real Grafana and
VictoriaLogs on every pull request. The same v1.9.0 binary ran against real VictoriaLogs from its Docker
image before strad hosted it. See [Limitations #153](/limitations/).
:::

## Version bumps

The pin is `MCP_VICTORIALOGS_VERSION` and a SHA-256 per architecture in
`servers/bundle/Dockerfile`. A digest that does not match fails the build. The
binary has no `--version`, so the digest is the only version check, and the
bundle smoke test's `victorialogs: 14` (the binary's thirteen and `count_logs`) is
what catches a changed surface.
