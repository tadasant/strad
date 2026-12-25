import type { Server as HttpServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { logs, SeverityNumber } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  type ReadableLogRecord,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import express, { type Request, type Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/load.ts";
import { listToolsFor } from "../src/gateway/mcpServer.ts";
import { Registry } from "../src/gateway/registry.ts";
import { compileToolPolicies } from "../src/gateway/toolPolicy.ts";
import { createFakeGcp } from "../src/secrets/parameters/fake.ts";
import {
  createGcpParameterStore,
  STALE_RENDER_WINDOW_MS,
} from "../src/secrets/parameters/gcp.ts";
import {
  serverParameterPath,
  staticNamespace,
} from "../src/secrets/parameters/namespace.ts";
import { parameterId } from "../src/secrets/parameters/wire.ts";
import { buildSecretProviders } from "../src/secrets/provider/index.ts";
import { NamespaceView } from "../src/secrets/provider/view.ts";
import {
  disableEventExport,
  enableEventExport,
  resetEventThrottle,
} from "../src/telemetry/events.ts";

/**
 * tadasant/strad#618: one `400` from Parameter Manager was remembered for the
 * whole snapshot TTL — a day — and disabled a slug until the process restarted,
 * though the parameter had rendered before and rendered again after with no
 * write in between. What made it re-render at all was another slug's hourly
 * token write-back, which then dropped the process's whole reading of the store.
 * A write that names another parameter no longer does (strad#736), so these
 * cases drop the reading themselves (`reread`) to get the re-render they need.
 *
 * The rule under test is the one every failed render gets: retry, then the last
 * good value, then a loud error. The store is the in-memory GCP double with a
 * transport that refuses `:render` per parameter; the clock is moved by hand.
 */

const ENV = "test";
const SLUG = "wedding-site-ro";
const OTHER = "search-rw";
const VAR = "API_TOKEN";
const NS = staticNamespace(ENV, SLUG);
const PATH = serverParameterPath(ENV, SLUG, "static", VAR);
const OTHER_PATH = serverParameterPath(ENV, OTHER, "static", VAR);
const TTL = 86_400_000;
const SECOND = 1_000;
const MINUTE = 60_000;
/** Text a Google error body could quote. It must appear nowhere. */
const LEAK = "s3cret-in-the-error-body";

const CONFIG = (url = "http://127.0.0.1:1/mcp") =>
  parseConfig(`
version: 1
gateway:
  name: strad
  env: ${ENV}
  secrets: { provider: gcp-parameter-store, envFallback: false }
auth:
  staticTokens: { enabled: true }
roles:
  admin: { servers: ["*"] }
servers:
  - slug: ${SLUG}
    kind: remote-http
    url: ${url}
    headers: { authorization: "Bearer \${${VAR}}" }
    entitlements: [admin]
`);

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.restoreAllMocks();
});

type Refusal = { status: number; code?: string; body?: unknown } | undefined;

