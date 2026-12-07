import type { Server as HttpServer } from "node:http";
import { logs } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tokenStoreFromConfig } from "../src/auth/index.ts";
import { parseConfig } from "../src/config/load.ts";
import {
  clientVariablesOf,
  grantAuthority,
  isConnectorClientPath,
  upstreamClientVariables,
} from "../src/connectors/index.ts";
import { CONNECTOR_TX_COOKIE } from "../src/connectors/state.ts";
import { Registry } from "../src/gateway/registry.ts";
import { createApp } from "../src/http/app.ts";
import {
  createFakeGcp,
  RESOLVER_PERMISSIONS,
  WRITE_ONLY_CONSOLE_PERMISSIONS,
  type FakeGcp,
} from "../src/secrets/parameters/fake.ts";
import type { ParameterStore } from "../src/secrets/parameters/index.ts";
import { parameterId } from "../src/secrets/parameters/wire.ts";
import { buildSecretProviders } from "../src/secrets/provider/index.ts";
import {
  disableEventExport,
  enableEventExport,
  resetEventThrottle,
} from "../src/telemetry/events.ts";
import { startFakeOAuth, type FakeOAuth } from "./helpers/fake-oauth.ts";

/**
 * The console's read grant on a `remote-http` server's `oauthRefresh:` client
 * (strad#596) — the same grant an `oauth:` connector gets
 * (test/connector.client-grant.test.ts), for the other kind of connector.
 *
 * A server like Google's BigQuery MCP takes a client a human registered and
 * seeded under its `static/` namespace: `oauthRefresh.clientId` and
 * `clientSecret`, each one `${NAME}`. Connect reads both from the store, so a
 * console run write-only (docs/operate/secrets-iam.md §1) is refused
 * `client_unreadable` until it can. Two halves, as for `oauth:`:
 *
 *   CREATE grants, on exactly the two variables the block names — not a
 *   sibling `static/` parameter, not the refresh token, not anything under
 *   `oauth/`.
 *
 *   REPAIR is the same button on the upstream page, the same verified grant,
 *   and Connect begins after it.
 */

const BOOTSTRAP = "bootstrap-secret-for-the-upstream-grant-suite";
const SESSION_KEY = "a-console-session-secret-of-adequate-length";
const SLUG = "bigquery";
const ENV = "test";
const ns = (slug: string, kind = "static") =>
  `/strad/${ENV}/mcp/${slug}/${kind}/`;
const NS = ns(SLUG);
const CLIENT_ID_VAR = "BIGQUERY_CLIENT_ID";
const CLIENT_SECRET_VAR = "BIGQUERY_CLIENT_SECRET";
const REFRESH_VAR = "BIGQUERY_REFRESH_TOKEN";
const TOKEN_URL_VAR = "BIGQUERY_TOKEN_URL";
const CLIENT_ID = "6-UPSTREAM-CLIENT-ID-CANARY.apps.googleusercontent.com";
const CLIENT_SECRET = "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Y";
const CANARIES = [CLIENT_ID, CLIENT_SECRET];
const ACCESS_PERMISSION = "secretmanager.versions.access";

const ADMIN_KEY = JSON.stringify({
  client_email: "strad-secrets-admin@demo.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\\nfake\\n-----END PRIVATE KEY-----",
});

function configYaml(upstreamUrl: string, extra = ""): string {
  return `
version: 1
gateway:
  name: strad
  env: ${ENV}
  publicUrl: https://strad.example
  secrets: { provider: gcp-parameter-store, ttlSeconds: 86400 }
auth:
  staticTokens: { enabled: true }
  consoleDevBypass: { enabled: true, roles: [admin] }
roles:
  admin: { servers: ["*"] }
bundles:
  - name: bundle
servers:
  - slug: secrets
    kind: supplementary-image
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /secrets
    entitlements: [admin]
    consoleEnv:
      SECRETS_PROJECT_ID: "demo-project"
      SECRETS_NAMESPACES: "/strad/${ENV}/mcp/"
      SECRETS_ADMIN_SERVICE_ACCOUNT_KEY_JSON: "\${ADMIN_KEY}"
  - slug: ${SLUG}
    kind: remote-http
    url: ${upstreamUrl}
    entitlements: [admin]
    oauthRefresh:
      tokenUrl: "\${${TOKEN_URL_VAR}}"
      clientId: "\${${CLIENT_ID_VAR}}"
      clientSecret: "\${${CLIENT_SECRET_VAR}}"
      refreshToken: "\${${REFRESH_VAR}}"
    mayBeUnseeded: [${TOKEN_URL_VAR}, ${REFRESH_VAR}]
  - slug: public-upstream
    kind: remote-http
    url: https://public.example/mcp
    entitlements: [admin]
    oauthRefresh:
      tokenUrl: https://public.example/token
      clientId: a-literal-client-id
      refreshToken: "\${PUBLIC_REFRESH_TOKEN}"
    mayBeUnseeded: [PUBLIC_REFRESH_TOKEN]
  - slug: plain
    kind: remote-http
    url: https://plain.example/mcp
    entitlements: [admin]
${extra}`;
}

