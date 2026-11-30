/**
 * The diary's data model, and the one fold that turns stored rows into state.
 *
 * GRAMS EVERYWHERE; kcal is always derived (4 P + 4 C + 9 F + 7 A) and never an
 * input. An entry's macros are a SNAPSHOT taken when it was logged, so editing a
 * food later never rewrites history.
 *
 * EVERY TAB IS APPEND-ONLY. Nothing here ever rewrites a row in place, because
 * in-place edits on a sheet need a row lookup and a read-modify-write, and an
 * append is atomic:
 *
 *   - `Entries`: an id's HIGHEST `rev` wins. A delete is a tombstone row
 *     (`deleted` true) at a higher rev, and undoing it is another row above
 *     that. Two rows with the same id AND rev — a retried append — fold to the
 *     one with the later `written_at`.
 *   - `Foods`: the row with the latest `updated_at` for an id wins.
 *   - `Goals`: dated. The goal for a day is the latest `effective_from` at or
 *     before it; two rows for one `effective_from` resolve to the later `set_at`.
 *   - `Recipes`: the last row for an id wins (nothing writes it yet).
 *
 * TIMESTAMPS, NOT ROW ORDER, decide every tie. A row's position is not
 * trustworthy: Sheets appends after the table it detects from the header, and a
 * person clearing a row's contents ends that table, so a later append can land
 * ABOVE older rows. Equal timestamps (a hand-added row with none) fall back to
 * the later row.
 */

export const SLOTS = ["breakfast", "lunch", "dinner", "snack"] as const;
export type Slot = (typeof SLOTS)[number];

