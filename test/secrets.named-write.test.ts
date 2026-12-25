import { describe, expect, it, vi } from "vitest";
import {
  mintToken,
  ParameterTokenStore,
  serializeTokenRecords,
  verifyToken,
} from "../src/auth/tokens.ts";
import { parseConfig } from "../src/config/load.ts";
import { Registry } from "../src/gateway/registry.ts";
import { createFakeGcp, type FakeGcp } from "../src/secrets/parameters/fake.ts";
import { createGcpParameterStore } from "../src/secrets/parameters/gcp.ts";
import {
  gatewayNamespace,
  staticNamespace,
} from "../src/secrets/parameters/namespace.ts";
import { parameterId } from "../src/secrets/parameters/wire.ts";
import { buildSecretProviders } from "../src/secrets/provider/index.ts";

/**
 * strad#736: a fresh core refreshed four OAuth tokens and wrote each one back,
 * and every write-back made the next read enumerate the WHOLE store. With the
 * deploy's own reads on the same per-minute quota, Google answered `429`, and
 * the token store — whose parameters nobody had written — had nothing held to
 * serve, so `/mcp` answered 500.
 *
 * What is pinned here, by counting requests: a write that names its parameter
 * costs that parameter's read and no more, a namespace it did not touch asks
 * the store for nothing, a parameter that stays unreadable is re-read alone
 * and on a backoff — and none of it serves a value a write replaced.
 */

const ENV = "prod";
const GATEWAY = gatewayNamespace(ENV);
const SLUGS = ["granola", "exa", "notion-a", "notion-b", "anki", "gcs"];
const NAMES = ["TOKEN", "CLIENT_ID", "CLIENT_SECRET"];
const TOKENS = `${GATEWAY}STRAD_TOKENS`;
const slugPath = (slug: string, name = "TOKEN") =>
  `${staticNamespace(ENV, slug)}${name}`;

const CONFIG = parseConfig(`
version: 1
auth:
  staticTokens: { enabled: true }
gateway:
  name: strad
  env: ${ENV}
  secrets:
    provider: gcp-parameter-store
    envFallback: false
`);

const alice = mintToken({ env: ENV, label: "a", roles: ["admin"] });
const bob = mintToken({ env: ENV, label: "b", roles: ["admin"] });

async function gateway() {
  const gcp: FakeGcp = createFakeGcp();
  await gcp.store.create({
    path: TOKENS,
    secret: true,
    value: serializeTokenRecords([alice.record, bob.record]),
  });
  await gcp.store.create({
    path: `${GATEWAY}GOOGLE_CLIENT_ID`,
    secret: false,
    value: "client-id",
  });
  for (const slug of SLUGS)
    for (const name of NAMES)
      await gcp.store.create({
        path: slugPath(slug, name),
        secret: name !== "CLIENT_ID",
        value: `${slug}-${name}`,
      });

  let t = 1_700_000_000_000;
  let requests: string[] = [];
  /** Which reads Google refuses with a 429. */
  let refuse: (url: string) => boolean = () => false;
  /** Which reads wait for `release` before they are answered. */
  let hang: (url: string) => boolean = () => false;
  let release = () => {};
  /** Whether the client's own key has been deleted. */
  let revoked = false;
  const released = new Promise<void>((resolve) => (release = resolve));
  const resolver = createGcpParameterStore({
    projectId: gcp.endpoints.projectId,
    location: gcp.endpoints.location,
    account: JSON.parse(gcp.endpoints.keyJson) as {
      client_email: string;
      private_key: string;
    },
    pmApiBase: gcp.endpoints.pmApiBase,
    smApiBase: gcp.endpoints.smApiBase,
    tokenUrl: gcp.endpoints.tokenUrl,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (revoked && url === gcp.endpoints.tokenUrl)
        return new Response('{"error":"invalid_grant"}', { status: 400 });
      if (url.startsWith(gcp.endpoints.pmApiBase)) {
        requests.push(url.split("?")[0]!.split("/parameters")[1] ?? "");
        if (hang(url)) await released;
        if (refuse(url))
          return Promise.resolve(
            new Response("{}", {
              status: 429,
              statusText: "Too Many Requests",
            }),
          );
      }
      return gcp.fetchImpl(input, init);
    },
    retry: { attempts: 1 },
    snapshotTtlMs: CONFIG.gateway.secrets.ttlSeconds * 1000,
    now: () => t,
  });
  const providers = buildSecretProviders({
    config: CONFIG,
    env: {},
    resolver,
  });
  const tokens = new ParameterTokenStore(providers.gatewayStore!);
  const verify = (plaintext: string) => verifyToken(plaintext, tokens, ENV);

  /** Everything a booted core has read by the time it takes traffic. */
  const warm = async () => {
    expect((await verify(alice.plaintext)).ok).toBe(true);
    for (const slug of SLUGS)
      expect(await providers.forServer(slug).get("TOKEN")).toBe(
        `${slug}-TOKEN`,
      );
  };
  /** A write by the console's client, announced the way the write-back does. */
  const writeBack = async (path: string, value: string) => {
    await gcp.another().rotate(path, value);
    providers.invalidate({ written: [path] });
  };
  return {
    gcp,
    resolver,
    providers,
    verify,
    warm,
    writeBack,
    advance: (ms: number) => (t += ms),
    refuse: (when: (url: string) => boolean) => (refuse = when),
    hang: (when: (url: string) => boolean) => (hang = when),
    release: () => release(),
    revokeKey: () => (revoked = true),
    /** The Parameter Manager requests `run` made. */
    async cost(run: () => Promise<unknown>): Promise<string[]> {
      requests = [];
      await run();
      return requests;
    },
  };
}

