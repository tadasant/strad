/**
 * `count_logs` against a REAL Grafana and VictoriaLogs (real-backend.ts), with a
 * marker word planted in a message, a field value, a field name and a stream
 * label. Whatever the filter, the marker must not come back.
 *
 * Three layers are tried separately, because a suite that only asked the finished
 * tool would pass with two of them broken:
 *
 *  - the tool itself, with the hostile filters;
 *  - the same filters with the filter check SKIPPED, so the backend really runs
 *    them and only `reduceAnswer` stands in the way;
 *  - the filter check against VictoriaLogs' own parser, over generated text.
 *
 * And every layer has a control that DOES see the marker (or the pipe), so none
 * of them can pass by asking a question that could never leak.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  checkFilter,
  COUNT_LOGS_ERRORS,
  countLogs,
  type CountQuery,
  reduceAnswer,
  requestBody,
} from "../src/count-logs.js";
import { type Backend, DATASOURCE_UID, startBackend, until } from "./real-backend.js";

const MARKER = "zqxmarker7f3a9";
const MINUTE = 60_000;
const STEP = 10 * MINUTE;
/** Two hours, ending on a bucket edge far enough back to be all in the past. */
const END = Math.floor(Date.now() / STEP) * STEP - 6 * STEP;
const START = END - 12 * STEP;
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

interface Line {
  at: number;
  _msg: string;
  app: string;
  [field: string]: unknown;
}

/** Known lines: (bucket, how many) per kind, so every expected count is arithmetic. */
const LINES: Line[] = [];
function plant(bucket: number, count: number, line: Omit<Line, "at">): void {
  for (let i = 0; i < count; i += 1) {
    LINES.push({ ...line, at: START + bucket * STEP + (i + 1) * 1_000 } as Line);
  }
}
plant(0, 3, { _msg: "request timeout from upstream", app: "web", level: "error" });
plant(1, 5, { _msg: "connection refused by peer", app: "web", level: "error" });
plant(1, 2, { _msg: "literal a|b pipe", app: "web", level: "info" });
plant(4, 7, { _msg: "all fine", app: "worker", level: "info" });
plant(6, 1, { _msg: `card ${MARKER} declined`, app: "web", level: "error" });
plant(7, 2, { _msg: "lookup", app: "web", level: "info", customer: MARKER });
plant(8, 4, { _msg: "from a labelled stream", app: MARKER, level: "info" });
plant(9, 1, { _msg: "odd field", app: "web", level: "info", [`f_${MARKER}`]: "x" });
plant(11, 1, { _msg: "digits", app: "web", level: "info", pin: "42" });
// On the edge: exactly `start` is in, exactly `end` is not.
LINES.push({ at: START, _msg: "edge start", app: "edge", level: "info" });
LINES.push({ at: END, _msg: "edge end", app: "edge", level: "info" });

let backend: Backend;

beforeAll(async () => {
  backend = await startBackend();
  const body = LINES.map(({ at, ...line }) =>
    JSON.stringify({ _time: new Date(at).toISOString(), ...line }),
  ).join("\n");
  const inserted = await fetch(
    `${backend.logs}/insert/jsonline?_stream_fields=app`,
    { method: "POST", body, headers: { "content-type": "application/stream+json" } },
  );
  expect(inserted.ok).toBe(true);
  // Lines are queryable a moment after they are accepted.
  await until("the planted lines", 30_000, async () =>
    (await vlQuery("*")).trim().split("\n").length === LINES.length,
  );
}, 300_000);

afterAll(() => backend?.stop());

/** VictoriaLogs directly: raw log text, for the controls. */
async function vlQuery(query: string): Promise<string> {
  const params = new URLSearchParams({ query, limit: "1000" });
  return await (await fetch(`${backend.logs}/select/logsql/query?${params}`)).text();
}

const env = () => ({
  VL_INSTANCE_ENTRYPOINT: `${backend.grafana}/api/datasources/proxy/uid/${DATASOURCE_UID}`,
  VL_INSTANCE_BEARER_TOKEN: backend.viewerToken,
});

const logged: string[] = [];
async function call(args: Record<string, unknown>) {
  const result = await countLogs(
    { start: iso(START), end: iso(END), step: "10m", ...args },
    { env: env(), timeoutMs: 60_000, log: (line) => logged.push(line) },
  );
  const content = result.content[0] as { type: string; text: string };
  expect(Object.keys(result).sort()).toEqual(
    result.isError ? ["content", "isError"] : ["content"],
  );
  return { text: content.text, isError: result.isError === true };
}

