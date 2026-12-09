import type { Server as HttpServer } from "node:http";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { logs, SeverityNumber } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config/load.ts";
import type { StradConfig } from "../src/config/schema.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildGatewayServer, listToolsFor } from "../src/gateway/mcpServer.ts";
import { probeToolSurfaces } from "../src/gateway/reachability.ts";
import { Registry } from "../src/gateway/registry.ts";
import { compileToolPolicies } from "../src/gateway/toolPolicy.ts";
import {
  awaitingConsent,
  ServerUnconfiguredError,
} from "../src/gateway/unconfigured.ts";
import {
  createFakeGcp,
  RESOLVER_PERMISSIONS,
} from "../src/secrets/parameters/fake.ts";
import { serverParameterPath } from "../src/secrets/parameters/namespace.ts";
import {
  buildPresenceReport,
  PRESENCE_ROUTE,
} from "../src/secrets/presence.ts";
import { buildSecretProviders } from "../src/secrets/provider/index.ts";
import {
  disableEventExport,
  enableEventExport,
  errorKind,
  resetEventThrottle,
} from "../src/telemetry/index.ts";

/**
 * tadasant/strad#613: `google-drive-tadas-tadasant-rw` was CONNECTED after the
 * last prod deploy, which ran before its connector was seeded. The store held
 * its refresh token; the running bundle held none of its per-slug connector
 * variables, mounted nothing at the slug's path, and answered 404 — and core
 * paged `strad_log_faults` with `mcp.list_tools_failed` and
 * `mcp.list_resources_failed` at ERROR.
 *
 * The bundle host mounts a per-slug Google instance by its OAuth APP PAIR (the
 * client id and secret), so the 404 means the bundle holds no pair. A bundle
 * holding the pair has mounted the slug — degraded without its token, but
 * there — and a 404 from it is a real fault.
 *
 * Both halves are the claim, and the second is the one that must never regress:
 *
 *   1. CONNECTED, NOT YET DEPLOYED — the store holds the token, the bundle
 *      reports the per-slug app pair `absent`, and the slug 404s — is
 *      `mcp.server_unconfigured` at Info, `unconfigured` on `/healthz`, and an
 *      MCP error that says to redeploy.
 *   2. Everything else — the bundle HOLDS the token and still 404s, holds the
 *      pair without the token and 404s, a 500, a bundle that cannot answer
 *      presence, a store that cannot be read — is still `mcp.list_tools_failed`
 *      at ERROR, and still pages.
 *
 * The bundle is a real HTTP server answering the real presence route from
 * `buildPresenceReport` over its own environment, and `status` to every MCP
 * path. The OTLP log records are captured the way the process exports them.
 */

const ENV = "test";
const SLUG = "google-drive-tadas-tadasant-rw";
const CLIENT_ID = "GOOGLE_DRIVE_OAUTH_CLIENT_ID";
const CLIENT_SECRET = "GOOGLE_DRIVE_OAUTH_CLIENT_SECRET";
const REFRESH = "GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN";
/** What the renderer bakes connector variables under: per-slug, never bare. */
const PREFIX = "GOOGLE_DRIVE_TADAS_TADASANT_RW__";
const TOKEN_KEY = PREFIX + REFRESH;
const TOKEN = "1//refresh-token";
/** The per-slug app pair, as a bundle deployed after the connector was seeded holds it. */
const PAIR = {
  [PREFIX + CLIENT_ID]: "1234.apps.googleusercontent.com",
  [PREFIX + CLIENT_SECRET]: "GOCSPX-real-looking-secret",
};

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function listen(app: express.Express): Promise<string> {
  const server = await new Promise<HttpServer>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  cleanup.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  const addr = server.address();
  if (typeof addr === "string" || !addr) throw new Error("no port");
  return `http://127.0.0.1:${addr.port}`;
}

/**
 * A bundle holding `held` in its environment. It answers the presence route
 * (unless `presence: false` — an image that predates it; a number — it answers
 * that) and `status` to every MCP path. `asked` counts presence requests.
 */
async function bundle(opts: {
  held: Record<string, string>;
  status?: number;
  presence?: boolean | number;
  asked?: { count: number };
}): Promise<string> {
  const app = express();
  app.use(express.json());
  if (typeof opts.presence === "number") {
    const status = opts.presence;
    app.post(PRESENCE_ROUTE, (_req, res) => {
      if (opts.asked) opts.asked.count++;
      res.status(status).json({ error: "refused" });
    });
  } else if (opts.presence !== false) {
    app.post(PRESENCE_ROUTE, (req, res) => {
      if (opts.asked) opts.asked.count++;
      res.json(
        buildPresenceReport({
          component: "bundle",
          bootedAt: new Date(),
          env: opts.held,
          keys: (req.body as { keys: string[] }).keys,
        }),
      );
    });
  }
  app.use((_req, res) => {
    res.status(opts.status ?? 404).send("<html>not found</html>");
  });
  return listen(app);
}

