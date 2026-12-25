import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { logs, SeverityNumber } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config/load.ts";
import {
  HttpServerAdapter,
  LocalMachineOfflineError,
  UpstreamError,
} from "../src/gateway/adapters/http.ts";
import { buildGatewayServer, listToolsFor } from "../src/gateway/mcpServer.ts";
import type { Registry } from "../src/gateway/registry.ts";
import { compileToolPolicies } from "../src/gateway/toolPolicy.ts";
import {
  disableEventExport,
  enableEventExport,
  resetEventThrottle,
} from "../src/telemetry/index.ts";

/**
 * A listing on a connection cached while a laptop was awake, after the laptop
 * has gone (#721).
 *
 * The request gets no answer, and a timeout alone cannot say whether the
 * machine left or its server is stuck. The first must not page and the second
 * must, so what is asserted throughout is the exported SEVERITY, not just the
 * error a caller sees.
 */

/** What the machine does with one request, by JSON-RPC method. */
type Answer = "ok" | "hang" | "cut" | { afterMs: number } | number;

interface Machine {
  url: string;
  /** Every JSON-RPC method that arrived, in order. */
  seen: string[];
  /** Swap how the machine behaves from here on. */
  answer: (fn: (method: string, nth: number) => Answer) => void;
  count: (method: string) => number;
  /** Let a running `slow` tool call finish. */
  finishSlowCall: () => void;
}

const cleanups: (() => Promise<unknown>)[] = [];
let exporter: InMemoryLogRecordExporter;

beforeEach(() => {
  exporter = new InMemoryLogRecordExporter();
  const provider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter })],
  });
  logs.disable();
  logs.setGlobalLoggerProvider(provider);
  enableEventExport("strad-test", "0.0.0");
  resetEventThrottle();
  cleanups.push(async () => {
    disableEventExport();
    await provider.shutdown().catch(() => {});
    logs.disable();
  });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const records = (): ReadableLogRecord[] => exporter.getFinishedLogRecords();
const errors = () =>
  records()
    .filter((r) => (r.severityNumber ?? 0) >= SeverityNumber.ERROR)
    .map((r) => r.body);
const named = (evt: string) => records().find((r) => r.body === evt);

async function machine(): Promise<Machine> {
  const seen: string[] = [];
  let decide: (method: string, nth: number) => Answer = () => "ok";
  let finishSlowCall = () => {};
  const slow = new Promise<void>((resolve) => (finishSlowCall = resolve));
  const count = (method: string) => seen.filter((m) => m === method).length;

  const app = express();
  app.use(express.json());
  app.all(/.*/, (req, res) => {
    void (async () => {
      if (req.method !== "POST") {
        res.status(405).end();
        return;
      }
      const method = (req.body as { method: string }).method;
      seen.push(method);
      const answer = decide(method, count(method));
      if (answer === "hang") return;
      if (answer === "cut") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": working\n\n");
        setTimeout(() => req.socket.destroy(), 20);
        return;
      }
      if (typeof answer === "object") {
        await new Promise((resolve) => setTimeout(resolve, answer.afterMs));
      }
      if (typeof answer === "number") {
        res.status(answer).send("no");
        return;
      }
      const mcp = new McpServer({ name: "laptop", version: "0" });
      mcp.tool("ping", "ping", {}, async () => ({ content: [] }));
      mcp.tool("slow", "slow", {}, async () => {
        await slow;
        return { content: [{ type: "text", text: "done" }] };
      });
      mcp.resource("app", "ui://laptop/app", async () => ({ contents: [] }));
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on("close", () => void transport.close());
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.body);
    })();
  });
  const server: HttpServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    seen,
    answer: (fn) => {
      seen.length = 0;
      decide = fn;
    },
    count,
    finishSlowCall: () => finishSlowCall(),
  };
}

function adapterFor(
  url: string,
  over: Partial<ConstructorParameters<typeof HttpServerAdapter>[0]> = {},
): HttpServerAdapter {
  const adapter = new HttpServerAdapter({
    slug: "laptop",
    kind: "local-tunnel",
    endpoint: async () => ({ url, headers: {} }),
    // What prod sets for a slug whose tool calls run for minutes.
    timeoutMs: 330_000,
    connectTimeoutMs: 1_000,
    localListingMs: [200, 400, 200],
    host: { slug: "laptop", commands: [] },
    ...over,
  });
  cleanups.push(() => adapter.close());
  return adapter;
}

const CONFIG = parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth:
  staticTokens: { enabled: true }
roles:
  admin: { servers: ["*"] }
