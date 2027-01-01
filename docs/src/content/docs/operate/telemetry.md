---
title: Telemetry (OpenTelemetry / OTLP)
description: How strad emits traces and metrics over OTLP, what it deliberately never emits, and the resource-constraint signals that tell you whether a component is dying of memory or of CPU.
sidebar:
  order: 4
---

strad emits **OpenTelemetry traces and metrics over OTLP**. It is **off by
default**: with no `OTEL_EXPORTER_OTLP_ENDPOINT` set, no SDK starts, nothing is
exported, and the gateway behaves exactly as it did before. Turning it on is one
environment variable.

The instrumentation is biased hard toward one question — **is this component
failing because it ran out of resources, and if so, which resource?** — because
that is the question that is nearly impossible to answer from the outside. App
Platform restarts a component that gets OOM-killed and tells you almost nothing
about why.

## Turning it on

Seed two secrets in GCP Secret Manager (`deploy-staging.yml` already loads every
`strad-<env>-*` secret into the deploy job's environment, so **no workflow change
is needed** — seeding the secret is the whole job):

| Secret                                      | Required                         | Example                        |
| ------------------------------------------- | -------------------------------- | ------------------------------ |
| `strad-staging-OTEL_EXPORTER_OTLP_ENDPOINT` | yes                              | `https://otlp.example.com`     |
| `strad-staging-OTEL_EXPORTER_OTLP_HEADERS`  | only if your ingestor needs auth | `Authorization=Bearer <token>` |

`render-spec.ts` picks both up: the endpoint becomes a **GENERAL** env var (a
collector URL is not a credential, and an operator should be able to see what the
deployment is pointed at in the App Platform console), and the headers become a
**SECRET** env var, encrypted at rest, on the same path as every other credential.