export const ENTRY_KINDS = ["food", "recipe", "drink", "quick"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

export const FOOD_KINDS = ["food", "drink", "restaurant"] as const;
export type FoodKind = (typeof FOOD_KINDS)[number];

export const UNITS = ["serving", "g", "ml"] as const;
export type Unit = (typeof UNITS)[number];

export interface Macros {
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  alcohol_g: number;
}

export const MACRO_KEYS = ["protein_g", "carbs_g", "fat_g", "alcohol_g"] as const;

export interface Entry extends Macros {
  id: string;
  rev: number;
  date: string;
  slot: Slot;
  kind: EntryKind;
  /** The food or recipe id it was logged from; empty for a quick add. */
  ref_id: string;
  name: string;
  amount: number;
  unit: Unit;
  /** The weight (or volume, for a drink) logged, when the food knows its serving size. */
  grams: number | null;
  kcal: number;
  source: string;
  note: string;
  deleted: boolean;
  written_at: string;
  written_by: "app" | "mcp";
}

export interface Food extends Macros {
  id: string;
  name: string;
  brand: string;
  kind: FoodKind;
  serving_label: string;
  /** The serving's size in grams — in ml for a drink. Null when unknown. */
  serving_grams: number | null;
  kcal: number;
  source: string;
  archived: boolean;
  updated_at: string;
}

/** Phase 1 reads recipes for the library; computing them is a later phase. */
export interface Recipe extends Macros {
  id: string;
  name: string;
  servings: number | null;
  /** Per-serving kcal. The four macros above are per serving too. */
  kcal: number;
  status: string;
  archived: boolean;
}

export interface Goal extends Macros {
  effective_from: string;
  set_at: string;
}

/** Each tab's columns, by HEADER TEXT. Columns are found by name at read time, never by letter. */
export const COLUMNS = {
  Entries: [
    "id", "rev", "date", "slot", "kind", "ref_id", "name", "amount", "unit", "grams",
    "protein_g", "carbs_g", "fat_g", "alcohol_g", "kcal", "source", "note", "deleted",
    "written_at", "written_by",
  ],
  Foods: [
    "id", "name", "brand", "kind", "serving_label", "serving_grams", "protein_g", "carbs_g",
    "fat_g", "alcohol_g", "kcal", "source", "archived", "updated_at",
  ],
  Recipes: [
    "id", "name", "notion_ref", "content_hash", "servings", "protein_g", "carbs_g", "fat_g",
    "alcohol_g", "kcal", "total_protein_g", "total_carbs_g", "total_fat_g", "total_alcohol_g",
    "total_kcal", "status", "computed_at", "synced_at", "archived",
  ],
  RecipeIngredients: [
    "recipe_id", "idx", "line", "name", "quantity", "unit", "grams", "matched_id", "matched_name",
    "source", "good_eggs_url", "protein_g", "carbs_g", "fat_g", "alcohol_g", "flags", "override",
    "excluded",
  ],
  Goals: ["effective_from", "protein_g", "carbs_g", "fat_g", "alcohol_g", "set_at"],
  Meta: ["key", "value"],
} as const;

export type TabName = keyof typeof COLUMNS;
export const TABS = Object.keys(COLUMNS) as TabName[];
export const SCHEMA_VERSION = "1";

// ---------------------------------------------------------------------------
// Arithmetic

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function kcalOf(m: Macros): number {
  return Math.round(4 * m.protein_g + 4 * m.carbs_g + 9 * m.fat_g + 7 * m.alcohol_g);
}

export function zeroMacros(): Macros {
  return { protein_g: 0, carbs_g: 0, fat_g: 0, alcohol_g: 0 };
}

export function scaleMacros(m: Macros, factor: number): Macros {
  return {
    protein_g: round1(m.protein_g * factor),
    carbs_g: round1(m.carbs_g * factor),
    fat_g: round1(m.fat_g * factor),
    alcohol_g: round1(m.alcohol_g * factor),
  };
}

export function addMacros(a: Macros, b: Macros): Macros {
  return {
    protein_g: a.protein_g + b.protein_g,
    carbs_g: a.carbs_g + b.carbs_g,
    fat_g: a.fat_g + b.fat_g,
    alcohol_g: a.alcohol_g + b.alcohol_g,
  };
}

/** Macros plus derived kcal, each rounded for output. */
export function withKcal(m: Macros): Macros & { kcal: number } {
  const r = {
    protein_g: round1(m.protein_g),
    carbs_g: round1(m.carbs_g),
    fat_g: round1(m.fat_g),
    alcohol_g: round1(m.alcohol_g),
  };
  return { ...r, kcal: kcalOf(r) };
}

export function pickMacros(m: Macros): Macros {
  return { protein_g: m.protein_g, carbs_g: m.carbs_g, fat_g: m.fat_g, alcohol_g: m.alcohol_g };
}

// ---------------------------------------------------------------------------
// Dates. A date is a calendar day, `YYYY-MM-DD`, with no time zone of its own.

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isDate(s: string): boolean {
  if (!DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Whole days from `a` to `b` (positive when `b` is later). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** The calendar date and minutes past midnight at `now` in `timeZone`. */
export function localNow(now: Date, timeZone: string): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

/** The slot a time of day belongs to: breakfast before 10:30, lunch to 15:00, dinner 17:00–21:30. */
export function slotAt(minutes: number): Slot {
  if (minutes < 10 * 60 + 30) return "breakfast";
  if (minutes < 15 * 60) return "lunch";
  if (minutes >= 17 * 60 && minutes < 21 * 60 + 30) return "dinner";
  return "snack";
}

// ---------------------------------------------------------------------------
// Cells -> records. Lenient on read: a hand-edited sheet is the normal case.

export type Cell = string | number | boolean | null | undefined;

export function str(v: Cell): string {
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

export function num(v: Cell): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return null;
  const n = Number(String(v).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : null;
}

export function bool(v: Cell): boolean {
  if (typeof v === "boolean") return v;
  const s = str(v).toLowerCase();
  return s === "true" || s === "1" || s === "yes";
}

/**
 * A date cell. Written RAW as `YYYY-MM-DD` text, but a person typing a date
 * into the sheet makes it a date value, which an unformatted read returns as a
 * serial day number (days since 1899-12-30).
 */
export function dateCell(v: Cell): string {
  if (typeof v === "number" && Number.isFinite(v)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86_400_000);
    return d.toISOString().slice(0, 10);
  }
  const s = str(v);
  return isDate(s) ? s : "";
}

function oneOf<T extends string>(v: Cell, allowed: readonly T[], fallback: T): T {
  const s = str(v).toLowerCase() as T;
  return allowed.includes(s) ? s : fallback;
}

function macrosFrom(r: Record<string, Cell>): Macros {
  return {
    protein_g: num(r.protein_g) ?? 0,
    carbs_g: num(r.carbs_g) ?? 0,
    fat_g: num(r.fat_g) ?? 0,
    alcohol_g: num(r.alcohol_g) ?? 0,
  };
}

/** A stored row as an entry, or null when it is not one (no id, no date, no slot). */
export function entryFromRecord(r: Record<string, Cell>): Entry | null {
  const id = str(r.id);
  const date = dateCell(r.date);
  const slot = str(r.slot).toLowerCase();
  if (!id || !date || !(SLOTS as readonly string[]).includes(slot)) return null;
  const m = macrosFrom(r);
  return {
    id,
    rev: num(r.rev) ?? 0,
    date,
    slot: slot as Slot,
    kind: oneOf(r.kind, ENTRY_KINDS, "quick"),
    ref_id: str(r.ref_id),
    name: str(r.name),
    amount: num(r.amount) ?? 1,
    unit: oneOf(r.unit, UNITS, "serving"),
    grams: num(r.grams),
    ...m,
    kcal: kcalOf(m),
    source: str(r.source),
    note: str(r.note),
    deleted: bool(r.deleted),
    written_at: str(r.written_at),
    written_by: str(r.written_by) === "app" ? "app" : "mcp",
  };
}

export function foodFromRecord(r: Record<string, Cell>): Food | null {
  const id = str(r.id);
  const name = str(r.name);
  if (!id || !name) return null;
  const m = macrosFrom(r);
  return {
    id,
    name,
    brand: str(r.brand),
    kind: oneOf(r.kind, FOOD_KINDS, "food"),
    serving_label: str(r.serving_label),
    serving_grams: num(r.serving_grams),
    ...m,
    kcal: kcalOf(m),
    source: str(r.source),
    archived: bool(r.archived),
    updated_at: str(r.updated_at),
  };
}

export function recipeFromRecord(r: Record<string, Cell>): Recipe | null {
  const id = str(r.id);
  const name = str(r.name);
  if (!id || !name) return null;
  const m = macrosFrom(r);
  return {
    id,
    name,
    servings: num(r.servings),
    ...m,
    kcal: kcalOf(m),
    status: str(r.status),
    archived: bool(r.archived),
  };
}

export function goalFromRecord(r: Record<string, Cell>): Goal | null {
  const effective_from = dateCell(r.effective_from);
  if (!effective_from) return null;
  return { effective_from, ...macrosFrom(r), set_at: str(r.set_at) };
}

// ---------------------------------------------------------------------------
// The fold.

/**
 * The diary's state, built by applying rows in the order they were stored.
 * Applying the same row twice changes nothing, which is what lets a store
 * re-read a tail it has partly seen, or apply its own write before reading it
 * back.
 */
export class Ledger {
  /** Every id's winning row, tombstones included — a tombstone must keep beating older revs. */
  readonly entries = new Map<string, Entry>();
  readonly foods = new Map<string, Food>();
  readonly recipes = new Map<string, Recipe>();
  private readonly goalsByDate = new Map<string, Goal>();

  applyEntry(e: Entry): void {
    const current = this.entries.get(e.id);
    if (!current || e.rev > current.rev || (e.rev === current.rev && e.written_at >= current.written_at)) {
      this.entries.set(e.id, e);
    }
  }

  applyFood(f: Food): void {
    const current = this.foods.get(f.id);
    if (!current || f.updated_at >= current.updated_at) this.foods.set(f.id, f);
  }

  applyRecipe(r: Recipe): void {
    this.recipes.set(r.id, r);
  }

  applyGoal(g: Goal): void {
    const current = this.goalsByDate.get(g.effective_from);
    if (!current || g.set_at >= current.set_at) this.goalsByDate.set(g.effective_from, g);
  }

  /** Goals, oldest `effective_from` first. */
  goals(): Goal[] {
    return [...this.goalsByDate.values()].sort((a, b) => a.effective_from.localeCompare(b.effective_from));
  }

  /** Live (not deleted) entries. */
  live(): Entry[] {
    return [...this.entries.values()].filter((e) => !e.deleted);
  }
}

/** The goal in force on `date`: the latest `effective_from` at or before it. */
export function goalOn(goals: readonly Goal[], date: string): Goal | null {
  let found: Goal | null = null;
  for (const g of goals) {
    if (g.effective_from <= date) found = g;
    else break;
  }
  return found;
}

/** A record as a row in `headers` order. Columns this record does not know are left blank. */
export function toRow(record: Record<string, unknown>, headers: readonly string[]): unknown[] {
  return headers.map((h) => {
    const v = record[h];
    return v === undefined || v === null ? "" : v;
  });
}

export function entryRecord(e: Entry): Record<string, unknown> {
  return { ...e, grams: e.grams ?? "" };
}

export function foodRecord(f: Food): Record<string, unknown> {
  return { ...f, serving_grams: f.serving_grams ?? "" };
}
