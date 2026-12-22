import type { Server as HttpServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { metrics, trace } from "@opentelemetry/api";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config/load.ts";
import { HttpServerAdapter } from "../src/gateway/adapters/http.ts";
import { buildGatewayServer } from "../src/gateway/mcpServer.ts";
import { ToolSurfaceMonitor } from "../src/gateway/reachability.ts";
import { Registry } from "../src/gateway/registry.ts";
import { compileToolPolicies } from "../src/gateway/toolPolicy.ts";
import { awaitingConsent } from "../src/gateway/unconfigured.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";
import { resetInstruments } from "../src/telemetry/index.ts";

/**
 * `mcp.tool` comes from a bounded set (#690).
 *
 * On a slug with no `tools.allow`, any string a caller writes after the `__` is
 * forwarded. As a metric attribute it would be a counter series and a set of
 * histogram buckets per string, minted by anyone holding a token.
 */

const COUNTER = "strad.mcp.tool_calls";
const HISTOGRAM = "strad.mcp.tool_call.duration";
const SPAN = "mcp.tools.call";

let spans: InMemorySpanExporter;
let metricExporter: InMemoryMetricExporter;
let meterProvider: MeterProvider;
let tracerProvider: NodeTracerProvider;
const cleanup: Array<() => unknown> = [];

beforeEach(() => {
  spans = new InMemorySpanExporter();
  tracerProvider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(spans)],
  });
  tracerProvider.register();
  metricExporter = new InMemoryMetricExporter(
    AggregationTemporality.CUMULATIVE,
  );
  meterProvider = new MeterProvider({
    readers: [
      new PeriodicExportingMetricReader({
        exporter: metricExporter,
        exportIntervalMillis: 600_000,
      }),
    ],
  });
  metrics.setGlobalMeterProvider(meterProvider);
  resetInstruments();
});

afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  await meterProvider.shutdown();
  await tracerProvider.shutdown();
  metrics.disable();
  trace.disable();
  resetInstruments();
});

/**
 * An upstream listing `names`. An unknown name is answered the two ways real
 * servers do it: `isError` for `soft_*`, a JSON-RPC error for the rest. `lax_*`
 * is run anyway, by a server that never checks.
 */
