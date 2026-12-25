import type { Server as HttpServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { logs, SeverityNumber } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import express, { type Request, type Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/load.ts";
import type { ServerAdapter } from "../src/gateway/adapters/types.ts";
import {
  EventsOutages,
  type EventsOutageReport,
} from "../src/gateway/events-outage.ts";
import { EVENTS_EXTENSION } from "../src/gateway/events.ts";
import { buildGatewayServer } from "../src/gateway/mcpServer.ts";
import {
  componentDownProbe,
  mountTargets,
} from "../src/gateway/mount-health.ts";
import type { ToolSurfaceSnapshot } from "../src/gateway/reachability.ts";
import { Registry } from "../src/gateway/registry.ts";
import { compileToolPolicies } from "../src/gateway/toolPolicy.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";
import {
  disableEventExport,
  enableEventExport,
  event,
  resetEventThrottle,
} from "../src/telemetry/index.ts";
import { DeadlineError } from "../src/util/deadline.ts";

/**
 * strad#736, record 2: an `events/list` that met a bundle in the middle of
 * being replaced paged, though the bundle was back twenty seconds later.
 *
 * The first half drives the real wiring — a bundle on a real port that goes
 * away and comes back, the HTTP adapter, the gateway server, the exporter —
 * because what matters is the record that leaves and its severity. The second
 * half pins the verdicts one by one.
 */

const CONFIG = parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth: { staticTokens: { enabled: true } }
roles: { admin: { servers: ["*"] } }
bundles: [{ name: bundle }]
servers:
  - slug: feed
    kind: supplementary-image
    image: ghcr.io/example/bundle:latest
    bundle: bundle
    path: /feed
    entitlements: [admin]
`);

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

/** A bundle host with one events mount, which can go away and come back. */
async function bundle() {
  const state = { refuse: false };
  const app = express();
  app.use(express.json());
  app.get("/healthz", (_req, res) => {
    res.json({ servers: [{ path: "/feed" }] });
  });
  app.post("/feed", async (req: Request, res: Response) => {
    const server = new McpServer(
      { name: "feed", version: "0" },
      { capabilities: { tools: {}, extensions: { [EVENTS_EXTENSION]: {} } } },
    );
    server.fallbackRequestHandler = async (request) => {
      if (request.method === "events/list" && !state.refuse)
        return { events: [{ name: "posted" }] } as never;
      throw Object.assign(new Error("no"), { code: -32602 });
    };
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
  let http: HttpServer | undefined;
  let port = 0;
  const up = () =>
    new Promise<void>((resolve) => {
      http = app.listen(port, "127.0.0.1", () => {
        port = (http!.address() as { port: number }).port;
        resolve();
      });
    });
  const down = () =>
    new Promise<void>((resolve) => {
      if (!http) return resolve();
      http.closeAllConnections();
      http.close(() => resolve());
      http = undefined;
    });
  await up();
  cleanup.push(down);
  return { state, up, down, url: `http://127.0.0.1:${port}` };
}

async function gateway(url: string, graceMs: number) {
  const exporter = new InMemoryLogRecordExporter();
  const provider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter })],
  });
  logs.disable();
  logs.setGlobalLoggerProvider(provider);
  enableEventExport("strad-test", "0.0.0");
  resetEventThrottle();
  const env = { STRAD_BUNDLE_URL_BUNDLE: url, STRAD_INTERNAL_TOKEN: "t" };
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const build = () =>
    Registry.build({
      config: CONFIG,
      secrets: sharedSecretProviders(new EnvSecretProvider({})),
      mode: "core",
      env,
    });
  const outages = new EventsOutages({ graceMs, retryMs: 50 });
  let registry = await build();
  outages.use(registry);
  /** What a roster change does: a new registry takes over, the old one closes. */
  const reload = async () => {
    const old = registry;
    registry = await build();
    outages.use(registry);
    await old.close();
  };
  cleanup.push(async () => {
    await registry.close();
    disableEventExport();
    await provider.shutdown().catch(() => {});
    logs.disable();
    vi.restoreAllMocks();
  });
  const list = async (): Promise<unknown[]> => {
    const server = buildGatewayServer({
      config: CONFIG,
      registry,
      policies: compileToolPolicies(CONFIG),
      mode: "core",
      selected: ["feed"],
      principalId: "test",
      principalAttr: "test",
      log: event,
      events: {
        advertise: true,
        outage: {
          outages,
          componentDown: componentDownProbe({
            targets: mountTargets(CONFIG),
            env,
          }),
        },
      },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      const res = await client.request(
        { method: "events/list", params: {} },
        ResultSchema.passthrough(),
      );
      return (res as unknown as { events: unknown[] }).events;
    } finally {
      await client.close();
      await server.close();
    }
  };
  const records = (prefix = "mcp.events_list_") =>
    exporter
      .getFinishedLogRecords()
      .filter((r) => String(r.body).startsWith(prefix))
      .map((r) => [r.body, r.severityNumber]);
  return { list, records, reload };
}

