import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

import {
  type Env,
  VL_DEFAULT_TENANT_ID,
  VL_INSTANCE_BEARER_TOKEN,
  VL_INSTANCE_ENTRYPOINT,
  VL_INSTANCE_HEADERS,
} from "./config.js";

/**
 * `count_logs`: how many log lines match a filter, per time bucket, and nothing
 * else. The one tool on this mount that is strad's and not the binary's.
 *
 * THE PROMISE IS THAT NO LOG TEXT GETS OUT, so it can be handed to an agent that
 * may know a volume and not a line. Four things hold it up, and each has to
 * survive the others failing:
 *
 *  1. The filter is a filter. `checkFilter` reads it with VictoriaLogs' own
 *     quoting rules and refuses a pipe, a comment or an `options(...)` prefix
 *     anywhere outside quotes. Without that, a pipe could write a field's digits
 *     into `_time` or split a stream into chosen buckets, and the numbers that
 *     come back would spell out the data.
 *  2. `| stats count() as n` is always the last step, on its own line.
 *  3. The answer is REBUILT, never forwarded: `reduceAnswer` accepts one series of
 *     whole numbers on the exact time grid that was asked for, copies the numbers
 *     into a list this file made, and refuses everything else.
 *  4. Every failure is one of the constants in `COUNT_LOGS_ERRORS`. Grafana's and
 *     VictoriaLogs' own errors quote the query and can quote the data, so no
 *     caught error's message is ever returned OR logged.
 *
 * IT GOES THROUGH GRAFANA'S QUERY API, not the datasource proxy the other tools
 * use: from v0.36.0 the VictoriaLogs plugin answers its proxy for Admin tokens
 * only, while `/api/ds/query` needs no more than permission to query.
 */

export const COUNT_LOGS = "count_logs";

/** What is appended to every filter. The newline ends whatever line came before. */
export const COUNT_SUFFIX = "\n| stats count() as n";

/** Enough for a day in 3-minute steps, and few enough to read. */
export const MAX_BUCKETS = 500;
const MAX_FILTER_CHARS = 4_000;
/** 500 pairs are some 15 KB; anything near this is not an answer to the question. */
const MAX_ANSWER_BYTES = 1_000_000;

/**
 * Every error this tool can return, in full. Constants rather than templates: a
 * message with a hole in it is a message something can leak through.
 */
export const COUNT_LOGS_ERRORS = {
  arguments:
    "count_logs takes exactly four arguments, all strings and all required: filter, start, end, step. " +
    "Nothing was sent.",
  filter:
    `filter must be a LogsQL filter of 1 to ${MAX_FILTER_CHARS} characters. ` +
    'Use * to count every line. Nothing was sent.',
  pipe:
    "filter must be a filter only: a pipe (|) outside quotes is refused, also inside a subquery such as " +
    "in(... | fields x). The count is added for you. To match a literal |, or to use | in a regular " +
    "expression, put the value in quotes. Nothing was sent.",
  comment:
    "filter must not contain a comment: put a value containing # in quotes. Nothing was sent.",
  options:
    "filter must not set query options(...): to search for the word options, put it in quotes. " +
    "Nothing was sent.",
  variable:
    "filter must not contain $__interval or $__range: Grafana replaces them, also inside quotes, so the " +
    "count would be of something else. Nothing was sent.",
  quote:
    "filter has a quoted value that LogsQL cannot read: a quote that is never closed, a line break inside " +
    'single or double quotes, or a backslash escape that does not exist. For a regular expression, use ' +
    "backquotes, which need no escaping: _msg:~`\\d+ (failed|error)`. Nothing was sent.",
  time:
    "start and end must be RFC 3339 timestamps with a time zone, for example 2026-01-31T09:00:00Z, " +
    "between 1980 and 2200, and start must be before end. Nothing was sent.",
  step:
    "step must be a whole number and a unit (s, m, h, d or w), for example 10m, and at most 366d. " +
    "Nothing was sent.",
  buckets:
    `The range from start to end holds more than ${MAX_BUCKETS} steps. Use a larger step or a shorter ` +
    "range. Nothing was sent.",
  notGrafana:
    "count_logs is not available on this mount: it needs VL_INSTANCE_ENTRYPOINT to be a Grafana datasource " +
    "proxy URL, https://<grafana>/api/datasources/proxy/uid/<uid>. Nothing was sent.",
  tenant:
    "count_logs is not available on this mount: a tenant is set on it (VL_DEFAULT_TENANT_ID, or an " +
    "AccountID or ProjectID header in VL_INSTANCE_HEADERS), and through Grafana the " +
    "datasource's own settings choose the tenant, so the counts could be another tenant's. Nothing was sent.",
  refused:
    "Grafana refused this mount's credential. The token needs permission to query the datasource; a human " +
    "has to fix that.",
  failed:
    "The count failed and the reason is withheld, because it can quote log data. Check that the filter is " +
    "valid LogsQL (brackets closed, field:value) and try a shorter range. If filter * fails too, the " +
    "datasource is not answering.",
  unexpected:
    "The answer was not a plain list of counts, so it was discarded.",
} as const;

