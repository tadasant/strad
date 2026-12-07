/**
 * A Yunmai weigh-in row, as a reading. The field names are the app's own
 * (`com.yunmai.scaleen.common.x#d`, which parses `scale/list.json`'s `rows`).
 *
 * NOTHING IS INVENTED. Yunmai fills a metric it did not measure with 0, so a 0
 * is reported as null, never as a measurement. Values are passed through as
 * Yunmai sends them; the units are the ones the app displays them in.
 *
 * WHO PRODUCED IT. `dataType` is the app's `EnumDataSource`:
 *   0  TYPE_DEFAULT          a normal weigh-in on the scale
 *   1  TYPE_RESISTANCE_ZERO  on the scale, but no impedance reading (shoes on,
 *                            say): the weight is real, the body composition is not
 *   2  TYPE_YOUNG            on the scale, for a profile under 18
 *   3  TYPE_MANUALLY_ADD     typed into the app by hand — not the scale's
 * So `source` is `scale` for 0 and 2, `scale_no_impedance` for 1, and `manual`
 * for 3. An unknown value is `unknown`, and is never treated as the scale's.
 */

import { isoWithOffset, wallToInstant } from "./time.js";

export const SOURCES = ["scale", "scale_no_impedance", "manual", "unknown"] as const;
export type Source = (typeof SOURCES)[number];

export interface Reading {
  /** Yunmai's own row id (`objRow`). */
  yunmai_id: number | null;
  /** The instant, on the configured zone's clock, with its offset. */
  taken_at: string;
  date: string;
  time: string;
  source: Source;
  weight_kg: number | null;
  body_fat_pct: number | null;
  bmi: number | null;
  muscle_pct: number | null;
  skeletal_muscle_pct: number | null;
  water_pct: number | null;
  protein_pct: number | null;
  bone_mass_kg: number | null;
  visceral_fat: number | null;
  bmr_kcal: number | null;
  body_age: number | null;
  device: string | null;
}

const CREATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/;

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

function sourceOf(dataType: unknown): Source {
  // An ABSENT dataType is 0: the app reads it with `optString("dataType", "0")`
  // (`com.yunmai.scaleen.common.x#d`). Present but empty is not a value it knows.
  switch (dataType === undefined || dataType === null ? "0" : String(dataType).trim()) {
    case "0":
    case "2":
      return "scale";
    case "1":
      return "scale_no_impedance";
    case "3":
      return "manual";
    default:
      return "unknown";
  }
}

/** A row as a reading, or null when it has no usable time or weight. */
export function readingFrom(row: Record<string, unknown>, timeZone: string): Reading | null {
  const m = CREATE_TIME_RE.exec(String(row.createTime ?? "").trim());
  if (!m) return null;
  const weight = num(row.weight);
  if (weight === null) return null;
  const [, date, clock] = m;
  const instant = wallToInstant(date, clock, timeZone);
  const source = sourceOf(row.dataType);
  // With no impedance there is no body composition, whatever the row says.
  const composition = source === "scale";
  const c = (v: unknown) => (composition ? num(v) : null);
  const visceral = num(row.visFat) ?? num(row.visceraFat);
  const id = Number(row.objRow);
  return {
    yunmai_id: Number.isInteger(id) && id > 0 ? id : null,
    taken_at: isoWithOffset(instant, timeZone),
    date,
    time: clock.slice(0, 5),
    source,
    weight_kg: weight,
    body_fat_pct: c(row.fat),
    bmi: num(row.bmi),
    muscle_pct: c(row.muscle),
    skeletal_muscle_pct: c(row.skeletalMuscle),
    water_pct: c(row.water),
    protein_pct: c(row.protein),
    bone_mass_kg: c(row.bone),
    visceral_fat: composition ? visceral : null,
    bmr_kcal: c(row.bmr),
    body_age: c(row.somaAge),
    device: String(row.deviceName ?? "").trim() || null,
  };
}

/** The scale's own readings: not typed in, not of unknown origin. */
export function fromScale(r: Reading): boolean {
  return r.source === "scale" || r.source === "scale_no_impedance";
}
