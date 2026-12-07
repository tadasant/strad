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
 * WHAT. Only what the scale produced. A reading typed into the Yunmai app is
 * left out (`include_manual: false`, and `source` checked again here), and so is
 * one of unknown origin. Weight comes from every reading the scale took; body
 * fat only from one with an impedance reading. Every reading goes through
 * `importReadings`, the same path `import_scale_readings` takes: keyed
 * `yunmai:<metric>:<instant>`, so a sync re-run any number of times files a
 * reading once, and a reading deleted by hand stays deleted.
 */

import { ConfigError } from "./config.js";
import { addDays, type Ledger } from "./model.js";
import { ReachError, resultText, type ReachClient } from "./reach.js";
import type { StoreSession } from "./store.js";
import { importReadings, type ToolContext } from "./tools.js";

/** The `source` every synced row carries. */
export const SCALE_SOURCE = "yunmai";
/** The read the grant names. */
export const SCALE_TOOL = "list_weigh_ins";
/** How long a range synced on read is taken as current, per process. */
export const SYNC_FRESH_MS = 5 * 60_000;
/** The longest range one sync asks for: list_weigh_ins answers at most this. */
export const MAX_SYNC_DAYS = 366;

const SCALE_SOURCES = new Set(["scale", "scale_no_impedance"]);

/** Which ranges this process has synced, and when. Per server instance. */
export interface ScaleSyncState {
  synced: Array<{ from: string; to: string; at: number }>;
}

export interface ScaleSyncResult {
  status: "synced" | "current" | "failed";
  slug: string;
  from: string;
  to: string;
  imported?: number;
  already_imported?: number;
  /** Readings the scale did not produce (typed into the app, or of unknown origin): never filed. */
  not_from_scale?: number;
  rejected?: Array<{ taken_at: unknown; metric: unknown; reason: string }>;
  error?: string;
}

interface ScaleReading {
  taken_at?: unknown;
  source?: unknown;
  weight_kg?: unknown;
  body_fat_pct?: unknown;
}

/** The scale's readings for a range, through the grant. */
async function fetchReadings(reach: ReachClient, slug: string, from: string, to: string): Promise<ScaleReading[]> {
  const name = `${slug}__${SCALE_TOOL}`;
  const result = await reach.callTool(name, { from, to, include_manual: false });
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
  const readings = (body as { readings?: unknown }).readings;
  if (!Array.isArray(readings)) throw new ReachError(name, "the answer had no readings list");
  return readings.filter((r): r is ScaleReading => !!r && typeof r === "object");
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
  slug: string,
  from: string,
  to: string,
): Promise<ScaleSyncResult> {
  const reach = ctx.reach();
  let readings: ScaleReading[];
  try {
    readings = await fetchReadings(reach, slug, from, to);
  } finally {
    await reach.close();
  }
  const feed: Array<Record<string, unknown>> = [];
  let notFromScale = 0;
  for (const r of readings) {
    const source = String(r.source ?? "");
    if (!SCALE_SOURCES.has(source)) {
      notFromScale += 1;
      continue;
    }
    if (typeof r.weight_kg === "number") feed.push({ taken_at: r.taken_at, metric: "weight", value: r.weight_kg, unit: "kg" });
    if (source === "scale" && typeof r.body_fat_pct === "number") {
      feed.push({ taken_at: r.taken_at, metric: "body_fat", value: r.body_fat_pct, unit: "%" });
    }
  }
  const result = feed.length ? await importReadings(ctx, s, ledger, SCALE_SOURCE, feed) : null;
  return {
    status: "synced",
    slug,
    from,
    to,
    imported: result?.imported.length ?? 0,
    already_imported: result?.already_imported.length ?? 0,
    not_from_scale: notFromScale,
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
 * `get_body`'s sync: skipped when this process synced a covering range within
 * `SYNC_FRESH_MS`, and never thrown — a failure is reported, not raised.
 */
export async function syncOnRead(
  ctx: ToolContext,
  s: StoreSession,
  ledger: Ledger,
  state: ScaleSyncState,
  slug: string,
  range: { from: string; to: string },
): Promise<ScaleSyncResult> {
  const now = ctx.now().getTime();
  state.synced = state.synced.filter((x) => now - x.at < SYNC_FRESH_MS);
  if (state.synced.some((x) => x.from <= range.from && x.to >= range.to)) {
    return { status: "current", slug, ...range };
  }
  try {
    const result = await syncScale(ctx, s, ledger, slug, range.from, range.to);
    state.synced.push({ ...range, at: now });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const what =
      error instanceof ReachError
        ? `The scale could not be reached (${error.tool}): ${message}. If this says the tool is not granted, the slug's reaches: grant or the scale's reachableFrom: is missing.`
        : error instanceof ConfigError || error instanceof ScaleError
          ? message
          : `The scale sync failed: ${message}`;
    return { status: "failed", slug, ...range, error: what };
  }
}