export type CountLogsError = keyof typeof COUNT_LOGS_ERRORS;

/** Carries a key, not a message, so that nothing else can reach the caller. */
class CountRefusal extends Error {
  constructor(readonly reason: CountLogsError) {
    super(reason);
  }
}

const PARAMS = {
  filter:
    "LogsQL filter: which lines to count. Only a filter, with no pipes: '| stats count()' is added for " +
    "you. Quote values that contain special characters, and put regular expressions in backquotes. " +
    'Examples: *, error, {app="checkout"} level:error, _msg:~`timeout|refused`',
  start:
    "Start of the range, RFC 3339 with a time zone. Example: 2026-01-31T09:00:00Z",
  end: "End of the range (not included), same format, after start. Example: 2026-01-31T12:00:00Z",
  step:
    `Bucket size: a whole number and s, m, h, d or w, up to 366d. At most ${MAX_BUCKETS} buckets per call. ` +
    "Examples: 10m, 1h, 1d",
} as const;

const DESCRIPTION = `Count the log lines that match a filter, per time bucket. Returns numbers only: never log text, field names, field values or labels.

Returns a JSON list of [bucket start, count] pairs, oldest first, with every bucket in the range present:
[["2026-01-31T09:00:00Z",0],["2026-01-31T09:10:00Z",42]]

- A bucket with no matching lines is 0. A query that failed is an error, not zeros. A filter that names a field which does not exist also counts 0, so if everything is 0, check with filter * that lines arrive at all.
- Buckets start at whole multiples of step in UTC (weeks start on a Thursday). The range is widened to whole buckets, so the first and last can count lines just before start or after end.
- Errors do not say what the log store answered, because that can quote log data.

Use it to see when errors started or stopped, to compare volume before and after a deploy, or to check that a service is still logging. It cannot show what a line says.`;

