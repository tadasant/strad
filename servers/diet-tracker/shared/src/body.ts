/**
 * The body log's read side: daily weight, weekly averages, tape measurements
 * and whether a week has its progress photos. Pure, like `diary.ts`: it takes a
 * `Ledger` and returns plain data.
 *
 * NOTHING IS INVENTED. A day with no weigh-in has no weight, not an
 * interpolated one; a week with no weigh-in has no average; a change is only
 * reported between two numbers that exist. Values are stored in the unit they
 * were given in and converted only for output.
 *
 *   - A day's weight is the MEAN of that day's weigh-ins. Every reading is
 *     listed too, with its time, so a reader who wants the morning weigh-in
 *     has it.
 *   - A week's average weight is the mean of its DAILY weights, so a day
 *     weighed three times counts once.
 *   - Body fat works the same way, in percent.
 *   - A tape measurement is reported as the latest one in the week, not an
 *     average: they are taken occasionally, and two in a week is a re-take.
 */

import {
  LENGTH_METRICS,
  POSES,
  addDays,
  isDate,
  isTime,
  round1,
  type LengthUnit,
  type Ledger,
  type Measurement,
  type Metric,
  type Photo,
  type Pose,
  type WeightUnit,
} from "./model.js";

export const KG_PER_LB = 0.45359237;
export const CM_PER_IN = 2.54;

/** The longest window `get_body` answers in one call, like `get_log`. */
export const MAX_BODY_DAYS = 366;

export const WEEK_STARTS = ["monday", "sunday"] as const;
export type WeekStart = (typeof WEEK_STARTS)[number];

export function convertWeight(value: number, from: WeightUnit, to: WeightUnit): number {
  if (from === to) return value;
  return from === "kg" ? value / KG_PER_LB : value * KG_PER_LB;
}

export function convertLength(value: number, from: LengthUnit, to: LengthUnit): number {
  if (from === to) return value;
  return from === "cm" ? value / CM_PER_IN : value * CM_PER_IN;
}

/** A measurement's value in the units asked for. Body fat is always percent. */
function valueIn(m: Measurement, units: BodyUnits): number {
  if (m.metric === "weight") return convertWeight(m.value, m.unit as WeightUnit, units.weight);
  if (m.metric === "body_fat") return m.value;
  return convertLength(m.value, m.unit as LengthUnit, units.length);
}

export interface BodyUnits {
  weight: WeightUnit;
  length: LengthUnit;
}

/**
 * The units a read reports in when the caller names none: the unit of the most
 * recently written weigh-in (and tape measurement), else kg and cm. The scale's
 * own unit, in other words, without a setting to keep in step with it.
 */
export function defaultUnits(ledger: Ledger): BodyUnits {
  let weight: Measurement | undefined;
  let length: Measurement | undefined;
  for (const m of ledger.liveMeasurements()) {
    if (m.metric === "weight" && (!weight || later(m, weight))) weight = m;
    if ((LENGTH_METRICS as readonly Metric[]).includes(m.metric) && (!length || later(m, length))) length = m;
  }
  return {
    weight: (weight?.unit as WeightUnit | undefined) ?? "kg",
    length: (length?.unit as LengthUnit | undefined) ?? "cm",
  };
}

/** Later by date, then time, then when it was written. */
function later(a: Measurement, b: Measurement): boolean {
  return (
    a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.written_at.localeCompare(b.written_at)
  ) > 0;
}

function byTime(a: Measurement, b: Measurement): number {
  return a.time.localeCompare(b.time) || a.written_at.localeCompare(b.written_at) || a.id.localeCompare(b.id);
}