function configFor(path = `/${SLUG}`): StradConfig {
  return parseConfig(`
version: 1
gateway:
  name: strad
  env: ${ENV}
  secrets: { provider: gcp-parameter-store }
auth:
  staticTokens: { enabled: true }
roles:
  admin: { servers: ["*"] }
bundles:
  - name: bundle
servers:
  - slug: ${SLUG}
    kind: supplementary-image
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: ${path}
${path.startsWith("/_instance/") ? "    params: true\n" : ""}    entitlements: [admin]
    oauth:
      provider: google
      account: drive@example.com
      scopes: [https://www.googleapis.com/auth/drive]
      clientIdVariable: ${CLIENT_ID}
      clientSecretVariable: ${CLIENT_SECRET}
      refreshTokenVariable: ${REFRESH}
`);
}

/** A core registry over the store, as prod's is. */
async function storeRegistry(opts: {
  /** Does the store hold the refresh token (has Connect run)? */
  connected: boolean;
  /** What the running bundle's environment holds. */
  held?: Record<string, string>;
  bundleStatus?: number;
  presence?: boolean | number;
  /** Set true to make every store listing reject from then on. */
  storeDown?: { down: boolean };
  asked?: { count: number };
  path?: string;
}): Promise<{ registry: Registry; config: StradConfig }> {
  const config = configFor(opts.path);
  const fake = createFakeGcp({ snapshotTtlMs: 86_400_000 });
  if (opts.connected) {
    await fake.another().create({
      path: serverParameterPath(ENV, SLUG, "oauth", REFRESH),
      secret: true,
      value: TOKEN,
    });
  }
  const env = {
    STRAD_BUNDLE_URL_BUNDLE: await bundle({
      held: opts.held ?? {},
      status: opts.bundleStatus,
      presence: opts.presence,
      asked: opts.asked,
    }),
  };
  const resolver = fake.storeAs(RESOLVER_PERMISSIONS);
  const down = opts.storeDown;
  if (down) {
    const list = resolver.list.bind(resolver);
    resolver.list = (...args: Parameters<typeof list>) =>
      down.down
        ? Promise.reject(new Error("store unreachable"))
        : list(...args);
  }
  const registry = await Registry.build({
    config,
    secrets: buildSecretProviders({ config, env, resolver }),
    mode: "core",
    env,
    resolver,
  });
  cleanup.push(() => registry.close());
  return { registry, config };
}

/** Run `drive` with the OTLP log export wired the way the process wires it. */
async function recordsFrom(
  drive: () => Promise<void>,
): Promise<ReadableLogRecord[]> {
  const exporter = new InMemoryLogRecordExporter();
  const provider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter })],
  });
  logs.disable();
  logs.setGlobalLoggerProvider(provider);
  enableEventExport("strad-test", "0.0.0");
  resetEventThrottle();
  try {
    await drive();
    return exporter.getFinishedLogRecords();
  } finally {
    disableEventExport();
    await provider.shutdown().catch(() => {});
    logs.disable();
  }
}

/** The IMPLICIT tools AND resources listing that paged: no `?servers=`. */
async function implicitListing(registry: Registry, config: StradConfig) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = buildGatewayServer({
    config,
    registry,
    policies: compileToolPolicies(config),
    mode: "core",
    selected: [SLUG],
    principalId: "test",
    principalAttr: "test",
    log: () => {},
  });
  const client = new Client({ name: "test", version: "1" }, {});
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  cleanup.push(() => client.close());
  return recordsFrom(async () => {
    await listToolsFor([SLUG], registry, compileToolPolicies(config), () => {});
    expect((await client.listResources()).resources).toEqual([]);
  });
}

const errors = (records: ReadableLogRecord[]) =>
  records.filter((r) => r.severityNumber === SeverityNumber.ERROR);
const recordFor = (records: ReadableLogRecord[], body: string) =>
  records.find((r) => r.body === body && r.attributes["slug"] === SLUG);
const pages = (records: ReadableLogRecord[], status?: number) => {
  for (const body of ["mcp.list_tools_failed", "mcp.list_resources_failed"]) {
    const failed = recordFor(records, body);
    expect(failed?.severityNumber, body).toBe(SeverityNumber.ERROR);
    if (status !== undefined) expect(failed?.attributes["status"]).toBe(status);
    expect(failed?.attributes["error.kind"]).not.toBe("server_unconfigured");
  }
  expect(recordFor(records, "mcp.server_unconfigured")).toBeUndefined();
};