export const COUNT_LOGS_TOOL: Tool = {
  name: COUNT_LOGS,
  title: "Count logs over time",
  description: DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      filter: { type: "string", description: PARAMS.filter },
      start: { type: "string", description: PARAMS.start },
      end: { type: "string", description: PARAMS.end },
      step: { type: "string", description: PARAMS.step },
    },
    required: ["filter", "start", "end", "step"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

export type CountPair = [time: string, count: number];

export interface CountLogsOptions {
  env: Env;
  timeoutMs: number;
  /** Given a status code or a constant, never anything the backend said. */
  log: (line: string) => void;
}

/** One `count_logs` call. Never throws: every failure is a constant. */
export async function countLogs(
  args: unknown,
  options: CountLogsOptions,
): Promise<CallToolResult> {
  try {
    const query = parseArguments(args);
    const target = grafanaTarget(options.env);
    const answer = await askGrafana(target, query, options);
    return {
      content: [
        { type: "text", text: JSON.stringify(reduceAnswer(answer, query)) },
      ],
    };
  } catch (error) {
    const reason = error instanceof CountRefusal ? error.reason : "failed";
    return {
      content: [{ type: "text", text: COUNT_LOGS_ERRORS[reason] }],
      isError: true,
    };
  }
}

// ---- the question -----------------------------------------------------------

export interface CountQuery {
  filter: string;
  /** Both ends are multiples of `stepMs`. `endMs` is not in the range. */
  startMs: number;
  endMs: number;
  stepMs: number;
}

const ARGUMENTS = ["filter", "start", "end", "step"] as const;

export function parseArguments(args: unknown): CountQuery {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new CountRefusal("arguments");
  }
  const given = args as Record<string, unknown>;
  // An unknown name is refused rather than ignored: someone who passed a query
  // type or a datasource believes it did something.
  if (
    Object.keys(given).length !== ARGUMENTS.length ||
    !ARGUMENTS.every(
      (name) => Object.hasOwn(given, name) && typeof given[name] === "string",
    )
  ) {
    throw new CountRefusal("arguments");
  }
  const { filter, start, end, step } = given as Record<
    (typeof ARGUMENTS)[number],
    string
  >;

  checkFilter(filter);
  const startMs = parseTime(start);
  const endMs = parseTime(end);
  if (startMs >= endMs) throw new CountRefusal("time");
  const stepMs = parseStep(step);
  // Whole buckets, on VictoriaLogs' own grid: multiples of the step since the
  // epoch. Recent versions widen a range this way themselves and older ones cut
  // the edge buckets short; asking for the edges makes them answer alike.
  const query = {
    filter,
    startMs: Math.floor(startMs / stepMs) * stepMs,
    endMs: Math.ceil(endMs / stepMs) * stepMs,
    stepMs,
  };
  if ((query.endMs - query.startMs) / stepMs > MAX_BUCKETS) {
    throw new CountRefusal("buckets");
  }
  return query;
}

/** One escape sequence, as Go's strconv.UnquoteChar accepts it. */
const ESCAPE =
  /\\(?:[abfnrtv\\]|x[0-9a-fA-F]{2}|[0-3][0-7]{2}|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))/y;

/**
 * Refuse anything that is not only a filter.
 *
 * This walks the text the way VictoriaLogs' lexer does
 * (lib/logstorage/parser.go, `nextToken`): `"` and `` ` `` strings as Go reads
 * them, `'` strings with Go's escapes, `#` to the end of the line. The case that
 * matters is a quote the lexer CANNOT read, which it treats as a one-character
 * token and carries on from. A checker that saw a string there would think a
 * pipe was quoted while VictoriaLogs ran it. So a quoted value has to be one Go
 * would accept, or the filter is refused.
 */
export function checkFilter(filter: string): void {
  if (
    filter.trim() === "" ||
    filter.length > MAX_FILTER_CHARS ||
    // A lone surrogate becomes U+FFFD on the wire: not the text checked here.
    /\p{Cs}/u.test(filter)
  ) {
    throw new CountRefusal("filter");
  }
  let unquoted = "";
  let i = 0;
  while (i < filter.length) {
    const c = filter[i]!;
    if (c === "|") throw new CountRefusal("pipe");
    if (c === "#") throw new CountRefusal("comment");
    if (c === '"' || c === "'" || c === "`") {
      i = endOfQuoted(filter, i);
      unquoted += " _ ";
      continue;
    }
    unquoted += c;
    i += 1;
  }
  // `options(...)` in front of a query is not part of the filter: it can shift
  // or widen the time range. The bare WORD is refused, wherever it is and
  // whatever follows it, because what counts as a space before the bracket, or
  // as a small letter, is Go's to say: it skips U+0085, and lowers U+0130 to i.
  if (
    /(?<![\p{L}\p{Nd}_])options(?![\p{L}\p{Nd}_])/iu.test(
      unquoted.replaceAll("\u0130", "i"),
    )
  ) {
    throw new CountRefusal("options");
  }
  // The Grafana plugin replaces its variables in the whole text, quotes or not.
  if (/\$__(?:interval|range)/.test(filter)) throw new CountRefusal("variable");
}

