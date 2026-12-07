/**
 * A Yunmai weigh-in row, as a reading. The field names are the app's own
 * (`com.yunmai.scaleen.common.x#d`, which parses `scale/list.json`'s `rows`).
 *
 * NOTHING IS INVENTED. Yunmai fills a metric it did not measure with 0, so a 0
 * is reported as null, never as a measurement. Values are passed through as
 * Yunmai sends them; the units are the ones the app displays them in.
 *
 * WHO PRODUCED IT — decided by the DEVICE first, `dataType` second.
 *
 * A weight typed into the app is stamped with a placeholder device and nothing
 * else: `UserInfoPopupWindow#a0` (`ui/dialog/u.java`) builds it from
 * `MainDataUtil#a` (`common/y.java`), which sets `deviceName` to
 * "YUNMAI-UNKOWN" (sic), the MAC to `00:00:00:00:00:10` and `deviceNo` to
 * `100000000000000`. Every weigh-in a scale takes carries that scale's own
 * name. So a row naming a real device is the scale's, and a row carrying the
 * placeholder is typed in, whatever its `dataType` says.
 *
 * `dataType` is NOT sent by the app: no upload body carries it
 * (`WeightBatchVo` has no such field), so Yunmai's server sets it. The app
 * reads it back into its `EnumDataSource` (`common/x#d`), where 0 is a normal
 * weigh-in, 1 one with no impedance reading, 2 a profile under 18 and 3
 * "manually added" — but the server was seen to send 3 for a Wi-Fi scale's
 * weigh-in (`YUNMAI-SIGNAL-H1WS`, claimed in the app through
 * `comfirm-accurate`/`comfirm-fuzzy`). So it decides only what the device does
 * not, and whether the composition can be trusted:
 *
 *   device is real          dataType 0 or 2 (or absent)  → scale
 *                           dataType 1                   → scale_no_impedance
 *                           any other, with a body fat   → scale
 *                           any other, without one       → scale_no_impedance
 *   device is the placeholder (any of its three marks,  → manual
 *   the name in either spelling, the MAC however written)
 *   no device at all        dataType 0 or 2 (or absent)  → scale
 *                           dataType 1                   → scale_no_impedance
 *                           dataType 3                   → manual (no scale is named)
 *                           anything else                → unknown
 *
 * `source_basis` on every reading says which line applied. A `manual` or
 * `unknown` reading is never treated as the scale's.
 */

import { isoWithOffset, wallToInstant } from "./time.js";

export const SOURCES = ["scale", "scale_no_impedance", "manual", "unknown"] as const;
export type Source = (typeof SOURCES)[number];

/** The placeholder device `MainDataUtil#a` stamps on a weight typed into the app. */
export const PLACEHOLDER_DEVICE = { name: "YUNMAI-UNKOWN", mac: "00:00:00:00:00:10", deviceNo: "100000000000000" } as const;

export interface Reading {
  /** Yunmai's own row id (`objRow`). */
  yunmai_id: number | null;
  /** The instant, on the configured zone's clock, with its offset. */
  taken_at: string;
  date: string;
  time: string;
  source: Source;
  /** Why `source` is what it is: which field decided it. */
  source_basis: string;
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

function text(v: unknown): string {
  return v === undefined || v === null ? "" : String(v).trim();
}

const PLACEHOLDER_NAME_RE = /^YUNMAI-UNK(?:N)?OWN$/i;
/** What a missing device name looks like after a trip through Java's string formatting. */
const NO_DEVICE = new Set(["", "null", "undefined", "unknown", "none"]);

function hexOnly(v: unknown): string {
  return text(v).toLowerCase().replace(/[^0-9a-f]/g, "");
}

interface Origin {
  source: Source;
  basis: string;
  /** Whether the row's body composition is used. */
  composition: boolean;
}

function sourceOf(row: Record<string, unknown>): Origin {
  // An ABSENT dataType is 0: the app reads it with `optString("dataType", "0")`
  // (`com.yunmai.scaleen.common.x#d`). Present but empty is not a value it knows.
  const dataType = row.dataType === undefined || row.dataType === null ? "0" : text(row.dataType);
  const rawDevice = text(row.deviceName);
  const device = NO_DEVICE.has(rawDevice.toLowerCase()) ? "" : rawDevice;
  const placeholder =
    PLACEHOLDER_NAME_RE.test(device) ||
    hexOnly(row.macNo) === hexOnly(PLACEHOLDER_DEVICE.mac) ||
    text(row.deviceNo) === PLACEHOLDER_DEVICE.deviceNo;
  if (placeholder) {
    return { source: "manual", basis: "typed into the app: the placeholder device the app stamps on a hand entry", composition: false };
  }
  if (device) {
    if (dataType === "0" || dataType === "2") return { source: "scale", basis: `taken on ${device}`, composition: true };
    if (dataType === "1") {
      return { source: "scale_no_impedance", basis: `taken on ${device}; dataType 1, no impedance reading`, composition: false };
    }
    // Yunmai's server sends 3 (and may send others) for a scale's weigh-in, so
    // the row itself says whether the scale measured a body composition.
    if (num(row.fat) !== null) {
      return { source: "scale", basis: `taken on ${device}; dataType ${dataType || "empty"}, with a body-fat reading`, composition: true };
    }
    return {
      source: "scale_no_impedance",
      basis: `taken on ${device}; dataType ${dataType || "empty"}, no body-fat reading, so weight only`,
      composition: false,
    };
  }
  switch (dataType) {
    case "0":
    case "2":
      return { source: "scale", basis: `no device named; dataType ${dataType}`, composition: true };
    case "1":
      return { source: "scale_no_impedance", basis: "no device named; dataType 1, no impedance reading", composition: false };
    case "3":
      return {
        source: "manual",
        basis: "no device named; dataType 3 (Yunmai also sends 3 for a Wi-Fi scale's weigh-in, but this row names no scale)",
        composition: false,
      };
    default:
      return { source: "unknown", basis: `no device named; dataType ${dataType || "empty"} is not one the app knows`, composition: false };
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
  const { source, basis, composition } = sourceOf(row);
  const c = (v: unknown) => (composition ? num(v) : null);
  const visceral = num(row.visFat) ?? num(row.visceraFat);
  const id = Number(row.objRow);
  return {
    yunmai_id: Number.isInteger(id) && id > 0 ? id : null,
    taken_at: isoWithOffset(instant, timeZone),
    date,
    time: clock.slice(0, 5),
    source,
    source_basis: basis,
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
    device: NO_DEVICE.has(text(row.deviceName).toLowerCase()) ? null : text(row.deviceName),
  };
}

/** The scale's own readings: not typed in, not of unknown origin. */
export function fromScale(r: Reading): boolean {
  return r.source === "scale" || r.source === "scale_no_impedance";
}
