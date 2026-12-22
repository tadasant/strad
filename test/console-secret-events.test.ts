import { logs, SeverityNumber } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import type { Server } from "node:http";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { tokenStoreFromConfig } from "../src/auth/index.ts";
import { parseConfig } from "../src/config/load.ts";
import type { RuntimeConfig } from "../src/config/runtime.ts";
import type { StradConfig } from "../src/config/schema.ts";
import { configuredParameter } from "../src/deploy/server-namespaces.ts";
import { Registry } from "../src/gateway/registry.ts";
import { createApp } from "../src/http/app.ts";
import { createFakeGcp, type FakeGcp } from "../src/secrets/parameters/fake.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";
import {
  disableEventExport,
  enableEventExport,
  resetEventThrottle,
} from "../src/telemetry/index.ts";

/**
 * What the console's secrets page EXPORTS about a finished action
 * (`recordSecretAction` in `src/ui/index.ts`), through the real app and a real
 * log exporter: one record per completed action, none for a failed one, and
 * only the checked-in config's own names in it.
 *
 * Every test also ends by checking that no value, note, typed name or store
 * error reached a record or the stdout line (`TYPED`, `VALUE`).
 */

const VALUE = "sk-live-EVENT-CANARY-77aa";
/** Marks every piece of free text these tests type or make the store say. */
const TYPED = "TYPEDTEXT";
const BOOTSTRAP = "bootstrap-secret-events";
const MCP = "/strad/test/mcp/";
const GATEWAY = "/strad/test/gateway/static/";
const OTHER_PROJECT = "other-project";
const NOT = "(not configured)";

const yaml = (extra = "") => `
version: 1
gateway: { name: strad, env: test }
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
    env:
      SECRETS_PROJECT_ID: "demo-project"
      SECRETS_NAMESPACES: "${MCP}"
      SECRETS_SERVICE_ACCOUNT_KEY_JSON: "\${VIEWER_KEY}"
    consoleEnv:
      ADMIN: "\${ADMIN_KEY}"
      OTHER_ADMIN: "\${OTHER_ADMIN_KEY}"
    consoleStores:
      - project: demo-project
        namespaces: ["${MCP}", "${GATEWAY}"]
        adminKeyVar: ADMIN
        reveal: true
      - project: ${OTHER_PROJECT}
        namespaces: ["/other/"]
        adminKeyVar: OTHER_ADMIN
  - slug: telegram
    kind: supplementary-image
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /telegram
    entitlements: [admin]
    env:
      TELEGRAM_API_ID: "\${TELEGRAM_API_ID}"
      TELEGRAM_API_HASH: "\${TELEGRAM_API_HASH}"
${extra}`;

const CONFIG = parseConfig(yaml());

const KEY = (who: string) =>
  JSON.stringify({
    client_email: `${who}@demo.iam.gserviceaccount.com`,
    private_key:
      "-----BEGIN PRIVATE KEY-----\\nfake\\n-----END PRIVATE KEY-----",
  });
const SECRETS = {
  ADMIN_KEY: KEY("admin"),
  OTHER_ADMIN_KEY: KEY("other"),
  VIEWER_KEY: KEY("viewer"),
};
const env: NodeJS.ProcessEnv = {
  ALLOW_DEV_AUTH: "true",
  ADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP,
  STRAD_BUNDLE_URL_BUNDLE: "http://127.0.0.1:1",
  STRAD_TOKENS: "[]",
};

const exporter = new InMemoryLogRecordExporter();
const provider = new LoggerProvider({
  processors: [new SimpleLogRecordProcessor({ exporter })],
});
const servers: Server[] = [];
let fake: FakeGcp;
let other: FakeGcp;
let canReveal = true;
let baseUrl: string;
let printed: string[] = [];