On a **store-backed** deployment the header is not in the deploy environment at
all — it is read from `/strad/{env}/gateway/static/OTEL_EXPORTER_OTLP_HEADERS`.
The core and any strad-image bundle hydrate it themselves at boot; a third-party
`supplementary-image` component cannot, so the renderer reads it from the store
and bakes it onto that component. Rotating it is therefore a **deploy**, not a
restart, and a deploy where any component would end up without it
[fails](/operate/deploy-model/#the-exception-a-container-that-cannot-ask-the-store)
rather than shipping a container that exports into a rejection.

The endpoint must speak **OTLP over HTTP/protobuf** — the OTLP spec's default for
the HTTP transport, port `4318` on a standard collector. strad appends the signal
paths itself, so give it the base URL (`https://host:4318`), not
`https://host:4318/v1/traces`.

Optional knobs, all standard: `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`,
`OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_METRIC_EXPORT_INTERVAL` (defaults to 15s, not
the usual 60s — a 60s window can miss the entire memory ramp that precedes an OOM
kill), `OTEL_TRACES_SAMPLER`.

:::caution[Don't set `OTEL_SERVICE_NAME` unless you mean it]
Left unset, each component names itself from `STRAD_COMPONENT`: `strad-core`,
`strad-bundle`, `strad-bundle-zimmer-secrets`. Setting `OTEL_SERVICE_NAME`
collapses every process into **one** service name — which is exactly the
averaging that hides which component is dying.
If you do set it, split by the `strad.component` resource attribute, which is always
present.
:::

## What every component reports

Each process carries these resource attributes:

- `service.name` — `strad-core`, `strad-<component>`
- `service.version` — the **image tag actually deployed**, not the VERSION file
- `service.namespace` — `strad`
- `service.instance.id` — a fresh UUID **per process start**
- `deployment.environment` (and `.name`) — `staging` | `prod` | `dev`
- `strad.mode` (`core` | `bundle`), `strad.component`

## The resource-constraint signals

### Memory — the OOM predictor

| Metric                                                                                  | Why                                                                                                 |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `strad.container.memory.limit`                                                          | The **cgroup** limit — the only number the OOM killer consults                                      |
| `strad.container.memory.usage`                                                          | cgroup usage, **including child processes** (i.e. Chromium)                                         |
| `strad.container.memory.utilization`                                                    | usage / limit, `0..1`. **This is the OOM predictor.**                                               |
| `strad.process.memory.rss` / `.heap.used` / `.heap.total` / `.heap.limit` / `.external` | Where the memory went. `.heap.limit` is the ceiling V8 enforces; `.heap.total` only grows toward it |

Two kinds of the bundle's tenants are **not** in the Node numbers and **are** in
the cgroup one: the shared Chromium, and the Go children the Grafana and
VictoriaLogs mounts supervise (`mcp-grafana`, `mcp-victorialogs`). A third is half in: the worker thread an image-diff or svg-tracer
call runs in counts toward `rss` but not toward `heap.*`, which measure the main
isolate only. `strad.process.memory.rss` will look calm while
`strad.container.memory.utilization` climbs, which is the whole reason the
container metric is the one to alert on.

The limit is read from the **cgroup** (`/sys/fs/cgroup/memory.max`), not from
`os.totalmem()`. This matters more than it sounds: inside the bundle's 2GB App
Platform container, `os.totalmem()` reports the _host's_ memory (tens of GB), so a
"percent memory used" computed the obvious way reads a comfortable single digit
while the kernel is about to kill you.

### CPU / saturation

| Metric                                         | Why                                                   |
| ---------------------------------------------- | ----------------------------------------------------- |
| `strad.eventloop.delay.p99` / `.mean` / `.max` | **The single best saturation signal for Node.**       |
| `strad.eventloop.utilization`                  | Fraction of the interval the loop was busy            |
| `strad.process.cpu.utilization`                | CPU-seconds per wall-second (`>1` = more than a core) |
| `strad.gc.duration`, `strad.gc.collections`    | GC pause distribution, by kind                        |

A saturated 1-vCPU box does not announce itself as "CPU: 100%". It announces
itself as an event loop that is 800ms behind — which is why every request suddenly
takes a second. Chromium is the expected culprit, and it shows up **here**, as lag
in the Node process waiting on it.

### Restarts

App Platform restarts a component on OOM. To make that loud:

- `service.instance.id` is regenerated per process, so
  **`count(distinct service.instance.id)` over a window is the restart count**.
- `strad.process.uptime` is a sawtooth. A reset to ~0 **is** a restart.

**The OOM fingerprint** is the two together: `strad.container.memory.utilization`
climbing toward 1.0, and then a new `service.instance.id` with uptime back at zero.

### Chromium

`good-eggs`, `fetchpet` and `pointsyeah` all drive a real headless Chromium — and
in the collapsed bundle they drive the **same one**, with a context per call. So
these metrics describe a single shared browser inside the `strad-bundle` process,
not one per server.

| Metric                          | Why                                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `strad.browser.launches`        | By outcome. In steady state this fires **once, at boot** — a nonzero rate means Chromium keeps dying. |
| `strad.browser.launch.duration` | Baseline ~1.06s. Watch it climb as the box saturates.                                                 |
| `strad.browser.active`          | Live browser processes                                                                                |
| `strad.browser.contexts.active` | Live contexts. Should return to ~0 between calls; if it climbs, contexts are leaking.                 |
| `strad.browser.crashes`         | Tagged `memory.pressure` = `high` \| `normal` \| `unknown`                                            |

That last attribute is the important one. Playwright reports an **OOM-killed**
Chromium and a Chromium that **crashed on a bad page** identically — a bare
`disconnected` event, no exit code, no reason. The container's memory pressure _at
the instant of the crash_ is the only thing that separates them, and it is gone a
second later, so we sample it there and bucket it. `memory.pressure=high` (≥0.85
utilisation) is the OOM fingerprint.

## MCP / gateway behaviour

**Spans**, nested into one waterfall:

```
mcp.request                     (SERVER; mode, principal kind, requested vs selected servers)
└── mcp.tools.call              (server slug, listed tool name, surface, arg count, byte sizes, outcome)
    └── mcp.upstream.call_tool  (CLIENT; server slug, upstream kind, timeout, outcome)
```

`strad.surface` on the tool-call span and its metrics is `mcp` for a call that
arrived at the endpoint and `playground` for one a signed-in human made from the
[console playground](/auth/overview/#the-console-playground). Both run the same
code, so without the attribute a latency graph would carry a human's thinking
time in the same series as an agent's calls. A playground call has no
`mcp.request` parent — it never crossed the HTTP endpoint.

W3C trace context (`traceparent`) is injected into every upstream hop, so the
bundle's spans join the core's trace. That is the difference between "the request
took 8s" and "the request took 8s, of which 7.6s was Chromium inside the bundle,
serving fetchpet".

**Metrics:** `strad.mcp.requests`, `strad.mcp.request.duration`,
`strad.mcp.in_flight` (concurrency), `strad.mcp.auth_failures` (401, by reason),
`strad.gateway.origin_auth` (requests `gateway.originAuth` checked, by `outcome`
and `mode`),
`strad.mcp.unavailable` (424 fail-closed, by server), `strad.mcp.unlistable` (a
`tools/list` that failed for a server the client named, by server),
`strad.mcp.tool_calls` and `strad.mcp.tool_call.duration` (by server + [tool](#mcptool--a-listed-name-or-unlisted)),
`strad.mcp.tool_denials` (**tools/call refusals by the capability policy, by
server** — see below), `strad.mcp.source_networks` (**how many networks each
caller used in the last hour** — see [whose request was it](#stradprincipal--whose-request-was-it)),
`strad.mcp.upstream.duration` (**per-server latency — this is what shows you
which server is starving the others**), `strad.mcp.upstream.errors`,
`strad.mcp.upstream.timeouts`, `strad.mcp.tool_surface` (**is a slug serving
anything at all** — see below), and `strad.mcp.mount_degraded` (**does the bundle
say a slug's mount is unwell** — below that).

Timeouts get their own counter deliberately. The MCP SDK's request timeout
defaults to **60s and applies at every hop**, so a slow tool behind the gateway
dies at exactly 60s and presents as a mysterious platform failure. Counting them
separately turns that into a one-glance diagnosis.

### `mcp.tool` — a listed name, or `(unlisted)`

The tool name on a `tools/call` is whatever the caller wrote after the `__`. On a
slug with no `tools.allow` list any string passes the capability check and is
forwarded, so recording it as it arrived would let any token holder mint a counter
series and a set of histogram buckets per string.

`mcp.tool` on `strad.mcp.tool_calls`, `strad.mcp.tool_call.duration` and the
`mcp.tools.call` span is therefore one of these:

- a name in the slug's `tools.allow`,
- a name in the last listing its server answered (for a builtin, any tool its
  module implements),
- `troubleshoot_host`, when strad answers that tool itself for a `local-tunnel`,
- `(unlisted)`, for everything else.

The lookup reads memory and never asks the upstream for a listing. The names come
from clients' own `tools/list` requests and from the tool-surface probe, which
runs at boot and then every minute. A listing that fails leaves the last good
one in place. After a restart or a roster reload, a slug that has not answered a
listing yet has no names, so its calls are counted as `(unlisted)` unless
`tools.allow` names the tool. That is normally seconds, and lasts as long as the
listings fail: a laptop that is off, an upstream that is down.

A steady `(unlisted)` count on a slug therefore has two readings. If
`strad.mcp.tool_surface` is above zero for it, a client is calling tools the
server does not have. If it is zero, strad may have no listing to check names against.
The name the client asked for is in neither the metrics nor the trace.

### `strad.principal` — whose request was it?

A stolen token used at a normal rate looks exactly like the agent it was stolen
from, unless the counters say whose requests they are. So the counters do:
`strad.mcp.requests`, `strad.mcp.tool_calls`, `strad.mcp.unavailable` and
`strad.mcp.tool_denials` carry `strad.principal`. Ingested as Prometheus, that is
the `strad_principal` label.

| Caller                                        | `strad.principal`            |
| --------------------------------------------- | ---------------------------- |
| a static token that verified                  | `token:<pubid>`              |
| an OAuth access token from strad's own server | `oauth`                      |
| a human in the console playground or app host | `google`, or `console-token` |
| the console dev bypass                        | `console-bypass`             |
| a flow-through call (`/_strad/reach`)         | `reach:<source slug>`        |
| core calling a bundle's `/mcp`                | `internal`                   |
| anything that got a 401                       | `unauthenticated`            |

The `pubid` is the token's public lookup key, the one the console lists. It is
not the token, and nothing about the secret half can be recovered or checked from
it. A value only appears after the credential has verified, so the set is
bounded by the token roster: a caller sending a thousand made-up tokens is one
`unauthenticated` series. A human is their kind and never their Google `sub` —
that is the person's identifier, kept off every exported record for the reason
[below](#a-policy-refusal-the-count-and-the-slug-together) — and a console login
token is minted per sign-in, so its id is dropped too.

It is on the counters and **not** on the duration histograms. A histogram is a
series per bucket, and "whose requests are slow" is a question for the span.

`strad.mcp.auth_failures` is the other half: every 401, by `auth.failure_reason`
— `no_authorization_header`, `malformed`, `wrong_env`, `unknown`, `revoked`,
`mismatch`, one of the `oauth_*` reasons, or on a bundle `no_internal_token` and
`internal_token_mismatch`. It carries no principal, because a
401 has none. An entitlement refusal is `strad.mcp.unavailable` (the 424), and a
capability refusal is `strad.mcp.tool_denials`; both carry the principal, so a
valid token probing for servers it does not have shows up by name.

**`strad.mcp.source_networks`** is a gauge, by `strad.principal` and nothing else:
how many distinct client networks (an IPv4 /24, an IPv6 /48) that principal has
called core's `/mcp` from in the last hour. Counted in memory, read when the
metrics are collected, so a quiet principal drops back to 0 on its own. No
address or network is ever exported, only the count. It stops at 64 per
principal, which also keeps the memory bounded.

```promql
# a token used from more than two networks in the last hour
max by (strad_principal) (strad_mcp_source_networks{strad_principal=~"token:.*"}) > 2

# a token's request rate, against its own last week
sum by (strad_principal) (rate(strad_mcp_requests_total[15m]))
```

Two limits to know (`HACKS.md` #151). The address is `req.ip`, which is the
left-most `X-Forwarded-For` entry, and a client can write that header itself, so
this catches a careless thief, not a careful one. And it is per process: with
more than one core instance each sees only its own requests, so each count is a
lower bound and the counts do not add up.

### `strad.mcp.tool_surface` — is a slug serving anything at all?

A gauge: how many tools each mounted server's **upstream** is currently offering,
attributed by `mcp.server` and `mcp.upstream.kind`. The background monitor
([architecture](/intro/architecture/#adapters)) records it on every probe.

**It is the signal this fleet was missing.** A slug can be configured, entitled,
routed and dead, and the only symptom is a `tools/list` that comes back empty —
which reads exactly like a server that has no tools. That state ran for a week on
both environments and left nothing behind but a stdout line nothing ingested (the
[log exporter](#logs--strads-own-events-and-only-those) is new, and is the other
half of this fix). A gauge pinned at zero for a slug, on the other hand, is a
thing you can alert on:

```promql
min_over_time(strad_mcp_tool_surface{mcp_upstream_kind="supplementary-image"}[15m]) == 0
```

Scope it by `mcp_upstream_kind`. A `remote-http` is somebody else's server on the
public internet, and paging you at 3am because deepwiki is having an afternoon is
how an alert gets muted. Scope by component too (`service_name`) if you want one
page per fault: core and each bundle run their own monitor, so a slug mounted in
both is two series for one problem.

**Only immutable attributes are on it, deliberately.** The `state` word — `ok` /
`empty` / `unreachable` — is on `/healthz` and in the log line and is _not_ here.
OTLP defaults to cumulative temporality, under which every attribute set ever
recorded keeps being re-exported at its last value, with no expiry. A
`state="unreachable"` series would be minted by the first probe of nearly every
deploy, since core comes up before its bundles do, and would then sit at zero for
the life of the process — latching the alert above the first time anything
recovered. The value already carries the fact.

It measures the **upstream's** surface, not what a client sees: the `tools:`
allow-list is applied on the listing path and not in the probe, so a slug whose
policy filters every tool away reads healthy here. `mcp.policy_unmatched_tools` is
the signal for that one.

`strad.mcp.unlistable` is its request-side companion — a `tools/list` that failed
for a server the client named. It needs its own counter because that failure
answers with a JSON-RPC error inside an HTTP **200**, so it moves nothing else.

### `strad.mcp.mount_degraded` — does the bundle say a mount is unwell?

A gauge: **1** when the bundle hosting a `supplementary-image` slug's mount reports
that mount degraded, **0** when it reports it serving. Same two attributes as
`strad.mcp.tool_surface` — `mcp.server` and `mcp.upstream.kind`, both from the
config — so the two join slug for slug. Recorded by core only, on every probe of
the monitor, from one `GET /healthz` per bundle (`src/gateway/mount-health.ts`).

It covers the tool surface's blind spot. A mount can list every tool and fail every
call: fetchpet's login selector went stale and it listed four tools and answered
`Login failed` to each of them for weeks, while `strad.mcp.tool_surface` read 4.
Tool lists are static and a login is not, and only the bundle knows — its own
`/healthz` says so, per mount. This is the reading of it:

```promql
max_over_time(strad_mcp_mount_degraded[15m]) == 1
  and on (mcp_server) strad_mcp_tool_surface > 0
```

That is "lists its tools, and its bundle says its calls fail" — the case above.

**One bit, and never the reason.** The bundle's `degraded` value is text core did
not author: `login failed: ${error.message}`, where the message is a browser
library's, quoting whatever page the login died on. core reads it for its
truthiness and drops it at the parse, so no gauge, event, stream line, `/healthz`
field or deploy annotation can carry it. A closed-set classification
(`login_failed`, `credential_missing`) would say more, and is deliberately not
here: the bundle sends prose rather than a class, so core would be picking the
class by pattern-matching an upstream's error message; and a class would have to be
an attribute, which under cumulative temporality re-exports forever at its last
value, the same trap the `state` word is kept off `tool_surface` for. The reason is
on the bundle's own `/healthz` and in its container log.

A slug with no reading records nothing, so while a bundle's report cannot be read
the series holds its last value. core's `/healthz` names those slugs in
`mountUnread`, `strad.mount_report` (below) says when a bundle's report became
unreadable and when it came back, and `strad.mcp.tool_surface` shows a bundle that
is down. The event that goes with the gauge, `strad.mount_state`, ships at **Info**:
one bit cannot tell a failed login from a credential a human deferred on purpose,
and the deferred case pages nobody, so alert on the gauge and scope it by slug. It
is reported and never gated on — see
[known limitations #40](/limitations/#40-the-tool-surface-monitor-asks-one-question-so-it-can-only-catch-one-kind-of-failure).

## What strad will never send

:::danger[The hard rule]
Tool **arguments**, tool **results**, request bodies, headers and tokens **never**
become span attributes, span events, metric attributes, or exception messages.
:::

strad proxies 1Password vault items, Gmail bodies, Google Docs and bank data.
Telemetry leaves the box and lands in an ingestor. A pipeline that exfiltrated
1Password contents to a third party would be far worse than the resource problem
the telemetry exists to diagnose.

What _is_ recorded is **shape and identity**: which server, which tool, how many
arguments, how many bytes, how long, and whether it failed — in one of a **fixed,
closed set** of error kinds (`timeout`, `upstream_unavailable`,
`local_machine_offline`, `server_unconfigured`, `not_selected`, …).

Two things that look like omissions and are not:

- **`recordException()` is never called.** It writes `exception.message` and
  `exception.stacktrace` as span-event attributes, and an upstream MCP server's
  error text is arbitrary text we did not author — it can echo the request back.
  Errors are _classified_ instead.
- **The stdout STREAM is never shipped.** It carries upstream error messages —
  arbitrary text strad did not author — and exporting it wholesale would drag
  those across this boundary. What is exported is strad's own events, field by
  field, against an allowlist. See below.

`test/telemetry.redaction.test.ts` pins all of this: it drives a real MCP tool
call with a credential-shaped canary planted in **both** the arguments and the
result, serialises every exported span, metric **and log record**, and asserts
the canary appears nowhere. It also asserts the useful signals _do_ emit —
otherwise it would pass happily on an implementation that exports nothing at all.

See `src/telemetry/redact.ts`.

## Logs — strad's own events, and only those

strad exports its structured events as OTLP logs. It does **not** export stdout.

That distinction is the entire design, and it was learned the expensive way. For
a long time there was no log exporter at all, on the reasoning above: stdout
carries upstream error text, so shipping the stream would breach the boundary.
Correct — and it cost a week. The `secrets` slug served zero tools in production;
`mcp.list_tools_failed` named the failure on every single request and went to a
stream with no ingestor. On App Platform, a log nobody ships is a log nobody
reads. The boundary held perfectly while the deployment was silently broken.

So `src/telemetry/events.ts` carries an **allowlist**: every event that may leave
the process, and for each one the exact fields that may go with it.

| Event                                                                                                                         | Why it is exported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp.list_tools_failed` / `mcp.list_resources_failed`                                                                         | a mounted slug is serving nothing. A transient failure (`408`, `429`, `500`/`502`/`503`/`504`, a JSON-RPC `-32603`, a dropped socket, a DNS try-again) is retried first, so for one of those this fires only once that budget is spent; `attempts` and `retry` say which case it was (absent when a listing stopped waiting for the slug at 30s), and `status`, `rpc_code` and `error_class` say what kind of failure — the HTTP status, the JSON-RPC code, the error's class from a closed list — without any upstream text                                                                                          |
| `mcp.list_retry`                                                                                                              | one transient listing failure the retry budget absorbed (`listing`, `attempt`, `delay_ms`, `error.kind`) — Info, not a fault                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `mcp.local_machine_offline`                                                                                                   | a `local-tunnel` host is off (`state: offline`), or has failed its listings for under five minutes (`unsteady`) — not a fault                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `strad.tool_surface_degraded` / `_recovered`                                                                                  | which slug, and when it changed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `strad.tool_surface_offline`                                                                                                  | a local-tunnel's machine is off — not degraded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `strad.tool_surface_unconfigured`                                                                                             | a slug waiting on a `mayBeUnseeded:` credential, or an `oauth:` slug nobody has connected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `mcp.server_unconfigured`                                                                                                     | the same, on a listing that named the slug                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `strad.tool_surface`                                                                                                          | the fleet summary, on change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `strad.mount_state`                                                                                                           | a mount went `degraded` or `ok` by its bundle's account — config slug and bundle, no reason. Info: a bit cannot tell a failed login from a deferral                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `strad.mount_report`                                                                                                          | a bundle's mount report went unreadable or came back — `outcome` is `ok` / `unreachable` / `unrecognised` / `unwired`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `mcp.unavailable`                                                                                                             | 424 fail-closed: a slug asked for and not entitled                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `mcp.policy_unmatched_tools`                                                                                                  | a `tools:` typo silently narrowing a toolset                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `mcp.tool_denied`                                                                                                             | a `tools/call` the capability policy withheld — the config slug, and neither the tool name the caller asked for nor the principal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `mcp.events_list_failed`                                                                                                      | one selected slug's `events/list` failed after its handshake advertised MCP Events, so its event types are missing from the union — the slug, the same `attempts` / `retry` / `status` / `rpc_code` / `error_class` the listing records carry, and nothing the upstream said. An unconfigured, offline or tools-only slug is skipped without one ([MCP Events](/servers/events/))                                                                                                                                                                                                                                     |
| `mcp.events_list_unreachable` / `_recovered`                                                                                  | nothing answered an `events/list` and the bundle behind the slug answered nothing either, at Info, with the fields of the `_failed` record; then either the slug answered again (`after_ms`) or, after two minutes, `mcp.events_list_failed` at ERROR                                                                                                                                                                                                                                                                                                                                                                 |
| `strad.readiness_failed` / `_store_diagnostics_failed` / `strad.console_render_failed`                                        | the event name only — that surface is failing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `mcp.auth_failed` / `mcp_oauth.refused` / `mcp_oauth.token_refused` / `console.login_refused` / `console.token_login_refused` | an authentication failure at each door: `reason` (and `stage`, `grant`, `code` where the door has one), every value a word strad wrote. No address, no token, no client id, no account. Throttled per reason, below                                                                                                                                                                                                                                                                                                                                                                                                   |
| `console.login_succeeded`                                                                                                     | the event name only — a Google sign-in to the console completed and was issued a session cookie. One record each, never throttled, so it is a count of completed sign-ins. `console.login_refused` is throttled per reason, so the two do not make a success rate. Who signed in is deliberately absent. A login token's success is `console.token_exchanged`, and the bootstrap-token bypass records neither                                                                                                                                                                                                         |
| `strad.route_failed`                                                                                                          | a route handler rejected and nothing under it caught — the route word, plus `error.kind`. A STREAMING route (`mcp_download`) emits the same record and then destroys the connection rather than ending it, so a truncated artifact is reported as a failed transfer instead of a short success                                                                                                                                                                                                                                                                                                                        |
| `strad.listening` / `strad.secrets_hydrated`                                                                                  | what this build mounted, and which keys resolved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `strad.boot_env_degraded`                                                                                                     | an optional boot key the store could not be read for after hydration's retries — names only. A required one stops the boot instead, and the per-key `strad.boot_env_hydration` line is on stdout only, because it is written before the exporter starts ([Secrets](/operate/secrets/#when-the-store-does-not-answer-at-boot))                                                                                                                                                                                                                                                                                         |
| `strad.mcp_json_unentitled`                                                                                                   | slugs the [`mcp.json` dialect](/servers/interface/#mcpservers--the-draft-sep-2633-input-dialect) attached with no entitlements — routed, reachable by nobody                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `strad.shutdown`                                                                                                              | a clean SIGTERM. Its **absence** is an OOM kill                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `strad.param_written` / `_write_failed` / `_refused`                                                                          | a server persisting a credential that rotated under it. `_write_failed` carries `reason` (`env_provider`, `no_store`, `no_reader`, `store_mismatch`, `read_failed`, `not_ours`, `write_failed`, `not_held`, `shutdown`), the store's numeric `status` when one answered, and `attempts`. The in-core write-back waits a transient refusal out first, and records each wait as `strad.param_write_retry` (Info: `reason`, `status`, `attempt`, `delay_ms`), so `_write_failed` means the retry budget was spent or the refusal was not transient. `strad.param_write_superseded` is a retry a later rotation made moot |
| `strad.deposit_written` / `_failed` / `_refused`                                                                              | strad-hostd's custody server depositing a secret through `POST /_strad/deposit` ([custody and deposit](/servers/hostd-custody/)). `caller` is the depositing `local-tunnel` slug, from the config; the target slug and variable go to stderr only. `_failed` carries the store's `status`; `_refused` (no bearer matched) carries nothing                                                                                                                                                                                                                                                                             |
| `strad.param_read`                                                                                                            | a server reading one of its own parameters live — a `paramsWritable:` boot read, or a `paramsRefresh:` poll. The deploy record a runtime rotation would otherwise not leave                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `strad.console_secret_action`                                                                                                 | a human finished an action on the console's secrets page: `action` is `created`, `rotated`, `deleted` or `revealed`, one record per parameter, so a bulk add emits several. `slug` and `variable` are names from the checked-in config or strad's own boot keys, else `(not configured)`: undeclared, or written to a store that does not own that path. The gateway namespace is `slug: (gateway)`. Never the typed path, the value, the note, the store's error or who did it. A failed store call records nothing                                                                                                  |
| `strad.console_reveal_refused`                                                                                                | a reveal turned down because the flag or the credential withholds it ([Secrets](/operate/secrets/#reveal-and-why-a-flag-is-not-a-boundary)): `slug` and `variable`, on the same terms. A reveal the store itself refused is not one of these                                                                                                                                                                                                                                                                                                                                                                          |
| `strad.param_render_refused` / `strad.store_read_retry`                                                                       | a parameter that [stopped rendering](/operate/secrets/#one-parameter-that-will-not-render), at Info, once per run of failures and once more when no older value may cover for it: `variable`, the store's `status`, Google's error code as `store_status` (from a closed list, never the message), and `serving` (`last_good` or `nothing`). `_read_retry` is one `400` on a store read about to be asked again. Neither pages; `mcp.list_tools_failed` does, once there is nothing to serve                                                                                                                          |
| `strad.store_reads_failed`                                                                                                    | no read of the parameter store has succeeded for fifteen minutes, at ERROR and every five minutes while that lasts: `status` (absent when nothing answered) and `since_ms`. It pages. Readers may still be served from what core holds, which is why this says so                                                                                                                                                                                                                                                                                                                                                     |
| `strad.store_parameters_unreadable`                                                                                           | a read of the parameter store, whole or of the parameters it still lacked, that [could not read every parameter](/operate/secrets/#one-unreadable-parameter-fails-its-own-namespace-not-the-store), at Info, at most once a minute: `count`, and the first one's parameter `id` (a fold of its path, never a value), `status` and `store_status` (the last two absent when the failure was not an HTTP answer). It does not page. A namespace the parameter may be under fails its own read, and that read is what pages                                                                                              |
| `strad.instance_read` / `strad.instance_read_failed` / `strad.instance_refused`                                               | a bundle host reading one [store-served instance's](/operate/secrets/#store-served-instances--a-mount-credentialed-from-its-own-namespace) own namespace through core — on every sync, so it is a heartbeat per instance as much as a record: `slug`, `tree` and a count of values, never a name or a value. The read failing, with `slug`. A request for a slug that is not a served instance, with no fields                                                                                                                                                                                                        |
| `strad.upstream_token_refreshed` / `_refresh_failed`                                                                          | a `remote-http` server with `oauthRefresh:` minting an upstream access token: the slug, whether the refresh token rotated, and on failure one of four reason words, the HTTP `status` or a `cause` (`timeout`, `connection`), and `since_ms`. `_refresh_failed` pages                                                                                                                                                                                                                                                                                                                                                 |
| `strad.upstream_token_refresh_unavailable`                                                                                    | a token endpoint that did not answer, at Info: the slug, `status` or `cause`. `_refresh_failed` follows at ERROR if no refresh [succeeds within two minutes](/servers/interface/#oauthrefresh--a-bearer-that-expires-minted-by-strad)                                                                                                                                                                                                                                                                                                                                                                                 |
| `console.token_minted` / `_exchanged` / `_revoked` / `_exchange_failed`                                                       | a console login token's life, by its public `jti`. `_exchange_failed` is a refusal of a token whose secret verified — replayed after use, revoked, expired, or put in a URL — and it is the tripwire, at ERROR                                                                                                                                                                                                                                                                                                                                                                                                        |
| `strad.connector_begin` / `_connected` / `_refused`                                                                           | a human consenting, in the console, for one slug                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `strad.connector_connect_failed`                                                                                              | the deployment could not carry a connect through, at `begin` or `callback` — the config slug and a closed `reason`, at ERROR. On an OAuth client the console could not read, also the config `variable`, a closed `failure` word and the store's HTTP `status` as a number                                                                                                                                                                                                                                                                                                                                            |
| `strad.connector_client_granted`                                                                                              | the console bound its OWN credential `secretAccessor` on one of this slug's OAuth client secrets — the config slug and `variable`, and `result` (`granted` when the IAM policy was written, `already` when it already said so). A deliberate widening of what the console can read, so it is a record rather than a line on stderr                                                                                                                                                                                                                                                                                    |
| `strad.connector_client_grant_failed`                                                                                         | that grant did not take — the config slug, a closed `reason`, and on a read failure the config `variable`, a closed `failure` word and the store's HTTP `status`, at ERROR. `reason: denied` is the one to alert on: the binding landed and the value still could not be read, which is what an IAM deny policy looks like                                                                                                                                                                                                                                                                                            |
| `strad.config_applied` / `strad.config_reloaded`                                                                              | the runtime server roster changed — the resulting slug list and the overlay `revision`. The first is a write through a door, the second is this process picking up another's. WHO made the change is deliberately absent: it is a person's email, and the stored overlay already carries it for the console                                                                                                                                                                                                                                                                                                           |
| `strad.config_reload_failed`                                                                                                  | a roster the process would not adopt — `reason` is one of `unreadable` / `invalid` / `rebuild_failed`, computed here rather than taken from an exception. An `unreadable` also carries `cause` (`timeout`, `http_status`, `no_answer`, `unparseable`, `other`), the HTTP `status` when there was one, `misses` and `since_ms`. It pages. A running core [waits out a first miss](/operate/runtime-config/#one-missed-read-is-not-a-fault)                                                                                                                                                                             |
| `strad.config_read_missed` / `_read_recovered`                                                                                | a read of the stored roster that failed and is being waited out, and the first to succeed after any failure, at Info: `cause`, `status`, `misses` and `since_ms`; `misses` and `after_ms`                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `telemetry.started`                                                                                                           | the event name only — the strad image's exporter came up. Its own fields are already resource attributes of the record carrying it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Three rules make it safe, and they are worth stating because the boundary is the
reason this exists at all rather than a `pino` transport:

1. **Deny by default.** A field not on its event's list is not exported — not
   truncated, not redacted, absent. Adding a field to a log call does not
   silently start shipping it; getting it on the list is how it ships.
2. **`error` is on no list.** Every upstream error message in this codebase lands
   in a field of that name — the one that mattered here was a full HTML page from
   someone else's Express. Where an event carries one, the exporter substitutes
   `error.kind`, the classification from `redact.ts`, which is one of a fixed set
   of words strad wrote.
3. **The streams still carry every event in full**, upstream text and all. An
   operator with a shell sees the upstream's own words; the ingestor sees
   strad's. One thing did change about them: an event whose name ends `_failed`
   or `_degraded` now goes to **stderr** regardless of which call site emitted
   it, so `mcp.auth_failed` moved off stdout. The stream now agrees with what the
   event is rather than with how it was written.

The connector events are the newest and the tightest. `slug` and `variable` come
from the **config** — the flow reads the slug out of sealed state and the variable
out of that server's `oauth:` block, never from a request — and `reason` on a
refusal is a `ConnectorErrorCode`: a closed set of strad's own words
(`account_mismatch`, `scope_not_granted`, `no_refresh_token`, …). Google's own
error bodies are read for nothing at all, not even for a message, so there is no
upstream text on this path to redact. `strad.connector_connect_failed` adds a
closed `stage` (`begin` or `callback`), and when the console cannot read the
slug's OAuth client, a closed `failure` word and the store's HTTP `status` as a
number, never its status text. The store's summary names the Secret Manager
resource, and it rides under `error`, which is on no list. Nothing derived from the credential — no
length, no prefix, no digest — exists anywhere in the flow to be exported. See
[Connectors](/operate/connectors/).

The **424's requested-server list** is filtered to slugs that actually exist in
the config, with the rest reduced to a count — `?servers=` is validated against
nothing, so it is one of the two places a client's own bytes reach strad's
vocabulary; the other is the tool name on a `tools/call`, which
[a policy refusal](#a-policy-refusal-the-count-and-the-slug-together) returns to. The same filtering applies to the `mcp.server` attribute on
`strad.mcp.unavailable`, where an unfiltered value would let any token holder
mint metric series at will.

Every exportable event a client can drive without completing a Google sign-in for each one — `mcp.list_tools_failed`,
`mcp.list_resources_failed`, `mcp.list_retry`, `mcp.local_machine_offline`,
`mcp.server_unconfigured`, `mcp.policy_unmatched_tools`, `mcp.unavailable`,
`mcp.tool_denied`, `mcp.events_list_failed`, `strad.route_failed`, `console.token_exchange_failed`, `strad.console_reveal_refused` and the five authentication failures — is throttled to one exported record per bucket per minute,
for the same queue-starvation reason. `mcp.events_list_unreachable` and its `_recovered` are not throttled, because a slug gets at most two pairs in half an hour. `strad.console_secret_action` is the other exception: each record costs a signed-in session a completed store call, and a throttle would swallow all but the first line of a bulk add. The bucket is the slug, except for
`strad.route_failed`, which carries none and buckets on the route instead, so a
flood on one route cannot hide another route's first record, and
`console.token_exchange_failed`, which buckets on the token's `jti` and the
refusal's `state`. The authentication failures carry no slug and bucket on their own closed fields (`reason`, plus `stage` or `grant` and `code`), so a spray of bad bearers exports one `mcp.auth_failed` per reason per minute: enough to alert on "someone is trying", and too few to evict anything. How many there were is `strad.mcp.auth_failures`, by the same `reason`. They export at INFO, `mcp.auth_failed` included despite its name, because a spray is somebody else's doing and not a fault in strad: `severity >= ERROR` stays the view of strad's own faults. `mcp_oauth.token_refused` skips `temporarily_unavailable`, so an outage cannot trip an alert on refusals. Each cause of one has its own record: `mcp_oauth.grant_store_unavailable` (`stage`) for the grant store, `mcp_oauth.upstream_unavailable` (`stage`, `reason`) for Google, and `mcp_oauth.refused` with `client_keys_unavailable` for a client's key host. The first two are throttled by their own fields, one a minute. `reason: request_refused` that does not stop is strad's own Google OAuth client being refused, not an outage. `strad.connector_client_grant_failed` is throttled per slug
beside `strad.connector_connect_failed`, for the same reason — a signed-in
session can press the repair button as often as it likes. A repeated fault is
therefore under-reported by up to a minute in the ingestor; the streams are never
throttled, and `strad.mcp.tool_surface` carries the same fact continuously. Fault events export at `SeverityNumber.ERROR`, so
`severity >= ERROR` finds them.

### The second table: what does not leave, and why

An empty slot in a deny-by-default allowlist reads the same whether it is a
verdict or nobody looking, and those are not the same fact. So `EXPORTABLE` has a
counterpart in the same file: **`NOT_EXPORTED`**, keyed the same way, whose values
are the reason. The ones worth knowing about:

| Event                                           | Why it stays on the stream                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `gateway.origin_auth_failed`                    | its fields are closed sets (`reason`, `mode`), but it fires before anything is authenticated, so anyone who can reach the platform ingress produces one record per request. `strad.gateway.origin_auth` counts the same thing by the same fields. The header's value is never in it                                                                                                                                                                                                              |
| `gateway.origin_auth_unconfigured`              | once per boot, and `strad.boot_env` already names the absent key                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `mcp.request`                                   | it fires on every authenticated request, which is the queue-starvation argument that throttles `mcp.auth_failed`, one token further in, and a record a minute of a successful request would say nothing the metric does not. Its fields would pass the field test — by that line `resolveSelection` has matched every requested slug against the entitled set — but the volume is the objection. The `mcp.request` span carries requested and selected; `strad.mcp.requests` counts the outcomes |
| `ui.playground.tool_call`                       | two of its three fields are ours, and `tool` is a string a human typed into a console text field. That leaves a slug-only shape — which `strad.mcp.tool_calls` with `strad.surface=playground` and `mcp.server` already carries, so an export minus `tool` would add nothing but a second spelling                                                                                                                                                                                               |
| `telemetry.disabled` / `telemetry.start_failed` | they fire around the lifecycle of the exporter that would carry them — one because none is configured, one because it failed to start — so `event()` finds no logger. One path is the exception: a throw from the runtime metrics or the browser hooks reaches `telemetry.start_failed` with a logger wired, and what it would add over its own name is `error`, which is on no list                                                                                                             |
| `errors.started` / `errors.start_failed`        | the same, one layer over: `startErrorReporter` runs before `startTelemetry`, so there is no log exporter yet to reach. `errors.started`'s fields are all safe and all unreachable                                                                                                                                                                                                                                                                                                                |

Those last four are the boot lines, and none of them is here for a redaction
reason — their fields would all pass the field test. Writing them down is the
point rather than an apology: when telemetry goes quiet, the line saying why is
on the container console and nowhere else.

### A policy refusal: the count and the slug, together

A `tools/call` the capability policy withholds throws **ahead of** the
`strad.mcp.tool_calls` block, so a refusal reaches that counter on no path at
all. It is answered by a pair instead, and the pair is the design:

- **`strad.mcp.tool_denials`**, a counter attributed by `mcp.server`,
  `strad.mode`, `strad.surface` and the bounded
  [`strad.principal`](#stradprincipal--whose-request-was-it) — and by nothing
  else. It is deliberately not
  an `outcome` on `strad.mcp.tool_calls`, which counts calls strad dispatched: a
  refusal never was one. Nor does it carry `mcp.tool`, because the name on a
  refusal is the caller's own string.
- **the `mcp.tool_denied` record**, carrying `slug` and nothing else. By the
  line that logs it the slug has survived `selected.includes()` and
  `registry.get()`, so it is one of the config's own slugs rather than the raw
  string off the wire.

Two fields stay in the payload and off the allowlist. `tool` is the caller's own
bytes. `principal` is subtler, and is why the trace has to reach the call site:
through `router.ts` it is the token record's `pubid`, read out of the store — but
`buildGatewayServer` serves both doors, and through the
[playground](/auth/overview/#the-console-playground) the same field is the Google
`sub` of the signed-in human. One allowlist entry cannot say "ours here, theirs
there", so it does not ship. The counter's `strad.principal` can, because it is
built by the door: a token is its `pubid`, a human is just `google`.

The stream carries all three for whoever is diagnosing which tool a caller
wanted; the ingestor gets the slug and the count. This is the same answer
`strad.mcp.auth_failures` gives for `mcp.auth_failed`: when the field cannot
ship, the count does.

### The boot line that says the exporter came up

`telemetry.started` exports its **name and nothing else**, and the empty field
list is the verdict rather than a shortcut. Core's next exported record is
`strad.listening`, and between the two sits `Registry.build` — every stdio
process spawned, every remote upstream connected. A boot that dies in there
leaves a running exporter and no record at all, so "the container never started"
and "the container started, telemetry was fine, and boot died mounting a server"
look identical from the ingestor. With this on the list they do not: one of them
has a `telemetry.started` and nothing after it.

**It ships from the strad image alone**, and the entry claims nothing wider. The
bundle and every supplementary image boot through
`telemetry/bundle/instrument.mjs`, which configures a trace exporter and a metric
reader and no log record processor — so those containers ship no log records at
all, and their copy of this line is a `console.log`.

None of its five fields is exported. `service`, `component` and `environment` are
already resource attributes of every exported record (`service.name`,
`strad.component`, `deployment.environment`), so exporting them again is a second
spelling of the same field; a record that arrived has proved its own `endpoint`;
and `browser` belongs to the Chromium observables it installs, which report
themselves. `startTelemetry`'s `log` seam defaults to `event()` so that the entry
means something; the seam is still injectable, because a test wants the payload
rather than the stream. One consequence worth knowing: `telemetry.start_failed`
lands on **stderr**, under `event()`'s rule that a `_failed` name goes to stderr
whatever emitted it.

Every `evt:` literal under `src/` appears in exactly one of the two tables.
`test/telemetry.event-export-decisions.test.ts` reads the call sites as text and
fails the build for an event in both or in neither — so a new `event()` call is a
verdict somebody wrote, not a record that quietly reaches nobody. It also demands
that `evt` be written as a string literal, because one built from a variable would
be invisible to that scan.

### An offline `local-tunnel` is not a fault, and does not export as one

A machine you own being switched off is the advertised behaviour of
[`local-tunnel`](/servers/interface/#2-local-tunnel), not an incident. Two
things follow, and both were learned by paging a production alert channel over a
laptop somebody had closed:

- **`error.kind` has a member for it: `local_machine_offline`.** The other kinds
  are chosen by matching the error's message, which is safe (strad reads the
  text, never exports it) and is all there is for an error thrown by `fetch` or
  by the SDK. But `LocalMachineOfflineError`'s message is strad's _own_ — it ends
  "Nothing is wrong with strad" — so it matched nothing and classified as
  `unknown`, the same word an unclassified fault gets. It now declares its kind
  instead of being guessed at, and a declared kind is honoured only against the
  closed set, so declaring one can never widen what may be exported. This is the
  label on the hop's **span** and on `strad.mcp.upstream.errors`, and the hop
  asks the offline verdict directly rather than reading the declaration: it is
  instrumented inside the frame that later builds that error, so it only ever
  sees the raw `fetch` or SDK failure. Before this, one closed laptop was
  scattered across `upstream_unavailable`, `timeout` and `unknown` by how the
  tunnel happened to fail.
- **It is reported as `mcp.local_machine_offline`, never `mcp.list_tools_failed`
  or `mcp.list_resources_failed`.** An event whose name ends `_failed` exports at
  ERROR, which is what `severity >= ERROR` — the first filter any operator writes
  — is for. Naming a closed laptop a strad fault there is a false page, and it
  cannot be fixed from the alert's side: excluding `error.kind:unknown` would
  silently stop alerting on real unclassified faults, and naming slugs in the
  rule duplicates deployment topology and fails silent for the next tunnel anyone
  adds. **The event name is what carries the distinction in the log channel** —
  `mcp.local_machine_offline` is not in `CLASSIFY_ERROR` and carries no
  `error.kind` at all, because there is nothing left for one to say. The
  resources path matters as much as the tools path here: `resources` is
  advertised unconditionally, so an offline machine throws there on every session
  that lists them, whether or not anyone asked for that slug.

A listing that times out on a connection cached while the machine was awake gets
the same treatment once a fresh handshake has also gone unanswered.

A machine that answers the handshake and still does not list is either a stuck
server or a flapping network, and so is one whose tunnel answers `520`. For the
first five minutes each of those is an `mcp.local_machine_offline` with
`state: unsteady`. If it lasts longer, it is a fault and pages as
`mcp.list_tools_failed`: `error.kind: timeout`, `attempts: 3` and `retry: deadline`
for the hang, `status: 520` for the other. See
[how that is decided](/intro/architecture/#an-ambiguous-failure-has-to-last-five-minutes-to-be-a-fault).
Each request that got no answer still counts on the hop's own metrics as
`timeout`, about half a minute later when it is given up on, even when the listing
it belonged to succeeded.

A client that names the slug gets a **successful** listing carrying one tool,
`<slug>__troubleshoot_host` — the slug stays connectable and says what to run on
the machine, rather than returning `200 {"tools":[]}`, which would read as "this
server has no tools". `explicit` on the record says who was asking: `true` when a
client named the slug, `false` when it was a fleet-wide listing.

Records are batched, not sent per-record: these are diagnostics, and a synchronous
round trip on the failure path would add latency to exactly the requests already
going badly. As with every other signal here, no `OTEL_EXPORTER_OTLP_ENDPOINT`
means no exporter and no behaviour change.

## Exception reporting — GlitchTip, over the Sentry protocol

Everything above stops at the process boundary. If strad **crashes** — an
uncaught `TypeError`, an unhandled rejection, a boot that throws — none of it
goes through `event()`, so none of it is exported. The stack lands on stdout,
which is never shipped, the component restarts, and the ingestor can tell you
`service.instance.id` changed but not one word about why.

strad closes that with a **Sentry-protocol** reporter pointed at a self-hosted
**GlitchTip**. Like OTLP, it is **off by default** and one environment variable
turns it on:

| Variable     | Type   | Example                                 |
| ------------ | ------ | --------------------------------------- |
| `SENTRY_DSN` | SECRET | `https://<key>@glitchtip.example.com/1` |

Unset — the default — and **nothing happens**: the SDK is behind a dynamic
`import()`, so it is not even loaded. No client, no process handler, no network,
and no log line. Set it and one `errors.started` line names the ingest host (never
the key) at boot.

It travels the same path as every other credential: seeded as
`strad-<env>-SENTRY_DSN` in GCP Secret Manager, injected as a SECRET env var by
`render-spec`, or — on a store-backed deployment — read from
`/strad/{env}/gateway/static/SENTRY_DSN` at boot like the other
[boot keys](/operate/secrets/#what-rotates-live-what-needs-a-restart-and-what-needs-a-redeploy).
Absent, the store roster reports it missing and the deploy is unaffected: it is
optional, like every other telemetry name.

Unlike `OTEL_EXPORTER_OTLP_HEADERS`, it does **not** reach a supplementary image.
Only strad's own process reports exceptions; a third-party container runs code
strad did not write, and a DSN is a write credential for the issue tracker.

:::caution[On a store-backed deployment this is core-only]
`SENTRY_DSN` is a name the **core** hydrates. It is deliberately not one of the
two a bundle hydrates, because that same list is what gets **baked** onto a
third-party supplementary image — adding it there would hand a DSN to every
container strad does not run. So under `gcp-parameter-store` a strad-image bundle
starts no reporter; under the `env` provider it gets the DSN as a broadcast
SECRET and does. Core is the process that answers `/mcp`, and it reports either
way.
:::

### What it reports

Uncaught exceptions, unhandled rejections, and boot failures — the last
explicitly, because `main().catch()` exits by a path no process handler ever
sees, and a boot that throws is the likeliest crash strad has. The reporter
therefore starts **before** the config is loaded, so a config that will not parse
is reported too; a deployment whose DSN is in the parameter store gets a second
start after hydration.

**A crash still behaves like a crash.** Both handlers preserve what Node does
with no listener registered: print, then exit non-zero. That takes two
deliberate departures from the SDK's defaults, because the mere presence of a
listener disables Node's own behaviour:

- The uncaught-exception integration runs with
  `exitEvenIfOtherHandlersAreRegistered: true`. Its default is to decline to
  exit if any _other_ `uncaughtException` listener exists — so one dependency
  adding one handler would leave a reported, unprinted, still-running process.
- strad registers its **own** `unhandledRejection` handler and does not install
  the SDK's. That integration's ignore list is unconditional and includes
  `AbortError` — the shape every timed-out store read in this codebase takes — so
  such a rejection would have been neither reported nor fatal.

Each event carries the identity OTLP already stamps — `environment` is
`deployment.environment` (`prod`, `staging`, `dev`), `release` is
`service.version` (the deployed image tag), and `strad.component` / `strad.mode`
are tags — so a GlitchTip issue and a Grafana log record line up without anyone
maintaining a mapping.

### What it deliberately does not report

**The `event()` fault path.** `mcp.list_tools_failed`, `strad.tool_surface_degraded`
and the rest are _not_ captured, and that is a decision:

- They already export as OTLP log records at ERROR severity, against a per-event
  field allowlist. Sending them twice buys no signal.
- They are the events an **upstream** can drive. `mcp.list_tools_failed` fires
  once per failing slug per listing, and its `error` is text strad did not author
  — the reason the allowlist ships `error.kind` instead. Feeding that into an
  issue tracker would fill it with someone else's HTML error page, grouped as a
  strad defect.

A caught, classified error is a condition strad handled. A crash is not. GlitchTip
holds the second kind.

### Secrets

This is the **one** channel in strad that ships free text, so it is also the one
with a filter in front of it:

- `sendDefaultPii: false`, and **no default integrations at all**. The SDK's
  defaults would attach request data (headers, cookies, query strings), console
  output as breadcrumbs — which is every upstream error message strad logs — and
  source-context lines read off disk. The only integrations installed are the two
  process handlers and `dedupe`.
- `beforeSend` **rebuilds the event from a key allowlist**, the same discipline as
  the log exporter's. `request`, `user`, `extra`, `breadcrumbs` and `modules` are
  dropped; so are stack-frame `vars` and source context. A field a future SDK
  version adds is dropped rather than shipped.
- Every string that survives goes through `scrubText()`: every credential-shaped
  env var this process holds is struck out **by value** (including the string
  leaves of a JSON one like `STRAD_TOKENS`), then PEM blocks, JWTs, `Bearer`
  lines, URL userinfo and `secret-ish-key = value` pairs are struck out by shape.
  Then it is truncated — a message long enough to be a payload is a payload.
- `tracesSampleRate: 0`, and `skipOpenTelemetrySetup: true` so the SDK never
  registers a tracer provider. Traces go to Tempo, from the OTel SDK above.

`test/telemetry.errors.test.ts` pins both ends: that an unset `SENTRY_DSN`
initialises nothing and installs no handler, and that a secret-bearing exception
does not survive `beforeSend` intact.

See `src/telemetry/errors.ts` and `src/telemetry/redact.ts`.

## The supplementary images

The gateway starts its own SDK in-process. A supplementary image can't — it isn't
strad — so each one boots through a **vendored OTEL bootstrap** instead:

```dockerfile
CMD ["node", "--import", "/app/host/otel/instrument.mjs", "/app/host/dist/index.js"]
```

`otel/instrument.mjs` is copied **byte-identical** into every image that has one.
Each image is its own Docker build context and cannot `COPY` from the repo root —
the same reason the `shared/` trees are vendored. `telemetry/bundle/instrument.mjs`
is the source of truth; it is the `telemetry` entry in the vendoring manifest
(`scripts/sync-vendored.mjs`), `npm run telemetry:sync` copies it to seven targets,
and `test/vendored.sync.test.ts` fails CI if any copy drifts.

Seven targets, because the per-server images (`bundle-api`, `good-eggs`, `fetchpet`,
`pointsyeah`, `onepassword`, `bundle-google`) still exist and are still built even
though only `strad-bundle` is deployed. See [Known limitations](/limitations/).

The telemetry env vars reach a supplementary component the same way — `appspec.ts`
forwards exactly the `OTEL_*` keys into a component that otherwise receives only its
own secrets. `test/appspec.telemetry.test.ts` pins that.

The bootstrap also publishes the Chromium hooks on `globalThis`, which the browser
servers call through a small local shim that no-ops when the bootstrap is absent.
That keeps the vendored `shared/` trees free of any dependency on strad.

## Failure modes (all of them safe)

Telemetry must never be able to take a live deployment down.

- **Endpoint unset** → no SDK starts, one `telemetry.disabled` log line, normal boot.
- **Endpoint malformed** → caught, logged as `telemetry.start_failed`, normal boot.
- **Collector unreachable at runtime** → the exporter retries and drops on a
  background timer. It never propagates into a request.
- **SIGTERM** → telemetry is flushed last, with its errors swallowed, so a dead
  collector cannot wedge the shutdown path. When a container is being killed for
  OOM, those last few seconds of memory metrics _are_ the diagnosis.
