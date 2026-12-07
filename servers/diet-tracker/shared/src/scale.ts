/**
 * The smart-scale sync: the Yunmai scale's weigh-ins, filed into the body log.
 *
 * WHERE THEY COME FROM. A `yunmai` slug (`servers/yunmai` in the strad repo)
 * holds the account and serves one read, `list_weigh_ins`. This server reaches
 * it the way it reaches the food database: through core's flow-through
 * endpoint, as itself, with the grant in the checked-in config. It holds no
 * Yunmai credential.
 *
 * WHEN. On read: `get_body` syncs the range it was asked for before it answers,
 * so a weekly check-in always sees the morning's weigh-in, and there is no
 * schedule to run, miss or double. `sync_scale` does the same on request. A
 * failed sync never fails `get_body`: the body log answers from the sheet and
 * says the sync failed, and why.
 *
 * WHAT. Only what the scale produced. The sync asks for EVERY reading and
 * decides here, so a reading it leaves out is counted and its reason reported:
 * one typed into the Yunmai app (`source: "manual"`), or of unknown origin.
 * Which is which is the yunmai server's call, made on the device the reading
 * names (`servers/yunmai/shared/src/readings.ts`). Weight comes from every reading the scale took; body
 * fat only from one with an impedance reading. Every reading goes through
 * `importReadings`, the same path `import_scale_readings` takes: keyed
 * `yunmai:<metric>:<instant>`, so a sync re-run any number of times files a
 * reading once, and a reading deleted by hand stays deleted.
 */

import { ConfigError } from "./config.js";
import { addDays, type Ledger } from "./model.js";
import { ReachError, resultText, type ReachClient } from "./reach.js";
import type { StoreSession } from "./store.js";
// Types only: `tools.ts` imports this module, and a value import back would be a
// cycle that leaves a constant uninitialised when the built module loads.
import type { ImportResult, ToolContext } from "./tools.js";

/** The `source` every synced row carries. */
export const SCALE_SOURCE = "yunmai";
/** The read the grant names. */
export const SCALE_TOOL = "list_weigh_ins";
/** How long a range synced on read is taken as current, per process. */
export const SYNC_FRESH_MS = 5 * 60_000;
/** The longest range one sync asks for: list_weigh_ins answers at most this. */
export const MAX_SYNC_DAYS = 366;
/** After a failed sync on read, how long `get_body` reports it rather than retrying. */
export const SYNC_BACKOFF_MS = 5 * 60_000;
/** How long `get_body` waits for the scale before answering without it. */
export const ON_READ_TIMEOUT_MS = 8_000;

/** `importReadings` from `tools.ts`, passed in so this module needs no value import from it. */
export type Importer = (
  ctx: ToolContext,
  s: StoreSession,
  ledger: Ledger,
  source: string,
  readings: readonly unknown[],
) => Promise<ImportResult>;

const SCALE_SOURCES = new Set(["scale", "scale_no_impedance"]);

/** Which ranges this process has synced, and when. Per server instance. */
export interface ScaleSyncState {
  synced: Array<{ from: string; to: string; at: number }>;
  /** The last failed sync on read: reported, not retried, for `SYNC_BACKOFF_MS`. */
  failed?: { at: number; error: string };
  /** The sync on read in progress, which a concurrent read waits on rather than repeats. */
  inflight?: Promise<unknown>;
}

export function newScaleSyncState(): ScaleSyncState {
  return { synced: [] };
}

export interface ScaleSyncResult {
  status: "synced" | "current" | "failed";
  slug: string;
  from: string;
  to: string;
  imported?: number;
  already_imported?: number;
  /** How many readings the scale has for the range. */
  readings?: number;
  /** Set when the scale answered with only its newest readings: how many older ones were not seen. */
  not_seen?: number;
  /** Readings the scale did not produce (typed into the app, or of unknown origin): never filed. */
  not_from_scale?: number;
  /** Each reading left out, and why. At most `MAX_SKIPPED_LISTED`; `not_from_scale` is the full count. */
  skipped?: Array<{ taken_at: unknown; source: string; reason: string }>;
  rejected?: Array<{ taken_at: unknown; metric: unknown; reason: string }>;
  error?: string;
}

/** How many skipped readings a result lists by name. */
export const MAX_SKIPPED_LISTED = 20;

interface ScaleReading {
  taken_at?: unknown;
  source?: unknown;
  source_basis?: unknown;
  weight_kg?: unknown;
  body_fat_pct?: unknown;
}

interface Fetched {
  readings: ScaleReading[];
  /** How many the scale has for the range; more than `readings` when it truncated its answer. */
  count: number;
  truncated: boolean;
}

/** The scale's readings for a range, through the grant. */
async function fetchReadings(reach: ReachClient, slug: string, from: string, to: string): Promise<Fetched> {
  const name = `${slug}__${SCALE_TOOL}`;
  // Every reading, typed-in ones included: what is left out is decided, counted and reported here.
  const result = await reach.callTool(name, { from, to, include_manual: true });
  const text = resultText(result);
  if (result.isError) {
    if (/not granted|reach_not_granted|pinned/i.test(text)) throw new ReachError(name, text);
    throw new ScaleError(`The scale (${slug}) said: ${text || "an error with no text"}`);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ReachError(name, `expected JSON, got: ${text.slice(0, 200)}`);
  }
  const { readings, count, truncated } = body as { readings?: unknown; count?: unknown; truncated?: unknown };
  if (!Array.isArray(readings)) throw new ReachError(name, "the answer had no readings list");
  const listed = readings.filter((r): r is ScaleReading => !!r && typeof r === "object");
  return {
    readings: listed,
    count: typeof count === "number" && count >= listed.length ? count : listed.length,
    truncated: truncated !== undefined && truncated !== false,
  };
}