const UNREACHABLE = ["mcp.events_list_unreachable", SeverityNumber.INFO];
const RECOVERED = ["mcp.events_list_recovered", SeverityNumber.INFO];
const FAILED = ["mcp.events_list_failed", SeverityNumber.ERROR];

describe("events/list on a bundle that goes away", () => {
  it("does not page when the bundle is back within a rollout", async () => {
    const up = await bundle();
    const g = await gateway(up.url, 30_000);
    expect(await g.list()).toHaveLength(1);

    await up.down();
    expect(await g.list()).toEqual([]);
    await vi.waitFor(() => expect(g.records()).toEqual([UNREACHABLE]));

    await up.up();
    await vi.waitFor(
      () => expect(g.records()).toEqual([UNREACHABLE, RECOVERED]),
      { timeout: 10_000 },
    );
    expect(await g.list()).toHaveLength(1);
  }, 20_000);

  it("pages at ERROR when it stays away, with nobody asking again", async () => {
    const up = await bundle();
    const g = await gateway(up.url, 1_000);
    await g.list();
    await up.down();
    await g.list();
    await vi.waitFor(() => expect(g.records()).toEqual([UNREACHABLE, FAILED]), {
      timeout: 10_000,
    });
  }, 20_000);

  it("still pages when the roster changes during the wait", async () => {
    const up = await bundle();
    const g = await gateway(up.url, 1_500);
    await g.list();
    await up.down();
    await g.list();
    await vi.waitFor(() => expect(g.records()).toEqual([UNREACHABLE]));
    await g.reload();
    await vi.waitFor(() => expect(g.records()).toEqual([UNREACHABLE, FAILED]), {
      timeout: 10_000,
    });
  }, 20_000);

  it("pages at once when the bundle is up and the listing fails", async () => {
    const up = await bundle();
    const g = await gateway(up.url, 30_000);
    await g.list();
    up.state.refuse = true;
    await g.list();
    await vi.waitFor(() => expect(g.records()).toEqual([FAILED]));
  });
});

