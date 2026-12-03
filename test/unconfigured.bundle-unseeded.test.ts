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
import { listToolsFor } from "../src/gateway/mcpServer.ts";
import { probeToolSurfaces } from "../src/gateway/reachability.ts";
import { Registry } from "../src/gateway/registry.ts";
import { compileToolPolicies } from "../src/gateway/toolPolicy.ts";
import {
  deferredOnFailure,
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
  resetEventThrottle,
} from "../src/telemetry/index.ts";

/**
 * tadasant/strad#573: an implicit listing reached `bundle:` slugs whose
 * `mayBeUnseeded` `env:` credential had never been seeded, and one whose token
 * is a deliberate placeholder, and paged `strad_log_faults` six times.
 *
 *   - `grafana-obs`, `onepassword-*`: the render dropped the waived per-slug
 *     variable, the bundle host (which discovers those mounts BY it) mounted
 *     nothing, and core saw a plain 404.
 *   - `granola`: a `remote-http` slug sending a placeholder token, 401.
 *
 * Both halves are the claim, and the second is the one that must never regress:
 *
 *   1. DEFERRED — the bundle reports the slug's waived variable absent, or the
 *      waived token core sent is filler — is `mcp.server_unconfigured` at Info.
 *   2. SEEDED AND FAILING — the variable held, a real token refused, an
 *      optional credential's mount gone, a bundle that cannot say — is still
 *      `mcp.list_tools_failed` at ERROR, and still pages.
 *
 * The bundle is a real HTTP server answering the real presence route from
 * `buildPresenceReport` over its own environment, and `status` to everything
 * else; granola's upstream answers 401 to everything.
 */

const ENV = "test";
const PER_SLUG = "grafana-obs";
const PER_SLUG_NAME = "GRAFANA_OBS_SERVICE_ACCOUNT_TOKEN";
const PER_SLUG_KEY = "GRAFANA_OBS__GRAFANA_SERVICE_ACCOUNT_TOKEN";
const OPTIONAL = "nutrition-facts";
const OPTIONAL_NAME = "FATSECRET_CLIENT_ID";
const REMOTE = "granola";
const REMOTE_NAME = "GRANOLA_TOKEN";

const REAL_TOKEN = "glsa_real-looking-service-account-token";
const REVOKED_TOKEN = "grn_real-looking-but-revoked-token";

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

/** An upstream answering every request with `status`. */
async function answering(status: number): Promise<string> {
  const app = express();
  app.use((_req, res) => {
    res.status(status).send(`<html>${status}</html>`);
  });
  return listen(app);
}

/**
 * A bundle holding `held` in its environment. It answers the presence route
 * (unless `presence: false` — an image that predates it) and `status` to
 * every MCP path, i.e. it serves no mount anywhere.
 */
