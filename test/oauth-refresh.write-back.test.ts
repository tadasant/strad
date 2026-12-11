import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/load.ts";
import {
  createParameterWriteBack,
  WRITE_BACK_RETRY_BUDGET,
} from "../src/http/params.ts";
import {
  gatewayParameterPath,
  oauthParameterPath,
  parameterId,
  parameterPath,
  ParameterStoreError,
  UnreadablePayloadError,
  type ParameterResolver,
  type ParameterStore,
} from "../src/secrets/parameters/index.ts";
import {
  createFakeGcp,
  PARAMETER_VIEWER_PERMISSIONS,
  RESOLVER_PERMISSIONS,
  WRITE_ONLY_CONSOLE_PERMISSIONS,
  type FakeGcp,
} from "../src/secrets/parameters/fake.ts";
import { sharedSecretProviders } from "../src/secrets/provider/index.ts";

/**
 * Core persisting a refresh token that rotated inside its own process.
 *
 * Against the in-memory Parameter Manager + Secret Manager double, so the
 * envelope and the secret-parameter write path are the real ones. What it has to
 * hold: the write lands where the READER reads (the server's own namespace
 * first, the gateway's second), a path that could not be checked stops the walk,
 * and every "cannot persist" is said without the value and without throwing.
 */

const VARIABLE = "GRANOLA_REFRESH_TOKEN";
const SERVER_PATH = parameterPath("test", "granola", VARIABLE);
const GATEWAY_PATH = gatewayParameterPath("test", VARIABLE);

function configWith(provider: "env" | "gcp-parameter-store") {
  return parseConfig(`
version: 1
gateway:
  name: strad
  env: test
  secrets: { provider: ${provider} }
auth: { staticTokens: { enabled: true } }
roles: { admin: { servers: ["*"] } }
bundles:
  - name: bundle-secrets
servers:
  - slug: granola
    kind: remote-http
    url: https://mcp.granola.ai/mcp
    entitlements: [admin]
    oauthRefresh:
      tokenUrl: https://mcp-auth.granola.ai/oauth2/token
      clientId: granola-client
      refreshToken: "\${${VARIABLE}}"
  - slug: secrets
    kind: supplementary-image
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle-secrets
    path: /secrets
    entitlements: [admin]
    env:
      SECRETS_PROJECT_ID: "strad-secrets-test"
      SECRETS_NAMESPACES: "/strad/test/"
    consoleEnv:
      SECRETS_PROJECT_ID: "strad-secrets-test"
      SECRETS_NAMESPACES: "/strad/test/"
      SECRETS_ADMIN_SERVICE_ACCOUNT_KEY_JSON: "\${SECRETS_ADMIN_KEY_JSON}"
`);
}

