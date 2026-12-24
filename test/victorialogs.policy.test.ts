import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMCPServer } from "../servers/victorialogs/shared/src/server.ts";
import { tokenStoreFromConfig } from "../src/auth/index.ts";
import { mintToken } from "../src/auth/tokens.ts";
import { parseConfig } from "../src/config/load.ts";
import { Registry } from "../src/gateway/registry.ts";
import { createApp } from "../src/http/app.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";

/**
 * A slug that allows only `count_logs` serves counts and no log text.
 *
 * The mount always runs at full capability, so the tools that return log lines
 * are one HTTP hop away and only the gateway's `tools:` policy withholds them.
 * This runs the real gateway in front of the real mount code. The child process
 * and Grafana are stand-ins, and both would answer with the marker, so a call
 * that got through would show it. `upstreamCalls` proves the rest: a refused
 * call never leaves the gateway.
 */

const MARKER = "zqxmarker7f3a9";
const START = Date.parse("2026-01-31T09:00:00Z");
const ARGS = {
  filter: "error",
  start: "2026-01-31T09:00:00Z",
  end: "2026-01-31T09:20:00Z",
  step: "10m",
};

const upstreamCalls: string[] = [];
const servers: HttpServer[] = [];
let mount: ReturnType<typeof createMCPServer>;
let gatewayUrl: string;

const token = mintToken({ env: "test", label: "admin", roles: ["admin"] });
const env: NodeJS.ProcessEnv = { STRAD_TOKENS: JSON.stringify([token.record]) };

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise<void>((done) => server.once("listening", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A Grafana that answers with one count, wrapped in the marker. */
function grafanaApp(): express.Express {
  const app = express();
  app.post("/api/ds/query", (_req, res) => {
    res.json({
      results: {
        A: {
          status: 200,
          frames: [
            {
              schema: { name: MARKER, fields: [{ labels: { app: MARKER } }] },
              data: { values: [[START], [5]] },
            },
          ],
        },
      },
    });
  });
  return app;
}

/** The mount, served the way the bundle host serves it: a Server per request. */
function mountApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.all("/mcp", async (req, res) => {
    const body = req.body as { method?: string; params?: { name?: string } };
    if (body.method === "tools/call") {
      upstreamCalls.push(String(body.params?.name));
    }
    const server = new McpServer(
      { name: "strad-victorialogs", version: "test" },
      { capabilities: { tools: {} } },
    );
    await mount.registerHandlers(server);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  return app;
}

beforeAll(async () => {
  const grafana = await listen(grafanaApp());
  mount = createMCPServer({
    version: "test",
    env: {
      PATH: process.env.PATH,
      VL_INSTANCE_ENTRYPOINT: `${grafana}/api/datasources/proxy/uid/logs`,
    },
    binary: fileURLToPath(
      new URL(
        "../servers/victorialogs/shared/test/fake-mcp-victorialogs.mjs",
        import.meta.url,
      ),
    ),
    log: () => {},
  });
  const url = `${await listen(mountApp())}/mcp`;

  const config = parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth:
  staticTokens: { enabled: true }
roles:
  admin: { servers: ["*"] }
servers:
  - slug: logs-counts
    kind: remote-http
    url: ${url}
    entitlements: [admin]
    tools:
      allow: [count_logs]
  - slug: logs-full
    kind: remote-http
    url: ${url}
    entitlements: [admin]
`);
  const registry = await Registry.build({
    config,
    secrets: sharedSecretProviders(new EnvSecretProvider({})),
    mode: "core",
    env,
  });
  gatewayUrl = await listen(
    createApp({
      config,
      registry,
      tokenStore: tokenStoreFromConfig(config, env),
      mode: "core",
      env,
    }),
  );
});

afterAll(async () => {
  await mount?.close();
  for (const server of servers) server.close();
});

beforeEach(() => {
  upstreamCalls.length = 0;
});

async function withClient<T>(
  slug: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(
      new URL(`${gatewayUrl}/mcp?servers=${slug}`),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${token.plaintext}` },
        },
      },
    ),
  );
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

describe("a slug that allows only count_logs", () => {
  it("lists count_logs and nothing else; the same mount without a policy lists more", async () => {
    const names = (slug: string) =>
      withClient(slug, async (c) =>
        (await c.listTools()).tools.map((t) => t.name).sort(),
      );
    expect(await names("logs-counts")).toEqual(["logs-counts__count_logs"]);
    expect(await names("logs-full")).toEqual([
      "logs-full__count_logs",
      "logs-full__die",
      "logs-full__echo_call",
      "logs-full__echo_process",
    ]);
  });

  it("refuses a tool that returns text, before anything leaves the gateway", async () => {
    // Control: on the slug without a policy, this very call returns the marker.
    const open = await withClient("logs-full", (c) =>
      c.callTool({
        name: "logs-full__echo_call",
        arguments: { note: MARKER },
      }),
    );
    expect(JSON.stringify(open.content)).toContain(MARKER);
    expect(upstreamCalls).toEqual(["echo_call"]);
    upstreamCalls.length = 0;

    for (const name of ["echo_call", "echo_process", "query", "hits"]) {
      await withClient("logs-counts", async (c) => {
        await expect(
          c.callTool({ name: `logs-counts__${name}`, arguments: {} }),
        ).rejects.toThrow(/capability policy withholds it/);
      });
    }
    expect(upstreamCalls).toEqual([]);
  });

  it("answers count_logs with numbers alone, through the gateway", async () => {
    const result = await withClient("logs-counts", (c) =>
      c.callTool({ name: "logs-counts__count_logs", arguments: ARGS }),
    );
    expect(result.content).toEqual([
      {
        type: "text",
        text: '[["2026-01-31T09:00:00Z",5],["2026-01-31T09:10:00Z",0]]',
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(MARKER);
    expect(upstreamCalls).toEqual(["count_logs"]);
  });
});
