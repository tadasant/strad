/**
 * The pure half of the server: totals, the goal in force, per-slot
 * suggestions, the log report. No I/O — everything here takes a `Ledger` and
 * returns plain data, so the tests drive it with fixtures.
 */

import {
  MACRO_KEYS,
  SLOTS,
  addDays,
  addMacros,
  daysBetween,
  goalOn,
  pickMacros,
  round1,
  scaleMacros,
  withKcal,
  zeroMacros,
  type Entry,
  type Food,
  type Goal,
  type Ledger,
  type Macros,
  type Recipe,
  type Slot,
  type Unit,
} from "./model.js";

export type MacrosOut = Macros & { kcal: number };

/** How far back "Repeat" looks for a previous meal in the same slot. */
export const REPEAT_WINDOW_DAYS = 7;
/** How far back "usuals" look, and the half-life each use decays with. */
export const USUALS_WINDOW_DAYS = 56;
export const USUALS_HALF_LIFE_DAYS = 14;
export const USUALS_LIMIT = 6;
/** A day is "within goal" on protein, carbs and fat when it lands within this fraction of the goal. Alcohol is a ceiling. */
export const WITHIN_TOLERANCE = 0.1;
/** The longest window `get_log` answers in one call. */
export const MAX_LOG_DAYS = 366;

export function totalsOf(entries: readonly Entry[]): MacrosOut {
  return withKcal(entries.reduce<Macros>((acc, e) => addMacros(acc, e), zeroMacros()));
}

/** Live entries on one date, in the order of their latest write. */
export function entriesOn(ledger: Ledger, date: string): Entry[] {
  return ledger
    .live()
    .filter((e) => e.date === date)
    .sort((a, b) => a.written_at.localeCompare(b.written_at) || a.id.localeCompare(b.id));
}

export function goalOut(goal: Goal | null): (MacrosOut & { effective_from: string }) | null {
  if (!goal) return null;
  return { effective_from: goal.effective_from, ...withKcal(goal) };
}

/** `totals - goal`, per macro and kcal. Null without a goal. */
export function deltaOf(totals: MacrosOut, goal: Goal | null): MacrosOut | null {
  if (!goal) return null;
  const g = withKcal(goal);
  return {
    protein_g: round1(totals.protein_g - g.protein_g),
    carbs_g: round1(totals.carbs_g - g.carbs_g),
    fat_g: round1(totals.fat_g - g.fat_g),
    alcohol_g: round1(totals.alcohol_g - g.alcohol_g),
    kcal: totals.kcal - g.kcal,
  };
}

/** Per macro, whether a day's total is within goal. Alcohol is within when at or under its ceiling. */
export function withinOf(totals: Macros, goal: Goal | null): Record<(typeof MACRO_KEYS)[number], boolean> | null {
  if (!goal) return null;
  const near = (t: number, g: number) => Math.abs(t - g) <= g * WITHIN_TOLERANCE + 1e-9;
  return {
    protein_g: near(totals.protein_g, goal.protein_g),
    carbs_g: near(totals.carbs_g, goal.carbs_g),
    fat_g: near(totals.fat_g, goal.fat_g),
    alcohol_g: totals.alcohol_g <= goal.alcohol_g + 1e-9,
  };
}

// ---------------------------------------------------------------------------
// Amounts

/** What one unit of a library item is: a food's serving, or a recipe portion. */
export interface LibraryItem {
  kind: "food" | "drink" | "restaurant" | "recipe";
  id: string;
  name: string;
  brand: string;
  serving_label: string;
  serving_grams: number | null;
  per_serving: MacrosOut;
  source: string;
  archived: boolean;
}

export function foodItem(f: Food): LibraryItem {
  return {
    kind: f.kind,
    id: f.id,
    name: f.name,
    brand: f.brand,
    serving_label: f.serving_label,
    serving_grams: f.serving_grams,
    per_serving: withKcal(f),
    source: f.source,
    archived: f.archived,
  };
}

export function recipeItem(r: Recipe): LibraryItem {
  return {
    kind: "recipe",
    id: r.id,
    name: r.name,
    brand: "",
    serving_label: "1 serving",
    serving_grams: null,
    per_serving: withKcal(r),
    source: `recipe${r.status ? `:${r.status}` : ""}`,
    archived: r.archived,
  };
}