describe("EventsOutages", () => {
  const silent = () => new DeadlineError("events/list did not answer");

  function setup(
    listEvents: () => Promise<never[]>,
    over: Partial<EventsOutageReport> = {},
    kind: ServerAdapter["kind"] = "supplementary-image",
    graceMs = 60,
  ) {
    const seen: string[] = [];
    const outages = new EventsOutages({ graceMs, retryMs: 10 });
    const adapter = { kind, listEvents } as unknown as ServerAdapter;
    outages.use({ get: () => adapter });
    const report = (err: unknown) =>
      outages.failed("s", kind, err, {
        describe: (e) => ({ ...(e as { detail?: object }).detail }),
        log: (e) => seen.push(String(e.evt).replace("mcp.events_list_", "")),
        componentDown: async () => true,
        attemptMs: 50,
        ...over,
      });
    return { seen, report, outages };
  }
  const refusal = (detail: object) => Object.assign(new Error("x"), { detail });
  const fails = (detail: object) => () => Promise.reject(refusal(detail));

  it("a listing that hangs on a component that is up is a fault at once", async () => {
    const t = setup(fails({}), { componentDown: async () => false });
    await t.report(silent());
    await t.report(silent());
    expect(t.seen).toEqual(["failed", "failed"]);
  });

  it("a probe that throws counts as up: the fault is not held on a guess", async () => {
    const t = setup(fails({}), {
      componentDown: () => Promise.reject(new Error("probe")),
    });
    await t.report(silent());
    expect(t.seen).toEqual(["failed"]);
  });

  it.each([{ status: 503 }, { status: 401 }, { rpc_code: -32603 }])(
    "an answer (%o) is a fault at once",
    async (detail) => {
      const t = setup(fails({}));
      await t.report(refusal(detail));
      expect(t.seen).toEqual(["failed"]);
    },
  );

  it("a server strad does not deploy is a fault at once", async () => {
    const t = setup(fails({}), {}, "remote-http");
    await t.report(silent());
    expect(t.seen).toEqual(["failed"]);
  });

  it("one outage is one record, and once it has paged every failure is", async () => {
    const t = setup(fails({ rpc_code: -32000 }));
    await Promise.all([t.report(silent()), t.report(silent())]);
    expect(t.seen).toEqual(["unreachable", "failed"]);
    await t.report(silent());
    expect(t.seen).toEqual(["unreachable", "failed", "failed"]);
  });

  it("a component that comes back refusing is a fault, without the wait", async () => {
    const t = setup(fails({ status: 404 }), {}, undefined, 60_000);
    await t.report(silent());
    expect(t.seen).toEqual(["unreachable", "failed"]);
  });

  it("a slug that is no longer mounted has nothing left to report", async () => {
    const t = setup(fails({}));
    const waiting = t.report(silent());
    t.outages.use({ get: () => undefined });
    await waiting;
    expect(t.seen).toEqual(["unreachable"]);
  });

  it("an answer during a wait is a fault at once, whatever the wait finds", async () => {
    const t = setup(async () => []);
    const waiting = t.report(silent());
    await t.report(refusal({ status: 500 }));
    await waiting;
    expect(t.seen.sort()).toEqual(["failed", "recovered", "unreachable"]);
  });

  it("a third outage in half an hour is a fault at once: a crash loop is not a deploy", async () => {
    const t = setup(async () => []);
    for (let i = 0; i < 4; i++) await t.report(silent());
    expect(t.seen).toEqual([
      ...["unreachable", "recovered", "unreachable", "recovered"],
      ...["failed", "failed"],
    ]);
  });
});

describe("componentDownProbe", () => {
  const targets = mountTargets(CONFIG);
  const surfaces = (state: string, mountUnread: string[]) => () =>
    ({
      surfaces: [{ slug: "feed", state }],
      mountUnread,
    }) as unknown as ToolSurfaceSnapshot;

  it("believes the monitor's last look, or its own", async () => {
    const up = await bundle();
    const env = { STRAD_BUNDLE_URL_BUNDLE: up.url };
    const ask = (state: string, slug = "feed", unread = ["feed"]) =>
      componentDownProbe({
        targets,
        env,
        surfaces: surfaces(state, unread),
      })(slug);
    expect(await ask("ok")).toBe(false);
    // The bundle is back by the time anyone asks; the monitor saw it gone.
    expect(await ask("unreachable")).toBe(true);
    // One mount that cannot list, on a bundle whose report was read.
    expect(await ask("unreachable", "feed", [])).toBe(false);
    expect(await ask("ok", "not-a-bundle-slug")).toBe(false);
    await up.down();
    expect(await ask("ok")).toBe(true);
  });
});