describe("connected, not yet deployed — the window that paged", () => {
  it("lists tools AND resources as server_unconfigured at Info, with no ERROR", async () => {
    const { registry, config } = await storeRegistry({ connected: true });
    const records = await implicitListing(registry, config);

    expect(errors(records)).toEqual([]);
    expect(recordFor(records, "mcp.list_tools_failed")).toBeUndefined();
    expect(recordFor(records, "mcp.list_resources_failed")).toBeUndefined();
    const pending = recordFor(records, "mcp.server_unconfigured");
    expect(pending?.severityNumber).toBe(SeverityNumber.INFO);
    expect(pending?.attributes["names"]).toEqual([CLIENT_ID, CLIENT_SECRET]);
  });

  it("is `unconfigured` on /healthz, not degraded", async () => {
    const { registry } = await storeRegistry({ connected: true });
    const { snapshot, unconfigured } = await probeToolSurfaces({ registry });
    expect(snapshot.degraded).toEqual([]);
    expect(snapshot.unconfigured).toEqual([SLUG]);
    expect(unconfigured.get(SLUG)).toEqual([CLIENT_ID, CLIENT_SECRET]);
  });

  it("tells a named caller it is connected and to redeploy, in strad's words", async () => {
    const { registry, config } = await storeRegistry({ connected: true });
    let thrown: unknown;
    await recordsFrom(async () => {
      await listToolsFor(
        [SLUG],
        registry,
        compileToolPolicies(config),
        () => {},
        { onUnlistable: () => {} },
      ).catch((err: unknown) => {
        thrown = err;
      });
    });
    expect((thrown as McpError).code).toBe(ErrorCode.InvalidRequest);
    expect((thrown as McpError).message).toContain(
      "is connected; redeploy to activate",
    );
    expect((thrown as McpError).message).not.toContain("</html>");
  });

  it("asks the bundle about the per-slug pair only, never the bare names", async () => {
    // A bundle holding only the BARE names (a sibling's, or a hand-written
    // `env:`) does not hold THIS slug's pair, which the host mounts it by.
    const { registry, config } = await storeRegistry({
      connected: true,
      held: { [CLIENT_ID]: "x", [CLIENT_SECRET]: "y", [REFRESH]: TOKEN },
    });
    const records = await implicitListing(registry, config);
    expect(errors(records)).toEqual([]);
    expect(recordFor(records, "mcp.server_unconfigured")).toBeDefined();
  });
});

describe("connected and failing — the alert must still page", () => {
  it("a bundle that HOLDS the pair and the token and still answers 404 pages", async () => {
    const { registry, config } = await storeRegistry({
      connected: true,
      held: { ...PAIR, [TOKEN_KEY]: TOKEN },
    });
    pages(await implicitListing(registry, config), 404);
  });

  it("a bundle that holds the pair but NOT the token has mounted the slug, so its 404 pages", async () => {
    // Seed the pair, deploy, Connect: the documented order. The slug is
    // mounted and degraded until the next deploy, never a 404.
    const { registry, config } = await storeRegistry({
      connected: true,
      held: PAIR,
    });
    pages(await implicitListing(registry, config), 404);
  });

  it("a pair the bundle reports as empty, not absent, keeps the fault", async () => {
    const { registry, config } = await storeRegistry({
      connected: true,
      held: { [PREFIX + CLIENT_ID]: "", [PREFIX + CLIENT_SECRET]: "" },
    });
    pages(await implicitListing(registry, config), 404);
  });

  it("is degraded on /healthz, not unconfigured", async () => {
    const { registry } = await storeRegistry({
      connected: true,
      held: { ...PAIR, [TOKEN_KEY]: TOKEN },
    });
    const { snapshot } = await probeToolSurfaces({ registry });
    expect(snapshot.degraded).toEqual([SLUG]);
    expect(snapshot.unconfigured).toEqual([]);
  });

  it("an absent token does not excuse a bundle answering 500, and the bundle is not asked", async () => {
    const asked = { count: 0 };
    const { registry, config } = await storeRegistry({
      connected: true,
      bundleStatus: 500,
      asked,
    });
    pages(await implicitListing(registry, config), 500);
    expect(asked.count).toBe(0);
  });

  it("a bundle that cannot say what it holds (no presence route) keeps the fault", async () => {
    const { registry, config } = await storeRegistry({
      connected: true,
      presence: false,
    });
    pages(await implicitListing(registry, config), 404);
  });

  it("a bundle that refuses core's token on the presence route keeps the fault", async () => {
    const { registry, config } = await storeRegistry({
      connected: true,
      presence: 401,
    });
    pages(await implicitListing(registry, config), 404);
  });

  it("a bundle that is not wired at all keeps the fault", async () => {
    const config = configFor();
    const fake = createFakeGcp({ snapshotTtlMs: 86_400_000 });
    await fake.another().create({
      path: serverParameterPath(ENV, SLUG, "oauth", REFRESH),
      secret: true,
      value: TOKEN,
    });
    const env = { STRAD_BUNDLE_URL_BUNDLE: await bundle({ held: {} }) };
    const resolver = fake.storeAs(RESOLVER_PERMISSIONS);
    const registry = await Registry.build({
      config,
      secrets: buildSecretProviders({ config, env, resolver }),
      mode: "core",
      env,
      resolver,
    });
    cleanup.push(() => registry.close());
    // Unbind the URL after build: the MCP adapter captured it at build, the
    // presence probe reads it per call and finds nothing — "unwired".
    delete (env as Record<string, string | undefined>).STRAD_BUNDLE_URL_BUNDLE;
    pages(await implicitListing(registry, config), 404);
  });

  it("a store that cannot be read keeps the fault, and the bundle is not asked", async () => {
    const storeDown = { down: false };
    const asked = { count: 0 };
    const { registry, config } = await storeRegistry({
      connected: true,
      storeDown,
      asked,
    });
    storeDown.down = true;
    pages(await implicitListing(registry, config), 404);
    expect(asked.count).toBe(0);
  });

  it("a store-served instance path is never asked: its token is never on the container", async () => {
    const asked = { count: 0 };
    const { registry, config } = await storeRegistry({
      connected: true,
      asked,
      path: `/_instance/google-sheets/${SLUG}`,
    });
    pages(await implicitListing(registry, config));
    expect(asked.count).toBe(0);
  });
});