export function libraryItems(ledger: Ledger): LibraryItem[] {
  return [...[...ledger.foods.values()].map(foodItem), ...[...ledger.recipes.values()].map(recipeItem)];
}

export function findItem(ledger: Ledger, id: string): LibraryItem | null {
  const f = ledger.foods.get(id);
  if (f) return foodItem(f);
  const r = ledger.recipes.get(id);
  return r ? recipeItem(r) : null;
}

export class AmountError extends Error {}

/**
 * Macros for `amount` `unit` of an item, and the weight that is. A serving is
 * the item's own; grams (or ml, for a drink) need the item to know its
 * serving's size.
 */
export function scaleItem(item: LibraryItem, amount: number, unit: Unit): { macros: Macros; grams: number | null } {
  if (!(amount > 0)) throw new AmountError(`amount must be greater than 0; got ${amount}.`);
  if (unit === "serving") {
    return {
      macros: scaleMacros(item.per_serving, amount),
      grams: item.serving_grams ? round1(item.serving_grams * amount) : null,
    };
  }
  if (!item.serving_grams) {
    throw new AmountError(
      `"${item.name}" has no serving size in grams, so it can only be logged in servings. ` +
        `Log it with unit "serving", or give it a serving_grams with save_food.`,
    );
  }
  return { macros: scaleMacros(item.per_serving, amount / item.serving_grams), grams: round1(amount) };
}

// ---------------------------------------------------------------------------
// Suggestions

/**
 * One item to re-log. A library item carries its `ref_id`; a quick add carries
 * none, and is re-logged by passing its `macros` and `name` as `quick`.
 */
export interface SuggestedItem {
  ref_id: string | null;
  kind: LibraryItem["kind"] | "quick";
  name: string;
  amount: number;
  unit: Unit;
  macros: MacrosOut;
}

export interface SlotSuggestions {
  /**
   * The most recent day in the last week with this slot logged: one tap re-logs
   * all of it. `totals` is the sum of `items`, so it is what re-logging adds.
   */
  repeat: { date: string; items: SuggestedItem[]; totals: MacrosOut } | null;
  /** Items logged in this slot over the last eight weeks, best first, minus what is already logged today. */
  usuals: SuggestedItem[];
}

/** A quick add, re-logged as the macros it recorded. */
function quickSuggestion(e: Entry): SuggestedItem {
  return { ref_id: null, kind: "quick", name: e.name, amount: 1, unit: "serving", macros: withKcal(pickMacros(e)) };
}

/** Re-log an entry as it was: the same amount, at today's library values. Null when its item is gone or archived. */
function asSuggestion(ledger: Ledger, e: Entry): SuggestedItem | null {
  if (!e.ref_id) return null;
  const item = findItem(ledger, e.ref_id);
  if (item?.archived) return null;
  return {
    ref_id: e.ref_id,
    kind: item?.kind ?? (e.kind === "recipe" ? "recipe" : e.kind === "drink" ? "drink" : "food"),
    name: item?.name ?? e.name,
    amount: e.amount,
    unit: e.unit,
    // Today's library value when the item is still there; the logged snapshot otherwise.
    macros: item ? safeScale(item, e) : withKcal(pickMacros(e)),
  };
}

function safeScale(item: LibraryItem, e: Entry): MacrosOut {
  try {
    return withKcal(scaleItem(item, e.amount, e.unit).macros);
  } catch {
    return withKcal(pickMacros(e));
  }
}

