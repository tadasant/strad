import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeGcp } from "../src/secrets/parameters/fake.ts";
import {
  createGcpParameterStore,
  DEPLOY_READ_RETRY_BUDGET,
  RESOLVER_ENV,
  resolverFromEnv,
  staticNamespace,
} from "../src/secrets/parameters/index.ts";
import { DEFAULT_RETRY_BUDGET, type RetryBudget } from "../src/http/retry.ts";

/**
 * A deploy-time read outlasts a spent per-minute quota, and still fails on one
 * that never comes back.
 *
 * Parameter Manager's read quota is per project, per minute. A production
 * deploy failed in `render-spec` because the minute's quota was spent — by the
 * render's own fan-out plus other sessions reading the same project — and the
 * default budget's 2.8 seconds of backoff were four refusals in a row
 * (tadasant/tadasant-internal run 47717418181). The `429`s here are modelled
 * the way that one arrived: no `Retry-After`, and nothing answered until the
 * minute rolls over.
 *
 * The clock is faked, so two minutes of backoff run in milliseconds.
 * `AbortSignal.timeout` is not on the faked clock, so no attempt's own deadline
 * fires — every answer here is instant.
 */

const ENV = "production";
const NS = staticNamespace(ENV, "liveoak");
const PARAMS = 15;
/** Midnight exactly: the burst starts a whole minute from the next window. */
const START = Date.UTC(2026, 11, 6, 0, 0, 0);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function seeded() {
  const gcp = createFakeGcp();
  for (let i = 0; i < PARAMS; i++) {
    await gcp.store.create({
      path: `${NS}VALUE_${i}`,
      secret: false,
      value: `v${i}`,
    });
  }
  return gcp;
}

/**
 * A store on the fake, behind a quota of `perMinute` API requests per
 * wall-clock minute. A request over it is refused with a bare `429`. The token
 * exchange is outside the quota, as it is at Google.
 */
function quotaed(
  gcp: Awaited<ReturnType<typeof seeded>>,
  retry: RetryBudget,
  perMinute: (minute: number) => number,
) {
  const served = new Map<number, number>();
  const log = { asked: 0, refused: 0 };
  const store = createGcpParameterStore({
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
      if (String(input).endsWith("/token")) return gcp.fetchImpl(input, init);
      log.asked++;
      const minute = Math.floor((Date.now() - START) / 60_000);
      const used = served.get(minute) ?? 0;
      if (used >= perMinute(minute)) {
        log.refused++;
        return new Response(JSON.stringify({ error: { code: 429 } }), {
          status: 429,
          statusText: "Too Many Requests",
        });
      }
      served.set(minute, used + 1);
      return gcp.fetchImpl(input, init);
    },
    retry,
  });
  return { store, log };
}

/** Run `work` to completion on the fake clock, capped at ten virtual minutes. */
async function settle<T>(
  work: () => Promise<T>,
): Promise<{ value?: T; error?: unknown; elapsedMs: number }> {
  let done = false;
  const out: { value?: T; error?: unknown } = {};
  void work().then(
    (value) => {
      out.value = value;
      done = true;
    },
    (error: unknown) => {
      out.error = error;
      done = true;
    },
  );
  for (let ms = 0; !done && ms < 600_000; ms += 250) {
    await vi.advanceTimersByTimeAsync(250);
  }
  if (!done) throw new Error("did not settle in ten virtual minutes");
  return { ...out, elapsedMs: Date.now() - START };
}

