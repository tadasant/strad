import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/load.ts";
import {
  AccessTokenMinter,
  TokenRefreshError,
  UNAVAILABLE_BACKOFF_MS,
  type RefreshGrant,
} from "../src/gateway/adapters/oauth-refresh.ts";
import {
  REFRESH_FLAP_WINDOW_MS,
  REFRESH_OUTAGE_GRACE_MS,
  RefreshOutages,
} from "../src/gateway/refresh-outage.ts";
import { Registry } from "../src/gateway/registry.ts";
import { sharedSecretProviders } from "../src/secrets/provider/index.ts";
import { EXPORTABLE } from "../src/telemetry/events.ts";

/**
 * Which failed token exchanges page (strad#739), driven through the real minter
 * on a fake clock and read off the records it emits.
 */

const MINUTE = 60_000;
const GRANT: RefreshGrant = {
  tokenUrl: "https://auth.example.com/oauth2/token",
  clientId: "c",
  clientAuth: "basic",
  refreshToken: "rt-seed",
};

type Answer = () => Promise<Response>;
const json = (status: number, body: unknown): Answer => {
  return () => Promise.resolve(new Response(JSON.stringify(body), { status }));
};
const ok = json(200, { access_token: "at", expires_in: 60 });
const down = json(503, {});
const refused = json(400, { error: "invalid_grant" });
const silent: Answer = () =>
  Promise.reject(new DOMException("timed out", "TimeoutError"));