async function harness(config = CONFIG()) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let t = 1_700_000_000_000;
  const now = () => t;
  const gcp = createFakeGcp();
  for (const [path, value] of [
    [PATH, "good-token"],
    [OTHER_PATH, "other-token"],
  ] as const)
    await gcp.store.create({ path, secret: true, value });

  /** What the next renders of one path answer instead of the value. */
  const refusals = new Map<string, () => Refusal>();
  const renders = new Map<string, number>();
  /** Holds every render's ANSWER, already taken from the store, until it settles. */
  let gate: Promise<void> = Promise.resolve();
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
    retry: { baseDelayMs: 1, maxDelayMs: 1 },
    snapshotTtlMs: TTL,
    now,
    fetchImpl: async (input, init) => {
      const url = String(input);
      for (const path of [PATH, OTHER_PATH]) {
        if (!url.includes(`/${parameterId(path)}/`) || !url.includes(":render"))
          continue;
        renders.set(path, (renders.get(path) ?? 0) + 1);
        const refusal = refusals.get(path)?.();
        if (refusal)
          return new Response(
            JSON.stringify(
              refusal.body ?? {
                error: {
                  code: refusal.status,
                  message: `cannot render ${LEAK}`,
                  status: refusal.code ?? "INVALID_ARGUMENT",
                  details: [{ reason: LEAK }],
                },
              },
            ),
            { status: refusal.status, statusText: "Bad Request" },
          );
      }
      const answer = await gcp.fetchImpl(input, init);
      if (url.includes(":render")) await gate;
      return answer;
    },
  });
  const providers = buildSecretProviders({ config, env: {}, resolver: store });
  return {
    gcp,
    store,
    providers,
    get: () => providers.forServer(SLUG).get(VAR),
    renders: (path = PATH) => renders.get(path) ?? 0,
    advance: (ms: number) => (t += ms),
    /** A last-known-good view on the harness clock, so its backoff elapses. */
    view: () =>
      new NamespaceView((ns) => store.resolve(ns), {
        now,
        sleep: async () => {},
      }),
    /** Refuse the next `n` renders, then answer. */
    refuse: (
      n: number,
      refusal: NonNullable<Refusal> = { status: 400 },
      path = PATH,
    ) => {
      let left = n;
      refusals.set(path, () => (left-- > 0 ? refusal : undefined));
    },
    hold: () => {
      let release!: () => void;
      gate = new Promise((resolve) => (release = resolve));
      return release;
    },
    /**
     * A cold re-read that follows no write, as a chased miss makes: the reading
     * goes, and what each parameter last rendered to stays.
     */
    reread: () => store.forget!({ written: [] }),
    /** The hourly write-back of ANOTHER slug's token, as core announces it. */
    otherWrite: async () => {
      await gcp.another().rotate(OTHER_PATH, "other-rotated");
      providers.invalidate({ written: [OTHER_PATH] });
    },
  };
}