export function suggestionsFor(ledger: Ledger, date: string, slot: Slot): SlotSuggestions {
  const live = ledger.live().filter((e) => e.slot === slot && e.date < date);

  // Repeat: the latest earlier day within the window that has this slot logged.
  let repeat: SlotSuggestions["repeat"] = null;
  const repeatFrom = addDays(date, -REPEAT_WINDOW_DAYS);
  const days = [...new Set(live.filter((e) => e.date >= repeatFrom).map((e) => e.date))].sort();
  const repeatDay = days[days.length - 1];
  if (repeatDay) {
    const entries = live
      .filter((e) => e.date === repeatDay)
      .sort((a, b) => a.written_at.localeCompare(b.written_at) || a.id.localeCompare(b.id));
    // Quick adds are part of the meal; an item since archived or removed is not.
    const items = entries
      .map((e) => (e.ref_id ? asSuggestion(ledger, e) : quickSuggestion(e)))
      .filter((x): x is SuggestedItem => x !== null);
    const sum = items.reduce<Macros>((acc, i) => addMacros(acc, i.macros), zeroMacros());
    if (items.length > 0) repeat = { date: repeatDay, items, totals: withKcal(sum) };
  }

  // Usuals: frecency, Σ 0.5^(age / half-life), over the window.
  const usualsFrom = addDays(date, -USUALS_WINDOW_DAYS);
  const already = new Set(
    ledger
      .live()
      .filter((e) => e.date === date && e.slot === slot)
      .map((e) => e.ref_id),
  );
  const scored = new Map<string, { score: number; latest: Entry }>();
  for (const e of live) {
    if (!e.ref_id || e.date < usualsFrom || already.has(e.ref_id)) continue;
    const age = daysBetween(e.date, date);
    const s = scored.get(e.ref_id) ?? { score: 0, latest: e };
    s.score += Math.pow(0.5, age / USUALS_HALF_LIFE_DAYS);
    if (e.date > s.latest.date || (e.date === s.latest.date && e.written_at > s.latest.written_at)) s.latest = e;
    scored.set(e.ref_id, s);
  }
  const usuals = [...scored.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.latest.date.localeCompare(a.latest.date) ||
        a.latest.name.localeCompare(b.latest.name),
    )
    .map((s) => asSuggestion(ledger, s.latest))
    .filter((x): x is SuggestedItem => x !== null)
    .slice(0, USUALS_LIMIT);

  return { repeat, usuals };
}

/** Frecency across every slot, for ordering the library. */
export function libraryScores(ledger: Ledger, today: string): Map<string, number> {
  const from = addDays(today, -USUALS_WINDOW_DAYS);
  const scores = new Map<string, number>();
  for (const e of ledger.live()) {
    if (!e.ref_id || e.date < from || e.date > today) continue;
    const age = daysBetween(e.date, today);
    scores.set(e.ref_id, (scores.get(e.ref_id) ?? 0) + Math.pow(0.5, age / USUALS_HALF_LIFE_DAYS));
  }
  return scores;
}

// ---------------------------------------------------------------------------
// Entries as output

export function entryOut(e: Entry) {
  return {
    id: e.id,
    rev: e.rev,
    date: e.date,
    slot: e.slot,
    kind: e.kind,
    ref_id: e.ref_id || null,
    name: e.name,
    amount: e.amount,
    unit: e.unit,
    grams: e.grams,
    ...withKcal(pickMacros(e)),
    source: e.source || null,
    note: e.note || null,
    deleted: e.deleted,
  };
}

// ---------------------------------------------------------------------------
// Views

export function dayView(ledger: Ledger, date: string, opts: { currentSlot: Slot | null }) {
  const goal = goalOn(ledger.goals(), date);
  const entries = entriesOn(ledger, date);
  const totals = totalsOf(entries);
  const g = goal ? withKcal(goal) : null;
  const remaining = g
    ? {
        protein_g: round1(g.protein_g - totals.protein_g),
        carbs_g: round1(g.carbs_g - totals.carbs_g),
        fat_g: round1(g.fat_g - totals.fat_g),
        alcohol_g: round1(g.alcohol_g - totals.alcohol_g),
        kcal: g.kcal - totals.kcal,
      }
    : null;
  const slots = Object.fromEntries(
    SLOTS.map((slot) => {
      const inSlot = entries.filter((e) => e.slot === slot);
      return [
        slot,
        {
          entries: inSlot.map(entryOut),
          totals: totalsOf(inSlot),
          suggestions: suggestionsFor(ledger, date, slot),
        },
      ];
    }),
  );
  return {
    date,
    current_slot: opts.currentSlot,
    goal: goalOut(goal),
    totals,
    remaining,
    alcohol_over: g ? totals.alcohol_g > g.alcohol_g : false,
    slots,
  };
}

/** `a - b`, per macro and kcal. */
function diffMacros(a: MacrosOut, b: MacrosOut): MacrosOut {
  return {
    protein_g: round1(a.protein_g - b.protein_g),
    carbs_g: round1(a.carbs_g - b.carbs_g),
    fat_g: round1(a.fat_g - b.fat_g),
    alcohol_g: round1(a.alcohol_g - b.alcohol_g),
    kcal: a.kcal - b.kcal,
  };
}