async function bundle(opts: {
  held: Record<string, string>;
  status?: number;
  /** false: an image that predates the route. A number: it answers that. */
  presence?: boolean | number;
}): Promise<string> {
  const app = express();
  app.use(express.json());
  if (typeof opts.presence === "number") {
    const status = opts.presence;
    app.post(PRESENCE_ROUTE, (_req, res) => {
      res.status(status).json({ error: "refused" });
    });
  } else if (opts.presence !== false) {
    app.post(PRESENCE_ROUTE, (req, res) => {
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

function configFor(opts: {
  provider: "gcp-parameter-store" | "env";
  remoteUrl: string;
  waive?: boolean;
}): StradConfig {
  const waive = (name: string) =>
    opts.waive === false ? "" : `    mayBeUnseeded: [${name}]`;
  return parseConfig(`
version: 1
gateway:
  name: strad
  env: ${ENV}
  secrets: { provider: ${opts.provider} }
auth:
  staticTokens: { enabled: true }
roles:
  admin: { servers: ["*"] }
bundles:
  - name: bundle
servers:
  - slug: ${PER_SLUG}
    kind: supplementary-image
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /${PER_SLUG}
    entitlements: [admin]
    env:
      GRAFANA_OBS__GRAFANA_URL: https://grafana.example.com
      ${PER_SLUG_KEY}: "\${${PER_SLUG_NAME}}"
${waive(PER_SLUG_NAME)}
  - slug: ${OPTIONAL}
    kind: supplementary-image
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /${OPTIONAL}
    entitlements: [admin]
    env:
      ${OPTIONAL_NAME}: "\${${OPTIONAL_NAME}}"
${waive(OPTIONAL_NAME)}
  - slug: ${REMOTE}
    kind: remote-http
    url: ${opts.remoteUrl}/mcp
    entitlements: [admin]
    headers:
      Authorization: "Bearer \${${REMOTE_NAME}}"
${waive(REMOTE_NAME)}
`);
}

/** A core registry over the store, as prod's is. */
async function storeRegistry(opts: {
  /** What the bundle's environment holds. */
  held?: Record<string, string>;
  /** granola's token in the store. */
  remoteValue?: string;
  bundleStatus?: number;
  presence?: boolean | number;
  remoteStatus?: number;
  waive?: boolean;
}): Promise<{ registry: Registry; config: StradConfig }> {
  const config = configFor({
    provider: "gcp-parameter-store",
    remoteUrl: await answering(opts.remoteStatus ?? 401),
    waive: opts.waive,
  });
  const fake = createFakeGcp({ snapshotTtlMs: 86_400_000 });
  const admin = fake.another();
  if (opts.remoteValue !== undefined) {
    await admin.create({
      path: serverParameterPath(ENV, REMOTE, "static", REMOTE_NAME),
      secret: true,
      value: opts.remoteValue,
    });
  }
  const env = {
    STRAD_BUNDLE_URL_BUNDLE: await bundle({
      held: opts.held ?? {},
      status: opts.bundleStatus,
      presence: opts.presence,
    }),
  };
  const resolver = fake.storeAs(RESOLVER_PERMISSIONS);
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

/** The IMPLICIT listing that paged: no `?servers=`, `explicit: false`. */
async function implicitListing(registry: Registry, config: StradConfig) {
  return recordsFrom(async () => {
    await listToolsFor(
      [PER_SLUG, REMOTE],
      registry,
      compileToolPolicies(config),
      () => {},
    );
  });
}

const errors = (records: ReadableLogRecord[]) =>
  records.filter((r) => r.severityNumber === SeverityNumber.ERROR);
const recordFor = (
  records: ReadableLogRecord[],
  body: string,
  slug: string,
): ReadableLogRecord | undefined =>
  records.find((r) => r.body === body && r.attributes["slug"] === slug);
const pages = (records: ReadableLogRecord[], slug: string, status: number) => {
  const failed = recordFor(records, "mcp.list_tools_failed", slug);
  expect(failed?.severityNumber).toBe(SeverityNumber.ERROR);
  expect(failed?.attributes["status"]).toBe(status);
  expect(failed?.attributes["error.kind"]).not.toBe("server_unconfigured");
  expect(recordFor(records, "mcp.server_unconfigured", slug)).toBeUndefined();
};

describe("deferred credentials, on the implicit listing that paged", () => {
  it("an unmounted per-slug bundle slug and a placeholder token are server_unconfigured at Info, with no ERROR", async () => {
    const { registry, config } = await storeRegistry({
      remoteValue: "placeholder",
    });
    const records = await implicitListing(registry, config);

    expect(errors(records)).toEqual([]);
    for (const [slug, name] of [
      [PER_SLUG, PER_SLUG_NAME],
      [REMOTE, REMOTE_NAME],
    ] as const) {
      const pending = recordFor(records, "mcp.server_unconfigured", slug);
      expect(pending?.severityNumber).toBe(SeverityNumber.INFO);
      expect(pending?.attributes["explicit"]).toBe(false);
      expect(pending?.attributes["names"]).toEqual([name]);
      expect(recordFor(records, "mcp.list_tools_failed", slug)).toBeUndefined();
    }
  });

  it("is `unconfigured` on /healthz, not degraded", async () => {
    const { registry } = await storeRegistry({ remoteValue: "change-me" });
    const { snapshot } = await probeToolSurfaces({ registry });
    expect(snapshot.unconfigured.sort()).toEqual([PER_SLUG, REMOTE].sort());
    // The optional-credential slug's mount is gone too, and that IS a fault.
    expect(snapshot.degraded).toEqual([OPTIONAL]);
  });

  it("a waived empty token refused with 403 is unconfigured too", async () => {
    const { registry, config } = await storeRegistry({
      remoteValue: "",
      remoteStatus: 403,
    });
    const records = await implicitListing(registry, config);
    expect(errors(records)).toEqual([]);
    expect(recordFor(records, "mcp.server_unconfigured", REMOTE)).toBeDefined();
  });

  it("tells a named caller to seed AND redeploy, in strad's words", async () => {
    const { registry, config } = await storeRegistry({});
    let thrown: unknown;
    await recordsFrom(async () => {
      await listToolsFor(
        [PER_SLUG],
        registry,
        compileToolPolicies(config),
        () => {},
        { onUnlistable: () => {} },
      ).catch((err: unknown) => {
        thrown = err;
      });
    });
    expect((thrown as McpError).code).toBe(ErrorCode.InvalidRequest);
    expect((thrown as McpError).message).toContain(PER_SLUG_NAME);
    expect((thrown as McpError).message).toContain("redeploy");
    expect((thrown as McpError).message).not.toContain("</html>");
  });

  it("works under the env provider too: the bundle is asked, not core's environment", async () => {
    const config = configFor({
      provider: "env",
      remoteUrl: await answering(401),
    });
    const env = {
      STRAD_BUNDLE_URL_BUNDLE: await bundle({ held: {} }),
      [REMOTE_NAME]: "change-me",
    };
    const registry = await Registry.build({
      config,
      secrets: buildSecretProviders({ config, env }),
      mode: "core",
      env,
    });
    cleanup.push(() => registry.close());
    const records = await implicitListing(registry, config);
    expect(errors(records)).toEqual([]);
    expect(
      recordFor(records, "mcp.server_unconfigured", PER_SLUG),
    ).toBeDefined();
    expect(recordFor(records, "mcp.server_unconfigured", REMOTE)).toBeDefined();
  });
});

describe("seeded and failing — the alert must still page", () => {
  it("a bundle that HOLDS the slug's variable and answers 404 pages; a real token refused with 401 pages", async () => {
    const { registry, config } = await storeRegistry({
      held: { [PER_SLUG_KEY]: REAL_TOKEN },
      remoteValue: REVOKED_TOKEN,
    });
    const records = await implicitListing(registry, config);
    pages(records, PER_SLUG, 404);
    pages(records, REMOTE, 401);
  });

  it("is degraded on /healthz, not unconfigured", async () => {
    const { registry } = await storeRegistry({
      held: { [PER_SLUG_KEY]: REAL_TOKEN },
      remoteValue: REVOKED_TOKEN,
    });
    const { snapshot } = await probeToolSurfaces({ registry });
    expect(snapshot.degraded.sort()).toEqual(
      [OPTIONAL, PER_SLUG, REMOTE].sort(),
    );
    expect(snapshot.unconfigured).toEqual([]);
  });

  it("an OPTIONAL bare-named waived credential, absent, does not excuse its mount's 404", async () => {
    const { registry, config } = await storeRegistry({});
    const records = await recordsFrom(async () => {
      await listToolsFor(
        [OPTIONAL],
        registry,
        compileToolPolicies(config),
        () => {},
      );
    });
    pages(records, OPTIONAL, 404);
  });

  it("an absent variable does not excuse a bundle answering 500", async () => {
    const { registry, config } = await storeRegistry({
      bundleStatus: 500,
      remoteValue: REVOKED_TOKEN,
    });
    const records = await implicitListing(registry, config);
    pages(records, PER_SLUG, 500);
  });

  it("a bundle that cannot say what it holds (no presence route) keeps the fault", async () => {
    const { registry, config } = await storeRegistry({
      presence: false,
      remoteValue: REVOKED_TOKEN,
    });
    const records = await implicitListing(registry, config);
    pages(records, PER_SLUG, 404);
  });

  it("a bundle that refuses core's token on the presence route keeps the fault", async () => {
    const { registry, config } = await storeRegistry({
      presence: 401,
      remoteValue: REVOKED_TOKEN,
    });
    const records = await implicitListing(registry, config);
    pages(records, PER_SLUG, 404);
  });

  it("a real token refused with 403 pages", async () => {
    const { registry, config } = await storeRegistry({
      held: { [PER_SLUG_KEY]: REAL_TOKEN },
      remoteValue: REVOKED_TOKEN,
      remoteStatus: 403,
    });
    const records = await implicitListing(registry, config);
    pages(records, REMOTE, 403);
  });

  it("a revoked UNWAIVED token beside a waived filler header still pages", async () => {
    const config = parseConfig(`
version: 1
gateway:
  name: strad
  env: ${ENV}
  secrets: { provider: env }
auth:
  staticTokens: { enabled: true }
roles:
  admin: { servers: ["*"] }
servers:
  - slug: ${REMOTE}
    kind: remote-http
    url: ${await answering(401)}/mcp
    entitlements: [admin]
    headers:
      Authorization: "Bearer \${${REMOTE_NAME}}"
      X-Optional: "\${OPTIONAL_HEADER}"
    mayBeUnseeded: [OPTIONAL_HEADER]
`);
    const env = { [REMOTE_NAME]: REVOKED_TOKEN, OPTIONAL_HEADER: "change-me" };
    const registry = await Registry.build({
      config,
      secrets: buildSecretProviders({ config, env }),
      mode: "core",
      env,
    });
    cleanup.push(() => registry.close());
    const records = await recordsFrom(async () => {
      await listToolsFor(
        [REMOTE],
        registry,
        compileToolPolicies(config),
        () => {},
      );
    });
    pages(records, REMOTE, 401);
  });

  it("without the waiver, nothing is translated", async () => {
    const { registry, config } = await storeRegistry({
      waive: false,
      held: { [PER_SLUG_KEY]: "" },
      remoteValue: "placeholder",
    });
    const records = await implicitListing(registry, config);
    pages(records, PER_SLUG, 404);
    pages(records, REMOTE, 401);
  });
});

describe("deferredOnFailure", () => {
  const failing = {
    slug: "s",
    kind: "supplementary-image" as const,
    listTools: () => Promise.reject(new Error("upstream said no")),
    callTool: () => Promise.reject(new Error("upstream said no")),
    close: async () => {},
  };
  const wrap = (deferred: () => Promise<string[]>, when = true) =>
    deferredOnFailure(failing, {
      reason: "unmounted",
      when: () => when,
      deferred,
    });

  it("a check that cannot be made leaves the original error", async () => {
    const wrapped = wrap(() => Promise.reject(new Error("store down")));
    await expect(wrapped.listTools()).rejects.toThrow("upstream said no");
  });

  it("nothing deferred leaves the original error", async () => {
    await expect(wrap(async () => []).listTools()).rejects.toThrow(
      "upstream said no",
    );
  });

  it("a failure of another shape never asks", async () => {
    let asked = 0;
    const wrapped = wrap(async () => {
      asked++;
      return ["X"];
    }, false);
    await expect(wrapped.listTools()).rejects.toThrow("upstream said no");
    expect(asked).toBe(0);
  });

  it("a success never asks", async () => {
    let asked = 0;
    const wrapped = deferredOnFailure(
      { ...failing, listTools: async () => [] },
      {
        reason: "placeholder",
        when: () => true,
        deferred: async () => {
          asked++;
          return ["X"];
        },
      },
    );
    expect(await wrapped.listTools()).toEqual([]);
    expect(asked).toBe(0);
  });

  it("a deferred name is unconfigured, classified as itself, on a call too", async () => {
    const err = await wrap(async () => ["Y", "X"])
      .callTool("t", {}, {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerUnconfiguredError);
    expect((err as ServerUnconfiguredError).names).toEqual(["X", "Y"]);
    expect((err as ServerUnconfiguredError).reason).toBe("unmounted");
  });
});
