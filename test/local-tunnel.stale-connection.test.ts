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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/load.ts";
import {
  HttpServerAdapter,
  LISTING_FAULT_AFTER_MS,
  LocalMachineOfflineError,
  UpstreamError,
} from "../src/gateway/adapters/http.ts";
import { buildGatewayServer, listToolsFor } from "../src/gateway/mcpServer.ts";
import { probeToolSurfaces } from "../src/gateway/reachability.ts";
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
    const time = clock();
    const adapter = adapterFor(laptop.url, { now: time.now });
    await adapter.listTools();
    laptop.answer((method) => (method === "tools/list" ? "cut" : "ok"));
    await unsteady(adapter);
    time.pass(LISTING_FAULT_AFTER_MS);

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

    expect(await resourceListing(adapter)).toEqual([]);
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

/** A clock that can be moved on, and otherwise runs. */
function clock(): { now: () => number; pass: (ms: number) => void } {
  let skipped = 0;
  return {
    now: () => Date.now() + skipped,
    pass: (ms) => (skipped += ms),
  };
}

/** A named listing that is ambiguous and not yet a fault. */
async function unsteady(adapter: HttpServerAdapter): Promise<void> {
  const before = errors().length;
  expect(await namedListing(adapter)).toEqual(["laptop__troubleshoot_host"]);
  expect(errors()).toHaveLength(before);
}

/** A client connected to the gateway, in this process. */
async function gatewayClient(adapter: HttpServerAdapter): Promise<Client> {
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
  return client;
}

/** `resources/list` through the gateway. */
async function resourceListing(adapter: HttpServerAdapter): Promise<unknown[]> {
  const client = await gatewayClient(adapter);
  const { resources } = await client.listResources();
  await client.close();
  return resources;
}

describe("a laptop whose network drops in and out (#763)", () => {
  /** Handshakes land, listings are lost: the shape of three of the four pages. */
  const lost = (method: string): Answer =>
    method.endsWith("/list") ? "hang" : "ok";
  /** The fourth: a silence, then the edge says 520 to what follows it. */
  const unusable = (method: string, nth: number): Answer =>
    method === "tools/list" ? (nth === 1 ? "hang" : 520) : "ok";

  it("logs no ERROR over the sequence that paged", async () => {
    const laptop = await machine();
    const time = clock();
    const adapter = adapterFor(laptop.url, { now: time.now });
    await adapter.listTools();

    // 03:23:50, then an offline verdict 20s later.
    laptop.answer(lost);
    await unsteady(adapter);
    expect(named("mcp.local_machine_offline")?.attributes).toMatchObject({
      slug: "laptop",
      state: "unsteady",
      explicit: true,
    });
    expect(named("mcp.local_machine_offline")?.severityNumber).toBe(
      SeverityNumber.INFO,
    );
    time.pass(20_000);
    laptop.answer(() => "hang");
    await expect(adapter.listTools()).rejects.toThrow(/is not reachable/);

    // 03:28:32, past the window counted from the first failure.
    time.pass(LISTING_FAULT_AFTER_MS);
    laptop.answer(unusable);
    await unsteady(adapter);
    time.pass(42_000);
    laptop.answer(() => "hang");
    await expect(adapter.listTools()).rejects.toThrow(/is not reachable/);

    // 04:10:40.
    time.pass(40 * 60_000);
    laptop.answer(lost);
    await unsteady(adapter);
    expect(errors()).toEqual([]);
  });

  it("starts over when a listing gets through", async () => {
    const laptop = await machine();
    const time = clock();
    const adapter = adapterFor(laptop.url, { now: time.now });
    laptop.answer(lost);
    await unsteady(adapter);
    time.pass(LISTING_FAULT_AFTER_MS);
    laptop.answer(() => "ok");
    expect(await namedListing(adapter)).toHaveLength(2);
    laptop.answer(lost);
    await unsteady(adapter);
  });

  it("draws the same line on resources/list", async () => {
    const laptop = await machine();
    const time = clock();
    const adapter = adapterFor(laptop.url, { now: time.now });
    laptop.answer(lost);
    expect(await resourceListing(adapter)).toEqual([]);
    expect(errors()).toEqual([]);
    expect(named("mcp.local_machine_offline")?.attributes).toMatchObject({
      state: "unsteady",
    });

    // An offline verdict from the OTHER listing is still about this machine.
    laptop.answer(() => "hang");
    await expect(adapter.listTools()).rejects.toThrow(/is not reachable/);
    time.pass(LISTING_FAULT_AFTER_MS);
    laptop.answer(lost);
    expect(await resourceListing(adapter)).toEqual([]);
    expect(errors()).toEqual([]);
  });

  it("does not add up two lost resource listings hours apart", async () => {
    const laptop = await machine();
    const time = clock();
    const adapter = adapterFor(laptop.url, { now: time.now });
    laptop.answer(lost);
    await resourceListing(adapter);

    // The next tools listing, with no client asking for resources.
    laptop.answer(() => "ok");
    await adapter.listTools();
    await expect.poll(() => laptop.count("resources/list")).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Answered, so nothing asks again.
    await adapter.listTools();
    expect(laptop.count("resources/list")).toBe(1);

    time.pass(3 * 60 * 60_000);
    laptop.answer(lost);
    expect(await resourceListing(adapter)).toEqual([]);
    expect(errors()).toEqual([]);
  });

  it("gets the same answer from troubleshoot_host when the re-check hangs", async () => {
    const adapter = adapterFor("http://127.0.0.1:1/mcp");
    adapter.listTools = () => new Promise(() => {});
    const client = await gatewayClient(adapter);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const call = client.callTool({
        name: "laptop__troubleshoot_host",
        arguments: {},
      });
      await vi.advanceTimersByTimeAsync(10_000);
      const res = await call;
      expect(JSON.stringify(res.content)).toMatch(
        /did not finish listing its tools/,
      );
      expect(res.isError).toBeFalsy();
    } finally {
      vi.useRealTimers();
      await client.close();
    }
  });
});