/** The longest a streak is followed back, so a lookup is bounded. */
const STREAK_LOOKBACK_DAYS = 3660;

/**
 * The run of logged days ending at `to`, followed back past the range as far
 * as it goes. When `to` is `today` and nothing is logged yet, the run ends
 * the day before: a day in progress does not break it. Any other unlogged
 * `to` is a streak of 0.
 */
export function loggingStreak(ledger: Ledger, to: string, today?: string): { days: number; through: string | null } {
  const logged = new Set(ledger.live().map((e) => e.date));
  let date = to;
  if (!logged.has(date) && date === today) date = addDays(date, -1);
  let days = 0;
  const through = logged.has(date) ? date : null;
  while (logged.has(date) && days < STREAK_LOOKBACK_DAYS) {
    days += 1;
    date = addDays(date, -1);
  }
  return { days, through };
}

export function logView(ledger: Ledger, from: string, to: string, detail: "days" | "entries", opts: { today?: string } = {}) {
  const goals = ledger.goals();
  const byDate = new Map<string, Entry[]>();
  for (const e of ledger.live()) {
    if (e.date < from || e.date > to) continue;
    const list = byDate.get(e.date) ?? [];
    list.push(e);
    byDate.set(e.date, list);
  }

  const days = [];
  const sums = zeroMacros();
  let logged = 0;
  const within = { protein_g: 0, carbs_g: 0, fat_g: 0, alcohol_g: 0 };
  let judged = 0;
  // Over JUDGED days only (logged, with a goal in force): what was eaten and what the goal was.
  const judgedTotals = zeroMacros();
  const judgedGoals = zeroMacros();
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const entries = byDate.get(date) ?? [];
    const goal = goalOn(goals, date);
    const isLogged = entries.length > 0;
    const totals = totalsOf(entries);
    const w = isLogged ? withinOf(totals, goal) : null;
    if (isLogged) {
      logged += 1;
      Object.assign(sums, addMacros(sums, totals));
      if (w) {
        judged += 1;
        for (const k of MACRO_KEYS) if (w[k]) within[k] += 1;
        Object.assign(judgedTotals, addMacros(judgedTotals, totals));
        Object.assign(judgedGoals, addMacros(judgedGoals, goal!));
      }
    }
    days.push({
      date,
      logged: isLogged,
      entry_count: entries.length,
      totals,
      goal: goalOut(goal),
      // An unlogged day is a gap, not a zero: no delta, and no verdict.
      delta: isLogged ? deltaOf(totals, goal) : null,
      within_goal: w,
    });
  }

  const average = logged ? withKcal(scaleMacros(sums, 1 / logged)) : null;
  const averageGoal = judged ? withKcal(scaleMacros(judgedGoals, 1 / judged)) : null;
  const averageJudged = judged ? withKcal(scaleMacros(judgedTotals, 1 / judged)) : null;
  const streak = loggingStreak(ledger, to, opts.today);
  return {
    from,
    to,
    days,
    summary: {
      days_in_range: days.length,
      days_logged: logged,
      days_unlogged: days.length - logged,
      average_per_logged_day: average,
      days_judged_against_a_goal: judged,
      days_within_goal: within,
      percent_within_goal: judged
        ? Object.fromEntries(MACRO_KEYS.map((k) => [k, Math.round((within[k] / judged) * 100)]))
        : null,
      // Like for like: intake and goal averaged over the SAME judged days
      // (logged, with a goal in force). Unlogged days are in none of them;
      // a logged day before any goal is in the per-logged-day average only.
      average_per_judged_day: averageJudged,
      average_goal_per_judged_day: averageGoal,
      average_delta_vs_goal: averageGoal && averageJudged ? diffMacros(averageJudged, averageGoal) : null,
      logging_streak: streak,
      within_rule: `protein, carbs and fat within ${WITHIN_TOLERANCE * 100}% of the day's goal; alcohol at or under it`,
    },
    ...(detail === "entries"
      ? {
          entries: [...byDate.values()]
            .flat()
            .sort((a, b) => a.date.localeCompare(b.date) || a.written_at.localeCompare(b.written_at))
            .map(entryOut),
        }
      : {}),
  };
}