type Gateway = Awaited<ReturnType<typeof gateway>>;

/** A NON-secret parameter, whose old version still renders to its old value. */
const PLAIN = slugPath("gcs", "CLIENT_ID");

/** A registry with one `params: true` builtin, and what its options resolve to. */
async function paramsServer(g: Gateway) {
  const config = parseConfig(`
version: 1
auth:
  staticTokens: { enabled: true }
gateway:
  name: strad
  env: ${ENV}
  secrets: { provider: gcp-parameter-store, envFallback: false }
roles: { admin: { servers: ["*"] } }
servers:
  - slug: gcs
    kind: builtin
    module: "./servers/echo.js"
    params: true
    entitlements: [admin]
`);
  const registry = await Registry.build({
    config,
    secrets: g.providers,
    mode: "core",
    env: {},
    resolver: g.resolver,
  });
  const adapter = registry.get("gcs") as unknown as {
    options: () => Promise<Record<string, unknown>>;
  };
  return { registry, options: () => adapter.options() };
}

const EVERYTHING = () => true;
const about = (path: string) => (url: string) =>
  url.includes(`/parameters/${parameterId(path)}/`);

describe("a write that names its parameter", () => {
  it("costs one version listing and one render, not an enumeration", async () => {
    const g = await gateway();
    await g.warm();
    const id = parameterId(slugPath("granola"));
    const cost = await g.cost(async () => {
      await g.writeBack(slugPath("granola"), "new");
      expect(await g.providers.forServer("granola").get("TOKEN")).toBe("new");
      for (const slug of SLUGS) await g.providers.forServer(slug).get("TOKEN");
      expect((await g.verify(alice.plaintext)).ok).toBe(true);
    });
    expect(cost).toEqual([`/${id}/versions`, `/${id}/versions/v1:render`]);
  });

  it("the incident: four write-backs at boot, then a refused store — tokens still verify", async () => {
    const g = await gateway();
    await g.warm();
    for (const slug of SLUGS.slice(0, 4))
      await g.writeBack(slugPath(slug), `${slug}-new`);
    g.refuse(EVERYTHING);

    expect((await g.verify(alice.plaintext)).ok).toBe(true);
    // A slug nobody wrote keeps working; one that was written fails loudly
    // rather than being answered with the credential the write replaced.
    expect(await g.providers.forServer("anki").get("TOKEN")).toBe("anki-TOKEN");
    await expect(
      g.providers.forServer("granola").get("TOKEN"),
    ).rejects.toMatchObject({ status: 429 });

    // Google relents, and the written slug comes back with the new value.
    g.refuse(() => false);
    g.advance(60_000);
    expect(await g.providers.forServer("granola").get("TOKEN")).toBe(
      "granola-new",
    );
  });

  it("a non-secret parameter and a new one are both seen at once", async () => {
    const g = await gateway();
    await g.warm();
    await g.writeBack(slugPath("exa", "CLIENT_ID"), "id-2");
    expect(await g.providers.forServer("exa").get("CLIENT_ID")).toBe("id-2");

    const path = slugPath("exa", "ADDED");
    await g.gcp.another().create({ path, secret: true, value: "v" });
    g.providers.invalidate({ written: [path] });
    expect(await g.providers.forServer("exa").get("ADDED")).toBe("v");
  });

  it("a write that names nothing still re-reads everything", async () => {
    const g = await gateway();
    await g.warm();
    await g.gcp.another().rotate(slugPath("anki"), "out-of-band");
    const cost = await g.cost(async () => {
      g.providers.invalidate();
      expect(await g.providers.forServer("anki").get("TOKEN")).toBe(
        "out-of-band",
      );
    });
    expect(cost.filter((u) => u.endsWith("/versions"))).toHaveLength(
      SLUGS.length * NAMES.length + 2,
    );
  });
});