async function upstream(names: string[]) {
  const state = { names, lists: 0, failLists: false, called: [] as string[] };
  const app = express();
  app.use(express.json());
  app.post("/mcp", async (req, res) => {
    const server = new McpServer(
      { name: "up", version: "0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      state.lists++;
      if (state.failLists) throw new Error("listing is down");
      return {
        tools: state.names.map((name) => ({
          name,
          inputSchema: { type: "object" as const },
        })),
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      const { name } = r.params;
      state.called.push(name);
      const content = [{ type: "text" as const, text: "answer" }];
      if (name.startsWith("lax_") || state.names.includes(name)) {
        return { content };
      }
      if (name.startsWith("soft_")) return { content, isError: true };
      throw new Error("no such tool");
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const http = await new Promise<HttpServer>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  cleanup.push(() => {
    http.closeAllConnections();
    http.close();
  });
  const { port } = http.address() as { port: number };
  return Object.assign(state, { url: `http://127.0.0.1:${port}/mcp` });
}

async function gateway(server: string) {
  const config = parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth: { staticTokens: { enabled: true } }
roles: { admin: { servers: ["*"] } }
servers:
  - slug: srv
    entitlements: [admin]
${server.replace(/^/gm, "    ")}
`);
  const registry = await Registry.build({
    config,
    secrets: sharedSecretProviders(new EnvSecretProvider({})),
    mode: "core",
    env: {},
  });
  cleanup.push(() => registry.close());
  const [near, far] = InMemoryTransport.createLinkedPair();
  await buildGatewayServer({
    config,
    registry,
    policies: compileToolPolicies(config),
    mode: "core",
    selected: ["srv"],
    principalId: "p",
    principalAttr: "token:p",
    log: () => {},
  }).connect(far);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(near);
  cleanup.push(() => client.close());
  /** Call and swallow: which outcome each call has is read off the metrics. */
  const call = (tool: string) =>
    client.callTool({ name: `srv__${tool}`, arguments: {} }).catch(() => null);
  return { client, registry, call };
}

const remote = (url: string, extra = "") =>
  `kind: remote-http\nurl: "${url}"${extra}`;

/** Sorted `tool outcome xN`, one per series, for each instrument. */
async function series(): Promise<{ counter: string[]; histogram: string[] }> {
  metricExporter.reset();
  await meterProvider.forceFlush();
  const all = metricExporter
    .getMetrics()
    .flatMap((r) => r.scopeMetrics)
    .flatMap((s) => s.metrics);
  const read = (name: string) =>
    (all.find((m) => m.descriptor.name === name)?.dataPoints ?? [])
      .map((d) => {
        const n =
          typeof d.value === "number"
            ? d.value
            : (d.value as { count: number }).count;
        return `${d.attributes["mcp.tool"]} ${d.attributes["outcome"]} x${n}`;
      })
      .sort();
  return { counter: read(COUNTER), histogram: read(HISTOGRAM) };
}

const both = (expected: string[]) => ({
  counter: expected,
  histogram: expected,
});

const spanTools = () =>
  spans
    .getFinishedSpans()
    .filter((s) => s.name === SPAN)
    .map((s) => s.attributes["mcp.tool"]);

const invented = (prefix: string) =>
  Array.from({ length: 5 }, (_, i) => `${prefix}_${i}`);

describe("mcp.tool on a slug with no tools.allow", () => {
  it("collapses invented names to one series per outcome, and names listed tools", async () => {
    const up = await upstream(["search", "fetch"]);
    const { client, call } = await gateway(remote(up.url));
    await client.listTools();

    const made = [...invented("lax"), ...invented("soft"), ...invented("hard")];
    for (const tool of [...made, "search", "fetch", "search"]) await call(tool);

    expect(await series()).toEqual(
      both([
        "(unlisted) error x5",
        "(unlisted) ok x5",
        "(unlisted) tool_error x5",
        "fetch ok x1",
        "search ok x2",
      ]),
    );
    // The trace carries the same bounded value: no caller's string in it.
    expect(new Set(spanTools())).toEqual(
      new Set(["(unlisted)", "search", "fetch"]),
    );
    // A label only. Every call reached the upstream under the name it was sent.
    expect(up.called).toEqual([...made, "search", "fetch", "search"]);
    // And no call bought a listing: this is the client's own.
    expect(up.lists).toBe(1);
  });

  it("does the same for a builtin, which needs no listing first", async () => {
    const { call } = await gateway(
      `kind: builtin\nmodule: "./servers/echo.js"`,
    );
    for (const tool of [...invented("made_up"), "echo"]) await call(tool);
    expect(await series()).toEqual(both(["(unlisted) error x5", "echo ok x1"]));
  });

  it("learns names from the tool-surface probe, for a client that never lists here", async () => {
    const up = await upstream(["search"]);
    const { registry, call } = await gateway(remote(up.url));
    // Before any listing there is nothing to vouch for the name.
    await call("search");
    await new ToolSurfaceMonitor({
      registry,
      log: () => {},
      warn: () => {},
    }).refresh();
    await call("search");
    expect(await series()).toEqual(both(["(unlisted) ok x1", "search ok x1"]));
    expect(up.lists).toBe(1);
  });

  it("follows the latest listing, and keeps it when a later one fails", async () => {
    const up = await upstream(["old_name"]);
    const { client, registry, call } = await gateway(remote(up.url));
    await client.listTools();
    up.names = ["new_name"];
    await client.listTools();
    up.failLists = true;
    await expect(registry.get("srv")!.listTools()).rejects.toThrow();

    await call("new_name");
    await call("old_name");
    expect(await series()).toEqual(
      both(["(unlisted) error x1", "new_name ok x1"]),
    );
  });
});

describe("knowsTool on the HTTP adapter", () => {
  it("answers in bare names for a prefixed upstream, through the oauth wrapper", async () => {
    // A strad bundle lists `srv__whoami`; the gateway calls it `whoami`. And an
    // `oauth:` slug is wrapped, so the method has to keep its `this`.
    const up = await upstream(["srv__whoami"]);
    const adapter = awaitingConsent(
      new HttpServerAdapter({
        slug: "srv",
        kind: "supplementary-image",
        endpoint: async () => ({ url: up.url, headers: {} }),
        timeoutMs: 5_000,
        innerPrefix: "srv",
      }),
      "REFRESH",
      async () => true,
    );
    cleanup.push(() => adapter.close());
    expect(adapter.knowsTool!("whoami")).toBe(false);
    await adapter.listTools();
    expect(adapter.knowsTool!("whoami")).toBe(true);
    expect(adapter.knowsTool!("srv__whoami")).toBe(false);
  });
});

describe("mcp.tool from strad's own words", () => {
  it("names a tools.allow entry before anything has listed", async () => {
    const up = await upstream(["search"]);
    const { call } = await gateway(
      remote(up.url, "\ntools: { allow: [search] }"),
    );
    await call("search");
    expect(await series()).toEqual(both(["search ok x1"]));
    expect(up.lists).toBe(0);
  });

  it("names troubleshoot_host on a local-tunnel, and nowhere else", async () => {
    const up = await upstream(["ping"]);
    const tunnel = await gateway(
      `kind: local-tunnel\nhostLabel: "a laptop"\nurl: "${up.url}"`,
    );
    await tunnel.call("troubleshoot_host");
    expect(await series()).toEqual(both(["troubleshoot_host ok x1"]));

    const plain = await gateway(remote(up.url));
    await plain.call("troubleshoot_host");
    expect(await series()).toEqual(
      both(["(unlisted) error x1", "troubleshoot_host ok x1"]),
    );
  });
});