/** The index after the quoted value that opens at `start`. */
function endOfQuoted(text: string, start: number): number {
  const quote = text[start]!;
  if (quote === "`") {
    const end = text.indexOf("`", start + 1);
    if (end < 0) throw new CountRefusal("quote");
    return end + 1;
  }
  let i = start + 1;
  while (i < text.length) {
    const c = text[i]!;
    if (c === quote) return i + 1;
    if (c === "\n") break;
    if (c !== "\\") {
      i += 1;
      continue;
    }
    if (text[i + 1] === quote) {
      i += 2;
      continue;
    }
    ESCAPE.lastIndex = i;
    const escape = ESCAPE.exec(text);
    if (!escape) break;
    const hex = escape[1] ?? escape[2];
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) break;
    }
    i += escape[0].length;
  }
  throw new CountRefusal("quote");
}

const TIME =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const EARLIEST_MS = Date.UTC(1980, 0);
const LATEST_MS = Date.UTC(2200, 0);

function parseTime(value: string): number {
  const parts = TIME.exec(value);
  const ms = parts ? Date.parse(value) : Number.NaN;
  if (!parts || Number.isNaN(ms)) throw new CountRefusal("time");
  // Date.parse rolls 30 February over into March.
  const days = new Date(
    Date.UTC(Number(parts[1]), Number(parts[2]), 0),
  ).getUTCDate();
  if (Number(parts[3]) > days) throw new CountRefusal("time");
  // Outside these years VictoriaLogs misreads the unit of the timestamp, or
  // overflows, and answers with no lines instead of an error.
  if (ms < EARLIEST_MS || ms > LATEST_MS) throw new CountRefusal("time");
  return ms;
}

const UNIT_MS = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
} as const;

function parseStep(value: string): number {
  const parts = /^([1-9]\d{0,5})([smhdw])$/.exec(value);
  if (!parts) throw new CountRefusal("step");
  const ms = Number(parts[1]) * UNIT_MS[parts[2] as keyof typeof UNIT_MS];
  // Widening to whole buckets must not carry `start` back to the epoch.
  if (ms > 366 * UNIT_MS.d) throw new CountRefusal("step");
  return ms;
}

// ---- the request ------------------------------------------------------------

interface GrafanaTarget {
  url: string;
  uid: string;
  headers: Headers;
}

/**
 * Grafana's query API, worked out from the entrypoint the other tools use.
 *
 * Derived rather than configured a second time, so the token can only ever go
 * to the origin it was set for, and the host's rules about which slug owns which
 * credential cover this tool without knowing about it.
 */
