/**
 * Wall clock ↔ instant in one IANA zone, with no library: Yunmai's times are a
 * phone's wall clock with no offset, and a reading has to leave this server as
 * an instant WITH its offset.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The wall clock in `timeZone` at `instant`, as its parts. */
function wallParts(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute"), s: get("second") };
}

/** The zone's offset from UTC at `instant`, in minutes (Los Angeles in winter: -480). */
export function offsetMinutes(instant: number, timeZone: string): number {
  const p = wallParts(instant, timeZone);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return Math.round((asUtc - Math.floor(instant / 1000) * 1000) / 60_000);
}

/**
 * The instant a wall-clock time in `timeZone` names. In a repeated hour (the
 * autumn change) it is the earlier one; in a skipped hour (spring) the clock
 * is read as standard time — the same choice `java.text.SimpleDateFormat` makes,
 * which is how the app reads these times.
 */
export function wallToInstant(date: string, time: string, timeZone: string): number {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi, s] = time.split(":").map(Number);
  const naive = Date.UTC(y, mo - 1, d, h, mi, s || 0);
  // The zone's offset two days either side. Offset changes are months apart, so
  // the two straddle at most one, and one of them is the offset in force unless
  // the wall time falls in the hour that change skips or repeats. (Half a day is
  // not enough: at +12 or +13 it lands past the change, as Auckland's does.)
  const before = offsetMinutes(naive - 172_800_000, timeZone);
  const after = offsetMinutes(naive + 172_800_000, timeZone);
  const fits = (offset: number) => {
    const at = naive - offset * 60_000;
    const p = wallParts(at, timeZone);
    return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) === naive ? at : null;
  };
  const candidates = [fits(before), fits(after)].filter((x): x is number => x !== null);
  // Repeated hour: the earlier instant. Skipped hour: none fits, so read it at the
  // offset before the change, which lands it an hour later on the new clock.
  return candidates.length ? Math.min(...candidates) : naive - before * 60_000;
}

/** `2026-12-06T07:05:11-08:00`: the instant, written on the zone's clock. */
export function isoWithOffset(instant: number, timeZone: string): string {
  const off = offsetMinutes(instant, timeZone);
  const local = new Date(Math.floor(instant / 1000) * 1000 + off * 60_000).toISOString().slice(0, 19);
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  return `${local}${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

/** Today's date on the zone's clock. */
export function todayIn(timeZone: string, now: number): string {
  const p = wallParts(now, timeZone);
  return `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}