function mean(xs: readonly number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

const r1 = (n: number | null): number | null => (n === null ? null : round1(n));

/** The first day of the week `date` is in. */
export function weekStartOf(date: string, start: WeekStart): string {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  const back = start === "sunday" ? dow : (dow + 6) % 7;
  return addDays(date, -back);
}

export function measurementOut(m: Measurement, units: BodyUnits) {
  const unit = m.metric === "weight" ? units.weight : m.metric === "body_fat" ? "%" : units.length;
  return {
    id: m.id,
    rev: m.rev,
    date: m.date,
    time: m.time || null,
    metric: m.metric,
    value: round1(valueIn(m, units)),
    unit,
    // The reading as it was recorded, when the output converted it.
    ...(m.unit !== unit ? { recorded: { value: m.value, unit: m.unit } } : {}),
    source: m.source || null,
    note: m.note || null,
    deleted: m.deleted,
  };
}

export function photoOut(p: Photo) {
  return { id: p.id, rev: p.rev, date: p.date, pose: p.pose, link: p.link, note: p.note || null, deleted: p.deleted };
}

/** Which poses a set of photos covers, and whether that is all three. */
export function photoSet(photos: readonly Photo[]): Record<Pose, boolean> & { complete: boolean; count: number } {
  const has = (pose: Pose) => photos.some((p) => p.pose === pose);
  const poses = Object.fromEntries(POSES.map((p) => [p, has(p)])) as Record<Pose, boolean>;
  return { ...poses, complete: POSES.every(has), count: photos.length };
}

interface DayData {
  date: string;
  measurements: Measurement[];
  photos: Photo[];
}

function dailyMean(day: DayData, metric: Metric, units: BodyUnits): number | null {
  return mean(day.measurements.filter((m) => m.metric === metric).map((m) => valueIn(m, units)));
}

export function bodyView(
  ledger: Ledger,
  from: string,
  to: string,
  opts: { units?: Partial<BodyUnits>; weekStart?: WeekStart } = {},
) {
  const units: BodyUnits = { ...defaultUnits(ledger), ...stripUndefined(opts.units ?? {}) };
  const weekStart = opts.weekStart ?? "monday";

  const byDate = new Map<string, DayData>();
  const dayOf = (date: string) => {
    let d = byDate.get(date);
    if (!d) byDate.set(date, (d = { date, measurements: [], photos: [] }));
    return d;
  };
  for (const m of ledger.liveMeasurements()) if (m.date >= from && m.date <= to) dayOf(m.date).measurements.push(m);
  for (const p of ledger.livePhotos()) if (p.date >= from && p.date <= to) dayOf(p.date).photos.push(p);
  const dates = [...byDate.keys()].sort();

  // Only days with something recorded: a year of mostly-empty days is noise.
  const days = dates.map((date) => {
    const d = byDate.get(date)!;
    d.measurements.sort(byTime);
    const tape = Object.fromEntries(
      LENGTH_METRICS.flatMap((metric) => {
        const last = d.measurements.filter((m) => m.metric === metric).at(-1);
        return last ? [[metric, round1(valueIn(last, units))]] : [];
      }),
    );
    return {
      date,
      weight: r1(dailyMean(d, "weight", units)),
      weigh_ins: d.measurements.filter((m) => m.metric === "weight").length,
      body_fat_pct: r1(dailyMean(d, "body_fat", units)),
      measurements: tape,
      photos: d.photos.length ? photoSet(d.photos) : null,
      records: d.measurements.map((m) => measurementOut(m, units)),
      photo_records: d.photos.map(photoOut),
    };
  });

  // Weeks: every week the range touches, empty ones included, so a missed
  // weigh-in week or photo set shows as one. A week the range cuts is `partial`.
  const weeks = [];
  let previous: number | null = null;
  for (let ws = weekStartOf(from, weekStart); ws <= to; ws = addDays(ws, 7)) {
    const we = addDays(ws, 6);
    const lo = ws < from ? from : ws;
    const hi = we > to ? to : we;
    const inWeek = dates.filter((d) => d >= lo && d <= hi).map((d) => byDate.get(d)!);
    const dailyWeights = inWeek.map((d) => dailyMean(d, "weight", units)).filter((x): x is number => x !== null);
    const dailyFat = inWeek.map((d) => dailyMean(d, "body_fat", units)).filter((x): x is number => x !== null);
    const avg = mean(dailyWeights);
    const tape: Record<string, { value: number; date: string }> = {};
    for (const metric of LENGTH_METRICS) {
      const last = inWeek.flatMap((d) => d.measurements.filter((m) => m.metric === metric)).at(-1);
      if (last) tape[metric] = { value: round1(valueIn(last, units)), date: last.date };
    }
    const photos = inWeek.flatMap((d) => d.photos);
    weeks.push({
      week_start: ws,
      week_end: we,
      ...(lo !== ws || hi !== we ? { partial: true } : {}),
      days_weighed: dailyWeights.length,
      average_weight: r1(avg),
      // Against the previous week IN THIS RANGE that had a weigh-in.
      change_vs_previous_week: avg !== null && previous !== null ? round1(avg - previous) : null,
      average_body_fat_pct: r1(mean(dailyFat)),
      measurements: tape,
      photos: photoSet(photos),
    });
    if (avg !== null) previous = avg;
  }

  const weighed = days.filter((d) => d.weight !== null);
  const first = weighed[0];
  const last = weighed.at(-1);
  const latest: Record<string, { value: number; date: string }> = {};
  for (const d of days) for (const [metric, value] of Object.entries(d.measurements)) latest[metric] = { value, date: d.date };
  const weeksWithWeight = weeks.filter((w) => w.average_weight !== null);

  return {
    from,
    to,
    units: { weight: units.weight, length: units.length, body_fat: "%" },
    week_start: weekStart,
    days,
    weeks,
    summary: {
      days_in_range: daysIn(from, to),
      days_weighed: weighed.length,
      first_weight: first ? { date: first.date, weight: first.weight } : null,
      last_weight: last ? { date: last.date, weight: last.weight } : null,
      change: first && last && first !== last ? round1(last.weight! - first.weight!) : null,
      average_weight: r1(mean(weighed.map((d) => d.weight!))),
      // First and last WEEKLY average, which a single heavy or light day moves far less.
      weekly_average_change:
        weeksWithWeight.length >= 2
          ? round1(weeksWithWeight.at(-1)!.average_weight! - weeksWithWeight[0].average_weight!)
          : null,
      latest_measurements: latest,
      weeks: weeks.length,
      weeks_with_complete_photos: weeks.filter((w) => w.photos.complete).length,
      day_weight_rule: "a day's weight is the mean of its weigh-ins; a week's average is the mean of its daily weights",
    },
  };
}

function daysIn(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

// ---------------------------------------------------------------------------
// Imports from a device feed (`import_scale_readings`).

/** The sources an import may name: a short lowercase word, such as "yunmai". */
export const IMPORT_SOURCE_RE = /^[a-z][a-z0-9-]{1,23}$/;

/**
 * `taken_at` as an importer sends it: an ISO 8601 date-time WITH its UTC
 * offset (`Z` counts), e.g. `2026-12-06T07:12:03-08:00` — what an iOS Shortcut's
 * "Format Date → ISO 8601" produces from a Health sample's start date.
 */
const TAKEN_AT_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

export interface TakenAt {
  /** The date and time on the wall clock at the offset the reading carries. */
  date: string;
  time: string;
  /** The instant, in UTC, to the second: `20261206T151203Z`. The import key. */
  key: string;
  instant: Date;
}

/**
 * Parse an import's `taken_at`. The reading is filed under the date and time at
 * the offset it carries — not the diary's time zone. An iOS Shortcut formats a
 * sample at the phone's offset when it SENDS it, so a reading first sent after
 * the phone changed zones is filed at the new zone's wall clock; the key is the
 * UTC instant either way, so a re-send never doubles it. A timestamp with no
 * offset is refused: its instant, and so its key, would be a guess.
 */
export function parseTakenAt(s: string): TakenAt | string {
  const m = TAKEN_AT_RE.exec(s.trim());
  if (!m) {
    return `taken_at must be an ISO 8601 date-time with its UTC offset, like 2026-12-06T07:12:03-08:00; got ${JSON.stringify(s.slice(0, 40))}.`;
  }
  const [, date, hh, mm] = m;
  const time = `${hh}:${mm}`;
  const instant = new Date(s.trim());
  if (!isDate(date) || !isTime(time) || Number.isNaN(instant.getTime())) {
    return `taken_at ${JSON.stringify(s.slice(0, 40))} is not a real date and time.`;
  }
  const key = instant.toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
  return { date, time, key, instant };
}

/**
 * The row id an imported reading is stored under: the source, the metric and
 * the instant. Deterministic, so the same reading sent twice is the same row,
 * and readable in the sheet. Fits the 64-character id rule.
 */
export function importId(source: string, metric: Metric, key: string): string {
  return `${source}:${metric}:${key}`;
}