function setup(outages = new RefreshOutages()) {
  const fetchImpl = vi.fn(down);
  const make = () =>
    new AccessTokenMinter({
      slug: "granola",
      variable: "RT",
      outages,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
  const m = make();
  /** One caller asking, and what the endpoint says to it. */
  const ask = (answer: Answer, minter = m) => {
    fetchImpl.mockImplementation(answer);
    return minter.accessToken(GRANT).catch(() => undefined);
  };
  return { ask, make, outages, fetchImpl };
}

let records: Record<string, unknown>[];
const named = (evt: string) => records.filter((r) => r.evt === evt);
const errors = () => named("strad.upstream_token_refresh_failed");
const held = () => named("strad.upstream_token_refresh_unavailable");

beforeEach(() => {
  vi.useFakeTimers();
  records = [];
  const keep = (line: unknown) => {
    records.push(JSON.parse(String(line)) as Record<string, unknown>);
  };
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "error").mockImplementation(keep);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a token endpoint that does not answer", () => {
  it("does not page when the next try succeeds, and leaves a trace", async () => {
    const { ask } = setup();
    await ask(silent);
    await vi.advanceTimersByTimeAsync(12_000);
    await ask(ok);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);

    expect(errors()).toEqual([]);
    expect(held()).toEqual([
      {
        evt: "strad.upstream_token_refresh_unavailable",
        slug: "granola",
        cause: "timeout",
      },
    ]);
    expect(named("strad.upstream_token_refreshed")).toHaveLength(1);
  });

  it("pages when it lasts, once, and then on every later failure until it heals", async () => {
    const { ask } = setup();
    await ask(silent);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await ask(down);
    expect(errors()).toEqual([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(errors()).toEqual([
      {
        evt: "strad.upstream_token_refresh_failed",
        slug: "granola",
        reason: "unavailable",
        status: 503,
        since_ms: REFRESH_OUTAGE_GRACE_MS,
      },
    ]);
    await ask(down);
    expect(errors()).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(MINUTE);
    await ask(ok);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await ask(down);
    expect(errors()).toHaveLength(2);
    expect(held()).toHaveLength(2);
  });

  it("pages even if nobody asks again, without spending the token itself", async () => {
    const { ask, fetchImpl } = setup();
    await ask(down);
    await vi.advanceTimersByTimeAsync(REFRESH_OUTAGE_GRACE_MS);
    expect(errors()).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("pages at once the third time in a day", async () => {
    const { ask } = setup();
    const blink = async () => {
      await ask(down);
      await vi.advanceTimersByTimeAsync(10_000);
      await ask(ok);
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
    };
    await blink();
    await blink();
    expect(errors()).toEqual([]);
    await blink();
    expect(errors()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(REFRESH_FLAP_WINDOW_MS);
    await blink();
    expect(errors()).toHaveLength(1);
  });

  it("pages at once for a refusal, during a wait too, and says it once", async () => {
    const { ask } = setup();
    await ask(down);
    await vi.advanceTimersByTimeAsync(10_000);
    await ask(refused);
    expect(errors()).toEqual([
      {
        evt: "strad.upstream_token_refresh_failed",
        slug: "granola",
        reason: "refused",
        status: 400,
      },
    ]);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(errors()).toHaveLength(1);
  });
});

/** A config whose slugs named here mint, and `static` does not. */
function configOf(...minting: string[]) {
  return parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth: { staticTokens: { enabled: true } }
roles: { admin: { servers: ["*"] } }
servers:
  - { slug: static, kind: remote-http, url: "https://x.example/mcp", entitlements: [admin] }
${minting
  .map(
    (slug) => `
  - slug: ${slug}
    kind: remote-http
    url: https://mcp.example.com/mcp
    entitlements: [admin]
    oauthRefresh:
      tokenUrl: https://auth.example.com/oauth2/token
      clientId: c
      refreshToken: \${${slug.toUpperCase()}_RT}`,
  )
  .join("")}
`);
}

describe("a roster change during a wait", () => {
  it("does not lose the outage, or report one the new minter got past", async () => {
    const { ask, make, outages } = setup();
    await ask(down);
    outages.serving(configOf("granola"));
    await vi.advanceTimersByTimeAsync(REFRESH_OUTAGE_GRACE_MS);
    expect(errors()).toHaveLength(1);

    await ask(ok, make());
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await ask(down);
    await ask(ok, make());
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(errors()).toHaveLength(1);
  });

  it("drops the wait for a slug that is gone, or no longer mints", async () => {
    for (const slug of ["granola", "static"]) {
      const outages = new RefreshOutages();
      outages.failed(new TokenRefreshError(slug, "RT", "unavailable"), 0);
      outages.serving(configOf("other"));
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(errors()).toEqual([]);
    }
  });

  it("does not page for the old minter's exchange failing late", async () => {
    const { ask, make, outages } = setup();
    let hangUp = () => {};
    const late = ask(
      () => new Promise((_, reject) => (hangUp = () => reject(new Error()))),
    );
    await ask(ok, make());
    hangUp();
    await late;
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(errors()).toEqual([]);
    // And again for a slug that was disabled while the exchange was out.
    outages.serving(configOf("other"));
    await ask(down, make());
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(errors()).toEqual([]);
    expect(held()).toHaveLength(2);
  });

  it("still reports a refusal from a minter that was replaced", async () => {
    const { ask, outages } = setup();
    outages.serving(configOf("other"));
    await ask(refused);
    expect(errors()).toHaveLength(1);
  });

  it("holds through a real rebuild: two registries, one outage", async () => {
    const outages = new RefreshOutages();
    let answer = down;
    vi.stubGlobal("fetch", (url: unknown) =>
      String(url).includes("oauth2/token")
        ? answer()
        : Promise.reject(new TypeError("no upstream")),
    );
    const build = async () => {
      const registry = await Registry.build({
        config: configOf("granola"),
        secrets: sharedSecretProviders({
          name: "memory",
          get: () => Promise.resolve("rt"),
          invalidate: () => {},
        }),
        mode: "core",
        refreshOutages: outages,
      });
      const listed = registry
        .get("granola")!
        .listTools()
        .catch(() => undefined);
      await vi.advanceTimersByTimeAsync(20_000);
      await listed;
    };
    await build();
    expect(held()).toHaveLength(1);
    answer = ok;
    await build();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    // A registry with its own state would have left the first one's timer armed.
    expect(named("strad.upstream_token_refreshed")).not.toHaveLength(0);
    expect(errors()).toEqual([]);
  });

  it("is given the process's outages, and told what is served", () => {
    // `main()` cannot be run here. Each of these lines is one a rebuild needs.
    const main = readFileSync("src/index.ts", "utf8");
    expect(main).toMatch(/writeBack,\n\s+refreshOutages,/);
    expect(main).toMatch(
      /await gateway\.reload\(next\);\n\s+refreshOutages\.serving\(next\);/,
    );
  });
});

describe("what the record says", () => {
  const body = (err: Error): Answer => {
    return () =>
      Promise.resolve(
        new Response(new ReadableStream({ start: (c) => c.error(err) })),
      );
  };

  it("calls a success whose body was cut off malformed, and does not hurry to resend", async () => {
    // The refresh token may be spent, and the new one lost with the body.
    const { ask, fetchImpl } = setup();
    const cut = body(new DOMException("x", "TimeoutError"));
    await ask(cut);
    expect(errors()[0]).toMatchObject({ reason: "malformed", status: 200 });
    await vi.advanceTimersByTimeAsync(UNAVAILABLE_BACKOFF_MS * 2);
    await ask(cut);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("still calls a whole body that is not JSON malformed, at once", async () => {
    const { ask } = setup();
    await ask(() => Promise.resolve(new Response("<html>")));
    expect(errors()[0]).toMatchObject({ reason: "malformed", status: 200 });
  });

  it("names a failed connection, and never its text", async () => {
    const { ask } = setup();
    await ask(() => Promise.reject(new TypeError("fetch failed to 10.0.0.1")));
    expect(held()[0]).toMatchObject({ cause: "connection" });
    expect(JSON.stringify(records)).not.toContain("10.0.0.1");
  });

  it("exports every field it carries", () => {
    expect(EXPORTABLE["strad.upstream_token_refresh_failed"]).toEqual(
      expect.arrayContaining(["reason", "cause", "status", "since_ms"]),
    );
  });
});