function harness(
  provider: "env" | "gcp-parameter-store" = "gcp-parameter-store",
  wrap: (store: ParameterStore) => ParameterStore = (s) => s,
  clients: {
    /** The store client the write goes through. Default: all-powerful. */
    admin?: (fake: FakeGcp) => ParameterStore;
    /** What the read before the write goes through. Default: all-powerful. */
    reader?: (fake: FakeGcp) => ParameterResolver | null;
  } = {},
) {
  const fake = createFakeGcp();
  const store = wrap(clients.admin ? clients.admin(fake) : fake.store);
  let invalidations = 0;
  // Every backoff, recorded instead of slept: the budget is minutes long.
  const slept: number[] = [];
  const writeBack = createParameterWriteBack({
    sleep: async (ms) => {
      slept.push(ms);
    },
    config: configWith(provider),
    env: {},
    secrets: {},
    parametersStore: () => store,
    reader: clients.reader ? clients.reader(fake) : fake.store,
    secretProvider: sharedSecretProviders({
      name: "memory",
      get: async () => null,
      invalidate: () => {
        invalidations += 1;
      },
    }),
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  // `event()` writes every record as one JSON line, to stdout or stderr.
  const lines = [
    vi.spyOn(console, "log").mockImplementation(() => {}),
    vi.spyOn(console, "error").mockImplementation(() => {}),
  ];
  return {
    fake,
    writeBack,
    invalidations: () => invalidations,
    slept: () => [...slept],
    warnings: () => warn.mock.calls.map((c) => String(c[0])),
    events: (evt: string) =>
      lines
        .flatMap((spy) => spy.mock.calls.map((c) => String(c[0])))
        .flatMap((line) => {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            return parsed.evt === evt ? [parsed] : [];
          } catch {
            return [];
          }
        }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createParameterWriteBack", () => {
  it("writes the server's own parameter when it holds the token, and drops the process's reading", async () => {
    const h = harness();
    await h.fake.store.create({
      path: SERVER_PATH,
      secret: true,
      value: "rt-0",
    });
    await h.fake.store.create({
      path: GATEWAY_PATH,
      secret: true,
      value: "rt-g",
    });

    await h.writeBack("granola", VARIABLE, "rt-1", () => true);

    expect(await h.fake.store.reveal(SERVER_PATH)).toBe("rt-1");
    // The layer that would be shadowed anyway is left alone.
    expect(await h.fake.store.reveal(GATEWAY_PATH)).toBe("rt-g");
    expect(h.invalidations()).toBe(1);
    expect(h.warnings()).toEqual([]);
  });

  it("falls through to the gateway parameter only on a definite 404 for the server's", async () => {
    const h = harness();
    await h.fake.store.create({
      path: GATEWAY_PATH,
      secret: true,
      value: "rt-0",
    });

    await h.writeBack("granola", VARIABLE, "rt-1", () => true);

    expect(await h.fake.store.reveal(GATEWAY_PATH)).toBe("rt-1");
    expect(h.invalidations()).toBe(1);
  });

  it("does NOT fall through when the server's parameter could not be written for another reason", async () => {
    const h = harness("gcp-parameter-store", (store) => ({
      ...store,
      rotate: async (path, value) => {
        if (path === SERVER_PATH) {
          throw new ParameterStoreError("permission denied", 403);
        }
        return store.rotate(path, value);
      },
    }));
    await h.fake.store.create({
      path: SERVER_PATH,
      secret: true,
      value: "rt-0",
    });
    await h.fake.store.create({
      path: GATEWAY_PATH,
      secret: true,
      value: "rt-g",
    });

    await h.writeBack("granola", VARIABLE, "rt-1-never-shown", () => true);

    // A value nothing reads, in a name another layer shadows, would be worse
    // than no write at all.
    expect(await h.fake.store.reveal(GATEWAY_PATH)).toBe("rt-g");
    expect(h.invalidations()).toBe(0);
    // A 403 is the store's settled answer: no wait, no second attempt.
    expect(h.slept()).toEqual([]);
    expect(h.warnings()).toHaveLength(1);
    expect(h.warnings()[0]).toContain("could not persist the rotated");
    expect(h.warnings()[0]).not.toContain("rt-1-never-shown");
  });

  it("leaves a value this process did not mint alone: a human re-seeded between the exchange and the write", async () => {
    const h = harness();
    await h.fake.store.create({
      path: SERVER_PATH,
      secret: true,
      value: "rt-carol-seeded-by-a-human",
    });
    const asked: string[] = [];
    await h.writeBack("granola", VARIABLE, "rt-alice-rotation", (current) => {
      asked.push(current);
      return false;
    });
    expect(asked).toEqual(["rt-carol-seeded-by-a-human"]);
    expect(await h.fake.store.reveal(SERVER_PATH)).toBe(
      "rt-carol-seeded-by-a-human",
    );
    expect(h.invalidations()).toBe(0);
    expect(h.warnings()).toEqual([expect.stringContaining("re-seeded")]);
    expect(h.warnings()[0]).not.toContain("rt-alice-rotation");
    expect(h.warnings()[0]).not.toContain("rt-carol");
  });

  it("says so, and writes nothing, when neither namespace holds the token", async () => {
    const h = harness();
    await h.writeBack("granola", VARIABLE, "rt-1-never-shown", () => true);
    expect(h.invalidations()).toBe(0);
    expect(h.warnings()).toEqual([
      expect.stringContaining("resolves from the environment"),
    ]);
    expect(h.warnings()[0]).not.toContain("rt-1-never-shown");
    await expect(h.fake.store.reveal(SERVER_PATH)).rejects.toThrow();
  });

  it("says so under the env provider, where there is no store at all", async () => {
    const h = harness("env");
    await h.writeBack("granola", VARIABLE, "rt-1-never-shown", () => true);
    expect(h.warnings()).toEqual([
      expect.stringContaining("gateway.secrets.provider is env"),
    ]);
    expect(h.warnings()[0]).not.toContain("rt-1-never-shown");
  });
});

describe("createParameterWriteBack: the oauth/ kind the console's Connect writes", () => {
  it("rotates the server's oauth/ copy first — the one the resolver reads — and leaves static/ alone", async () => {
    const h = harness();
    const OAUTH_PATH = oauthParameterPath("test", "granola", VARIABLE);
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });
    await h.fake.store.create({
      path: SERVER_PATH,
      secret: true,
      value: "rt-hand-seeded",
    });

    await h.writeBack("granola", VARIABLE, "rt-1", () => true);

    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-1");
    expect(await h.fake.store.reveal(SERVER_PATH)).toBe("rt-hand-seeded");
    expect(h.invalidations()).toBe(1);
  });
});