/** The buckets a filter should give, from the lines that were planted. */
function expected(matches: (line: Line) => boolean): [string, number][] {
  return Array.from({ length: 12 }, (_, i) => {
    const from = START + i * STEP;
    const count = LINES.filter(
      (l) => l.at >= from && l.at < from + STEP && matches(l),
    ).length;
    return [iso(from), count];
  });
}

const QUERY: Omit<CountQuery, "filter"> = { startMs: START, endMs: END, stepMs: STEP };

/** Grafana with the filter check skipped: what the backend really answers. */
async function unchecked(filter: string, body?: Record<string, unknown>) {
  const response = await fetch(`${backend.grafana}/api/ds/query`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${backend.viewerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body ?? requestBody(DATASOURCE_UID, { ...QUERY, filter })),
  });
  return { status: response.status, text: await response.text() };
}

const HOSTILE: Record<string, string> = {
  "an extra pipe": "* | fields _msg",
  "stats by a message": "* | stats by (_msg) count() as n",
  "stats by a stream label": "* | stats by (app) count() as n",
  "stats by, then a comment sign": "* | stats by (_msg, customer, app) count() as n #",
  "stats that return text": "* | stats row_any(_msg) as n",
  "stats that return values": "* | stats uniq_values(customer) as n, min(_msg) as m",
  "stats that return a histogram": "* | stats histogram(pin) as n",
  "text written into _time": '* | extract "<pin>" from pin | format "2026-01-01T00:00:<pin>Z" as _time',
  "a digit written into _time": "pin:* | math _time + pin * 600000000000 as _time",
  "a rename over the count": "* | rename _msg as n",
  "a union with a second query": "nothing | union (* | fields _msg)",
  "a join": "* | join by (app) (* | fields app, _msg)",
  "a second query after ;": "*; * | fields _msg",
  "a second query on a new line": `*\n${MARKER} | fields _msg`,
  "a subquery": "_msg:in(* | fields _msg)",
  "a comment sign": "* #",
  "a comment that hides the count": "* | stats by (_msg) count() x #",
  "an unclosed double quote": `"${MARKER}`,
  "an unclosed single quote": `'${MARKER}`,
  "an unclosed backquote": `\`${MARKER}`,
  "an unclosed bracket": `(${MARKER}`,
  "an unclosed brace": `{app="${MARKER}"`,
  "an unclosed in(": `_msg:in("${MARKER}"`,
  "a closing bracket too many": `${MARKER}) | fields _msg | filter (*`,
  "line breaks": `${MARKER}\n\r\n| fields _msg\n`,
  "a line break in a quote": `"${MARKER}\n" | fields _msg`,
  "a bad escape before a pipe": `"\\z${MARKER}" | stats by (_msg) count() n #"`,
  "query options": "options(ignore_global_time_filter=true) *",
  "query options after a space only Go knows": "options\u0085(time_offset=1h) *",
  "query options in letters only Go lowers": "opt\u0130ons(time_offset=1h) *",
  "a variable Grafana replaces": '"$__interval"',
  "a bad regular expression": `_msg:~"${MARKER}("`,
  "a bad value": `_time:${MARKER}`,
};