async function serve(
  config: StradConfig,
  runtimeConfig?: () => RuntimeConfig | null,
): Promise<string> {
  const providers = sharedSecretProviders(new EnvSecretProvider(SECRETS));
  const app = createApp({
    config,
    registry: await Registry.build({
      config,
      secrets: providers,
      mode: "core",
      env,
    }),
    tokenStore: tokenStoreFromConfig(config, env),
    mode: "core",
    env,
    secrets: SECRETS,
    secretProvider: providers,
    ...(runtimeConfig ? { runtimeConfig } : {}),
    parametersStore: (_view, store) =>
      store.projectId === OTHER_PROJECT ? other.store : fake.store,
    capabilities: () =>
      Promise.resolve({
        readSecretValues: canReveal,
        writeParameters: true,
        writeSecretValues: true,
        deleteParameters: true,
        probed: true,
      }),
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  servers.push(server);
  const addr = server.address();
  if (typeof addr === "string" || !addr) throw new Error("no port");
  return `http://127.0.0.1:${addr.port}`;
}

beforeAll(async () => {
  logs.setGlobalLoggerProvider(provider);
  enableEventExport("strad", "test");
  baseUrl = await serve(CONFIG);
});

afterAll(async () => {
  for (const s of servers) s.close();
  disableEventExport();
  logs.disable();
  await provider.shutdown();
});

beforeEach(() => {
  // A fresh pair per test, so a method a test replaces does not outlive it.
  fake = createFakeGcp();
  other = createFakeGcp();
  canReveal = true;
  exporter.reset();
  resetEventThrottle();
  printed = [];
  const keep = (line: unknown) => {
    printed.push(String(line));
  };
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "error").mockImplementation(keep);
});

afterEach(() => {
  vi.restoreAllMocks();
  const out = JSON.stringify([
    exporter.getFinishedLogRecords().map((r) => [r.body, r.attributes]),
    printed.filter((l) => l.includes("strad.console_")),
  ]);
  expect(out).not.toContain(VALUE);
  expect(out).not.toContain(TYPED);
  expect(out).not.toContain(TYPED.toLowerCase());
  expect(out).not.toContain("/strad/");
});

/** Every exported record this page is responsible for, as its attributes. */
const exported = () =>
  exporter
    .getFinishedLogRecords()
    .filter((r) => String(r.body).startsWith("strad.console_"))
    .map((r) => {
      expect(r.severityNumber).toBe(SeverityNumber.INFO);
      return r.attributes;
    });

const record = (action: string, slug: string, variable: string) => ({
  "strad.evt": "strad.console_secret_action",
  action,
  slug,
  variable,
});

async function post(
  action: string,
  fields: Record<string, string>,
  base = baseUrl,
): Promise<number> {
  const res = await fetch(`${base}/ui/secrets/${action}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${BOOTSTRAP}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ ns: MCP, project: "demo-project", ...fields }),
    redirect: "manual",
  });
  await res.text();
  return res.status;
}

const seed = (path: string) =>
  fake.store.create({ path, secret: true, value: "seed" });

describe("strad.console_secret_action", () => {
  it("exports created, rotated, revealed and deleted, one record each", async () => {
    const path = `${MCP}telegram/static/TELEGRAM_API_HASH`;
    expect(
      await post("create", {
        prefix: "telegram/static/",
        variable: "TELEGRAM_API_HASH",
        secret: "on",
        value: VALUE,
        note: `${TYPED} note`,
      }),
    ).toBe(200);
    expect(await post("rotate", { path, value: `${VALUE}-2` })).toBe(200);
    expect(await post("reveal", { path })).toBe(200);
    expect(await post("delete", { path })).toBe(200);

    expect(exported()).toEqual([
      record("created", "telegram", "TELEGRAM_API_HASH"),
      record("rotated", "telegram", "TELEGRAM_API_HASH"),
      record("revealed", "telegram", "TELEGRAM_API_HASH"),
      record("deleted", "telegram", "TELEGRAM_API_HASH"),
    ]);
  });

  it("exports one record per parameter a bulk add created, unthrottled", async () => {
    const create = fake.store.create.bind(fake.store);
    fake.store.create = async (p) => {
      if (p.path.endsWith("FAILS")) throw new Error(`no: ${p.value}`);
      return create(p);
    };
    expect(
      await post("bulk", {
        csv: [
          `telegram/static/,TELEGRAM_API_ID,plain,12345,${TYPED}`,
          `telegram/static/,TELEGRAM_API_HASH,secret,${VALUE}`,
          `telegram/static/,${TYPED}_FAILS,secret,${VALUE}`,
          `telegram/static/,${TYPED},secret,${VALUE}`,
        ].join("\n"),
      }),
    ).toBe(200);
    expect(exported()).toEqual([
      record("created", "telegram", "TELEGRAM_API_ID"),
      record("created", "telegram", "TELEGRAM_API_HASH"),
      record("created", "telegram", NOT),
    ]);
  });

  it("exports nothing for a bulk add refused before any write", async () => {
    expect(
      await post("bulk", {
        csv: `telegram/static/,TELEGRAM_API_ID,plain,1\ntelegram/static/,1BAD,plain,1`,
      }),
    ).toBe(400);
    expect(exported()).toEqual([]);
  });

  it("says (not configured) for a slug or a variable the config does not name", async () => {
    for (const path of [
      `${MCP}${TYPED.toLowerCase()}/static/TELEGRAM_API_HASH`,
      `${MCP}telegram/static/${TYPED}`,
      `${MCP}${TYPED}`,
      `${GATEWAY}${TYPED}`,
    ]) {
      await seed(path);
      expect(await post("delete", { path })).toBe(200);
    }
    expect(exported()).toEqual([
      record("deleted", NOT, NOT),
      record("deleted", "telegram", NOT),
      record("deleted", NOT, NOT),
      record("deleted", "(gateway)", NOT),
    ]);
  });

  it("names a gateway parameter the config or strad itself reads", async () => {
    for (const name of ["VIEWER_KEY", "STRAD_TOKENS"]) {
      await seed(`${GATEWAY}${name}`);
      await post("rotate", { path: `${GATEWAY}${name}`, value: VALUE });
    }
    expect(exported()).toEqual([
      record("rotated", "(gateway)", "VIEWER_KEY"),
      record("rotated", "(gateway)", "STRAD_TOKENS"),
    ]);
  });

  it("does not name strad's parameter for a write into another project", async () => {
    expect(
      await post("create", {
        project: OTHER_PROJECT,
        prefix: "telegram/static/",
        variable: "TELEGRAM_API_HASH",
        secret: "on",
        value: VALUE,
      }),
    ).toBe(200);
    expect(await other.store.list(MCP)).toHaveLength(1);
    expect(exported()).toEqual([record("created", NOT, NOT)]);
  });

  it("does not name a slug only the runtime roster declares", async () => {
    const served = parseConfig(
      yaml(`
  - slug: ${TYPED.toLowerCase()}
    kind: remote-http
    url: https://example.com/mcp
    entitlements: [admin]
    headers: { Authorization: "Bearer \${${TYPED}_TOKEN}" }
`),
    );
    const base = await serve(
      served,
      () => ({ baseConfig: () => CONFIG }) as unknown as RuntimeConfig,
    );
    const path = `${MCP}${TYPED.toLowerCase()}/static/${TYPED}_TOKEN`;
    await seed(path);
    expect(await post("rotate", { path, value: VALUE }, base)).toBe(200);
    expect(exported()).toEqual([record("rotated", NOT, NOT)]);
  });

  it.each(["create", "rotate", "reveal", "delete"] as const)(
    "exports nothing when the store fails a %s",
    async (action) => {
      const path = `${MCP}telegram/static/TELEGRAM_API_HASH`;
      await seed(path);
      const fail = () =>
        Promise.reject(new Error(`upstream ${TYPED} said ${VALUE}`));
      fake.store.create = fail;
      fake.store.rotate = fail;
      fake.store.reveal = fail;
      fake.store.destroy = fail;
      const status = await post(action, {
        path,
        prefix: "telegram/static/",
        variable: "TELEGRAM_API_HASH",
        value: VALUE,
      });
      expect(status).toBeGreaterThanOrEqual(400);
      expect(exported()).toEqual([]);
    },
  );

  it("keeps the record when the page fails to render after the write", async () => {
    const path = `${MCP}telegram/static/TELEGRAM_API_HASH`;
    await seed(path);
    const down = () => Promise.reject(new Error("listing down"));
    fake.store.list = down;
    if (fake.store.listDetailed) fake.store.listDetailed = down;
    await post("rotate", { path, value: VALUE });
    expect(exported()).toEqual([
      record("rotated", "telegram", "TELEGRAM_API_HASH"),
    ]);
  });
});

describe("strad.console_reveal_refused", () => {
  it("exports a refusal, and no completed action, once a minute per slug", async () => {
    canReveal = false;
    const path = `${MCP}telegram/static/TELEGRAM_API_HASH`;
    await seed(path);
    expect(await post("reveal", { path })).toBe(403);
    expect(await post("reveal", { path })).toBe(403);
    expect(await post("reveal", { path: `${GATEWAY}${TYPED}` })).toBe(403);
    expect(exported()).toEqual([
      {
        "strad.evt": "strad.console_reveal_refused",
        slug: "telegram",
        variable: "TELEGRAM_API_HASH",
      },
      {
        "strad.evt": "strad.console_reveal_refused",
        slug: "(gateway)",
        variable: NOT,
      },
    ]);
  });
});

describe("configuredParameter", () => {
  it("names nothing when the checked-in document does not parse", () => {
    expect(
      configuredParameter(null, `${MCP}telegram/static/TELEGRAM_API_HASH`),
    ).toEqual({ slug: NOT, variable: NOT });
  });

  it("matches both kinds, and keys on the last segment as resolution does", () => {
    for (const tail of ["oauth/", "static/extra/"])
      expect(
        configuredParameter(CONFIG, `${MCP}telegram/${tail}TELEGRAM_API_ID`),
      ).toEqual({ slug: "telegram", variable: "TELEGRAM_API_ID" });
  });
});