describe("a replaced credential is never served from memory", () => {
  it("a revoked token is refused at once, and stays refused when the re-read fails", async () => {
    const g = await gateway();
    await g.warm();
    expect((await g.verify(bob.plaintext)).ok).toBe(true);

    const revoked = serializeTokenRecords([
      alice.record,
      { ...bob.record, revokedAt: "2026-12-25T00:00:00Z" },
    ]);
    g.refuse(EVERYTHING);
    await g.writeBack(TOKENS, revoked);
    // Unreadable is not "still valid": nobody is admitted, and it is said as
    // `unavailable`, which is the 500 that pages (test/token-store.invalidate-retry).
    for (const token of [alice, bob])
      expect(await g.verify(token.plaintext)).toMatchObject({
        ok: false,
        reason: "unavailable",
      });

    g.refuse(() => false);
    g.advance(60_000);
    expect(await g.verify(bob.plaintext)).toMatchObject({ reason: "revoked" });
    expect((await g.verify(alice.plaintext)).ok).toBe(true);
  });

  // The registry's view over a `params: true` server holds values of its own.
  it.each<[string, (g: Gateway) => Promise<void>]>([
    ["a named write", (g) => g.writeBack(PLAIN, "rotated")],
    [
      "a named write, then a chased miss",
      async (g) => {
        await g.writeBack(PLAIN, "rotated");
        g.resolver.forget!({ written: [] });
      },
    ],
    [
      "a named write after the TTL",
      async (g) => {
        g.advance(CONFIG.gateway.secrets.ttlSeconds * 1000);
        await g.writeBack(PLAIN, "rotated");
      },
    ],
    [
      "an unnamed write",
      async (g) => {
        await g.gcp.another().rotate(PLAIN, "rotated");
        g.providers.invalidate();
      },
    ],
  ])("a params: server after %s and a refused store", async (_how, write) => {
    const g = await gateway();
    const { registry, options } = await paramsServer(g);
    expect(await options()).toMatchObject({ CLIENT_ID: "gcs-CLIENT_ID" });
    await write(g);
    g.refuse(EVERYTHING);
    await expect(options()).rejects.toThrow();
    g.refuse(() => false);
    g.advance(60_000);
    expect(await options()).toMatchObject({ CLIENT_ID: "rotated" });
    await registry.close();
  });

  it("a params: server rides out a refused store after somebody else's write", async () => {
    const g = await gateway();
    const { registry, options } = await paramsServer(g);
    await options();
    await g.writeBack(slugPath("exa"), "new");
    g.refuse(EVERYTHING);
    expect(await options()).toMatchObject({ CLIENT_ID: "gcs-CLIENT_ID" });
    await registry.close();
  });

  it("a read that began before the write leaves no old value to fall back on", async () => {
    const g = await gateway();
    const { registry, options } = await paramsServer(g);
    const reading = options().catch(() => {});
    await g.writeBack(PLAIN, "rotated");
    await reading;
    g.refuse(EVERYTHING);
    const after = await options().catch(() => ({ CLIENT_ID: "refused" }));
    expect(["rotated", "refused"]).toContain(after.CLIENT_ID);
    await registry.close();
  });

  it("a revocation landing while a read is in flight is not undone by it", async () => {
    const g = await gateway();
    const reading = g.verify(bob.plaintext);
    await g.writeBack(TOKENS, serializeTokenRecords([alice.record]));
    await reading;
    expect(await g.verify(bob.plaintext)).toMatchObject({ reason: "unknown" });
  });
});

