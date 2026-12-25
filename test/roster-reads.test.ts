import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseYamlDocument } from "../src/config/load.ts";
import {
  EMPTY_OVERLAY,
  MalformedOverlay,
  type ServerOverlay,
} from "../src/config/overlay.ts";
import {
  ROSTER_FLAP_WINDOW_MS,
  ROSTER_GRACE_MS,
  readFailure,
} from "../src/config/roster-reads.ts";
import {
  ConfigPoller,
  RuntimeConfig,
  readOverlayAtBoot,
} from "../src/config/runtime.ts";
import { StradConfig } from "../src/config/schema.ts";
import { ParameterConfigStore } from "../src/config/store.ts";
import {
  createGcpParameterStore,
  ParameterStoreError,
  UnreadablePayloadError,
} from "../src/secrets/parameters/index.ts";
import {
  ServiceAccountAuthError,
  UnusableTokenError,
} from "../src/secrets/parameters/service-account.ts";
import { EXPORTABLE } from "../src/telemetry/events.ts";

const DOC = parseYamlDocument(`
version: 1
gateway:
  name: strad
  env: test
  secrets: { provider: gcp-parameter-store }
  configStore: { enabled: true }
auth:
  staticTokens: { enabled: true }
roles:
  admin: { servers: ["*"] }
servers:
  - slug: alpha
    kind: remote-http
    url: https://alpha.example.com/mcp
    entitlements: [admin]
`);

const MINUTE = 60_000;
/** What `AbortSignal.timeout` rejects with. */
const timeout = () => new DOMException("timed out", "TimeoutError");

type Read = () => Promise<ServerOverlay>;
const ok: Read = () => Promise.resolve(EMPTY_OVERLAY);
const miss: Read = () => Promise.reject(timeout());

function configPolling(pollMs: number): StradConfig {
  const config = StradConfig.parse(DOC);
  config.gateway.configStore.pollSeconds = pollMs / 1000;
  return config;
}

function setup(first: Read, pollMs = MINUTE, unreadAtBoot = false) {
  const store = {
    backend: "x",
    writable: false,
    read: vi.fn(first),
    write: () => Promise.resolve(),
  };
  const runtime = new RuntimeConfig({
    baseDocument: DOC,
    config: configPolling(pollMs),
    overlay: EMPTY_OVERLAY,
    store,
    rebuild: () => Promise.resolve(),
    unreadAtBoot,
  });
  const poller = new ConfigPoller(runtime, pollMs);
  poller.start();
  return { store, runtime, poller };
}

let records: Record<string, unknown>[];
const errors = () =>
  records.filter((r) => r.evt === "strad.config_reload_failed");
const named = (evt: string) => records.filter((r) => r.evt === evt);