/** The scale answered, and said no. Its message is shown as-is. */
export class ScaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScaleError";
  }
}

/**
 * Sync `from`..`to` into the ledger the caller's session holds. Throws on any
 * failure; `get_body` catches, `sync_scale` reports.
 */
export async function syncScale(
  ctx: ToolContext,
  s: StoreSession,
  ledger: Ledger,
  importer: Importer,
  slug: string,
  from: string,
  to: string,
  timeoutMs?: number,
): Promise<ScaleSyncResult> {
  const reach = ctx.reach();
  let fetched: Fetched;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fetching = fetchReadings(reach, slug, from, to);
    fetched = timeoutMs
      ? await Promise.race([
          fetching,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new ScaleError(`The scale (${slug}) did not answer in ${timeoutMs / 1000}s.`)), timeoutMs);
          }),
        ])
      : await fetching;
    // A late answer to an abandoned call is dropped, never filed.
    fetching.catch(() => {});
  } finally {
    if (timer) clearTimeout(timer);
    await reach.close();
  }
  const readings = fetched.readings;
  const feed: Array<Record<string, unknown>> = [];
  const skipped: NonNullable<ScaleSyncResult["skipped"]> = [];
  for (const r of readings) {
    const source = String(r.source ?? "");
    if (!SCALE_SOURCES.has(source)) {
      const why = source === "manual" ? "typed into the scale's app, not taken on the scale" : `source ${JSON.stringify(source || "missing")} is not the scale's`;
      // The scale's own basis says why when it gives one; otherwise, this.
      skipped.push({ taken_at: r.taken_at ?? null, source: source || "missing", reason: typeof r.source_basis === "string" && r.source_basis ? r.source_basis : why });
      continue;
    }
    if (typeof r.weight_kg === "number") feed.push({ taken_at: r.taken_at, metric: "weight", value: r.weight_kg, unit: "kg" });
    if (source === "scale" && typeof r.body_fat_pct === "number") {
      feed.push({ taken_at: r.taken_at, metric: "body_fat", value: r.body_fat_pct, unit: "%" });
    }
  }
  const result = feed.length ? await importer(ctx, s, ledger, SCALE_SOURCE, feed) : null;
  return {
    status: "synced",
    slug,
    from,
    to,
    imported: result?.imported.length ?? 0,
    already_imported: result?.already_imported.length ?? 0,
    readings: fetched.count,
    ...(fetched.count > readings.length ? { not_seen: fetched.count - readings.length } : {}),
    not_from_scale: skipped.length,
    ...(skipped.length ? { skipped: skipped.slice(0, MAX_SKIPPED_LISTED) } : {}),
    ...(result?.rejected.length ? { rejected: result.rejected.map(({ taken_at, metric, reason }) => ({ taken_at, metric, reason })) } : {}),
  };
}

/** The range a sync for `from`..`to` asks for: nothing past today, nothing over the read's limit. */
export function syncRange(from: string, to: string, today: string): { from: string; to: string } | null {
  const end = to > today ? today : to;
  if (end < from) return null;
  const earliest = addDays(end, -(MAX_SYNC_DAYS - 1));
  return { from: from < earliest ? earliest : from, to: end };
}

/**
 * `get_body`'s sync. Never thrown — a failure is reported, not raised — and
 * bounded three ways: a covering range synced within `SYNC_FRESH_MS` is not
 * fetched again; a failure is reported without a retry for `SYNC_BACKOFF_MS`,
 * so a wrong password is not a sign-in attempt on every read; and the scale is
 * given `ON_READ_TIMEOUT_MS` before the read answers without it. A read that
 * arrives while another's sync is running waits for it rather than starting a
 * second.
 */
export async function syncOnRead(
  ctx: ToolContext,
  s: StoreSession,
  ledger: Ledger,
  importer: Importer,
  state: ScaleSyncState,
  slug: string,
  range: { from: string; to: string },
): Promise<ScaleSyncResult> {
  if (state.inflight) await state.inflight.catch(() => {});
  const now = ctx.now().getTime();
  state.synced = state.synced.filter((x) => now - x.at < SYNC_FRESH_MS);
  if (state.synced.some((x) => x.from <= range.from && x.to >= range.to)) {
    return { status: "current", slug, ...range };
  }
  if (state.failed && now - state.failed.at < SYNC_BACKOFF_MS) {
    const minutes = Math.ceil((SYNC_BACKOFF_MS - (now - state.failed.at)) / 60_000);
    return { status: "failed", slug, ...range, error: `${state.failed.error} Not retried on read for another ${minutes} min; sync_scale retries now.` };
  }
  const run = (async (): Promise<ScaleSyncResult> => {
    try {
      const result = await syncScale(ctx, s, ledger, importer, slug, range.from, range.to, ON_READ_TIMEOUT_MS);
      state.synced.push({ ...range, at: now });
      state.failed = undefined;
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const what =
        error instanceof ReachError
          ? `The scale could not be reached (${error.tool}): ${message}. If this says the tool is not granted, the slug's reaches: grant or the scale's reachableFrom: is missing.`
          : error instanceof ConfigError || error instanceof ScaleError
            ? message
            : `The scale sync failed: ${message}`;
      state.failed = { at: now, error: what };
      return { status: "failed", slug, ...range, error: what };
    }
  })();
  state.inflight = run;
  try {
    return await run;
  } finally {
    if (state.inflight === run) state.inflight = undefined;
  }
}