describe("createParameterWriteBack: prod's IAM split (strad#398)", () => {
  const OAUTH_PATH = oauthParameterPath("test", "granola", VARIABLE);
  const prod = {
    admin: (fake: FakeGcp) => fake.storeAs(WRITE_ONLY_CONSOLE_PERMISSIONS),
    reader: (fake: FakeGcp) => fake.storeAs(RESOLVER_PERMISSIONS),
  };

  it("a console that cannot read still writes back: the check reads through the resolver", async () => {
    const h = harness("gcp-parameter-store", undefined, prod);
    // What Connect leaves: a SECRET parameter, its value stored base64url.
    // A value with a byte that encoding changes, so a check handed the stored
    // form instead of the value would refuse.
    const seeded = "rt-0/with+bytes=";
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: seeded,
    });
    // The console's own read is the 403 the prod write-back used to make.
    await expect(prod.admin(h.fake).reveal(OAUTH_PATH)).rejects.toThrow(/403/);

    const asked: string[] = [];
    await h.writeBack("granola", VARIABLE, "rt-1", (current) => {
      asked.push(current);
      return current === seeded;
    });

    expect(asked).toEqual([seeded]);
    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-1");
    expect(h.warnings()).toEqual([]);
    expect(h.events("strad.param_written")).toEqual([
      { evt: "strad.param_written", slug: "granola", variable: VARIABLE },
    ]);
    expect(h.events("strad.param_write_failed")).toEqual([]);
  });

  it("a read the resolver is refused stops the walk, and the event names the reason and the status", async () => {
    const h = harness("gcp-parameter-store", undefined, {
      ...prod,
      // A resolver without `parameterAccessor`: lists, cannot render.
      reader: (fake) => fake.storeAs(PARAMETER_VIEWER_PERMISSIONS),
    });
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });
    await h.fake.store.create({
      path: GATEWAY_PATH,
      secret: true,
      value: "rt-g",
    });

    await h.writeBack("granola", VARIABLE, "rt-1-never-shown", () => true);

    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-0");
    expect(await h.fake.store.reveal(GATEWAY_PATH)).toBe("rt-g");
    expect(h.events("strad.param_write_failed")).toEqual([
      {
        evt: "strad.param_write_failed",
        slug: "granola",
        variable: VARIABLE,
        reason: "read_failed",
        status: 403,
        // A 403 is the store's settled answer: one attempt, no retry.
        attempts: 1,
      },
    ]);
    expect(h.warnings()[0]).toContain("403");
    expect(h.warnings()[0]).not.toContain("rt-1-never-shown");
  });

  it("refuses when the resolver reads a different project from the one the write would land in", async () => {
    const h = harness("gcp-parameter-store", undefined, {
      reader: (fake) => ({ ...fake.store, projectId: "some-other-project" }),
    });
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });

    await h.writeBack("granola", VARIABLE, "rt-1", () => true);

    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-0");
    expect(h.events("strad.param_write_failed")).toMatchObject([
      { reason: "store_mismatch" },
    ]);
    expect(h.warnings()[0]).toContain("some-other-project");
  });

  it("every refusal carries a reason from the closed set", async () => {
    const reseeded = harness();
    await reseeded.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-carol",
    });
    await reseeded.writeBack("granola", VARIABLE, "rt-x", () => false);
    expect(reseeded.events("strad.param_write_failed")).toMatchObject([
      { reason: "not_ours" },
    ]);
    vi.restoreAllMocks();

    const nowhere = harness();
    await nowhere.writeBack("granola", VARIABLE, "rt-x", () => true);
    expect(nowhere.events("strad.param_write_failed")).toMatchObject([
      { reason: "not_held" },
    ]);
    vi.restoreAllMocks();

    const env = harness("env");
    await env.writeBack("granola", VARIABLE, "rt-x", () => true);
    expect(env.events("strad.param_write_failed")).toMatchObject([
      { reason: "env_provider" },
    ]);
    vi.restoreAllMocks();

    const noReader = harness("gcp-parameter-store", undefined, {
      reader: () => null,
    });
    await noReader.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });
    await noReader.writeBack("granola", VARIABLE, "rt-x", () => true);
    expect(noReader.events("strad.param_write_failed")).toMatchObject([
      { reason: "no_reader" },
    ]);
    expect(await noReader.fake.store.reveal(OAUTH_PATH)).toBe("rt-0");
  });
});

