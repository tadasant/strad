import { describe, expect, it } from "vitest";
import {
  mintToken,
  ParameterTokenStore,
  serializeTokenRecords,
  verifyToken,
} from "../src/auth/tokens.ts";
import { parseConfig } from "../src/config/load.ts";
import { createFakeGcp, type FakeGcp } from "../src/secrets/parameters/fake.ts";
import { createGcpParameterStore } from "../src/secrets/parameters/gcp.ts";
import {
  gatewayNamespace,
  staticNamespace,
} from "../src/secrets/parameters/namespace.ts";
import { parameterId } from "../src/secrets/parameters/wire.ts";
import { buildSecretProviders } from "../src/secrets/provider/index.ts";
import { NamespaceView } from "../src/secrets/provider/view.ts";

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
    fetchImpl: (input, init) => {
      const url = String(input);
      if (url.startsWith(gcp.endpoints.pmApiBase)) {
        requests.push(url.split("?")[0]!.split("/parameters")[1] ?? "");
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
    /** The Parameter Manager requests `run` made. */
    async cost(run: () => Promise<unknown>): Promise<string[]> {
      requests = [];
      await run();
      return requests;
    },
  };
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
    await expect(g.providers.forServer("granola").get("TOKEN")).rejects.toThrow(
      /just written could not be read back.*429/,
    );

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

  it("a view nobody told about the write drops the old value too", async () => {
    // The registry's view over a `params: true` server: only the resolver
    // hears of the write, and the refusal is of the version listing.
    const g = await gateway();
    const ns = staticNamespace(ENV, "gcs");
    const view = new NamespaceView((n) => g.resolver.resolve(n), {
      onWarn: () => {},
      sleep: async () => {},
    });
    expect(await view.get(ns)).toMatchObject({ TOKEN: "gcs-TOKEN" });
    g.refuse(EVERYTHING);
    await g.writeBack(slugPath("gcs"), "rotated");
    await expect(view.get(ns)).rejects.toThrow(/just written/);
    expect(view.peek(ns)).toEqual({});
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
    expect(new Set(cost)).toEqual(new Set([`/${parameterId(bad)}/versions`]));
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
});