servers:
  - { slug: laptop, kind: local-tunnel, url: "https://x.example/mcp", entitlements: [admin] }
`);
const POLICIES = compileToolPolicies(CONFIG);
const registryOf = (adapter: HttpServerAdapter) =>
  ({ get: () => adapter, slugs: ["laptop"] }) as unknown as Registry;

/** `tools/list?servers=laptop`, the shape that paged. */
const namedListing = async (adapter: HttpServerAdapter) =>
  (
    await listToolsFor(["laptop"], registryOf(adapter), POLICIES, () => {}, {
      onUnlistable: () => {},
    })
  ).map((t) => t.name);

describe("a listing on a cached connection to a machine that has gone", () => {
  it("answers promptly with troubleshoot_host and exports no ERROR", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url);
    await adapter.listTools();
    laptop.answer(() => "hang");

    const startedAt = Date.now();
    expect(await namedListing(adapter)).toEqual(["laptop__troubleshoot_host"]);

    // Seconds, not the slug's 330s tool-call budget.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(errors()).toEqual([]);
    expect(named("mcp.local_machine_offline")?.severityNumber).toBe(
      SeverityNumber.INFO,
    );
    // The verdict came from a fresh handshake, not from the timeout.
    expect(laptop.count("initialize")).toBe(1);
    expect(laptop.count("tools/list")).toBe(1);
  });

  it("lists the real tools when the machine is back before the second look", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url);
    await adapter.listTools();
    laptop.answer((method, nth) =>
      method === "tools/list" && nth === 1 ? "hang" : "ok",
    );

    expect(await namedListing(adapter)).toEqual([
      "laptop__ping",
      "laptop__slow",
    ]);
    expect(errors()).toEqual([]);
    expect(named("mcp.list_retry")?.attributes).toMatchObject({
      slug: "laptop",
      listing: "tools",
      attempt: 1,
      "error.kind": "timeout",
    });
  });

  it("asks the machine when a listing's stream is cut, and lists if it answers", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url);
    await adapter.listTools();
    laptop.answer((method, nth) =>
      method === "tools/list" && nth === 1 ? "cut" : "ok",
    );

    expect(await namedListing(adapter)).toHaveLength(2);
    expect(errors()).toEqual([]);
    expect(named("mcp.list_retry")?.attributes).toMatchObject({
      attempt: 1,
      "error.kind": "upstream_unavailable",
    });
  });

  it("says a machine that cuts every listing hung up, not that it timed out", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url);
    await adapter.listTools();
    laptop.answer((method) => (method === "tools/list" ? "cut" : "ok"));

    await expect(namedListing(adapter)).rejects.toThrow(/could not be listed/);
    expect(named("mcp.list_tools_failed")?.attributes).toMatchObject({
      "error.kind": "upstream_unavailable",
      retry: "budget",
    });
  });

  it("is offline when the stream is cut and the machine is gone", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url);
    await adapter.listTools();
    laptop.answer((method) => (method === "tools/list" ? "cut" : "hang"));

    expect(await namedListing(adapter)).toEqual(["laptop__troubleshoot_host"]);
    expect(errors()).toEqual([]);
  });

  it("lists when two requests are lost and the machine is still there", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url, {
      localListingMs: [200, 200, 2_000],
    });
    await adapter.listTools();
    laptop.answer((method, nth) =>
      method === "tools/list" && nth <= 2 ? "hang" : "ok",
    );

    // A network that comes and goes. Handshakes answering is not proof that
    // the server cannot list, so there is one more look before anything pages.
    expect(await namedListing(adapter)).toHaveLength(2);
    expect(errors()).toEqual([]);
  });

  it("takes a slow machine's first answer rather than starting over", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url);
    await adapter.listTools();
    laptop.answer((method, nth) =>
      method !== "tools/list" ? "ok" : nth === 1 ? { afterMs: 400 } : "hang",
    );

    // Only the first request is ever answered, after the look it was sent in.
    expect(await namedListing(adapter)).toHaveLength(2);
    expect(laptop.count("tools/list")).toBe(2);
    expect(errors()).toEqual([]);
  });

  it("is offline when the machine goes again during the second look", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url);
    await adapter.listTools();
    laptop.answer((method, nth) =>
      method === "tools/list" || (method === "initialize" && nth > 1)
        ? "hang"
        : "ok",
    );

    expect(await namedListing(adapter)).toEqual(["laptop__troubleshoot_host"]);
    expect(errors()).toEqual([]);
    expect(laptop.count("tools/list")).toBe(2);
  });

  it("draws the same line on resources/list", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url);
    expect(await adapter.listResources()).toHaveLength(1);
    laptop.answer(() => "hang");

    const server = buildGatewayServer({
      config: CONFIG,
      registry: registryOf(adapter),
      policies: POLICIES,
      mode: "core",
      selected: ["laptop"],
      principalId: "test",
      principalAttr: "test",
      log: () => {},
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    cleanups.push(() => client.close());

    expect(await client.listResources()).toEqual({ resources: [] });
    expect(errors()).toEqual([]);
    expect(named("mcp.local_machine_offline")).toBeDefined();
  });

  it("does not take down a tool call sharing the retired connection", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url);
    await adapter.listTools();
    const call = adapter.callTool("slow", {});
    await expect.poll(() => laptop.count("tools/call")).toBe(1);
    laptop.answer((method, nth) =>
      method === "tools/list" && nth <= 3 ? "hang" : "ok",
    );

    // Three at once, all timing out on the connection the call is running on.
    const listings = await Promise.all([
      adapter.listTools(),
      adapter.listTools(),
      adapter.listTools(),
    ]);
    expect(listings.map((l) => l.length)).toEqual([2, 2, 2]);

    laptop.finishSlowCall();
    expect((await call).content).toEqual([{ type: "text", text: "done" }]);
  });
});

describe("what must still page", () => {
  it("a machine that answers its handshake and never lists", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url);
    await adapter.listTools();
    laptop.answer((method) => (method === "tools/list" ? "hang" : "ok"));

    await expect(namedListing(adapter)).rejects.toThrow(/could not be listed/);
    expect(errors()).toEqual(["mcp.list_tools_failed"]);
    expect(named("mcp.list_tools_failed")?.attributes).toMatchObject({
      slug: "laptop",
      "error.kind": "timeout",
      rpc_code: -32001,
      attempts: 3,
      retry: "deadline",
    });
    expect(named("mcp.local_machine_offline")).toBeUndefined();
    expect(laptop.count("tools/list")).toBe(3);
  });

  it("a wrong path found by the last handshake, counting every request sent", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url);
    await adapter.listTools();
    laptop.answer((method, nth) =>
      method === "tools/list"
        ? "hang"
        : method === "initialize" && nth === 3
          ? 404
          : "ok",
    );

    await expect(namedListing(adapter)).rejects.toThrow(/could not be listed/);
    expect(errors()).toEqual(["mcp.list_tools_failed"]);
    expect(named("mcp.list_tools_failed")?.attributes).toMatchObject({
      status: 404,
      attempts: 3,
      retry: "not_transient",
    });
  });

  it.each([404, 500, 401])(
    "a machine whose fresh handshake is answered with a %i",
    async (status) => {
      const laptop = await machine();
      const adapter = adapterFor(laptop.url);
      await adapter.listTools();
      laptop.answer((method) => (method === "tools/list" ? "hang" : status));

      await namedListing(adapter).catch(() => {});
      expect(errors()).toEqual(["mcp.list_tools_failed"]);
    },
  );
});

describe("what does not change", () => {
  it("closing the adapter ends a listing that is waiting, and opens nothing", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url, { localListingMs: [60_000] });
    await adapter.listTools();
    laptop.answer((method) => (method === "tools/list" ? "hang" : "ok"));

    const listing = adapter.listTools();
    const ended = expect(listing).rejects.toThrow();
    await expect.poll(() => laptop.count("tools/list")).toBe(1);
    await adapter.close();
    await ended;
    expect(laptop.count("initialize")).toBe(0);
  });

  it("a tools/call timeout is a slow tool, never an offline machine", async () => {
    const laptop = await machine();
    const adapter = adapterFor(laptop.url, { timeoutMs: 300 });
    await adapter.listTools();
    laptop.answer(() => "hang");

    const err = await adapter.callTool("ping", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).not.toBeInstanceOf(LocalMachineOfflineError);
    expect(laptop.count("tools/call")).toBe(1);
  });

  it("a remote-http listing is sent once and held to timeoutMs", async () => {
    const vendor = await machine();
    const adapter = adapterFor(vendor.url, {
      kind: "remote-http",
      host: undefined,
      timeoutMs: 700,
    });
    await adapter.listTools();
    vendor.answer(() => "hang");

    const startedAt = Date.now();
    await expect(namedListing(adapter)).rejects.toThrow(/could not be listed/);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(690);
    expect(vendor.count("tools/list")).toBe(1);
    expect(errors()).toEqual(["mcp.list_tools_failed"]);
    expect(named("mcp.list_tools_failed")?.attributes).toMatchObject({
      attempts: 1,
      retry: "not_transient",
    });
  });
});
