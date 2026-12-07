/**
 * The tool: one read. Yunmai has a weight list and nothing an agent needs to
 * change, so this server writes nothing.
 */

import type { YunmaiConfig } from "./config.js";
import type { YunmaiClient } from "./client.js";
import { fromScale, readingFrom, SOURCES, type Reading } from "./readings.js";
import { addDays, isDate, todayIn, wallToInstant } from "./time.js";

/** The caller's input was wrong. Its message is shown as-is. */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

export interface ToolContext {
  client: YunmaiClient;
  config: YunmaiConfig;
  now: () => number;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

/** The longest window one call answers. */
export const MAX_DAYS = 366;
export const DEFAULT_DAYS = 14;
/** One call's ceiling on readings; past it the result says so and how to ask for less. */
export const MAX_READINGS = 1000;

function optDate(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || !isDate(v.trim())) throw new InputError(`${key} must be a date, YYYY-MM-DD; got ${JSON.stringify(v)}.`);
  return v.trim();
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

const listWeighIns: ToolDefinition = {
  name: "list_weigh_ins",
  description:
    "List the Yunmai smart scale's weigh-ins for one account over a date range, newest last, with the " +
    "body composition the scale measured. Each reading: {yunmai_id, taken_at (ISO 8601 with offset), date, " +
    "time, source, source_basis, weight_kg, body_fat_pct, bmi, muscle_pct, skeletal_muscle_pct, water_pct, protein_pct, " +
    "bone_mass_kg, visceral_fat (a level, 1–59), bmr_kcal, body_age, device}. A metric the scale did not " +
    "measure is null, never 0 or an estimate. `source` says who produced the reading: \"scale\" (a weigh-in " +
    "on the scale, with its body composition), \"scale_no_impedance\" (on the scale with no " +
    "body-composition reading — shoes on, say, or a Wi-Fi scale's weight-only reading: the weight is real and " +
    "every composition metric is null), \"manual\" (typed into the app by hand) or \"unknown\" (names no " +
    "scale and carries a data type the app does not know). The device decides first: a reading naming a real scale is the scale's, and the " +
    "app stamps a hand entry with a placeholder device; `source_basis` says which applied. Dates are on the account's clock (the server's YUNMAI_TZ). `from` and `to` " +
    "are inclusive, YYYY-MM-DD; the default is the last 14 days, at most 366 per call. " +
    "`include_manual: false` leaves out readings typed into the app. Example result: {from: " +
    "\"2026-11-30\", to: \"2026-12-06\", time_zone: \"America/Los_Angeles\", count: 1, readings: " +
    "[{yunmai_id: 81234, taken_at: \"2026-12-06T07:05:11-08:00\", date: \"2026-12-06\", time: \"07:05\", " +
    "source: \"scale\", source_basis: \"taken on YUNMAI-ISM2\", weight_kg: 82.3, body_fat_pct: 21.3, …}]}. Use it to read weight trends and body " +
    "composition; the diet-tracker body log imports the scale's weigh-ins from here on its own.",
  inputSchema: {
    type: "object",
    properties: {
      from: { type: "string", description: "First day, YYYY-MM-DD, inclusive. Default: 13 days before `to`." },
      to: { type: "string", description: "Last day, YYYY-MM-DD, inclusive. Default: today on the account's clock." },
      include_manual: { type: "boolean", description: "List readings typed into the app by hand. Default true." },
    },
    additionalProperties: false,
  },
  annotations: { title: "List Yunmai weigh-ins", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  handler: async (args, ctx) => {
    const tz = ctx.config.timeZone;
    const to = optDate(args, "to") ?? todayIn(tz, ctx.now());
    const from = optDate(args, "from") ?? addDays(to, -(DEFAULT_DAYS - 1));
    if (to < from) throw new InputError(`to (${to}) is before from (${from}).`);
    const span = daysBetween(from, to) + 1;
    if (span > MAX_DAYS) throw new InputError(`That is ${span} days; list_weigh_ins answers at most ${MAX_DAYS} per call.`);
    const includeManual = args.include_manual === undefined ? true : args.include_manual;
    if (typeof includeManual !== "boolean") throw new InputError("include_manual must be true or false.");

    // Yunmai lists everything from `startTime` on; the end of the range is filtered here.
    const rows = await ctx.client.listWeightRows(wallToInstant(from, "00:00:00", tz) / 1000);
    const seen = new Set<string>();
    const readings: Reading[] = [];
    let unreadable = 0;
    for (const row of rows) {
      const r = readingFrom(row, tz);
      if (!r) {
        unreadable += 1;
        continue;
      }
      if (r.date < from || r.date > to) continue;
      if (!includeManual && r.source === "manual") continue;
      // Yunmai can send a row twice (the app de-duplicates on the time); so does this.
      const key = `${r.taken_at}|${r.weight_kg}`;
      if (seen.has(key)) continue;
      seen.add(key);
      readings.push(r);
    }
    // By instant: offsets differ across a clock change, so the strings do not sort.
    readings.sort((a, b) => Date.parse(a.taken_at) - Date.parse(b.taken_at) || (a.yunmai_id ?? 0) - (b.yunmai_id ?? 0));
    const truncated = readings.length > MAX_READINGS;
    const shown = truncated ? readings.slice(-MAX_READINGS) : readings;
    const bySource = Object.fromEntries(SOURCES.map((s) => [s, readings.filter((r) => r.source === s).length]));
    return {
      from,
      to,
      time_zone: tz,
      count: readings.length,
      from_scale: readings.filter(fromScale).length,
      by_source: bySource,
      ...(unreadable ? { unreadable_rows: unreadable } : {}),
      ...(truncated ? { truncated: `Showing the newest ${MAX_READINGS} of ${readings.length}; ask for a shorter range.` } : {}),
      readings: shown,
    };
  },
};

export const TOOLS: ToolDefinition[] = [listWeighIns];
export const TOOL_NAMES = TOOLS.map((t) => t.name);
