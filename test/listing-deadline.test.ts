import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/load.ts";
import type { ServerAdapter } from "../src/gateway/adapters/types.ts";
import {
  buildGatewayServer,
  LIST_DEADLINE_MS,
  listToolsFor,
} from "../src/gateway/mcpServer.ts";
import type { Registry } from "../src/gateway/registry.ts";
import { compileToolPolicies } from "../src/gateway/toolPolicy.ts";
import { resetEventThrottle } from "../src/telemetry/index.ts";

/**
 * One upstream that accepts a listing and never answers it must not cost a
 * caller every other server's tools. An MCP client gives a request 60s, and a
 * slug's own `timeoutMs` is 120s by default, so waiting the slug out loses the
 * whole list.
 */

const tool = (name: string): Tool => ({
  name,
  inputSchema: { type: "object", properties: {} },
});

const after = <T>(ms: number, value: T): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));

function adapter(
  slug: string,
  listTools: () => Promise<Tool[]>,
  over: Partial<ServerAdapter> = {},
): ServerAdapter {
  return {
    slug,
    kind: "remote-http",
    listTools,
    callTool: () => Promise.reject(new Error("unused")),
    close: () => Promise.resolve(),
    ...over,
  };
}

const registryOf = (...adapters: ServerAdapter[]): Registry =>
  ({
    slugs: adapters.map((a) => a.slug),
    get: (slug: string) => adapters.find((a) => a.slug === slug),
  }) as unknown as Registry;

const CONFIG = parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth: { staticTokens: { enabled: true } }
roles: { admin: { servers: ["*"] } }
servers:
  - { slug: ok, kind: remote-http, url: "https://ok.example/mcp", entitlements: [admin] }
`);
const POLICIES = compileToolPolicies(CONFIG);

const never = <T>(): Promise<T> => new Promise<T>(() => {});
const healthy = adapter("ok", async () => [tool("ping")], {
  listResources: async () => [{ uri: "ui://ok/app", name: "app" }],
});
const hung = adapter("hung", never, { listResources: never });

let stderr: ReturnType<typeof vi.spyOn>;
const failed = (evt: string): Record<string, unknown>[] =>
  stderr.mock.calls
    .map((c: unknown[]) => JSON.parse(String(c[0])) as Record<string, unknown>)
    .filter((e: Record<string, unknown>) => e.evt === evt);

beforeEach(() => {
  vi.useFakeTimers();
  resetEventThrottle();
  stderr = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a listing with one upstream that never answers", () => {
  it("unfiltered tools/list goes on without it, inside a client's 60s", async () => {
    expect(LIST_DEADLINE_MS).toBeLessThan(60_000);
    const listing = listToolsFor(
      ["hung", "ok"],
      registryOf(hung, healthy),
      POLICIES,
      () => {},
    );
    await vi.advanceTimersByTimeAsync(LIST_DEADLINE_MS);

    expect((await listing).map((t) => t.name)).toEqual(["ok__ping"]);
    expect(failed("mcp.list_tools_failed")).toEqual([
      expect.objectContaining({
        slug: "hung",
        explicit: false,
        rpc_code: -32001,
        error: expect.stringContaining("timed out") as string,
      }),
    ]);
  });

  it("resources/list goes on without it, named or not", async () => {
    const server = buildGatewayServer({
      config: CONFIG,
      registry: registryOf(hung, healthy),
      policies: POLICIES,
      mode: "core",
      selected: ["hung", "ok"],
      principalId: "test",
      principalAttr: "test",
      log: () => {},
      explicit: { onUnlistable: () => {} },
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const listing = client.listResources();
    await vi.advanceTimersByTimeAsync(LIST_DEADLINE_MS);

    expect((await listing).resources.map((r) => r.uri)).toEqual([
      "ui://ok/app",
    ]);
    expect(failed("mcp.list_resources_failed")).toHaveLength(1);
    await client.close();
    await server.close();
  });

  it("leaves a named tools/list to the slug's own timeout", async () => {
    const slow = adapter("ok", () =>
      after(LIST_DEADLINE_MS * 2, [tool("ping")]),
    );
    const listing = listToolsFor(["ok"], registryOf(slow), POLICIES, () => {}, {
      onUnlistable: () => {},
    });
    await vi.advanceTimersByTimeAsync(LIST_DEADLINE_MS * 2);
    expect(await listing).toHaveLength(1);
  });

  it("does not cut a local-tunnel's own, longer looks short", async () => {
    const laptop = adapter(
      "ok",
      () => after(LIST_DEADLINE_MS + 20_000, [tool("ping")]),
      { kind: "local-tunnel" },
    );
    const listing = listToolsFor(
      ["ok"],
      registryOf(laptop),
      POLICIES,
      () => {},
    );
    await vi.advanceTimersByTimeAsync(LIST_DEADLINE_MS + 20_000);
    expect(await listing).toHaveLength(1);
    expect(failed("mcp.list_tools_failed")).toEqual([]);
  });
});