/** Run `drive` with the OTLP log export wired the way the process wires it. */
async function recordsFrom(
  drive: () => Promise<unknown>,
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

describe("a stray 400 recovers", () => {
  it("one refusal is retried inside the read, and nobody sees it", async () => {
    const h = await harness();
    h.refuse(1);
    expect(await h.get()).toBe("good-token");
    expect(h.renders()).toBe(2);
  });

  it("the incident: a healthy slug is re-rendered into a 400", async () => {
    const h = await harness();
    expect(await h.get()).toBe("good-token");

    // Another slug's write-back does not re-render this one at all.
    await h.otherWrite();
    expect(await h.get()).toBe("good-token");
    expect(h.renders()).toBe(1);

    // Longer than the read's own retries, so the refusal does escape them.
    h.refuse(3);
    h.reread();
    expect(await h.get()).toBe("good-token");
    expect(h.renders()).toBe(1 + 3);

    // It is asked again within seconds, not at the TTL, and then held as usual.
    h.advance(15 * SECOND);
    expect(await h.get()).toBe("good-token");
    expect(h.renders()).toBe(5);
    h.advance(12 * 60 * MINUTE);
    expect(await h.get()).toBe("good-token");
    expect(h.renders()).toBe(5);
    // And the other slug's write landed.
    expect(await h.providers.forServer(OTHER).get(VAR)).toBe("other-rotated");
  });

  it("with nothing to fall back on it errors, and recovers in seconds, not a day", async () => {
    const h = await harness();
    h.refuse(3);
    await expect(h.get()).rejects.toThrow(/could not be rendered/);
    // Held: the refusal is not re-billed by every caller.
    await expect(h.get()).rejects.toThrow(/could not be rendered/);
    expect(h.renders()).toBe(3);

    h.advance(15 * SECOND);
    expect(await h.get()).toBe("good-token");
  });

  it("only the refused parameter is rendered again, not its whole namespace", async () => {
    const h = await harness();
    h.refuse(3);
    const ns = `/strad/${ENV}/mcp/`;
    await expect(h.store.resolve(ns)).rejects.toThrow();
    expect(h.renders(OTHER_PATH)).toBe(1);
    h.advance(15 * SECOND);
    await h.store.resolve(ns);
    expect(h.renders()).toBe(4);
    expect(h.renders(OTHER_PATH)).toBe(1);
  });

  it("a render that comes back empty or undecodable is covered, and asked again", async () => {
    const h = await harness();
    await h.get();
    for (const body of [{}, { renderedPayload: "bm90IGFuIGVudmVsb3Bl" }]) {
      h.refuse(1, { status: 200, body });
      h.reread();
      expect(await h.get()).toBe("good-token");
      const before = h.renders();
      h.advance(15 * SECOND);
      expect(await h.get()).toBe("good-token");
      expect(h.renders()).toBe(before + 1);
    }
  });

  it("a 503 is covered by the last good value too", async () => {
    const h = await harness();
    await h.get();
    h.refuse(4, { status: 503 });
    h.reread();
    expect(await h.get()).toBe("good-token");
  });
});

describe("a persistent 400 still errors", () => {
  it("stops serving the last good value after the window, even though the view holds it", async () => {
    const h = await harness();
    await h.get();
    h.refuse(Infinity);
    h.reread();

    for (let s = 0; s < STALE_RENDER_WINDOW_MS / SECOND; s += 5) {
      expect(await h.get()).toBe("good-token");
      h.advance(5 * SECOND);
    }
    await expect(h.get()).rejects.toThrow(/could not be rendered/);
    // And it stays gone: no later failure brings it back.
    for (let m = 0; m < 180; m++) {
      h.advance(MINUTE);
      await expect(h.get()).rejects.toThrow(/could not be rendered/);
    }
    h.reread();
    await expect(h.get()).rejects.toThrow(/could not be rendered/);

    // Until the store answers again, when it heals with no restart.
    h.refuse(0);
    h.advance(5 * MINUTE);
    expect(await h.get()).toBe("good-token");
  });

  it("a 403 nobody announced is masked by what is held for the window, and no longer", async () => {
    const h = await harness();
    const view = h.view();
    await view.get(NS);
    h.advance(TTL);
    h.refuse(Infinity, { status: 403, code: "PERMISSION_DENIED" });
    let covered = 0;
    while (covered < 60 && (await view.get(NS).catch(() => null)) !== null) {
      covered += 1;
      h.advance(MINUTE);
    }
    expect(covered * MINUTE).toBe(STALE_RENDER_WINDOW_MS);
    await expect(view.get(NS)).rejects.toThrow(/403/);
  });

  it("a store that answers 503 for hours is ridden out, as an outage is", async () => {
    const h = await harness();
    const view = h.view();
    await view.get(NS);
    h.advance(TTL);
    h.refuse(Infinity, { status: 503 });
    for (let m = 0; m < 40; m++) {
      expect(await view.get(NS)).toEqual({ [VAR]: "good-token" });
      h.advance(MINUTE);
    }
    // It kept asking, rather than passing because nothing looked.
    expect(h.renders()).toBeGreaterThan(40);
  });

  it("a failure long after the last one starts a new window", async () => {
    const h = await harness();
    await h.get();
    h.refuse(3);
    h.reread();
    expect(await h.get()).toBe("good-token");
    // Nobody asks for hours; the next render is refused too.
    h.advance(6 * 60 * MINUTE);
    h.refuse(3);
    expect(await h.get()).toBe("good-token");
  });

  it("is loud for a reader slower than the window too", async () => {
    for (const status of [400, 403]) {
      const h = await harness();
      const view = h.view();
      await view.get(NS);
      h.advance(TTL);
      h.refuse(Infinity, { status });
      expect(await view.get(NS)).toEqual({ [VAR]: "good-token" });
      h.advance(20 * MINUTE);
      expect(await view.get(NS)).toEqual({ [VAR]: "good-token" });
      h.advance(20 * MINUTE);
      await expect(view.get(NS)).rejects.toThrow(/could not be rendered/);
    }
  });

  it("costs a bounded number of billed renders, however often it is asked for", async () => {
    const h = await harness();
    h.refuse(Infinity);
    for (let m = 0; m < 24 * 60; m++) {
      await expect(h.get()).rejects.toThrow();
      h.advance(MINUTE);
    }
    // Three tries per probe; probes double from 15s to five minutes apart.
    // Un-held, a day of one read a minute would be 4,320.
    expect(h.renders()).toBeLessThan(900);
  });

  it("logs mcp.list_tools_failed at ERROR once the window is spent, and not before", async () => {
    const app = express();
    app.use(express.json());
    app.post("/mcp", async (req: Request, res: Response) => {
      if (req.headers.authorization !== "Bearer good-token")
        return void res.status(401).end();
      const mcp = new McpServer({ name: "up", version: "1" });
      mcp.registerTool("ping", {}, () => ({ content: [] }));
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
    const server = await new Promise<HttpServer>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    cleanup.push(
      () =>
        new Promise<void>((r) => {
          server.closeAllConnections();
          server.close(() => r());
        }),
    );
    const { port } = server.address() as { port: number };
    const config = CONFIG(`http://127.0.0.1:${port}/mcp`);
    const h = await harness(config);
    const registry = await Registry.build({
      config,
      secrets: h.providers,
      mode: "core",
      env: {},
      resolver: h.store,
    });
    cleanup.push(() => registry.close());
    const list = () =>
      listToolsFor([SLUG], registry, compileToolPolicies(config), () => {});
    const errors = (records: ReadableLogRecord[]) =>
      records
        .filter((r) => r.severityNumber === SeverityNumber.ERROR)
        .map((r) => [r.body, r.attributes["slug"]]);

    const covered = await recordsFrom(async () => {
      expect(await list()).toHaveLength(1);
      h.refuse(Infinity);
      h.reread();
      expect(await list()).toHaveLength(1);
    });
    expect(errors(covered)).toEqual([]);

    h.advance(STALE_RENDER_WINDOW_MS);
    const spent = await recordsFrom(async () => {
      expect(await list()).toEqual([]);
    });
    expect(errors(spent)).toContainEqual(["mcp.list_tools_failed", SLUG]);
  });
});

describe("a replaced credential does not come back", () => {
  // Rotating a SECRET leaves the parameter's version where it was: its envelope
  // points at `versions/latest`. So only the announcement can end the old value.
  for (const [how, write] of [
    ["named", { written: [PATH] }],
    ["unnamed", undefined],
  ] as const)
    it(`an announced rotation (${how}) that then will not render is an error, not the old value`, async () => {
      const h = await harness();
      expect(await h.get()).toBe("good-token");
      const version = (await h.store.list(NS))[0]!.latestVersion;
      await h.gcp.another().rotate(PATH, "rotated-token");
      h.providers.invalidate(write);
      h.refuse(Infinity);
      await expect(h.get()).rejects.toThrow(/could not be rendered/);
      expect((await h.store.list(NS))[0]!.latestVersion).toBe(version);

      h.refuse(0);
      h.advance(15 * MINUTE);
      expect(await h.get()).toBe("rotated-token");
    });

  it("a render in flight when the rotation is announced is not remembered", async () => {
    const h = await harness();
    const release = h.hold();
    const reading = h.store.resolve(NS);
    await vi.waitFor(() => expect(h.renders()).toBe(1));
    // The answer is already on its way back when the write lands.
    await h.gcp.another().rotate(PATH, "rotated-token");
    h.store.forget!({ written: [PATH] });
    release();
    expect(await reading).toEqual({ [VAR]: "good-token" });
    h.refuse(Infinity);
    await expect(h.store.resolve(NS)).rejects.toThrow(/could not be rendered/);
  });

  it("a destroyed parameter is absent, whatever was last rendered", async () => {
    const h = await harness();
    await h.get();
    await h.gcp.another().destroy(PATH);
    // Nobody announced it: the enumeration alone ends it.
    h.reread();
    expect(await h.get()).toBeNull();
  });

  it("a new parameter version is never answered with the old version's value", async () => {
    const h = await harness();
    await h.get();
    await h.gcp.another().setNote(PATH, "moved to v2");
    h.refuse(Infinity);
    h.reread();
    await expect(h.get()).rejects.toThrow(/could not be rendered/);
  });

  it("nor when nothing was announced and the view still holds the old one", async () => {
    const h = await harness();
    await h.get();
    await h.gcp.another().setNote(PATH, "moved to v2");
    h.refuse(Infinity);
    h.advance(TTL);
    await expect(h.get()).rejects.toThrow(/could not be rendered/);
  });

  it("an announced rotation reaches a view nobody invalidated", async () => {
    // The registry's view over a `params: true` server, which only the resolver
    // hears about writes for.
    const h = await harness();
    const view = h.view();
    expect(await view.get(NS)).toEqual({ [VAR]: "good-token" });
    await h.gcp.another().rotate(PATH, "rotated-token");
    h.providers.invalidate({ written: [PATH] });
    h.refuse(Infinity);
    await expect(view.get(NS)).rejects.toThrow(/could not be rendered/);
    expect(view.peek(NS)).toEqual({});
  });

  it("a 403 is not covered: access withdrawn is withdrawn", async () => {
    const h = await harness();
    await h.get();
    h.refuse(Infinity, { status: 403, code: "PERMISSION_DENIED" });
    h.reread();
    // At the resolver. A provider that still holds the namespace masks an
    // unannounced 403 for the window, which is the case above.
    await expect(h.store.resolve(NS)).rejects.toThrow(/403/);
  });
});

describe("what a refusal records", () => {
  it("Google's code, from the closed set, and nothing else from the body", async () => {
    const h = await harness();
    h.refuse(3);
    let message = "";
    const records = await recordsFrom(async () => {
      message = await h.get().then(
        () => "",
        (err: Error) => err.message,
      );
    });
    expect(message).toContain("400 Bad Request [INVALID_ARGUMENT]");
    // A list of candidates, not a diagnosis.
    expect(message).toContain("Known causes:");
    expect(message).toContain("may be momentary");
    expect(message).not.toContain(LEAK);

    const refused = records.filter(
      (r) => r.body === "strad.param_render_refused",
    );
    expect(refused).toHaveLength(1);
    expect(refused[0]!.severityNumber).toBe(SeverityNumber.INFO);
    expect(refused[0]!.attributes).toMatchObject({
      variable: VAR,
      status: 400,
      store_status: "INVALID_ARGUMENT",
      serving: "nothing",
    });
    const retries = records.filter((r) => r.body === "strad.store_read_retry");
    expect(retries.length).toBeGreaterThan(0);
    expect(retries[0]!.attributes).toMatchObject({
      status: 400,
      store_status: "INVALID_ARGUMENT",
    });
    expect(
      JSON.stringify(records.map((r) => [r.body, r.attributes])),
    ).not.toContain(LEAK);
  });

  it("drops a status that is not one of Google's codes", async () => {
    const h = await harness();
    h.refuse(3, { status: 400, code: LEAK });
    const err = await h.get().then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err!.message).toContain("400 Bad Request (gave up");
    expect(err!.message).not.toContain(LEAK);
  });
});

describe("a write elsewhere keeps this slug's last good value (#654)", () => {
  // A console token mint, a custody deposit, a console create/rotate/delete:
  // each writes ONE parameter and names it. What it must not do is cost an
  // unrelated slug the value its next render falls back on — that is what took
  // `imessage-tadas-mbp` to `SecretNotFoundError` four seconds after a mint.
  const TOKENS_PATH = `/strad/${ENV}/gateway/static/STRAD_TOKENS`;

  it("a write naming its path, then a failing cold re-render: the slug is served its last good value", async () => {
    const h = await harness();
    expect(await h.get()).toBe("good-token");
    h.refuse(Infinity, { status: 503, code: "UNAVAILABLE" });
    h.providers.invalidate({ written: [TOKENS_PATH] });
    expect(await h.get()).toBe("good-token");
  });

  it("the parameter the write names is NOT served from memory: a revocation lands", async () => {
    // The token roster's side of the same call: a mint or revoke names it, so
    // a failing re-render of it serves nothing rather than the old roster.
    const h = await harness();
    expect(await h.get()).toBe("good-token");
    h.refuse(Infinity, { status: 503, code: "UNAVAILABLE" });
    h.providers.invalidate({ written: [PATH] });
    await expect(h.get()).rejects.toThrow(/could not be rendered/);
  });

  it("the unnamed invalidate the write paths used to make is what dropped it", async () => {
    const h = await harness();
    expect(await h.get()).toBe("good-token");
    h.refuse(Infinity, { status: 503, code: "UNAVAILABLE" });
    h.providers.invalidate();
    await expect(h.get()).rejects.toThrow(/could not be rendered/);
  });
});