export function grafanaTarget(env: Env): GrafanaTarget {
  let entrypoint: URL;
  try {
    entrypoint = new URL(env[VL_INSTANCE_ENTRYPOINT] ?? "");
  } catch {
    throw new CountRefusal("notGrafana");
  }
  const path =
    /^(.*)\/api\/datasources\/proxy\/uid\/([A-Za-z0-9_-]+)\/?$/.exec(
      entrypoint.pathname,
    );
  if (!path || !/^https?:$/.test(entrypoint.protocol)) {
    throw new CountRefusal("notGrafana");
  }
  if (env[VL_DEFAULT_TENANT_ID]) throw new CountRefusal("tenant");

  const headers = new Headers();
  for (const pair of (env[VL_INSTANCE_HEADERS] ?? "").split(",")) {
    const at = pair.indexOf("=");
    if (at > 0) headers.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  // Grafana does not pass these on, so the count would be of the tenant in the
  // datasource's settings, while the other tools on this mount read this one.
  if (headers.has("accountid") || headers.has("projectid")) {
    throw new CountRefusal("tenant");
  }
  const token = env[VL_INSTANCE_BEARER_TOKEN];
  if (token) headers.set("authorization", `Bearer ${token}`);
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json");
  return {
    url: `${entrypoint.origin}${path[1]}/api/ds/query`,
    uid: path[2]!,
    headers,
  };
}

const REF_ID = "A";

/** The whole request body. Only `expr`, the range and the step vary. */
export function requestBody(uid: string, query: CountQuery): unknown {
  return {
    from: String(query.startMs),
    to: String(query.endMs),
    queries: [
      {
        refId: REF_ID,
        datasource: { type: "victoriametrics-logs-datasource", uid },
        queryType: "statsRange",
        expr: query.filter + COUNT_SUFFIX,
        step: `${query.stepMs / 1_000}s`,
        intervalMs: query.stepMs,
        maxDataPoints: MAX_BUCKETS,
        // Fixed, or the plugin names the series after the query.
        legendFormat: "n",
      },
    ],
  };
}

async function askGrafana(
  target: GrafanaTarget,
  query: CountQuery,
  options: CountLogsOptions,
): Promise<unknown> {
  const response = await fetch(target.url, {
    method: "POST",
    headers: target.headers,
    body: JSON.stringify(requestBody(target.uid, query)),
    // A redirect would carry the configured headers to another host.
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  if (response.status !== 200) {
    options.log(`${COUNT_LOGS}: Grafana answered HTTP ${response.status}`);
    await response.body?.cancel();
    throw new CountRefusal(
      response.status === 401 || response.status === 403 ? "refused" : "failed",
    );
  }
  const text = await readCapped(response);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CountRefusal("unexpected");
  }
}

async function readCapped(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) throw new CountRefusal("unexpected");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ---- the answer -------------------------------------------------------------

/**
 * The counts in a `/api/ds/query` answer, on the grid that was asked for.
 *
 * Nothing in the answer is copied but whole numbers, and a time is only ever
 * LOOKED UP in the grid, not returned: what goes back is the bucket this
 * function made. An off-grid time is refused rather than rounded, since it means
 * something other than the clock decided it. A bucket the answer leaves out is
 * 0, because VictoriaLogs leaves out empty ones.
 */
export function reduceAnswer(answer: unknown, query: CountQuery): CountPair[] {
  const counts = new Map<number, number>();
  for (let t = query.startMs; t < query.endMs; t += query.stepMs) {
    counts.set(t, 0);
  }

  const result = field(field(answer, "results"), REF_ID);
  if (typeof result !== "object" || result === null) {
    throw new CountRefusal("unexpected");
  }
  const status = field(result, "status");
  if (
    field(result, "error") !== undefined ||
    (status !== undefined && status !== 200)
  ) {
    throw new CountRefusal("failed");
  }
  const frames = field(result, "frames");
  if (!Array.isArray(frames) || frames.length > 1) {
    throw new CountRefusal("unexpected");
  }

  if (frames.length === 1) {
    const columns = field(field(frames[0], "data"), "values");
    if (!Array.isArray(columns) || columns.length !== 2) {
      throw new CountRefusal("unexpected");
    }
    const [times, values] = columns as [unknown, unknown];
    if (
      !Array.isArray(times) ||
      !Array.isArray(values) ||
      times.length !== values.length
    ) {
      throw new CountRefusal("unexpected");
    }
    const seen = new Set<number>();
    times.forEach((time: unknown, i) => {
      const count: unknown = values[i];
      if (
        typeof time !== "number" ||
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        seen.has(time)
      ) {
        throw new CountRefusal("unexpected");
      }
      seen.add(time);
      // Older versions of VictoriaLogs count a line at the very instant `end`,
      // which starts a bucket outside the range.
      if (time === query.endMs) return;
      if (!counts.has(time)) throw new CountRefusal("unexpected");
      counts.set(time, count);
    });
  }

  return [...counts].map(([time, count]) => [
    new Date(time).toISOString().replace(".000Z", "Z"),
    count,
  ]);
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, name)
    ? (value as Record<string, unknown>)[name]
    : undefined;
}