describe("what must still page", () => {
  it.each(["the handshake", "the listing"])(
    "a machine that keeps answering %s with a 520",
    async (where) => {
      const method = where === "the listing" ? "tools/list" : "initialize";
      const laptop = await machine();
      const time = clock();
      const adapter = adapterFor(laptop.url, { now: time.now });
      laptop.answer((m) => (m === method ? 520 : "ok"));
      await unsteady(adapter);
      time.pass(LISTING_FAULT_AFTER_MS - 10_000);
      await unsteady(adapter);
      time.pass(10_000);

      await expect(namedListing(adapter)).rejects.toThrow(
        /could not be listed/,
      );
      expect(errors()).toEqual(["mcp.list_tools_failed"]);
      expect(named("mcp.list_tools_failed")?.attributes).toMatchObject({
        status: 520,
        attempts: 1,
        retry: "not_transient",
      });
    },
  );

  it("a server that hangs on listings, when only the minute probe was asking", async () => {
    const laptop = await machine();
    const time = clock();
    const adapter = adapterFor(laptop.url, { now: time.now });
    laptop.answer((method) => (method === "tools/list" ? "hang" : "ok"));
    // The probe gives up before the looks run out and says `offline`. That is
    // its deadline talking, and it must not count as the machine being off.
    for (let minute = 1; minute <= 6; minute++) {
      const { snapshot } = await probeToolSurfaces({
        registry: registryOf(adapter),
        timeoutMs: 50,
      });
      expect(snapshot.surfaces[0]?.state).toBe("offline");
      // The listing it abandoned runs on to its own end.
      await expect
        .poll(() => laptop.count("tools/list"), { timeout: 5_000 })
        .toBe(minute * 3);
      await new Promise((resolve) => setTimeout(resolve, 300));
      time.pass(60_000);
    }

    // The first client to ask gets the fault, not another five minutes.
    await expect(namedListing(adapter)).rejects.toThrow(/could not be listed/);
    expect(errors()).toEqual(["mcp.list_tools_failed"]);
  });

  it("a server that lists tools and hangs on resources", async () => {
    const laptop = await machine();
    const time = clock();
    const adapter = adapterFor(laptop.url, { now: time.now });
    laptop.answer((method) => (method === "resources/list" ? "hang" : "ok"));
    await resourceListing(adapter);
    expect(errors()).toEqual([]);
    time.pass(LISTING_FAULT_AFTER_MS);
    expect(await namedListing(adapter)).toHaveLength(2);

    await resourceListing(adapter);
    expect(errors()).toEqual(["mcp.list_resources_failed"]);
  });

  it("a server that hangs on resources, however rarely a client lists them", async () => {
    const laptop = await machine();
    const time = clock();
    const adapter = adapterFor(laptop.url, { now: time.now });
    laptop.answer((method) => (method === "resources/list" ? "hang" : "ok"));
    await resourceListing(adapter);
    // Each re-check fails too, so the clock runs on.
    for (let hour = 1; hour <= 2; hour++) {
      time.pass(60 * 60_000);
      await adapter.listTools();
      await expect
        .poll(() => laptop.count("resources/list"), { timeout: 5_000 })
        .toBe(3 + hour * 3);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    // A re-check is not a client, and does not page by itself.
    expect(errors()).toEqual([]);

    await resourceListing(adapter);
    expect(errors()).toEqual(["mcp.list_resources_failed"]);
  });

  it("a 404, 500 or 401 while a network failure is still unsettled", async () => {
    for (const status of [404, 500, 401]) {
      resetEventThrottle();
      exporter.reset();
      const laptop = await machine();
      const adapter = adapterFor(laptop.url);
      laptop.answer((method) => (method === "tools/list" ? 520 : "ok"));
      await unsteady(adapter);
      laptop.answer((method) => (method === "tools/list" ? status : "ok"));
      await namedListing(adapter).catch(() => {});
      expect(errors()).toEqual(["mcp.list_tools_failed"]);
    }
  });

  it("a machine that answers its handshake and never lists", async () => {
    const laptop = await machine();
    const time = clock();
    const adapter = adapterFor(laptop.url, { now: time.now });
    await adapter.listTools();
    laptop.answer((method) => (method === "tools/list" ? "hang" : "ok"));
    await unsteady(adapter);
    expect(laptop.count("tools/list")).toBe(3);
    time.pass(LISTING_FAULT_AFTER_MS);

    await expect(namedListing(adapter)).rejects.toThrow(/could not be listed/);
    expect(errors()).toEqual(["mcp.list_tools_failed"]);
    expect(named("mcp.list_tools_failed")?.attributes).toMatchObject({
      slug: "laptop",
      "error.kind": "timeout",
      rpc_code: -32001,
      attempts: 3,
      retry: "deadline",
    });
    expect(laptop.count("tools/list")).toBe(6);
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
  it("a 520 from a hosted upstream is a fault the first time", async () => {
    const vendor = await machine();
    const adapter = adapterFor(vendor.url, {
      kind: "remote-http",
      host: undefined,
    });
    vendor.answer((method) => (method === "tools/list" ? 520 : "ok"));
    await expect(namedListing(adapter)).rejects.toThrow(/could not be listed/);
    expect(errors()).toEqual(["mcp.list_tools_failed"]);
  });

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