describe("createParameterWriteBack: refreshes do not pile up Secret Manager versions (strad#241)", () => {
  const OAUTH_PATH = oauthParameterPath("test", "granola", VARIABLE);
  const reader = (fake: FakeGcp) => fake.storeAs(RESOLVER_PERMISSIONS);
  /** Secret Manager versions of the parameter that are not DESTROYED. */
  const live = (fake: FakeGcp, path: string) => {
    const id = parameterId(path);
    const gone = fake.destroyedVersions.get(id) ?? new Set<number>();
    return (fake.secrets.get(id) ?? []).filter((_, i) => !gone.has(i + 1))
      .length;
  };

  it("each rotation destroys the version it superseded, so one version stays billed", async () => {
    // A provider that rotates its refresh token on every exchange — the shape
    // of the connectors whose versions grew by about a dozen a day in prod.
    const h = harness("gcp-parameter-store", undefined, {
      admin: (fake) => fake.storeAs(WRITE_ONLY_CONSOLE_PERMISSIONS),
      reader,
    });
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });
    let current = "rt-0";
    for (const next of ["rt-1", "rt-2", "rt-3"]) {
      const prev = current;
      await h.writeBack("granola", VARIABLE, next, (c) => c === prev);
      current = next;
    }

    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-3");
    expect(h.fake.secrets.get(parameterId(OAUTH_PATH))).toHaveLength(4);
    expect(live(h.fake, OAUTH_PATH)).toBe(1);
    expect(h.events("strad.param_written")).toHaveLength(3);
    expect(h.events("strad.secret_versions_pruned")).toEqual([
      { evt: "strad.secret_versions_pruned", destroyed: 1, failed: 0 },
      { evt: "strad.secret_versions_pruned", destroyed: 1, failed: 0 },
      { evt: "strad.secret_versions_pruned", destroyed: 1, failed: 0 },
    ]);
  });

  it("without the destroy grant the rotation still lands, and the 403 is a warning and an event", async () => {
    // Prod until a human adds secretmanager.versions.destroy to the console role.
    const withoutDestroy = WRITE_ONLY_CONSOLE_PERMISSIONS.filter(
      (p) => p !== "secretmanager.versions.destroy",
    );
    const h = harness("gcp-parameter-store", undefined, {
      admin: (fake) => fake.storeAs(withoutDestroy),
      reader,
    });
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });
    await h.writeBack("granola", VARIABLE, "rt-1", (c) => c === "rt-0");

    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-1");
    expect(live(h.fake, OAUTH_PATH)).toBe(2);
    expect(h.events("strad.param_written")).toHaveLength(1);
    expect(h.events("strad.param_write_failed")).toEqual([]);
    expect(h.events("strad.secret_versions_pruned")).toEqual([
      {
        evt: "strad.secret_versions_pruned",
        destroyed: 0,
        failed: 1,
        status: 403,
      },
    ]);
    expect(h.warnings().join("\n")).toMatch(
      /could not destroy superseded version 1/,
    );
    // Neither value is in the warning.
    expect(h.warnings().join("\n")).not.toMatch(/rt-[01]/);
  });

  it("a rotation after the grant lands clears every version the earlier ones left", async () => {
    const h = harness("gcp-parameter-store");
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });
    h.fake.denied.add("secretmanager.versions.destroy");
    await h.writeBack("granola", VARIABLE, "rt-1", (c) => c === "rt-0");
    await h.writeBack("granola", VARIABLE, "rt-2", (c) => c === "rt-1");
    expect(live(h.fake, OAUTH_PATH)).toBe(3);

    h.fake.denied.delete("secretmanager.versions.destroy");
    await h.writeBack("granola", VARIABLE, "rt-3", (c) => c === "rt-2");
    expect(live(h.fake, OAUTH_PATH)).toBe(1);
    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-3");
  });
});

