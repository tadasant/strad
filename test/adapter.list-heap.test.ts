import type { Server as HttpServer } from "node:http";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import express, { type Request, type Response } from "express";
import { afterEach, describe, expect, it } from "vitest";
import { HttpServerAdapter } from "../src/gateway/adapters/http.ts";

/**
 * What one `tools/list` leaves behind on a connection the adapter KEEPS.
 *
 * A `remote-http` connection lives for hours and the reachability prober lists
 * it every minute, so anything retained per listing is a leak with a clock on
 * it. #619 was the SDK's `client.listTools()`: it compiles every tool's
 * `outputSchema` and its Ajv instance keeps each copy. So the upstream here
 * declares one, and the assertion is on the heap rather than on which SDK
 * method was called.
 */

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** A nested `outputSchema`, a few KB of JSON: ordinary for a typed upstream. */
function schema(depth: number): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (let i = 0; i < 4; i++) {
    properties[`field_${i}`] =
      depth === 0
        ? { type: "string" }
        : { type: "array", items: schema(depth - 1) };
  }
  return { type: "object", properties, required: ["field_0"] };
}

const TOOLS = [
  {
    name: "typed",
    inputSchema: { type: "object", properties: {} },
    outputSchema: schema(2),
  },
];

/** What `typed` answers with. It does NOT satisfy the schema above. */
const MISMATCHED = { field_0: 7 };

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup() {
  let handshakes = 0;
  const app = express();
  app.use(express.json());
  app.post("/mcp", (req: Request, res: Response) => {
    const { id, method } = req.body as { id?: number; method: string };
    if (id === undefined) {
      res.status(202).end();
      return;
    }
    if (method === "initialize") handshakes += 1;
    const result =
      method === "initialize"
        ? {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "stub", version: "0" },
          }
        : method === "tools/list"
          ? { tools: TOOLS }
          : { content: [], structuredContent: MISMATCHED };
    res.json({ jsonrpc: "2.0", id, result });
  });
  const http = await new Promise<HttpServer>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  cleanup.push(() => new Promise<void>((r) => http.close(() => r())));
  const addr = http.address();
  if (typeof addr === "string" || !addr) throw new Error("no port");

  const adapter = new HttpServerAdapter({
    slug: "s",
    kind: "remote-http",
    endpoint: async () => ({
      url: `http://127.0.0.1:${addr.port}/mcp`,
      headers: {},
    }),
    timeoutMs: 5_000,
  });
  cleanup.push(() => adapter.close());
  return { adapter, handshakes: () => handshakes };
}

describe("repeated listings on one kept connection", () => {
  it("retain nothing per listing, outputSchema or not", async () => {
    const { adapter, handshakes } = await setup();
    const list = async (times: number): Promise<number> => {
      for (let i = 0; i < times; i++) await adapter.listTools();
      gc();
      return process.memoryUsage().heapUsed;
    };

    const warm = await list(20);
    const grownKb = ((await list(100)) - warm) / 1024;

    // One connection throughout, or the heap proves nothing: a reconnect drops
    // whatever the old one was holding.
    expect(handshakes()).toBe(1);
    // Compiled schemas retained per listing put this near 6 MB.
    expect(grownKb).toBeLessThan(2_048);
  });

  it("relay the outputSchema, and a result that does not match it", async () => {
    const { adapter } = await setup();
    const [tool] = await adapter.listTools();
    expect(tool?.outputSchema).toStrictEqual(TOOLS[0]?.outputSchema);
    // The client was listed the schema and judges the result. The gateway
    // refusing it would depend on whether this connection had listed yet.
    const result = await adapter.callTool("typed", {});
    expect(result.structuredContent).toStrictEqual(MISMATCHED);
  });
});