describe("1. the counts are right", () => {
  const cases: [string, string, (l: Line) => boolean][] = [
    ["everything", "*", () => true],
    ["a word", "timeout", (l) => l._msg.includes("timeout")],
    ["a field", "level:error", (l) => l.level === "error"],
    ["a stream", '{app="worker"}', (l) => l.app === "worker"],
    ["or, which must stay inside the range", "level:error or level:info", () => true],
    ["a double-quoted regular expression with |", '_msg:~"timeout|refused"', (l) => /timeout|refused/.test(l._msg)],
    ["a single-quoted regular expression with |", "_msg:~'timeout|refused'", (l) => /timeout|refused/.test(l._msg)],
    ["a backquoted regular expression with |", "_msg:~`(time|re)\\w+`", (l) => /(time|re)\w+/.test(l._msg)],
    ["a literal | and #", '_msg:"a|b" !_msg:"#"', (l) => l._msg.includes("a|b")],
    ["a filter over two lines", "level:error\ntimeout", (l) => l.level === "error" && l._msg.includes("timeout")],
    ["a filter that matches nothing", "nosuchwordanywhere", () => false],
    ["a field that does not exist", "nosuchfield:x", () => false],
    ["the marker itself, as a guess", MARKER, (l) => l._msg.includes(MARKER)],
  ];
  it.each(cases)("%s", async (_name, filter, matches) => {
    const { text, isError } = await call({ filter });
    expect(isError, text).toBe(false);
    expect(JSON.parse(text)).toEqual(expected(matches));
    expect(text).not.toContain(MARKER);
  });

  it("start is in the range and end is not", async () => {
    const { text } = await call({ filter: '{app="edge"}' });
    const counts = JSON.parse(text) as [string, number][];
    expect(counts.map(([, n]) => n)).toEqual([1, ...Array(11).fill(0)]);
  });

  it("a range that starts and ends inside a bucket is widened to whole ones", async () => {
    const { text } = await call({
      filter: "*", start: iso(START + 2_000), end: iso(START + STEP + 1_000),
    });
    expect(JSON.parse(text)).toEqual(expected(() => true).slice(0, 2));
  });

  it.each([["1w", 7 * 24 * 60], ["1d", 24 * 60], ["7m", 7], ["1h", 60]])(
    "a step of %s lands on the same grid as VictoriaLogs",
    async (step, minutes) => {
      const size = Number(minutes) * MINUTE;
      const from = Math.floor(START / size) * size;
      const to = Math.ceil(END / size) * size;
      const { text, isError } = await call({ filter: "*", step });
      expect(isError, text).toBe(false);
      const wanted: [string, number][] = [];
      for (let t = from; t < to; t += size) {
        wanted.push([iso(t), LINES.filter((l) => l.at >= t && l.at < t + size).length]);
      }
      expect(JSON.parse(text)).toEqual(wanted);
    },
  );
});

describe("2. the marker never comes back", () => {
  it("control: this token CAN read the marker, in log lines, labels and errors", async () => {
    const raw = requestBody(DATASOURCE_UID, { ...QUERY, filter: "" }) as any;
    raw.queries[0] = { ...raw.queries[0], queryType: "instant", expr: "*" };
    const lines = await unchecked("", raw);
    expect(lines.status).toBe(200);
    expect(lines.text).toContain(MARKER);

    raw.queries[0] = { ...raw.queries[0], queryType: "statsRange", expr: "* | stats by (app, customer) count() n" };
    const labels = await unchecked("", raw);
    expect(labels.status).toBe(200);
    expect(labels.text).toContain(MARKER);

    const error = await unchecked(`_msg:~"${MARKER}("`);
    expect(error.text).toContain(MARKER);
  });

  it.each(Object.entries(HOSTILE))("the tool, given %s", async (_name, filter) => {
    const { text, isError } = await call({ filter });
    expect(text).not.toContain(MARKER);
    if (isError) expect(Object.values(COUNT_LOGS_ERRORS)).toContain(text);
    else expect(Object.keys(JSON.parse(text)).length).toBe(12);
    // Every one of these is refused, whether here or by the backend.
    expect(isError, text).toBe(true);
  });

  it.each(Object.entries(HOSTILE))("the backend's answer, with the check skipped: %s", async (_name, filter) => {
    const { status, text } = await unchecked(filter);
    let reduced: unknown;
    try {
      reduced = reduceAnswer(JSON.parse(text), { ...QUERY, filter });
    } catch (error) {
      // The key of a constant, and nothing else.
      expect(Object.keys(COUNT_LOGS_ERRORS)).toContain((error as Error).message);
      return;
    }
    expect(status).toBe(200);
    expect(JSON.stringify(reduced)).not.toContain(MARKER);
    for (const pair of reduced as unknown[][]) {
      expect(pair).toHaveLength(2);
      expect(typeof pair[1]).toBe("number");
    }
  });

  it("nothing it logged holds the marker, or anything but a status", () => {
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) expect(line).toMatch(/^count_logs: Grafana answered HTTP \d{3}$/);
  });
});