describe("renderPath: one parameter, read the way the gateway reads it", () => {
  const OAUTH_PATH = oauthParameterPath("test", "granola", VARIABLE);

  it("hands back the decoded value of a secret parameter, live", async () => {
    const fake = createFakeGcp();
    const resolver = fake.storeAs(RESOLVER_PERMISSIONS);
    await fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: 'a"b/c+=',
    });
    expect(await resolver.renderPath!(OAUTH_PATH)).toBe('a"b/c+=');
    await fake.store.rotate(OAUTH_PATH, "rt-2");
    expect(await resolver.renderPath!(OAUTH_PATH)).toBe("rt-2");
  });

  it("is a 404 for an absent parameter, and for a path whose id folds onto another — before any render", async () => {
    const fake = createFakeGcp();
    // No render permission at all: a 404 here proves nothing was dereferenced.
    const viewer = fake.storeAs(PARAMETER_VIEWER_PERMISSIONS);
    await expect(viewer.renderPath!(OAUTH_PATH)).rejects.toMatchObject({
      status: 404,
    });
    await fake.store.create({ path: OAUTH_PATH, secret: true, value: "rt-0" });
    await expect(
      viewer.renderPath!(OAUTH_PATH.replace(VARIABLE, VARIABLE.toLowerCase())),
    ).rejects.toMatchObject({ status: 404 });
    // And the parameter itself is a refusal, not a miss.
    await expect(viewer.renderPath!(OAUTH_PATH)).rejects.toMatchObject({
      status: 403,
    });
  });
});

