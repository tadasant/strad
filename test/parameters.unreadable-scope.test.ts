import { logs, SeverityNumber } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  type ReadableLogRecord,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { describe, expect, it } from "vitest";
import { createFakeGcp, type FakeGcp } from "../src/secrets/parameters/fake.ts";
import { createGcpParameterStore } from "../src/secrets/parameters/gcp.ts";
import {
  idMayBeUnder,
  parameterId,
  parameterIdPrefix,
} from "../src/secrets/parameters/wire.ts";
import {
  disableEventExport,
  enableEventExport,
  resetEventThrottle,
} from "../src/telemetry/events.ts";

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

/**
 * strad#662: one parameter the enumeration could not read failed EVERY
 * namespace's strict read at once.
 *
 * Production, 2026-12-14 21:19Z: while custody deposited eight new parameters
 * under four new Gmail and Calendar slugs, core logged
 * `strad.token_store_unavailable` (an `/mcp` 500) and
 * `strad.instance_read_failed` for `ssh-ci-runner` and `ssh-tadasant-obs-prod`
 * — three namespaces none of the writes touched. `listFrom` threw the first
 * unreadable parameter's error whatever namespace it was asked for, and every
 * deposit drops the resolver's snapshot, so each one re-enumerated the whole
 * store: one throttled read, one socket reset, one parameter caught by a store
 * that was not yet consistent about it, anywhere in the project, was every
 * reader's outage.
 *
 * A consistent store has no such window mid-`create()` — the second case below
 * walks every step of one and finds none — so what made the read fail was the
 * real store's answer, which only stderr saw. These cases fail a read the two
 * ways that leave no `strad.store_read_retry` behind (a 429 that ran out its
 * budget, and a failure that was not an HTTP answer at all) and pin what each
 * may cost.
 */

const ENV = "/strad/prod";
const SSH = `${ENV}/mcp/ssh-ci-runner/static/`;
const GATEWAY = `${ENV}/gateway/static/`;
const OTHER = `${ENV}/mcp/gmail-other-ro/static/`;

type Failure = "throttled" | "reset";

function fail(kind: Failure): Promise<Response> {
  return kind === "throttled"
    ? Promise.resolve(
        new Response("{}", { status: 429, statusText: "Too Many Requests" }),
      )
    : Promise.reject(new TypeError("fetch failed"));
}

/**
 * A client built the way the runtime resolver is — snapshot on, one attempt
 * per call so a refusal is final at once — whose reads of the parameters
 * `failing` names are answered with `kind`.
 */
function resolverOver(
  gcp: FakeGcp,
  failing: () => ReadonlySet<string>,
  kind: Failure = "throttled",
) {
  return createGcpParameterStore({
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
      const url = String(input).split("?")[0]!;
      const m = /\/parameters\/([^/:]+)\/versions/.exec(url);
      if (m && (init?.method ?? "GET") === "GET" && failing().has(m[1]!))
        return fail(kind);
      return gcp.fetchImpl(input, init);
    },
    retry: { attempts: 1 },
    snapshotTtlMs: 60_000,
  });
}

async function seed(gcp: FakeGcp): Promise<void> {
  await gcp.store.create({ path: `${SSH}SSH_KEY`, secret: true, value: "k" });
  await gcp.store.create({
    path: `${GATEWAY}STRAD_TOKENS`,
    secret: true,
    value: "[]",
  });
  await gcp.store.create({
    path: `${OTHER}GOOGLE_CLIENT_ID`,
    secret: true,
    value: "client-id",
  });
}

