/**
 * `count_logs` without a backend: the filter check, the arguments, the one
 * request it makes, and what it does with an answer. The half that asks a real
 * Grafana is count-logs.integration.test.ts.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  checkFilter,
  COUNT_LOGS_ERRORS,
  type CountLogsError,
  countLogs,
  parseArguments,
  reduceAnswer,
} from "../src/count-logs.js";
import { createMCPServer } from "../src/index.js";

const MARKER = "zqxmarker7f3a9";
const ARGS = {
  filter: "error",
  start: "2026-01-31T09:00:00Z",
  end: "2026-01-31T09:30:00Z",
  step: "10m",
};
const T0 = Date.parse(ARGS.start);
const QUERY = parseArguments(ARGS);

const reasonOf = (run: () => unknown): string | null => {
  try {
    run();
    return null;
  } catch (error) {
    return (error as Error).message;
  }
};

describe("the filter check", () => {
  it.each([
    "*", "error", '{app="web"} level:error', '_msg:~"a|b"', "_msg:~'a|b'", "_msg:~`a|\\d#`",
    '"\\"|"', "'\\'|'", '"\\x7c|\\u00e9\\101\\\\"', '"#|" or `|`', "a\nor b", '"options"', '"options(x)"', "optionset",
    "myoptions(x)", "$__other", "_msg:in(a, b)",
  ])("accepts %j", (filter) => {
    expect(reasonOf(() => checkFilter(filter))).toBeNull();
  });

  it.each<[CountLogsError, string]>([
    ["filter", ""], ["filter", " \n"], ["filter", "a".repeat(4_001)], ["filter", "a\ud800"],
    ["pipe", "a | b"], ["pipe", "a|b"], ["pipe", '"a" | "b"'], ["pipe", "in(* | fields x)"],
    ["pipe", '"\\\\" | b"'], ["pipe", "`\\` | b`"], ["pipe", "a\n|b"],
    ["comment", "a # b"], ["comment", "a #"], ["comment", "# '\n| b '"],
    ["options", "options(x=1) a"], ["options", "OPTIONS (x=1) a"], ["options", "in(options(x=1) a)"], ["options", "options"],
    ["options", "options\u0085(time_offset=1h) *"], ["options", "opt\u0130ons(time_offset=1h) *"],
    ["variable", '"cost $__interval"'], ["variable", "$__interval_ms"], ["variable", "`$__range`"],
    ["quote", '"a'], ["quote", "'a"], ["quote", "`a"], ["quote", '"a\n"'], ["quote", '"\\d|"'],
    ["quote", '"\\\'|"'], ["quote", "'\\\"|'"], ["quote", '"\\ud800|"'], ["quote", '"\\U00110000|"'],
    ["quote", '"\\400|"'], ["quote", '"\\x4|"'], ["quote", '"\\'],
  ])("refuses as %s: %j", (reason, filter) => {
    expect(reasonOf(() => checkFilter(filter))).toBe(reason);
  });
});

describe("the arguments", () => {
  it.each<[CountLogsError, unknown]>([
    ["arguments", undefined], ["arguments", null], ["arguments", []], ["arguments", {}],
    ["arguments", { ...ARGS, queryType: "instant" }], ["arguments", { ...ARGS, url: "http://x" }],
    ["arguments", { ...ARGS, datasource: { uid: "other" } }], ["arguments", { ...ARGS, query: "*" }],
    ["arguments", { ...ARGS, filter: ["*"] }], ["arguments", { filter: "*", start: ARGS.start, end: ARGS.end }],
    ["time", { ...ARGS, start: "now-1h" }], ["time", { ...ARGS, start: "2026-01-31T09:00:00" }],
    ["time", { ...ARGS, start: "2026-02-30T09:00:00Z", end: "2026-03-05T00:00:00Z" }],
    ["time", { ...ARGS, start: "1979-12-31T00:00:00Z", step: "366d" }], ["time", { ...ARGS, end: "2200-01-02T00:00:00Z", step: "366d" }],
    ["time", { ...ARGS, start: ARGS.end, end: ARGS.start }], ["time", { ...ARGS, end: ARGS.start }],
    ["step", { ...ARGS, step: "0m" }], ["step", { ...ARGS, step: "10" }], ["step", { ...ARGS, step: "10m offset 1s" }],
    ["step", { ...ARGS, step: "1ms" }], ["step", { ...ARGS, step: "367d" }], ["step", { ...ARGS, step: "999999w" }], ["buckets", { ...ARGS, step: "1s" }],
  ])("refuses as %s: %j", (reason, args) => {
    expect(reasonOf(() => parseArguments(args))).toBe(reason);
  });

  it("reads a time zone and widens the range to whole buckets", () => {
    expect(
      parseArguments({ ...ARGS, start: "2026-01-31T10:04:59+01:00", end: "2026-01-31T09:20:00.5Z" }),
    ).toEqual({ filter: "error", startMs: T0, endMs: T0 + 30 * 60_000, stepMs: 600_000 });
  });
});

const frame = (times: unknown, values: unknown, labels?: unknown) => ({
  schema: { name: MARKER, fields: [{ name: "Time", type: "time" }, { name: MARKER, type: "number", labels }] },
  data: { values: [times, values] },
});
const answer = (...frames: unknown[]) => ({ results: { A: { status: 200, frames } } });

describe("the answer is rebuilt from numbers", () => {
  const rows = (...counts: number[]) => counts.map((n, i) => [`2026-01-31T09:${i}0:00Z`, n]);

  it("fills buckets that were left out with 0, and all of them when there is no series", () => {
    expect(reduceAnswer(answer(frame([T0 + 600_000], [5])), QUERY)).toEqual(rows(0, 5, 0));
    expect(reduceAnswer(answer(), QUERY)).toEqual(rows(0, 0, 0));
  });

  it("drops labels, names and anything else beside the numbers", () => {
    const result = { ...answer({ ...frame([T0], [5], { app: MARKER }), meta: { note: MARKER } }), message: MARKER };
    expect(reduceAnswer(result, QUERY)).toEqual(rows(5, 0, 0));
  });

  it("drops a bucket that starts at the end of the range", () => {
    expect(reduceAnswer(answer(frame([T0, QUERY.endMs], [5, 1])), QUERY)).toEqual(rows(5, 0, 0));
  });

  it.each<[string, CountLogsError, unknown]>([
    ["text for a count", "unexpected", answer(frame([T0], [MARKER]))],
    ["a number as text", "unexpected", answer(frame([T0], ["5"]))],
    ["text for a time", "unexpected", answer(frame([MARKER], [5]))],
    ["a null count", "unexpected", answer(frame([T0], [null]))],
    ["a fraction", "unexpected", answer(frame([T0], [1.5]))],
    ["a negative count", "unexpected", answer(frame([T0], [-1]))],
    ["a time off the grid", "unexpected", answer(frame([T0 + 1], [5]))],
    ["a time outside the range", "unexpected", answer(frame([T0 - 600_000], [5]))],
    ["one time twice", "unexpected", answer(frame([T0, T0], [5, 6]))],
    ["columns of different length", "unexpected", answer(frame([T0], [5, 6]))],
    ["a third column", "unexpected", answer({ data: { values: [[T0], [5], [MARKER]] } })],
    ["two series", "unexpected", answer(frame([T0], [5]), frame([T0], [5]))],
    ["no answer for the query", "unexpected", { results: {} }],
    ["not an object", "unexpected", MARKER],
    ["an error beside data", "failed", { results: { A: { error: MARKER, frames: [frame([T0], [5])] } } }],
    ["a failed status", "failed", { results: { A: { status: 500, frames: [] } } }],
  ])("refuses %s", (_name, reason, body) => {
    expect(reasonOf(() => reduceAnswer(body, QUERY))).toBe(reason);
  });
});

describe("the request", () => {
  let server: Server | undefined;
  afterEach(() => void server?.close());

  async function grafana(respond: { status?: number; body?: string; headers?: Record<string, string> }) {
    const seen: { request: IncomingMessage; body: any }[] = [];
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        seen.push({ request, body: JSON.parse(body || "null") });
        response.writeHead(respond.status ?? 200, respond.headers).end(respond.body ?? "");
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    return { seen, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }
  const logged: string[] = [];
  const run = (env: Record<string, string>, args: unknown = ARGS) =>
    countLogs(args, { env, timeoutMs: 500, log: (line) => logged.push(line) });
  const failure = (reason: CountLogsError) => ({
    content: [{ type: "text", text: COUNT_LOGS_ERRORS[reason] }],
    isError: true,
  });

  it("goes to the query API of the Grafana in the entrypoint, with the count last", async () => {
    const { seen, origin } = await grafana({ body: JSON.stringify(answer(frame([T0], [5]))) });
    const result = await run({
      VL_INSTANCE_ENTRYPOINT: `${origin}/sub/api/datasources/proxy/uid/my-logs/`,
      VL_INSTANCE_BEARER_TOKEN: "t",
      VL_INSTANCE_HEADERS: "X-Gate=a=b,broken",
    });
    expect(result).toEqual({
      content: [{ type: "text", text: '[["2026-01-31T09:00:00Z",5],["2026-01-31T09:10:00Z",0],["2026-01-31T09:20:00Z",0]]' }],
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.request.url).toBe("/sub/api/ds/query");
    expect(seen[0]!.request.headers).toMatchObject({ authorization: "Bearer t", "x-gate": "a=b" });
    expect(seen[0]!.body).toEqual({
      from: String(T0),
      to: String(T0 + 1_800_000),
      queries: [{
        refId: "A",
        datasource: { type: "victoriametrics-logs-datasource", uid: "my-logs" },
        queryType: "statsRange",
        expr: "error\n| stats count() as n",
        step: "600s",
        intervalMs: 600_000,
        maxDataPoints: 500,
        legendFormat: "n",
      }],
    });
  });

  it.each<[string, CountLogsError, Parameters<typeof grafana>[0]]>([
    ["a 400 that quotes the data", "failed", { status: 400, body: MARKER }],
    ["a 401", "refused", { status: 401, body: MARKER }],
    ["a 403", "refused", { status: 403, body: MARKER }],
    ["a redirect", "failed", { status: 302, headers: { location: `http://127.0.0.1:1/${MARKER}` } }],
    ["a body that is not JSON", "unexpected", { body: MARKER }],
    ["a body that is too big", "unexpected", { body: JSON.stringify(MARKER.repeat(100_000)) }],
  ])("answers %s with a constant", async (_name, reason, respond) => {
    const { origin } = await grafana(respond);
    const result = await run({ VL_INSTANCE_ENTRYPOINT: `${origin}/api/datasources/proxy/uid/x` });
    expect(result).toEqual(failure(reason));
    expect(logged.join()).not.toContain(MARKER);
  });

  it("answers a Grafana that is not there, or never answers, with a constant", async () => {
    expect(await run({ VL_INSTANCE_ENTRYPOINT: "http://127.0.0.1:1/api/datasources/proxy/uid/x" })).toEqual(failure("failed"));
    server = createServer(() => {});
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    expect(await run({ VL_INSTANCE_ENTRYPOINT: `http://127.0.0.1:${port}/api/datasources/proxy/uid/x` })).toEqual(failure("failed"));
    server.closeAllConnections();
  });

  it.each<[CountLogsError, Record<string, string>]>([
    ["notGrafana", { VL_INSTANCE_ENTRYPOINT: "https://logs.example.com" }],
    ["notGrafana", { VL_INSTANCE_ENTRYPOINT: "https://g/api/datasources/proxy/uid/x/select" }],
    ["notGrafana", { VL_INSTANCE_ENTRYPOINT: "not a url" }],
    ["tenant", { VL_INSTANCE_ENTRYPOINT: "https://g/api/datasources/proxy/uid/x", VL_DEFAULT_TENANT_ID: "1" }],
    ["tenant", { VL_INSTANCE_ENTRYPOINT: "https://g/api/datasources/proxy/uid/x", VL_INSTANCE_HEADERS: "X-A=1,AccountID=5" }],
    ["tenant", { VL_INSTANCE_ENTRYPOINT: "https://g/api/datasources/proxy/uid/x", VL_INSTANCE_HEADERS: "projectid=5" }],
  ])("says %s for %j", async (reason, env) => {
    expect(await run(env)).toEqual(failure(reason));
  });
});

describe("on the mount", () => {
  it("is listed once beside the child's tools, and answered without the child", async () => {
    const created = createMCPServer({
      version: "test",
      env: { PATH: process.env.PATH, VL_INSTANCE_ENTRYPOINT: "https://logs.example.com" },
      binary: fileURLToPath(new URL("./fake-mcp-victorialogs.mjs", import.meta.url)),
      log: () => {},
    });
    const handlers = new Map<string, (request?: unknown) => Promise<any>>();
    await created.registerHandlers({
      setRequestHandler: (schema: any, handler: any) => handlers.set(schema.shape.method.value, handler),
    });
    const { tools } = await handlers.get("tools/list")!();
    // The fake lists a `count_logs` of its own, which must not be the one served.
    const mine = tools.filter((t: { name: string }) => t.name === "count_logs");
    expect(mine).toHaveLength(1);
    expect(mine[0].inputSchema.additionalProperties).toBe(false);
    expect(mine[0].annotations.readOnlyHint).toBe(true);
    const called = await handlers.get("tools/call")!({ params: { name: "count_logs", arguments: ARGS } });
    expect(called.content[0].text).toBe(COUNT_LOGS_ERRORS.notGrafana);
    await created.close();
  });
});