beforeEach(() => {
  vi.useFakeTimers();
  records = [];
  const keep = (line: unknown) => {
    records.push(JSON.parse(String(line)) as Record<string, unknown>);
  };
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "error").mockImplementation(keep);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a running core that cannot read the roster", () => {
  it("does not page for one miss, and leaves a trace of it", async () => {
    const { store } = setup(miss);
    await vi.advanceTimersByTimeAsync(MINUTE);
    store.read.mockImplementation(ok);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);

    expect(errors()).toEqual([]);
    expect(named("strad.config_read_missed")).toEqual([
      {
        evt: "strad.config_read_missed",
        cause: "timeout",
        misses: 1,
        since_ms: 0,
      },
    ]);
    expect(named("strad.config_read_recovered")).toEqual([
      { evt: "strad.config_read_recovered", misses: 1, after_ms: MINUTE },
    ]);
  });

  it("pages when the misses last, and keeps saying so until a read succeeds", async () => {
    const { store } = setup(() =>
      Promise.reject(new ParameterStoreError("GET x failed: 503", 503)),
    );
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(errors()).toEqual([]);

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(errors()).toEqual([
      {
        evt: "strad.config_reload_failed",
        reason: "unreadable",
        cause: "http_status",
        status: 503,
        misses: 3,
        since_ms: 2 * MINUTE,
      },
    ]);

    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(errors()).toHaveLength(3);

    store.read.mockImplementation(ok);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(errors()).toHaveLength(3);
    expect(named("strad.config_read_recovered")).toHaveLength(1);
  });

  it("waits out the grace when it polls faster than once a minute", async () => {
    setup(miss, 10_000);
    await vi.advanceTimersByTimeAsync(ROSTER_GRACE_MS);
    expect(errors()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(errors()).toHaveLength(1);
  });

  it("pages in minutes when it polls once a day", async () => {
    const day = 86_400_000;
    const { store } = setup(miss, day);
    await vi.advanceTimersByTimeAsync(day + 2 * MINUTE);
    expect(errors()).toHaveLength(1);

    // And goes back to a read a day once the store answers.
    store.read.mockImplementation(ok);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const reads = store.read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(day - 1);
    expect(store.read).toHaveBeenCalledTimes(reads);
  });

  it("pages at once the third time it goes away in a day", async () => {
    const { store } = setup(ok);
    const blink = async () => {
      store.read.mockImplementationOnce(miss);
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
    };
    await blink();
    await blink();
    expect(errors()).toEqual([]);
    await blink();
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toMatchObject({ cause: "timeout", misses: 1 });

    await vi.advanceTimersByTimeAsync(ROSTER_FLAP_WINDOW_MS);
    await blink();
    expect(errors()).toHaveLength(1);
  });

  it("still sees a flap when it polls twice a day", async () => {
    const { store } = setup(ok, 12 * 60 * MINUTE);
    // Every scheduled read fails and every retry a minute later succeeds.
    let n = 0;
    store.read.mockImplementation(() => (n++ % 2 === 0 ? miss() : ok()));
    await vi.advanceTimersByTimeAsync(2 * 86_400_000);
    expect(errors().length).toBeGreaterThan(0);
    expect(named("strad.config_read_missed")).toHaveLength(2);
  });

  it("does not page on two misses, however long the second took", async () => {
    const { store } = setup(miss);
    await vi.advanceTimersByTimeAsync(MINUTE);
    store.read.mockImplementationOnce(
      () =>
        new Promise((_, reject) =>
          setTimeout(() => reject(timeout()), ROSTER_GRACE_MS),
        ),
    );
    await vi.advanceTimersByTimeAsync(MINUTE + ROSTER_GRACE_MS);
    expect(named("strad.config_read_missed")).toHaveLength(2);
    expect(errors()).toEqual([]);
  });

  it("pages at once for a payload that does not parse", async () => {
    // Through the real store class, so what `read()` throws is what is judged.
    const store = new ParameterConfigStore(
      { reveal: () => Promise.resolve('{"version":1,"secret-ish') },
      null,
      "/strad/test/gateway/config/SERVERS",
    );
    setup(() => store.read());
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toMatchObject({
      reason: "unreadable",
      cause: "unparseable",
    });
    expect(JSON.stringify(records)).not.toContain("secret-ish");
  });

  it("pages at once for a payload that stops parsing mid-hold", async () => {
    const { store } = setup(miss);
    await vi.advanceTimersByTimeAsync(MINUTE);
    store.read.mockImplementation(() =>
      Promise.reject(new MalformedOverlay("x")),
    );
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(errors()).toHaveLength(1);
  });

  it("pages at once for an overlay that reads and does not validate", async () => {
    setup(() =>
      Promise.resolve({
        version: 1,
        revision: 9,
        servers: {
          upserts: [{ slug: "broken", kind: "remote-http", url: "nope" }],
          removals: [],
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(errors()).toEqual([
      { evt: "strad.config_reload_failed", reason: "invalid", revision: 9 },
    ]);
  });

  it("stops polling when told to, even while a poll is out", async () => {
    let answer = (_: ServerOverlay) => {};
    const { store, poller } = setup(() => new Promise((r) => (answer = r)));
    await vi.advanceTimersByTimeAsync(MINUTE);
    poller.stop();
    answer(EMPTY_OVERLAY);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(store.read).toHaveBeenCalledTimes(1);
  });
});

describe("a core that could not read the roster at boot", () => {
  it("pages at once, and on every miss until a read succeeds", async () => {
    const store = {
      backend: "x",
      writable: false,
      read: miss,
      write: () => Promise.resolve(),
    };
    const boot = await readOverlayAtBoot(store, DOC);
    expect(boot).toMatchObject({ config: null, unread: true });
    expect(errors()).toEqual([
      {
        evt: "strad.config_reload_failed",
        reason: "unreadable",
        cause: "timeout",
      },
    ]);

    // A day between polls would be a day on the wrong roster.
    const { store: later } = setup(miss, 86_400_000, boot.unread);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(errors()).toHaveLength(2);
    later.read.mockImplementation(ok);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(errors()).toHaveLength(2);
    expect(named("strad.config_read_recovered")).toHaveLength(1);
  });
});

it("hands the boot read's failure to the running core", () => {
  // `main()` cannot be run here, and losing this line would hold the misses
  // that follow a failed boot read.
  expect(readFileSync("src/index.ts", "utf8")).toContain(
    "unreadAtBoot: boot.unread",
  );
});

describe("readFailure", () => {
  it("names the cause from the error's type, never its text", () => {
    expect(readFailure(timeout())).toEqual({ cause: "timeout" });
    expect(readFailure(new ParameterStoreError("x", 429))).toEqual({
      cause: "http_status",
      status: 429,
    });
    expect(readFailure(new ServiceAccountAuthError("x", 400))).toEqual({
      cause: "http_status",
      status: 400,
    });
    expect(readFailure(new ServiceAccountAuthError("x", 408))).toEqual({
      cause: "timeout",
      status: 408,
    });
    expect(
      readFailure(
        new TypeError("fetch failed", { cause: new Error("ECONNRESET") }),
      ),
    ).toEqual({ cause: "no_answer" });
    // Its 502 is strad's own, not an answer from the store.
    expect(readFailure(new UnreadablePayloadError("x"))).toEqual({
      cause: "unparseable",
    });
    expect(readFailure(new UnusableTokenError("x", 502))).toEqual({
      cause: "other",
    });
    expect(readFailure(new TypeError("x is undefined"))).toEqual({
      cause: "other",
    });
    expect(readFailure("secret")).toEqual({ cause: "other" });
  });

  it("reads a real client's timeout as one", async () => {
    vi.useRealTimers();
    const { generateKeyPairSync } = await import("node:crypto");
    const client = createGcpParameterStore({
      projectId: "p",
      account: {
        client_email: "a@example.com",
        private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
          .privateKey.export({ type: "pkcs8", format: "pem" })
          .toString(),
      },
      timeoutMs: 20,
      fetchImpl: (input, init) =>
        String(input).includes("oauth2")
          ? Promise.resolve(
              new Response(JSON.stringify({ access_token: "t" }), {
                status: 200,
              }),
            )
          : new Promise((_, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(init.signal!.reason as Error),
              );
            }),
    });
    const err = await client.reveal("/strad/test/gateway/config/SERVERS").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(readFailure(err)).toEqual({ cause: "timeout" });
  });

  it("exports every field the records carry", () => {
    expect(EXPORTABLE["strad.config_reload_failed"]).toEqual(
      expect.arrayContaining(["cause", "status", "misses", "since_ms"]),
    );
  });
});