describe("an unreadable parameter fails its own namespace, and only that", () => {
  const other = parameterId(`${OTHER}GOOGLE_CLIENT_ID`);

  it.each<Failure>(["throttled", "reset"])(
    "%s: unrelated namespaces resolve; the parameter's own still throws",
    async (kind) => {
      const gcp = createFakeGcp();
      await seed(gcp);
      const resolver = resolverOver(gcp, () => new Set([other]), kind);

      // The three reads the incident failed: the token store's namespace and
      // two instances'. None of them can hold the unreadable parameter.
      expect(await resolver.resolve(GATEWAY)).toEqual({ STRAD_TOKENS: "[]" });
      expect(await resolver.resolve(SSH)).toEqual({ SSH_KEY: "k" });
      expect(await resolver.list(`${ENV}/mcp/ssh-tadasant-obs-prod/`)).toEqual(
        [],
      );

      // Its own namespace, and every namespace above it, still fail loudly
      // with the parameter's own error — a child must not start without it.
      const loud =
        kind === "throttled"
          ? { status: 429 }
          : { name: "TypeError", message: "fetch failed" };
      await expect(resolver.resolve(OTHER)).rejects.toMatchObject(loud);
      await expect(resolver.list(`${ENV}/mcp/`)).rejects.toMatchObject(loud);
      await expect(resolver.list("/")).rejects.toMatchObject(loud);

      // And the console names it on its namespace's page.
      expect(
        (await resolver.listDetailed!(OTHER)).unreadable.map((u) => u.id),
      ).toEqual([other]);
      expect((await resolver.listDetailed!(SSH)).unreadable).toEqual([]);
    },
  );

  it.each<[Failure, Record<string, unknown>]>([
    ["throttled", { status: 429 }],
    ["reset", {}],
  ])(
    "%s: the cause is exported at Info, by id and status, never by message",
    async (kind, status) => {
      const gcp = createFakeGcp();
      await seed(gcp);
      const resolver = resolverOver(gcp, () => new Set([other]), kind);
      const records = await recordsFrom(() => resolver.resolve(SSH));
      const hits = records.filter(
        (r) => r.body === "strad.store_parameters_unreadable",
      );
      expect(hits).toHaveLength(1);
      expect(hits[0]!.severityNumber).toBe(SeverityNumber.INFO);
      expect(hits[0]!.attributes).toEqual({
        "strad.evt": "strad.store_parameters_unreadable",
        count: 1,
        id: other,
        ...status,
      });
      // Nothing that read faulted: the namespace asked for was not its.
      expect(
        records.filter((r) => r.severityNumber === SeverityNumber.ERROR),
      ).toEqual([]);
    },
  );

  it("a sibling slug: `foobar` is ruled out, `foo-rw` cannot be", async () => {
    const gcp = createFakeGcp();
    for (const slug of ["foo", "foobar", "foo-rw"])
      await gcp.store.create({
        path: `${ENV}/mcp/${slug}/static/V`,
        secret: false,
        value: slug,
      });
    const id = (slug: string) => parameterId(`${ENV}/mcp/${slug}/static/V`);

    // `foobar`'s id runs on past `foo` without a boundary, so it is not foo's.
    const a = resolverOver(gcp, () => new Set([id("foobar")]));
    expect(await a.resolve(`${ENV}/mcp/foo/`)).toEqual({ V: "foo" });
    // Without the trailing `/` the namespace says nothing about where it ends.
    await expect(a.list(`${ENV}/mcp/foo`)).rejects.toMatchObject({
      status: 429,
    });

    // The fold writes `/` and `-` alike, so `foo-rw/static/V` and a
    // `foo/rw/static/V` under `foo/` are one id: it must fail both slugs.
    expect(id("foo-rw")).toBe(parameterId(`${ENV}/mcp/foo/rw/static/V`));
    const b = resolverOver(gcp, () => new Set([id("foo-rw")]));
    await expect(b.resolve(`${ENV}/mcp/foo/`)).rejects.toMatchObject({
      status: 429,
    });
    await expect(b.resolve(`${ENV}/mcp/foo-rw/`)).rejects.toMatchObject({
      status: 429,
    });
  });

  it("a create walked step by step never makes another namespace unreadable", async () => {
    const gcp = createFakeGcp();
    await seed(gcp);
    const newcomer = `${ENV}/mcp/gmail-other-rw/static/GOOGLE_CLIENT_SECRET`;
    const newId = parameterId(newcomer);
    // The new parameter is unreadable to the reader for the whole create — the
    // most a store that is not yet consistent about it could do.
    const reader = resolverOver(gcp, () => new Set([newId]));
    const writer = createGcpParameterStore({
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
        const res = await gcp.fetchImpl(input, init);
        // After every request the write makes, a reader that has just been
        // told to forget (what a deposit's `invalidate()` does) re-enumerates.
        reader.forget!({ written: [newcomer] });
        steps.push(
          await reader.resolve(SSH).then(
            (v) => JSON.stringify(v),
            (err: unknown) => `threw ${String(err)}`,
          ),
        );
        return res;
      },
    });
    const steps: string[] = [];
    await writer.create({ path: newcomer, secret: true, value: "s" });

    expect(steps.length).toBeGreaterThan(5);
    expect(new Set(steps)).toEqual(new Set([JSON.stringify({ SSH_KEY: "k" })]));
  });

  it("a parameter read before, under an id that is not its path's fold, still fails its path's namespace", async () => {
    const gcp = createFakeGcp();
    await seed(gcp);
    const path = `${SSH}HOST_KEY`;
    await gcp.store.create({ path, secret: false, value: "pin" });
    // Hand-made: the envelope says `path`, the id says nothing about it.
    const odd = "hand-made-parameter";
    gcp.parameters.set(odd, gcp.parameters.get(parameterId(path))!);
    gcp.parameters.delete(parameterId(path));

    let broken = false;
    const resolver = resolverOver(gcp, () =>
      broken ? new Set([odd]) : new Set(),
    );
    expect(await resolver.list(SSH)).toHaveLength(2);

    broken = true;
    resolver.forget!();
    await expect(resolver.resolve(SSH)).rejects.toMatchObject({ status: 429 });
    expect(await resolver.resolve(GATEWAY)).toEqual({ STRAD_TOKENS: "[]" });
  });
});