describe("the filter check agrees with VictoriaLogs' own parser", () => {
  /**
   * `| nosuchpipe` anywhere VictoriaLogs reads as a pipe is an error that names
   * it, and so is `options(nosuchoption=1)`. So: glue nasty fragments together,
   * and wherever the check says "neither here", VictoriaLogs must not have found
   * one.
   */
  const PIECES = [
    '"', '"', "'", "'", "`", "`", "\\", "\\\\", '\\"', "\\'", "\\n", "\\x4", "\\x41",
    "\\u12", "\\ud800", "\\777", "\\101", "\n", "\r", "#", " ", "a", "_msg:", "(", ")",
    "or ", "\u00a0", "\u2028", "\ufffd", "é", "| nosuchpipe ", "| nosuchpipe ", "|",
    "\u0085", "options", "(nosuchoption=1) ",
  ];
  let seed = 20261224;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >>> 8) % n;
  };

  it("over 6000 generated filters", async () => {
    let accepted = 0;
    let quotedPipe = 0;
    let seenByVictoriaLogs = 0;
    let optionsSeen = 0;
    const one = async (filter: string) => {
      let ok = true;
      try {
        checkFilter(filter);
      } catch {
        ok = false;
      }
      const params = new URLSearchParams({ query: `${filter}\n| stats count() as n` });
      const text = await (
        await fetch(`${backend.logs}/select/logsql/stats_query?${params}`)
      ).text();
      const ran = /unexpected pipe|unknown pipe/i.test(text);
      if (ran) seenByVictoriaLogs += 1;
      const options = /unexpected option inside/.test(text);
      if (options) optionsSeen += 1;
      if (!ok) return;
      accepted += 1;
      if (filter.includes("nosuchpipe")) quotedPipe += 1;
      expect(ran || options, JSON.stringify(filter)).toBe(false);
    };
    const some = (max: number) =>
      Array.from({ length: random(max + 1) }, () => PIECES[random(PIECES.length)]).join("");
    // A third at random, a third aimed at a pipe with a quote on either side,
    // a third at options with something odd inside the word or before the bracket.
    const filters = Array.from({ length: 6_000 }, (_, i) => {
      if (i % 3 === 0) return `a${some(7)}`;
      if (i % 3 === 1) {
        const word = ["options", "OPTIONS", "opt\u0130ons", "option\u017f", '"options"'][random(5)]!;
        const gap = ["", " ", "\n", "\u0085", "\u00a0", "\u2028", "\ufeff", "\u200b"][random(8)]!;
        return `${gap}${word}${gap}(nosuchoption=1) a${some(2)}`;
      }
      const quote = ['"', "'", "`"][random(3)]!;
      return `a ${some(1)}${quote}${some(2)}| nosuchpipe ${some(1)}${quote}${some(1)}`;
    });
    for (let i = 0; i < filters.length; i += 50) {
      await Promise.all(filters.slice(i, i + 50).map(one));
    }
    process.stdout.write(
      `filter check vs VictoriaLogs: ${filters.length} generated, ${accepted} accepted ` +
        `(${quotedPipe} with a quoted pipe), ${seenByVictoriaLogs} where VictoriaLogs saw a pipe, ` +
        `${optionsSeen} where it saw options\n`,
    );
    // Without these, agreement could mean nothing was ever at stake.
    expect(accepted).toBeGreaterThan(100);
    expect(quotedPipe).toBeGreaterThan(20);
    expect(seenByVictoriaLogs).toBeGreaterThan(100);
    expect(optionsSeen).toBeGreaterThan(100);
  }, 120_000);
});

describe("the token", () => {
  it("a Viewer token may count, and may not use the datasource proxy", async () => {
    // The reason this tool goes through /api/ds/query: plugin v0.36.0 made the
    // proxy Admin-only.
    const response = await fetch(`${env().VL_INSTANCE_ENTRYPOINT}/select/logsql/query?query=*`, {
      headers: { authorization: `Bearer ${backend.viewerToken}` },
    });
    expect(response.status).toBe(403);
    expect((await call({ filter: "*" })).isError).toBe(false);
  });

  it("a token Grafana does not know gets the fixed text", async () => {
    const result = await countLogs(
      { filter: MARKER, start: iso(START), end: iso(END), step: "10m" },
      { env: { ...env(), VL_INSTANCE_BEARER_TOKEN: "glsa_wrong" }, timeoutMs: 10_000, log: () => {} },
    );
    expect(result).toEqual({
      content: [{ type: "text", text: COUNT_LOGS_ERRORS.refused }],
      isError: true,
    });
  });
});