describe("the other two answers are unchanged", () => {
  it("never connected is still `unconnected`, and the bundle is not asked", async () => {
    const asked = { count: 0 };
    const { registry, config } = await storeRegistry({
      connected: false,
      asked,
    });
    let thrown: unknown;
    const records = await recordsFrom(async () => {
      await listToolsFor(
        [SLUG],
        registry,
        compileToolPolicies(config),
        () => {},
        { onUnlistable: () => {} },
      ).catch((err: unknown) => {
        thrown = err;
      });
    });
    expect(errors(records)).toEqual([]);
    expect((thrown as McpError).message).toContain("is not connected yet");
    expect(asked.count).toBe(0);
  });
});

describe("awaitingConsent's redeploy answer", () => {
  const failing = {
    slug: SLUG,
    kind: "supplementary-image" as const,
    listTools: () => Promise.reject(new Error("upstream down")),
    callTool: () => Promise.reject(new Error("upstream down")),
    close: async () => {},
  };
  const redeploy = (absent: () => Promise<string[]>, when = true) => ({
    when: () => when,
    absentOnBundle: absent,
  });

  it("held in the store and absent on the bundle is awaiting_redeploy, classified as itself", async () => {
    const adapter = awaitingConsent(
      failing,
      REFRESH,
      async () => true,
      redeploy(async () => [CLIENT_SECRET, CLIENT_ID]),
    );
    const err = await adapter.callTool("t", {}, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerUnconfiguredError);
    expect((err as ServerUnconfiguredError).reason).toBe("awaiting_redeploy");
    expect((err as ServerUnconfiguredError).names).toEqual([
      CLIENT_ID,
      CLIENT_SECRET,
    ]);
    expect(errorKind(err)).toBe("server_unconfigured");
  });

  it("nothing absent on the bundle leaves the original error", async () => {
    const adapter = awaitingConsent(
      failing,
      REFRESH,
      async () => true,
      redeploy(async () => []),
    );
    await expect(adapter.listTools()).rejects.toThrow("upstream down");
  });

  it("a bundle check that throws leaves the original error", async () => {
    const adapter = awaitingConsent(
      failing,
      REFRESH,
      async () => true,
      redeploy(() => Promise.reject(new Error("bundle down"))),
    );
    await expect(adapter.listTools()).rejects.toThrow("upstream down");
  });

  it("a failure of another shape never asks the bundle", async () => {
    let asked = 0;
    const adapter = awaitingConsent(
      failing,
      REFRESH,
      async () => true,
      redeploy(async () => (asked++, [CLIENT_ID]), false),
    );
    await expect(adapter.listTools()).rejects.toThrow("upstream down");
    expect(asked).toBe(0);
  });

  it("a success asks neither the store nor the bundle", async () => {
    let asked = 0;
    const adapter = awaitingConsent(
      { ...failing, listTools: async () => [] },
      REFRESH,
      async () => (asked++, true),
      redeploy(async () => (asked++, [CLIENT_ID])),
    );
    expect(await adapter.listTools()).toEqual([]);
    expect(asked).toBe(0);
  });
});
