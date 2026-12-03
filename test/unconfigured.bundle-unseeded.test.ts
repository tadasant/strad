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
  awaitingSeed,
  ServerUnconfiguredError,
  waivingFiller,
} from "../src/gateway/unconfigured.ts";
import {
  createFakeGcp,
  RESOLVER_PERMISSIONS,
} from "../src/secrets/parameters/fake.ts";
import { serverParameterPath } from "../src/secrets/parameters/namespace.ts";
import {
  buildSecretProviders,
  EnvSecretProvider,
} from "../src/secrets/provider/index.ts";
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
 *   - `grafana-obs`, `onepassword-*`: the render dropped the waived variable,
 *     the bundle host mounted nothing, and core saw a plain 404.
 *   - `granola`: a `remote-http` slug sending `Bearer <placeholder>`, 401.
 *
 * Both halves are the claim, and the second is the one that must never regress:
 *
 *   1. DEFERRED — the waived name absent from the store, or holding filler — is
 *      `mcp.server_unconfigured` at Info, and `unconfigured` on `/healthz`.
 *   2. SEEDED AND FAILING — the same slug, its credential held, answering 404 or
 *      401 — is still `mcp.list_tools_failed` at ERROR, and still pages.
 */

const ENV = "test";
const BUNDLE_SLUG = "grafana-obs";
const BUNDLE_NAME = "GRAFANA_OBS_SERVICE_ACCOUNT_TOKEN";
const REMOTE_SLUG = "granola";
const REMOTE_NAME = "GRANOLA_TOKEN";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

