/**
 * The REAL reach client against a local streamable-HTTP MCP server standing in
 * for strad core's `/_strad/reach/<slug>/mcp`: the endpoint path, the bearer
 * token, namespaced tool names, and one connection per invocation. Loopback only.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { HttpReachClient, ReachError, callOrThrow, loadReachConfig } from "../src/index.js";

function fakeCore() {
  const seen: { method?: string; url?: string; auth?: string }[] = [];
  const srv = http.createServer(async (req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    if (req.headers.authorization !== "Bearer component-token") {
      res.writeHead(401).end("unauthorized");
      return;
    }
    const server = new Server({ name: "core", version: "0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      if (r.params.name === "google-sheets-tadas-tadasant-rw__get_sheet_values") {
        return { content: [{ type: "text", text: JSON.stringify({ values: [[String(r.params.arguments?.range)]] }) }] };
      }
      return { content: [{ type: "text", text: `tool ${r.params.name} is not granted` }], isError: true };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  return new Promise<{ srv: http.Server; seen: typeof seen; port: number }>((resolve) =>
    srv.listen(0, "127.0.0.1", () => resolve({ srv, seen, port: (srv.address() as AddressInfo).port })),
  );
}

describe("HttpReachClient", () => {
  it("speaks MCP to core's reach path for diet-tracker with the component token", async () => {
    const { srv, seen, port } = await fakeCore();
    try {
      const cfg = loadReachConfig({ STRAD_CORE_URL: `http://127.0.0.1:${port}/`, STRAD_INTERNAL_TOKEN: "component-token" });
      const reach = new HttpReachClient(cfg, "test");
      const a = await callOrThrow(reach, "google-sheets-tadas-tadasant-rw__get_sheet_values", { range: "'Entries'" });
      expect(a.content?.[0].text).toContain("Entries");
      await expect(callOrThrow(reach, "x__y", {})).rejects.toSatisfy(
        (e: unknown) => e instanceof ReachError && /not granted/.test(e.message) && e.tool === "x__y",
      );
      await reach.close();
      expect(seen.length).toBeGreaterThan(0);
      for (const s of seen) {
        expect(s.url).toBe("/_strad/reach/diet-tracker/mcp");
        expect(s.auth).toBe("Bearer component-token");
      }
      // One initialize (+ its notification) for the invocation, then one POST per call.
      expect(seen.filter((s) => s.method === "POST")).toHaveLength(2 + 2);
    } finally {
      srv.close();
    }
  });

  it("turns a refused connection into a ReachError", async () => {
    const { srv, port } = await fakeCore();
    try {
      const reach = new HttpReachClient(
        loadReachConfig({ STRAD_CORE_URL: `http://127.0.0.1:${port}`, STRAD_INTERNAL_TOKEN: "wrong" }),
        "test",
      );
      await expect(reach.callTool("x__y", {})).rejects.toSatisfy(
        (e: unknown) => e instanceof ReachError && /Could not connect/.test(e.message),
      );
      await reach.close();
    } finally {
      srv.close();
    }
  });
});