describe("a deploy-time read under a per-minute quota", () => {
  // The whole read is 31 requests (a listing, then a version listing and a
  // version GET per parameter). Twenty fit in the first minute; the rest are
  // refused until it rolls over.
  const burst = (minute: number) => (minute === 0 ? 20 : 1_000);

  it("outlasts a spent minute and reads every value", async () => {
    const gcp = await seeded();
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], now: START });
    const { store, log } = quotaed(gcp, DEPLOY_READ_RETRY_BUDGET, burst);

    const { value, error, elapsedMs } = await settle(() => store.resolve(NS));

    expect(error).toBeUndefined();
    expect(value).toEqual(
      Object.fromEntries(
        Array.from({ length: PARAMS }, (_, i) => [`VALUE_${i}`, `v${i}`]),
      ),
    );
    // It really was refused, more than once, and it waited for the next
    // minute rather than getting lucky inside the first.
    expect(log.refused).toBeGreaterThan(1);
    expect(elapsedMs).toBeGreaterThanOrEqual(60_000);
    // And it finished inside one call's backoff ceiling, not by looping on.
    expect(elapsedMs).toBeLessThanOrEqual(
      DEPLOY_READ_RETRY_BUDGET.totalDelayMs,
    );
  });

  it("is the read the default budget gives up on", async () => {
    // The same burst under the budget the deploy readers used before. This is
    // the failure that took the deploy down, and the reason the deploy readers
    // carry a budget of their own.
    const gcp = await seeded();
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], now: START });
    const { store } = quotaed(gcp, DEFAULT_RETRY_BUDGET, burst);

    const { error } = await settle(() => store.resolve(NS));

    expect(String(error)).toMatch(/429 Too Many Requests/);
  });

  it("still fails a quota that never comes back, within its bound", async () => {
    const gcp = await seeded();
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], now: START });
    const { store, log } = quotaed(gcp, DEPLOY_READ_RETRY_BUDGET, () => 0);

    const { error, elapsedMs } = await settle(() => store.resolve(NS));

    // A real failure, with its status intact for any caller that switches on
    // it, and a message a deploy log can act on: how hard it tried.
    expect(error).toMatchObject({ status: 429 });
    expect(String(error)).toMatch(
      /429 Too Many Requests \(gave up after 8 attempts and \d+\.\ds of backoff\)/,
    );
    // The first request is the enumeration, and nothing fans out behind a
    // refused one: exactly the attempt budget, then the throw.
    expect(log.asked).toBe(DEPLOY_READ_RETRY_BUDGET.attempts);
    expect(elapsedMs).toBeLessThanOrEqual(
      DEPLOY_READ_RETRY_BUDGET.totalDelayMs,
    );
  });

  it("waits out a Retry-After the default budget would refuse to", async () => {
    const gcp = await seeded();
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], now: START });
    let first = true;
    const store = createGcpParameterStore({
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
        if (!String(input).endsWith("/token") && first) {
          first = false;
          return new Response("", {
            status: 429,
            statusText: "Too Many Requests",
            headers: { "retry-after": "60" },
          });
        }
        return gcp.fetchImpl(input, init);
      },
      retry: DEPLOY_READ_RETRY_BUDGET,
    });

    const { value, error, elapsedMs } = await settle(() => store.resolve(NS));

    expect(error).toBeUndefined();
    expect(Object.keys(value ?? {})).toHaveLength(PARAMS);
    // Honoured verbatim: not a jittered exponential that happened to be short.
    expect(elapsedMs).toBeGreaterThanOrEqual(60_000);
  });
});

/**
 * The budget only helps if it reaches the deploy readers' client. A test that
 * builds the store directly would stay green with the wiring deleted.
 */
describe("the deploy readers carry the deploy budget", () => {
  it("resolverFromEnv hands its retry option to the store", async () => {
    const gcp = await seeded();
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], now: START });
    let asked = 0;
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith("/token"))
        return gcp.fetchImpl(input as string, init);
      asked++;
      return new Response("", { status: 429, statusText: "Too Many Requests" });
    });
    const store = resolverFromEnv(
      {
        [RESOLVER_ENV.projectId]: gcp.endpoints.projectId,
        [RESOLVER_ENV.location]: gcp.endpoints.location,
        [RESOLVER_ENV.keyJson]: gcp.endpoints.keyJson,
        [RESOLVER_ENV.pmApiBase]: gcp.endpoints.pmApiBase,
        [RESOLVER_ENV.smApiBase]: gcp.endpoints.smApiBase,
        [RESOLVER_ENV.tokenUrl]: gcp.endpoints.tokenUrl,
      },
      { retry: DEPLOY_READ_RETRY_BUDGET },
    );

    const { error } = await settle(() => store!.resolve(NS));

    expect(error).toMatchObject({ status: 429 });
    expect(asked).toBe(DEPLOY_READ_RETRY_BUDGET.attempts);
  });

  it.each(["scripts/render-spec.ts", "scripts/check-store.ts"])(
    "%s builds its store with DEPLOY_READ_RETRY_BUDGET",
    (script) => {
      const src = readFileSync(
        new URL(`../${script}`, import.meta.url),
        "utf8",
      );
      expect(src).toMatch(
        /resolverFromEnv\(process\.env, \{[^}]*retry: DEPLOY_READ_RETRY_BUDGET,?[^}]*\}\)/,
      );
    },
  );
});