// ---------------------------------------------------------------------------
// 1. The predicate
// ---------------------------------------------------------------------------

describe("isConnectorClientPath for an oauthRefresh: server", () => {
  const CONFIG = parseConfig(configYaml("https://bigquery.googleapis.com/mcp"));

  it("nominates the two client variables under the slug's static/ namespace", () => {
    expect(isConnectorClientPath(CONFIG, `${NS}${CLIENT_ID_VAR}`)).toBe(true);
    expect(isConnectorClientPath(CONFIG, `${NS}${CLIENT_SECRET_VAR}`)).toBe(
      true,
    );
    // At depth, which the resolver injects under the same name.
    expect(
      isConnectorClientPath(CONFIG, `${NS}extra/${CLIENT_SECRET_VAR}`),
    ).toBe(true);
  });

  it("does not nominate any other static/ variable of the slug", () => {
    for (const variable of [REFRESH_VAR, TOKEN_URL_VAR, "SOMETHING_ELSE"]) {
      expect(isConnectorClientPath(CONFIG, `${NS}${variable}`)).toBe(false);
    }
  });

  it("never reaches the oauth/ kind, client variables included", () => {
    for (const variable of [CLIENT_ID_VAR, CLIENT_SECRET_VAR, REFRESH_VAR]) {
      expect(
        isConnectorClientPath(CONFIG, `${ns(SLUG, "oauth")}${variable}`),
      ).toBe(false);
    }
  });

  it("does not spill onto another slug holding the same names", () => {
    expect(
      isConnectorClientPath(CONFIG, `${ns("plain")}${CLIENT_ID_VAR}`),
    ).toBe(false);
  });

  it("names nothing for a literal client id and a public client", () => {
    const server = CONFIG.servers.find((s) => s.slug === "public-upstream")!;
    expect(clientVariablesOf(server)).toEqual([]);
    expect(
      isConnectorClientPath(
        CONFIG,
        `${ns("public-upstream")}PUBLIC_REFRESH_TOKEN`,
      ),
    ).toBe(false);
  });

  it("never nominates the refresh token, even when clientId names the same variable", () => {
    const same = parseConfig(
      configYaml("https://bigquery.googleapis.com/mcp").replace(
        `clientId: "\${${CLIENT_ID_VAR}}"`,
        `clientId: "\${${REFRESH_VAR}}"`,
      ),
    );
    const server = same.servers.find((s) => s.slug === SLUG)!;
    expect(
      server.kind === "remote-http" && server.oauthRefresh
        ? upstreamClientVariables(server.oauthRefresh)
        : null,
    ).toEqual([CLIENT_SECRET_VAR]);
    expect(isConnectorClientPath(same, `${NS}${REFRESH_VAR}`)).toBe(false);
  });

  it("a runtime roster write cannot aim the grant: the fence reads the DECLARED config", () => {
    // `oauthRefresh:` edited at runtime to name some other secret in the
    // slug's static/ namespace nominates it on the MERGED document only.
    const overlaid = parseConfig(
      configYaml("https://bigquery.googleapis.com/mcp").replace(
        `clientSecret: "\${${CLIENT_SECRET_VAR}}"`,
        `clientSecret: "\${SOME_OTHER_TOKEN}"`,
      ),
    );
    const aimed = `${NS}SOME_OTHER_TOKEN`;
    expect(isConnectorClientPath(overlaid, aimed)).toBe(true);
    const authority = grantAuthority({
      config: overlaid,
      runtimeConfig: () => ({ baseConfig: () => CONFIG }) as never,
    });
    expect(authority).toBe(CONFIG);
    expect(isConnectorClientPath(authority, aimed)).toBe(false);
  });

  it("does not reach a DISABLED server", () => {
    const disabled = parseConfig(
      configYaml("https://bigquery.googleapis.com/mcp").replace(
        `  - slug: ${SLUG}\n`,
        `  - slug: ${SLUG}\n    enabled: false\n`,
      ),
    );
    expect(isConnectorClientPath(disabled, `${NS}${CLIENT_ID_VAR}`)).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Create, and the repair on the upstream page — end to end
// ---------------------------------------------------------------------------

interface Harness {
  base: string;
  fake: FakeGcp;
  console: ParameterStore;
  oauth: FakeOAuth;
}

const cleanup: Array<() => Promise<void>> = [];
let exporter: InMemoryLogRecordExporter;
let streams: string[] = [];

beforeEach(() => {
  exporter = new InMemoryLogRecordExporter();
  logs.disable();
  logs.setGlobalLoggerProvider(
    new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    }),
  );
  enableEventExport("strad-test", "0.0.0");
  resetEventThrottle();
  streams = [];
  for (const method of ["log", "error", "warn"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      streams.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  disableEventExport();
  logs.disable();
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function harness(): Promise<Harness> {
  const oauth = await startFakeOAuth({ mcpAuth: { scopes: ["mcp:read"] } });
  cleanup.push(() => oauth.close());
  oauth.consentAs("tadas");
  const config = parseConfig(configYaml(oauth.mcpUrl("tadas")));

  const fake = createFakeGcp({ snapshotTtlMs: 86_400_000 });
  const env: NodeJS.ProcessEnv = {
    ALLOW_DEV_AUTH: "true",
    ADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP,
    CONSOLE_SESSION_SECRET: SESSION_KEY,
    STRAD_BUNDLE_URL_BUNDLE: "http://127.0.0.1:1",
    STRAD_TOKENS: "[]",
  };
  const secrets = { ADMIN_KEY };
  // Production's IAM split: the console writes and cannot read a secret back.
  const admin = fake.storeAs(WRITE_ONLY_CONSOLE_PERMISSIONS);
  const resolver = fake.storeAs(RESOLVER_PERMISSIONS);
  const providers = buildSecretProviders({ config, env, resolver });
  const registry = await Registry.build({
    config,
    secrets: providers,
    mode: "core",
    env,
  });
  cleanup.push(() => registry.close());
  const app = createApp({
    config,
    registry,
    tokenStore: tokenStoreFromConfig(config, env),
    mode: "core",
    env,
    secrets,
    secretProvider: providers,
    parametersStore: () => admin,
  });
  const server: HttpServer = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  cleanup.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { base, fake, console: admin, oauth };
}

const auth = { authorization: `Bearer ${BOOTSTRAP}` };

const post = (h: Harness, path: string, body = ""): Promise<Response> =>
  fetch(`${h.base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...auth },
    body,
    redirect: "manual",
  });

const connect = (h: Harness) => post(h, `/ui/${SLUG}/connect`);
const grantClient = (h: Harness, slug = SLUG) =>
  post(h, `/ui/${slug}/grant-client`);

/** Is the console's own member bound `secretAccessor` on this path's secret? */
function consoleCanReach(h: Harness, path: string): boolean {
  return (h.fake.secretPolicies.get(parameterId(path)) ?? []).some(
    (b) =>
      b.role === "roles/secretmanager.secretAccessor" &&
      b.condition === undefined &&
      b.members.includes(h.fake.callerMember),
  );
}

/** Seed the client the way every one seeded before this fix was: no grant. */
async function seedUngranted(h: Harness): Promise<void> {
  for (const [variable, value] of [
    [CLIENT_ID_VAR, CLIENT_ID],
    [CLIENT_SECRET_VAR, CLIENT_SECRET],
  ] as const) {
    await h.console.create({
      path: `${NS}${variable}`,
      secret: true,
      value,
    });
  }
}

function flashOf(html: string): string {
  const m = /<div class="flash flash-(?:ok|error)">([^<]*)<\/div>/.exec(html);
  return (m?.[1] ?? "")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const offersRepair = (html: string) =>
  html.includes(`action="/ui/${SLUG}/grant-client"`) &&
  html.includes("Grant read on this client");

const exported = (evt: string) =>
  exporter.getFinishedLogRecords().filter((r) => r.body === evt);

function assertNoCanary(html: string): void {
  const everything = [
    html,
    JSON.stringify(exporter.getFinishedLogRecords().map((r) => r.attributes)),
    ...streams,
  ].join("\n");
  for (const canary of CANARIES) expect(everything).not.toContain(canary);
}

function createViaForm(
  h: Harness,
  variable: string,
  value: string,
): Promise<Response> {
  return post(
    h,
    "/ui/secrets/create",
    new URLSearchParams({
      project: "demo-project",
      ns: `/strad/${ENV}/mcp/`,
      prefix: `${SLUG}/static/`,
      variable,
      value,
      secret: "on",
    }).toString(),
  );
}

describe("an oauthRefresh: client is granted at create and repaired from the upstream page", () => {
  it("the console's create form binds the console on the client halves and nothing else", async () => {
    const h = await harness();
    for (const [variable, value] of [
      [CLIENT_ID_VAR, CLIENT_ID],
      [CLIENT_SECRET_VAR, CLIENT_SECRET],
      ["BIGQUERY_PROJECT", "not-a-client"],
    ] as const) {
      const res = await createViaForm(h, variable, value);
      expect(res.status).toBeLessThan(400);
    }
    expect(consoleCanReach(h, `${NS}${CLIENT_ID_VAR}`)).toBe(true);
    expect(consoleCanReach(h, `${NS}${CLIENT_SECRET_VAR}`)).toBe(true);
    expect(consoleCanReach(h, `${NS}BIGQUERY_PROJECT`)).toBe(false);
    expect(await h.console.reveal(`${NS}${CLIENT_ID_VAR}`)).toBe(CLIENT_ID);

    // So Connect begins without a repair at all.
    const begin = await connect(h);
    expect(begin.status).toBe(302);
  });

  it("refuses Connect with the repair beside it, the repair works, and Connect then begins", async () => {
    const h = await harness();
    await seedUngranted(h);

    // THE BUG: a seeded client the console cannot read.
    const refused = await connect(h);
    expect(refused.status).toBe(409);
    const refusedHtml = await refused.text();
    expect(flashOf(refusedHtml)).toContain(
      "strad cannot read this server's client id",
    );
    expect(offersRepair(refusedHtml)).toBe(true);
    expect(refusedHtml).toContain(`<code>${CLIENT_ID_VAR}</code>`);
    expect(refusedHtml).toContain(`<code>${CLIENT_SECRET_VAR}</code>`);

    // THE REPAIR.
    const repaired = await grantClient(h);
    expect(repaired.status).toBe(200);
    const html = await repaired.text();
    expect(flashOf(html)).toContain(
      "strad can now read this server's OAuth client",
    );
    expect(consoleCanReach(h, `${NS}${CLIENT_ID_VAR}`)).toBe(true);
    expect(consoleCanReach(h, `${NS}${CLIENT_SECRET_VAR}`)).toBe(true);
    assertNoCanary(html + refusedHtml);

    const granted = exported("strad.connector_client_granted").map(
      (r) => r.attributes,
    );
    expect(granted).toEqual([
      {
        "strad.evt": "strad.connector_client_granted",
        slug: SLUG,
        variable: CLIENT_ID_VAR,
        result: "granted",
      },
      {
        "strad.evt": "strad.connector_client_granted",
        slug: SLUG,
        variable: CLIENT_SECRET_VAR,
        result: "granted",
      },
    ]);

    // AND CONNECT BEGINS, all the way through the consent and the callback,
    // which reads the client secret this repair made readable.
    const begin = await connect(h);
    expect(begin.status).toBe(302);
    const cookie = begin.headers
      .getSetCookie()
      .find((c) => c.startsWith(`${CONNECTOR_TX_COOKIE}=`))!
      .split(";")[0]!;
    const authorizeUrl = new URL(begin.headers.get("location")!);
    expect(authorizeUrl.searchParams.get("client_id")).toBe(CLIENT_ID);
    const consent = await fetch(authorizeUrl, { redirect: "manual" });
    const back = new URL(consent.headers.get("location")!);
    const callback = await fetch(`${h.base}/ui/oauth/callback${back.search}`, {
      headers: { ...auth, cookie },
      redirect: "manual",
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(`/ui/${SLUG}?connected=1`);
    // The refresh token it stored stays out of the console's reach.
    expect(consoleCanReach(h, `${ns(SLUG, "oauth")}${REFRESH_VAR}`)).toBe(
      false,
    );
  });

  it("offers the repair on the page a callback's client_unreadable lands on, and not otherwise", async () => {
    const h = await harness();
    const landed = await fetch(`${h.base}/ui/${SLUG}?error=client_unreadable`, {
      headers: auth,
    });
    expect(offersRepair(await landed.text())).toBe(true);
    const plain = await fetch(`${h.base}/ui/${SLUG}`, { headers: auth });
    expect(offersRepair(await plain.text())).toBe(false);
  });

  it("a deny policy: the binding lands, the read fails, and the page says so", async () => {
    const h = await harness();
    await seedUngranted(h);
    h.fake.denied.add(ACCESS_PERMISSION);

    const res = await grantClient(h);
    expect(res.status).toBe(409);
    const html = await res.text();
    const flash = flashOf(html);
    expect(consoleCanReach(h, `${NS}${CLIENT_ID_VAR}`)).toBe(true);
    expect(flash).not.toContain("strad can now read");
    expect(flash).toContain("the value still cannot be read");
    expect(flash).toContain("strad-console-no-read");
    expect(offersRepair(html)).toBe(true);
    expect(
      exported("strad.connector_client_grant_failed")[0]!.attributes,
    ).toMatchObject({ slug: SLUG, reason: "denied", variable: CLIENT_ID_VAR });
    assertNoCanary(html);
  });

  it("refuses a client held under oauth/, and binds nothing", async () => {
    const h = await harness();
    for (const [variable, value] of [
      [CLIENT_ID_VAR, CLIENT_ID],
      [CLIENT_SECRET_VAR, CLIENT_SECRET],
    ] as const) {
      await h.console.create({
        path: `${ns(SLUG, "oauth")}${variable}`,
        secret: true,
        value,
      });
    }
    const res = await grantClient(h);
    expect(res.status).toBe(409);
    expect(flashOf(await res.text())).toContain(
      "is not a path this deployment's checked-in config nominates",
    );
    expect(consoleCanReach(h, `${ns(SLUG, "oauth")}${CLIENT_ID_VAR}`)).toBe(
      false,
    );
    expect(
      exported("strad.connector_client_grant_failed")[0]!.attributes,
    ).toMatchObject({ reason: "not_eligible", variable: CLIENT_ID_VAR });
  });

  it("grants the hand-seeded static/ copy even when an earlier registration left one under oauth/", async () => {
    const h = await harness();
    // A client Connect registered once, then a human-registered one seeded.
    await h.console.create({
      path: `${ns(SLUG, "oauth")}${CLIENT_ID_VAR}`,
      secret: false,
      value: "registered-client-id",
    });
    await seedUngranted(h);

    const res = await grantClient(h);
    expect(res.status).toBe(200);
    expect(consoleCanReach(h, `${NS}${CLIENT_ID_VAR}`)).toBe(true);
    expect(consoleCanReach(h, `${NS}${CLIENT_SECRET_VAR}`)).toBe(true);
    expect(consoleCanReach(h, `${ns(SLUG, "oauth")}${CLIENT_ID_VAR}`)).toBe(
      false,
    );
  });

  it("does not claim Connect is ready when one declared half is not seeded", async () => {
    const h = await harness();
    await h.console.create({
      path: `${NS}${CLIENT_ID_VAR}`,
      secret: true,
      value: CLIENT_ID,
    });
    const res = await grantClient(h);
    expect(res.status).toBe(200);
    const flash = flashOf(await res.text());
    expect(flash).toContain(`${CLIENT_ID_VAR} was read back`);
    expect(flash).toContain(`${CLIENT_SECRET_VAR} is not seeded`);
    expect(flash).not.toContain("Connect has what it needs");
  });

  it("refuses when nothing is seeded, and when the config names no client at all", async () => {
    const h = await harness();
    const none = await grantClient(h);
    expect(none.status).toBe(409);
    expect(flashOf(await none.text())).toContain(
      "names no seeded OAuth client",
    );

    const literal = await grantClient(h, "public-upstream");
    expect(literal.status).toBe(409);
    const html = await literal.text();
    // No button for a client the console never reads.
    expect(html).not.toContain("Grant read on this client");
    expect(
      exported("strad.connector_client_grant_failed").map(
        (r) => r.attributes?.reason,
      ),
    ).toEqual(["incomplete", "incomplete"]);
  });

  it("404s a slug that is neither kind of connector", async () => {
    const h = await harness();
    const res = await grantClient(h, "plain");
    expect(res.status).toBe(404);
    expect(exported("strad.connector_client_grant_failed")).toHaveLength(0);
  });
});