describe("a parameter that stays unreadable", () => {
  const bad = slugPath("gcs", "CLIENT_SECRET");

  it("is re-read alone and on a backoff, never with the whole store", async () => {
    const g = await gateway();
    g.refuse(about(bad));
    await expect(
      g.providers.forServer("gcs").get("TOKEN"),
    ).rejects.toMatchObject({ status: 429 });
    await g.warm().catch(() => {});

    // An hour of a request a second, over a namespace that has nothing to do
    // with it: at most one re-read of one parameter per thirty seconds.
    const cost = await g.cost(async () => {
      for (let s = 0; s < 3600; s++) {
        g.advance(1_000);
        expect((await g.verify(alice.plaintext)).ok).toBe(true);
      }
    });
    // Plus one cheap listing now and then, to tell this from an outage.
    expect(new Set(cost)).toEqual(
      new Set([`/${parameterId(bad)}/versions`, ""]),
    );
    expect(cost.filter((path) => path === "").length).toBeLessThanOrEqual(4);
    expect(cost.length).toBeLessThanOrEqual(3600 / 30 + 5);
    expect(cost.length).toBeGreaterThan(100);

    // It fails its own namespace on every read for as long as it lasts…
    for (let i = 0; i < 3; i++)
      await expect(
        g.providers.forServer("gcs").get("TOKEN"),
      ).rejects.toMatchObject({ status: 429 });
    // …and comes back within one backoff of the store answering.
    g.refuse(() => false);
    g.advance(30_000);
    expect(await g.providers.forServer("gcs").get("TOKEN")).toBe("gcs-TOKEN");
  });

  it("one refusal is asked again on the very next read", async () => {
    const g = await gateway();
    let left = 1;
    g.refuse((url) => about(bad)(url) && left-- > 0);
    expect(await g.resolver.resolve(staticNamespace(ENV, "exa"))).toMatchObject(
      { TOKEN: "exa-TOKEN" },
    );
    expect(await g.resolver.resolve(staticNamespace(ENV, "gcs"))).toMatchObject(
      { CLIENT_SECRET: "gcs-CLIENT_SECRET" },
    );
  });

  it("one that hangs holds up its own namespace and no other", async () => {
    const g = await gateway();
    await g.warm();
    g.hang(about(slugPath("granola")));
    await g.writeBack(slugPath("granola"), "new");
    let answered = false;
    const own = g.providers
      .forServer("granola")
      .get("TOKEN")
      .then((v) => {
        answered = true;
        return v;
      });
    expect((await g.verify(alice.plaintext)).ok).toBe(true);
    // Another write on top does not make the first one everybody's wait.
    await g.writeBack(slugPath("exa"), "exa-new");
    expect((await g.verify(alice.plaintext)).ok).toBe(true);
    expect(await g.providers.forServer("anki").get("TOKEN")).toBe("anki-TOKEN");
    expect(answered).toBe(false);
    g.release();
    expect(await own).toBe("new");
    expect(await g.providers.forServer("exa").get("TOKEN")).toBe("exa-new");
  });
});

describe("a store that stays unreadable is said at ERROR", () => {
  const said = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter(([line]) =>
      String(line).includes('"strad.store_reads_failed"'),
    ).length;

  it("after fifteen minutes, though the token store is served from memory throughout", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const g = await gateway();
      await g.warm();
      await g.writeBack(slugPath("granola"), "new");
      g.refuse(EVERYTHING);
      const minute = async () => {
        await g.providers
          .forServer("granola")
          .get("TOKEN")
          .catch(() => {});
        expect((await g.verify(alice.plaintext)).ok).toBe(true);
        // A confirming read may still be out.
        await new Promise((resolve) => setTimeout(resolve, 5));
        g.advance(60_000);
      };
      for (let m = 0; m < 15; m++) await minute();
      expect(said(error)).toBe(0);
      await minute();
      expect(said(error)).toBe(1);
      for (let m = 0; m < 10; m++) await minute();
      expect(said(error)).toBe(3);

      // One answer ends it, and the clock starts again.
      g.refuse(() => false);
      await minute();
      g.refuse(EVERYTHING);
      await g.writeBack(slugPath("granola"), "newer");
      for (let m = 0; m < 14; m++) await minute();
      expect(said(error)).toBe(3);
    } finally {
      error.mockRestore();
    }
  });

  it("when the resolver's own key is deleted, which Google answers with a 400", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const real = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(real);
      const g = await gateway();
      await g.warm();
      // Past the bearer already held.
      vi.setSystemTime(real + 2 * 3_600_000);
      g.revokeKey();
      await g.writeBack(slugPath("granola"), "new");
      for (let m = 0; m < 20; m++) {
        await g.providers
          .forServer("granola")
          .get("TOKEN")
          .catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 5));
        g.advance(60_000);
      }
      expect(said(error)).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
      error.mockRestore();
    }
  });

  it("and not for one bad parameter, or two failures hours apart, on a store that answers", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const g = await gateway();
      await g.warm();
      g.refuse(about(slugPath("granola")));
      await g.writeBack(slugPath("granola"), "new");
      for (let m = 0; m < 90; m++) {
        await g.providers
          .forServer("granola")
          .get("TOKEN")
          .catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 2));
        g.advance(m === 60 ? 6 * 3_600_000 : 60_000);
      }
      expect(said(error)).toBe(0);
    } finally {
      error.mockRestore();
    }
  });
});