/** An HTTP server answering every request with `status`. */
async function answering(status: number): Promise<string> {
  const app = express();
  app.use((_req, res) => {
    res.status(status).send(`<html>${status}</html>`);
  });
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

function configFor(opts: {
  provider: "gcp-parameter-store" | "env";
  remoteUrl: string;
  waive?: boolean;
}): StradConfig {
  const waive = opts.waive ?? true;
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
  - slug: ${BUNDLE_SLUG}
    kind: supplementary-image
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /${BUNDLE_SLUG}
    entitlements: [admin]
    env:
      GRAFANA_OBS__GRAFANA_SERVICE_ACCOUNT_TOKEN: "\${${BUNDLE_NAME}}"
${waive ? `    mayBeUnseeded: [${BUNDLE_NAME}]` : ""}
  - slug: ${REMOTE_SLUG}
    kind: remote-http
    url: ${opts.remoteUrl}/mcp
    entitlements: [admin]
    headers:
      Authorization: "Bearer \${${REMOTE_NAME}}"
${waive ? `    mayBeUnseeded: [${REMOTE_NAME}]` : ""}
`);
}

/**
 * A core registry over the store. The bundle answers `bundleStatus` to
 * everything and granola's upstream answers 401 to everything; `seed` decides
 * what the store holds for each slug's credential.
 */
async function storeRegistry(opts: {
  bundleValue?: string;
  remoteValue?: string;
  bundleStatus?: number;
  waive?: boolean;
}): Promise<{ registry: Registry; config: StradConfig }> {
  const config = configFor({
    provider: "gcp-parameter-store",
    remoteUrl: await answering(401),
    waive: opts.waive,
  });
  const fake = createFakeGcp({ snapshotTtlMs: 86_400_000 });
  const admin = fake.another();
  if (opts.bundleValue !== undefined) {
    await admin.create({
      path: serverParameterPath(ENV, BUNDLE_SLUG, "static", BUNDLE_NAME),
      secret: true,
      value: opts.bundleValue,
    });
  }
  if (opts.remoteValue !== undefined) {
    await admin.create({
      path: serverParameterPath(ENV, REMOTE_SLUG, "static", REMOTE_NAME),
      secret: true,
      value: opts.remoteValue,
    });
  }
  const env = {
    STRAD_BUNDLE_URL_BUNDLE: await answering(opts.bundleStatus ?? 404),
  };
  const resolver = fake.storeAs(RESOLVER_PERMISSIONS);
  const providers = buildSecretProviders({ config, env, resolver });
  const registry = await Registry.build({
    config,
    secrets: providers,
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
      [BUNDLE_SLUG, REMOTE_SLUG],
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

describe("deferred credentials, on the implicit listing that paged", () => {
  it("an unseeded bundle slug and a placeholder token are server_unconfigured at Info, with no ERROR", async () => {
    const { registry, config } = await storeRegistry({
      remoteValue: "placeholder",
    });
    const records = await implicitListing(registry, config);

    expect(errors(records)).toEqual([]);
    for (const [slug, name] of [
      [BUNDLE_SLUG, BUNDLE_NAME],
      [REMOTE_SLUG, REMOTE_NAME],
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
    expect(snapshot.degraded).toEqual([]);
    expect(snapshot.unconfigured.sort()).toEqual(
      [BUNDLE_SLUG, REMOTE_SLUG].sort(),
    );
  });

  it("a filler value in the bundle slug's waived name is unseeded too", async () => {
    const { registry, config } = await storeRegistry({
      bundleValue: "placeholder",
    });
    const records = await implicitListing(registry, config);
    expect(
      recordFor(records, "mcp.server_unconfigured", BUNDLE_SLUG),
    ).toBeDefined();
    expect(
      recordFor(records, "mcp.list_tools_failed", BUNDLE_SLUG),
    ).toBeUndefined();
  });
});

describe("seeded and failing — the alert must still page", () => {
  it("a seeded, mounted bundle slug answering 404 is mcp.list_tools_failed at ERROR", async () => {
    const { registry, config } = await storeRegistry({
      bundleValue: "glsa_real-looking-service-account-token",
      remoteValue: "grn_real-looking-but-revoked-token",
    });
    const records = await implicitListing(registry, config);

    const bundle = recordFor(records, "mcp.list_tools_failed", BUNDLE_SLUG);
    expect(bundle?.severityNumber).toBe(SeverityNumber.ERROR);
    expect(bundle?.attributes["status"]).toBe(404);
    expect(bundle?.attributes["error.kind"]).not.toBe("server_unconfigured");
    // A real token that the upstream rejects is not filler: it is sent, and
    // its 401 pages.
    const remote = recordFor(records, "mcp.list_tools_failed", REMOTE_SLUG);
    expect(remote?.severityNumber).toBe(SeverityNumber.ERROR);
    expect(remote?.attributes["status"]).toBe(401);
    expect(records.find((r) => r.body === "mcp.server_unconfigured")).toBe(
      undefined,
    );
  });

  it("is degraded on /healthz, not unconfigured", async () => {
    const { registry } = await storeRegistry({
      bundleValue: "glsa_real-looking-service-account-token",
      remoteValue: "grn_real-looking-but-revoked-token",
    });
    const { snapshot } = await probeToolSurfaces({ registry });
    expect(snapshot.degraded.sort()).toEqual([BUNDLE_SLUG, REMOTE_SLUG].sort());
    expect(snapshot.unconfigured).toEqual([]);
  });

  it("an UNSEEDED bundle slug whose bundle is failing with anything but 404 still pages", async () => {
    const { registry, config } = await storeRegistry({
      bundleStatus: 500,
      remoteValue: "grn_real-looking-but-revoked-token",
    });
    const records = await implicitListing(registry, config);
    const bundle = recordFor(records, "mcp.list_tools_failed", BUNDLE_SLUG);
    expect(bundle?.severityNumber).toBe(SeverityNumber.ERROR);
    expect(
      recordFor(records, "mcp.server_unconfigured", BUNDLE_SLUG),
    ).toBeUndefined();
  });

  it("without the waiver, a placeholder is sent and its 401 pages, and a 404 pages", async () => {
    const { registry, config } = await storeRegistry({
      waive: false,
      bundleValue: "glsa_real-looking-service-account-token",
      remoteValue: "placeholder",
    });
    const records = await implicitListing(registry, config);
    expect(
      recordFor(records, "mcp.list_tools_failed", REMOTE_SLUG)?.severityNumber,
    ).toBe(SeverityNumber.ERROR);
    expect(
      recordFor(records, "mcp.list_tools_failed", BUNDLE_SLUG)?.severityNumber,
    ).toBe(SeverityNumber.ERROR);
    expect(records.find((r) => r.body === "mcp.server_unconfigured")).toBe(
      undefined,
    );
  });
});

describe("where strad cannot tell, the fault stands", () => {
  it("under the env provider — a bundle's env: never reaches core — nothing is translated", async () => {
    const config = configFor({
      provider: "env",
      remoteUrl: await answering(401),
    });
    const env = {
      STRAD_BUNDLE_URL_BUNDLE: await answering(404),
      [REMOTE_NAME]: "grn_real-looking-but-revoked-token",
    };
    const registry = await Registry.build({
      config,
      secrets: buildSecretProviders({ config, env }),
      mode: "core",
      env,
    });
    cleanup.push(() => registry.close());
    const records = await implicitListing(registry, config);
    expect(
      recordFor(records, "mcp.list_tools_failed", BUNDLE_SLUG)?.severityNumber,
    ).toBe(SeverityNumber.ERROR);
  });

  const failing404 = {
    slug: "s",
    kind: "supplementary-image" as const,
    listTools: () => Promise.reject(new Error("404")),
    callTool: () => Promise.reject(new Error("404")),
    close: async () => {},
  };

  it("a store that cannot be read leaves the original error", async () => {
    const wrapped = awaitingSeed(
      failing404,
      () => Promise.reject(new Error("store down")),
      () => true,
    );
    await expect(wrapped.listTools()).rejects.toThrow("404");
  });

  it("every waived name held leaves the original error", async () => {
    const wrapped = awaitingSeed(
      failing404,
      async () => [],
      () => true,
    );
    await expect(wrapped.listTools()).rejects.toThrow("404");
  });

  it("a failure that is not a missing mount never asks the store", async () => {
    let asked = 0;
    const wrapped = awaitingSeed(
      failing404,
      async () => {
        asked++;
        return ["X"];
      },
      () => false,
    );
    await expect(wrapped.listTools()).rejects.toThrow("404");
    expect(asked).toBe(0);
  });

  it("an absent waived name is unconfigured, classified as itself", async () => {
    const wrapped = awaitingSeed(
      failing404,
      async () => ["X"],
      () => true,
    );
    const err = await wrapped.callTool("t", {}, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerUnconfiguredError);
    expect((err as ServerUnconfiguredError).names).toEqual(["X"]);
  });
});

describe("waivingFiller", () => {
  const provider = new EnvSecretProvider({
    WAIVED_FILLER: "change-me",
    WAIVED_REAL: "sk_live_abc123",
    UNWAIVED_FILLER: "placeholder",
  });
  const wrapped = waivingFiller(
    provider,
    new Set(["WAIVED_FILLER", "WAIVED_REAL"]),
  );

  it("reads a waived filler as absent", async () => {
    expect(await wrapped.get("WAIVED_FILLER")).toBeNull();
  });
  it("passes a waived real value through", async () => {
    expect(await wrapped.get("WAIVED_REAL")).toBe("sk_live_abc123");
  });
  it("never touches a name nobody waived", async () => {
    expect(await wrapped.get("UNWAIVED_FILLER")).toBe("placeholder");
  });
});

// The MCP error a NAMED listing gets is strad's own sentence, as for #446.
describe("a named listing of a deferred bundle slug", () => {
  it("says which credential, as InvalidRequest", async () => {
    const { registry, config } = await storeRegistry({});
    let thrown: unknown;
    await recordsFrom(async () => {
      await listToolsFor(
        [BUNDLE_SLUG],
        registry,
        compileToolPolicies(config),
        () => {},
        { onUnlistable: () => {} },
      ).catch((err: unknown) => {
        thrown = err;
      });
    });
    expect((thrown as McpError).code).toBe(ErrorCode.InvalidRequest);
    expect((thrown as McpError).message).toContain(BUNDLE_NAME);
    expect((thrown as McpError).message).not.toContain("</html>");
  });
});