describe("createParameterWriteBack: a transient refusal is waited out (strad#606)", () => {
  const OAUTH_PATH = oauthParameterPath("test", "granola", VARIABLE);
  const quota = () =>
    new ParameterStoreError(
      "GET parameters failed: 429 Too Many Requests",
      429,
    );

  /** A reader whose first `refusals` renders are a per-minute quota 429. */
  const throttledReader =
    (refusals: number) =>
    (fake: FakeGcp): ParameterResolver => {
      const reader = fake.storeAs(RESOLVER_PERMISSIONS);
      let left = refusals;
      return {
        ...reader,
        renderPath: async (path: string) => {
          if (left > 0) {
            left -= 1;
            throw quota();
          }
          return reader.renderPath!(path);
        },
      };
    };

  it("a 429 on the read before the write, then an answer, persists the rotation", async () => {
    const h = harness("gcp-parameter-store", undefined, {
      reader: throttledReader(2),
    });
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });

    await h.writeBack("granola", VARIABLE, "rt-1", (c) => c === "rt-0");

    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-1");
    expect(h.events("strad.param_written")).toEqual([
      { evt: "strad.param_written", slug: "granola", variable: VARIABLE },
    ]);
    // Nothing paged: the refusals were absorbed, each one recorded at Info.
    expect(h.events("strad.param_write_failed")).toEqual([]);
    expect(h.events("strad.param_write_retry")).toMatchObject([
      { slug: "granola", reason: "read_failed", status: 429, attempt: 1 },
      { slug: "granola", reason: "read_failed", status: 429, attempt: 2 },
    ]);
    expect(h.warnings()).toEqual([]);
    // Waits sized for a per-minute quota, not the request path's 400ms.
    const [first, second] = h.slept();
    expect(first).toBeGreaterThanOrEqual(
      WRITE_BACK_RETRY_BUDGET.baseDelayMs / 2,
    );
    expect(second).toBeGreaterThanOrEqual(WRITE_BACK_RETRY_BUDGET.baseDelayMs);
  });

  it("a 429 from rotate() is retried too, and the retry re-asks whose value the store holds", async () => {
    let refusals = 1;
    const h = harness("gcp-parameter-store", (store) => ({
      ...store,
      rotate: async (path, value) => {
        if (refusals > 0) {
          refusals -= 1;
          throw quota();
        }
        return store.rotate(path, value);
      },
    }));
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });
    const asked: string[] = [];

    await h.writeBack("granola", VARIABLE, "rt-1", (c) => {
      asked.push(c);
      return c === "rt-0";
    });

    expect(asked).toEqual(["rt-0", "rt-0"]);
    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-1");
    expect(h.events("strad.param_write_retry")).toMatchObject([
      { reason: "write_failed", status: 429, attempt: 1 },
    ]);
    expect(h.events("strad.param_write_failed")).toEqual([]);
  });

  it("a store that keeps refusing past the budget still fails at Error, with the attempts it spent", async () => {
    const h = harness("gcp-parameter-store", undefined, {
      reader: throttledReader(Infinity),
    });
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });

    await h.writeBack("granola", VARIABLE, "rt-1-never-shown", () => true);

    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-0");
    expect(h.events("strad.param_written")).toEqual([]);
    expect(h.events("strad.param_write_retry")).toHaveLength(
      WRITE_BACK_RETRY_BUDGET.attempts - 1,
    );
    expect(h.events("strad.param_write_failed")).toEqual([
      {
        evt: "strad.param_write_failed",
        slug: "granola",
        variable: VARIABLE,
        reason: "read_failed",
        status: 429,
        attempts: WRITE_BACK_RETRY_BUDGET.attempts,
      },
    ]);
    // On stderr, which is what `event()` writes a fault to, and so ships at
    // Error: the persist really failed, and that must still page.
    const stderr = vi.mocked(console.error).mock.calls.map((c) => String(c[0]));
    expect(stderr.some((l) => l.includes('"strad.param_write_failed"'))).toBe(
      true,
    );
    expect(stderr.some((l) => l.includes('"strad.param_write_retry"'))).toBe(
      false,
    );
    expect(h.warnings()).toEqual([
      expect.stringContaining(
        `gave up after ${WRITE_BACK_RETRY_BUDGET.attempts} attempts`,
      ),
    ]);
    expect(h.warnings()[0]).not.toContain("rt-1-never-shown");
    const total = h.slept().reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(WRITE_BACK_RETRY_BUDGET.totalDelayMs);
  });

  it("stops retrying, without a fault, once a later rotation has superseded the value", async () => {
    const h = harness("gcp-parameter-store", undefined, {
      reader: throttledReader(Infinity),
    });
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });

    await h.writeBack(
      "granola",
      VARIABLE,
      "rt-1",
      () => true,
      () => true,
    );

    expect(h.events("strad.param_write_retry")).toHaveLength(1);
    expect(h.events("strad.param_write_superseded")).toEqual([
      {
        evt: "strad.param_write_superseded",
        slug: "granola",
        variable: VARIABLE,
      },
    ]);
    expect(h.events("strad.param_write_failed")).toEqual([]);
  });

  /** A reader whose renders throw `next()` until it returns undefined. */
  const failingReader =
    (next: () => unknown) =>
    (fake: FakeGcp): ParameterResolver => {
      const reader = fake.storeAs(RESOLVER_PERMISSIONS);
      return {
        ...reader,
        renderPath: async (path: string) => {
          const err = next();
          if (err !== undefined) throw err;
          return reader.renderPath!(path);
        },
      };
    };

  it("a 400 on the read before the write is waited out, not the end of the credential (strad#618)", async () => {
    let left = 2;
    const h = harness("gcp-parameter-store", undefined, {
      reader: failingReader(() =>
        left-- > 0
          ? new ParameterStoreError(
              "GET parameters/x/versions/v1 failed: 400 Bad Request",
              400,
            )
          : undefined,
      ),
    });
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });

    await h.writeBack("granola", VARIABLE, "rt-1", (c) => c === "rt-0");

    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-1");
    expect(h.events("strad.param_write_failed")).toEqual([]);
    expect(h.events("strad.param_write_retry")).toHaveLength(2);
  });

  it("a payload the store answered but strad cannot read is not retried, though it is a 502", async () => {
    const h = harness("gcp-parameter-store", undefined, {
      reader: failingReader(() => new UnreadablePayloadError("parameters/x")),
    });
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });

    await h.writeBack("granola", VARIABLE, "rt-1", () => true);

    expect(h.slept()).toEqual([]);
    expect(h.events("strad.param_write_retry")).toEqual([]);
    expect(h.events("strad.param_write_failed")).toMatchObject([
      { reason: "read_failed", status: 502, attempts: 1 },
    ]);
  });

  it("a request that never reached the store is retried", async () => {
    let left = 1;
    const h = harness("gcp-parameter-store", undefined, {
      reader: failingReader(() =>
        left-- > 0 ? new TypeError("fetch failed") : undefined,
      ),
    });
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });

    await h.writeBack("granola", VARIABLE, "rt-1", (c) => c === "rt-0");

    expect(await h.fake.store.reveal(OAUTH_PATH)).toBe("rt-1");
    expect(h.events("strad.param_write_retry")).toMatchObject([
      { reason: "read_failed", attempt: 1 },
    ]);
  });

  it("a value superseded by the time the budget runs out does not page", async () => {
    const h = harness("gcp-parameter-store", undefined, {
      reader: throttledReader(Infinity),
    });
    await h.fake.store.create({
      path: OAUTH_PATH,
      secret: true,
      value: "rt-0",
    });
    let retries = 0;

    await h.writeBack(
      "granola",
      VARIABLE,
      "rt-1",
      () => true,
      // Fresh after every wait, superseded during the last attempt.
      () => (retries += 1) >= WRITE_BACK_RETRY_BUDGET.attempts,
    );

    expect(h.events("strad.param_write_failed")).toEqual([]);
    expect(h.events("strad.param_write_superseded")).toHaveLength(1);
  });

  it("a stop during a wait records the rotation as lost, at Error, with reason shutdown", async () => {
    const fake = createFakeGcp();
    await fake.store.create({ path: OAUTH_PATH, secret: true, value: "rt-0" });
    let slept!: () => void;
    const sleeping = new Promise<void>((r) => (slept = r));
    const writeBack = createParameterWriteBack({
      config: configWith("gcp-parameter-store"),
      env: {},
      secrets: {},
      parametersStore: () => fake.store,
      reader: throttledReader(Infinity)(fake),
      // A wait that never ends on its own: only the stop ends it.
      sleep: () => {
        slept();
        return new Promise(() => {});
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    const run = writeBack("granola", VARIABLE, "rt-1-never-shown", () => true);
    await sleeping;
    await writeBack.shutdown();

    const failed = stderr.mock.calls
      .map((c) => JSON.parse(String(c[0])) as Record<string, unknown>)
      .filter((e) => e.evt === "strad.param_write_failed");
    expect(failed).toEqual([
      {
        evt: "strad.param_write_failed",
        slug: "granola",
        variable: VARIABLE,
        reason: "shutdown",
        status: 429,
        attempts: 1,
      },
    ]);
    await run;
    expect(await fake.store.reveal(OAUTH_PATH)).toBe("rt-0");
  });
});