describe("parameterIdPrefix", () => {
  const namespaces = [
    "/strad/prod/mcp/ssh-ci-runner/",
    "/strad/prod/mcp/ssh-ci-runner",
    "/strad/prod/mcp/",
    "/Strad/Prod/MCP/Some_Slug/static/",
    "/9lives/static/",
    "/strad/prod/mcp/a-really-long-slug-name-that-pushes-the-fold-past/static/",
    "/strad/prod/mcp/a-really-long-slug-name-that-pushes-the-fold-past-the-cut/",
  ];
  const leaves = [
    "X",
    "GOOGLE_OAUTH_CLIENT_SECRET",
    "sub/dir/A_VERY_LONG_VARIABLE_NAME_THAT_FORCES_THE_HASHED_FORM_OF_THE_ID",
    "-dash",
  ];

  it.each(namespaces)("every id under %s starts with it", (namespace) => {
    const prefix = parameterIdPrefix(namespace);
    for (const leaf of leaves)
      expect(parameterId(`${namespace}${leaf}`)).toMatch(
        new RegExp(`^${prefix}`),
      );
  });

  it.each(namespaces)("idMayBeUnder admits every id under %s", (namespace) => {
    for (const leaf of [...leaves, "_", "__", "x_"])
      expect(idMayBeUnder(namespace, parameterId(`${namespace}${leaf}`))).toBe(
        true,
      );
  });

  it("never rules out a path under the namespace, over random paths", () => {
    // Deterministic, so a failure reproduces: lengths on both sides of the
    // 54-character cut, and every character class the fold treats apart.
    let seed = 662;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const alphabet = "ab9Z/-_.Σ ";
    const str = (max: number) =>
      Array.from(
        { length: rand(max) },
        () => alphabet[rand(alphabet.length)],
      ).join("");
    for (let i = 0; i < 20_000; i++) {
      const namespace = str(80);
      const path = namespace + str(40);
      expect(idMayBeUnder(namespace, parameterId(path)), path).toBe(true);
    }
  });

  it("is empty for a namespace that folds to nothing", () => {
    expect(parameterIdPrefix("/")).toBe("");
    expect(parameterIdPrefix("")).toBe("");
  });

  it("rules out a sibling namespace", () => {
    expect(parameterId(`${OTHER}X`).startsWith(parameterIdPrefix(SSH))).toBe(
      false,
    );
    expect(parameterId(`${SSH}X`).startsWith(parameterIdPrefix(GATEWAY))).toBe(
      false,
    );
  });
});
