import { describe, expect, it } from "vitest";
import { Ledger, dayView, logView, suggestionsFor } from "../src/index.js";
import { entry, food, goal } from "./helpers.js";

function ledgerWith(build: (l: Ledger) => void): Ledger {
  const l = new Ledger();
  build(l);
  return l;
}

describe("per-slot suggestions", () => {
  const D = "2026-11-30";

  it("repeat is the most recent earlier day in the last week with that slot logged", () => {
    const l = ledgerWith((l) => {
      l.applyFood(food({ id: "rice", name: "Rice bowl" }));
      l.applyFood(food({ id: "yog", name: "Greek yogurt" }));
      l.applyEntry(entry({ date: "2026-11-27", slot: "lunch", ref_id: "rice", amount: 2 }));
      l.applyEntry(entry({ date: "2026-11-28", slot: "lunch", ref_id: "yog", amount: 1, protein_g: 17 }));
      l.applyEntry(entry({ date: "2026-11-28", slot: "lunch", ref_id: "rice", amount: 1, protein_g: 10 }));
      l.applyEntry(entry({ date: "2026-11-29", slot: "dinner", ref_id: "rice" })); // another slot
      l.applyEntry(entry({ date: D, slot: "lunch", ref_id: "rice" })); // today is never "repeat"
    });
    const s = suggestionsFor(l, D, "lunch");
    expect(s.repeat?.date).toBe("2026-11-28");
    expect(s.repeat?.items.map((i) => i.ref_id)).toEqual(["yog", "rice"]);
    // Totals are the sum of the items as they would be re-logged: today's library values (10 g each).
    expect(s.repeat?.totals.protein_g).toBe(20);
  });

  it("repeat includes a quick add, as its recorded macros, and its totals match its items", () => {
    const l = ledgerWith((l) => {
      l.applyFood(food({ id: "rice", name: "Rice bowl", protein_g: 10 }));
      l.applyFood(food({ id: "gone", name: "Gone", archived: true }));
      l.applyEntry(entry({ date: "2026-11-29", slot: "lunch", ref_id: "rice" }));
      l.applyEntry(entry({ date: "2026-11-29", slot: "lunch", name: "Burrito", protein_g: 40, carbs_g: 80, fat_g: 20 }));
      l.applyEntry(entry({ date: "2026-11-29", slot: "lunch", ref_id: "gone", protein_g: 99 }));
    });
    const r = suggestionsFor(l, D, "lunch").repeat!;
    expect(r.items.map((i) => [i.kind, i.ref_id, i.name])).toEqual([
      ["food", "rice", "Rice bowl"],
      ["quick", null, "Burrito"],
    ]);
    expect(r.totals.protein_g).toBe(50);
    expect(r.totals.kcal).toBe(r.items.reduce((a, i) => a + i.macros.kcal, 0));
  });

  it("repeat looks back seven days and no further", () => {
    const l = ledgerWith((l) => l.applyEntry(entry({ date: "2026-11-22", slot: "lunch", ref_id: "x" })));
    expect(suggestionsFor(l, D, "lunch").repeat).toBeNull();
    l.applyEntry(entry({ date: "2026-11-23", slot: "lunch", ref_id: "x" }));
    expect(suggestionsFor(l, D, "lunch").repeat?.date).toBe("2026-11-23");
  });

  it("usuals rank by frecency, Σ 0.5^(age/14): recent beats old, often beats once", () => {
    const l = ledgerWith((l) => {
      for (const id of ["a", "b", "c", "d"]) l.applyFood(food({ id, name: id.toUpperCase() }));
      // a: once, yesterday -> 0.5^(1/14) ≈ 0.95
      l.applyEntry(entry({ date: "2026-11-29", slot: "breakfast", ref_id: "a" }));
      // b: three times, four weeks ago -> 3 × 0.25 = 0.75
      for (const d of ["2026-11-02", "2026-11-02", "2026-11-02"]) l.applyEntry(entry({ date: d, slot: "breakfast", ref_id: "b" }));
      // c: twice, two weeks ago -> 2 × 0.5 = 1.0
      l.applyEntry(entry({ date: "2026-11-16", slot: "breakfast", ref_id: "c" }));
      l.applyEntry(entry({ date: "2026-11-16", slot: "breakfast", ref_id: "c" }));
      // d: outside the 56-day window
      l.applyEntry(entry({ date: "2026-10-01", slot: "breakfast", ref_id: "d" }));
    });
    expect(suggestionsFor(l, D, "breakfast").usuals.map((u) => u.ref_id)).toEqual(["c", "a", "b"]);
  });

  it("a usual comes at its LAST amount, minus what is already logged today, never archived, at most six", () => {
    const l = ledgerWith((l) => {
      l.applyFood(food({ id: "oats", name: "Oats", protein_g: 5, carbs_g: 27, fat_g: 3, serving_grams: 40 }));
      l.applyFood(food({ id: "eggs", name: "Eggs" }));
      l.applyFood(food({ id: "old", name: "Old", archived: true }));
      for (let i = 0; i < 8; i++) l.applyFood(food({ id: `f${i}`, name: `F${i}` }));
      l.applyEntry(entry({ date: "2026-11-20", slot: "breakfast", ref_id: "oats", amount: 1 }));
      l.applyEntry(entry({ date: "2026-11-29", slot: "breakfast", ref_id: "oats", amount: 60, unit: "g" }));
      l.applyEntry(entry({ date: "2026-11-29", slot: "breakfast", ref_id: "eggs" }));
      l.applyEntry(entry({ date: "2026-11-29", slot: "breakfast", ref_id: "old" }));
      for (let i = 0; i < 8; i++) l.applyEntry(entry({ date: "2026-11-10", slot: "breakfast", ref_id: `f${i}` }));
      l.applyEntry(entry({ date: D, slot: "breakfast", ref_id: "eggs" }));
    });
    const usuals = suggestionsFor(l, D, "breakfast").usuals;
    expect(usuals).toHaveLength(6);
    expect(usuals[0]).toMatchObject({ ref_id: "oats", amount: 60, unit: "g" });
    // 60 g of a 40 g serving is 1.5 servings, at today's library values.
    expect(usuals[0].macros).toMatchObject({ protein_g: 7.5, carbs_g: 40.5, fat_g: 4.5 });
    expect(usuals.map((u) => u.ref_id)).not.toContain("eggs");
    expect(usuals.map((u) => u.ref_id)).not.toContain("old");
  });

  it("a deleted entry suggests nothing", () => {
    const l = ledgerWith((l) => {
      l.applyFood(food({ id: "a", name: "A" }));
      l.applyEntry(entry({ id: "e", rev: 1, date: "2026-11-29", slot: "lunch", ref_id: "a" }));
      l.applyEntry(entry({ id: "e", rev: 2, date: "2026-11-29", slot: "lunch", ref_id: "a", deleted: true }));
    });
    const s = suggestionsFor(l, D, "lunch");
    expect(s.repeat).toBeNull();
    expect(s.usuals).toEqual([]);
  });
});

describe("get_log over a fixture week", () => {
  // Mon 2026-11-23 .. Sun 2026-11-29. The goal changes on Thursday.
  const week = ledgerWith((l) => {
    l.applyGoal(goal("2026-11-01", 150, 200, 70, 14));
    l.applyGoal(goal("2026-11-26", 160, 180, 60, 0));
    const day = (date: string, p: number, c: number, f: number, a = 0) => {
      l.applyEntry(entry({ date, slot: "breakfast", protein_g: p / 2, carbs_g: c / 2, fat_g: f / 2 }));
      l.applyEntry(entry({ date, slot: "dinner", protein_g: p / 2, carbs_g: c / 2, fat_g: f / 2, alcohol_g: a }));
    };
    day("2026-11-23", 150, 200, 70); // exactly on goal
    day("2026-11-24", 120, 250, 80, 28); // under protein, over carbs, two drinks
    // Wednesday 25th: nothing logged
    day("2026-11-26", 160, 180, 60); // on the NEW goal
    day("2026-11-27", 150, 200, 70); // within the old goal, but judged by the new one
    day("2026-11-28", 165, 190, 63, 14);
    day("2026-11-29", 100, 100, 40);
    // A deleted entry and one outside the range must not count.
    l.applyEntry(entry({ id: "gone", rev: 1, date: "2026-11-29", slot: "snack", protein_g: 500 }));
    l.applyEntry(entry({ id: "gone", rev: 2, date: "2026-11-29", slot: "snack", protein_g: 500, deleted: true }));
    l.applyEntry(entry({ date: "2026-11-30", slot: "snack", protein_g: 500 }));
  });
  const log = logView(week, "2026-11-23", "2026-11-29", "days");
  const byDate = Object.fromEntries(log.days.map((d) => [d.date, d]));

  it("has every day in range, gaps included", () => {
    expect(log.days.map((d) => d.date)).toEqual([
      "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29",
    ]);
    expect(byDate["2026-11-25"]).toMatchObject({ logged: false, delta: null, within_goal: null });
  });

  it("daily totals are right, and kcal is derived", () => {
    expect(byDate["2026-11-24"].totals).toEqual({ protein_g: 120, carbs_g: 250, fat_g: 80, alcohol_g: 28, kcal: 120 * 4 + 250 * 4 + 80 * 9 + 28 * 7 });
    expect(byDate["2026-11-29"].totals.protein_g).toBe(100);
  });

  it("deltas are against the goal in force on EACH day", () => {
    expect(byDate["2026-11-23"].goal?.protein_g).toBe(150);
    // The alcohol goal is a ceiling of 14 g; a dry day is 14 under it.
    expect(byDate["2026-11-23"].delta).toEqual({ protein_g: 0, carbs_g: 0, fat_g: 0, alcohol_g: -14, kcal: -98 });
    expect(byDate["2026-11-24"].delta).toMatchObject({ protein_g: -30, carbs_g: 50, fat_g: 10, alcohol_g: 14 });
    expect(byDate["2026-11-26"].goal?.effective_from).toBe("2026-11-26");
    expect(byDate["2026-11-26"].delta).toEqual({ protein_g: 0, carbs_g: 0, fat_g: 0, alcohol_g: 0, kcal: 0 });
    expect(byDate["2026-11-27"].delta).toMatchObject({ protein_g: -10, carbs_g: 20, fat_g: 10, alcohol_g: 0 });
    expect(byDate["2026-11-27"].delta?.kcal).toBe(150 * 4 + 200 * 4 + 70 * 9 - (160 * 4 + 180 * 4 + 60 * 9));
  });

  it("within-goal is ±10% for P/C/F and a ceiling for alcohol", () => {
    expect(byDate["2026-11-24"].within_goal).toEqual({ protein_g: false, carbs_g: false, fat_g: false, alcohol_g: false });
    expect(byDate["2026-11-27"].within_goal).toEqual({ protein_g: true, carbs_g: false, fat_g: false, alcohol_g: true });
    expect(byDate["2026-11-28"].within_goal).toEqual({ protein_g: true, carbs_g: true, fat_g: true, alcohol_g: false });
  });

  it("the summary averages over LOGGED days only", () => {
    expect(log.summary.days_in_range).toBe(7);
    expect(log.summary.days_logged).toBe(6);
    const p = (150 + 120 + 160 + 150 + 165 + 100) / 6;
    expect(log.summary.average_per_logged_day?.protein_g).toBe(Math.round(p * 10) / 10);
    expect(log.summary.days_within_goal).toEqual({ protein_g: 4, carbs_g: 3, fat_g: 3, alcohol_g: 4 });
  });

  it("percent within goal, the average goal and the delta: over the same judged days, gaps excluded", () => {
    const s = log.summary;
    expect(s.days_unlogged).toBe(1);
    expect(s.days_judged_against_a_goal).toBe(6);
    expect(s.percent_within_goal).toEqual({ protein_g: 67, carbs_g: 50, fat_g: 50, alcohol_g: 67 });
    // Two days on the old goal (150 P), four on the new (160 P); the gap counts for neither.
    const goalP = (150 * 2 + 160 * 4) / 6;
    expect(s.average_goal_per_judged_day?.protein_g).toBe(Math.round(goalP * 10) / 10);
    const ateP = (150 + 120 + 160 + 150 + 165 + 100) / 6;
    // Each average is rounded to 0.1 first, and the delta is between the two.
    expect(s.average_delta_vs_goal?.protein_g).toBe(Math.round((Math.round(ateP * 10) / 10 - Math.round(goalP * 10) / 10) * 10) / 10);
    expect(s.average_per_judged_day?.protein_g).toBe(Math.round(ateP * 10) / 10);
  });

  it("a logged day before any goal counts in the per-logged-day average, but not against a goal", () => {
    const l = ledgerWith((l) => {
      l.applyEntry(entry({ date: "2026-11-01", slot: "lunch", protein_g: 50 }));
      l.applyGoal(goal("2026-11-02", 150, 200, 70, 14));
      l.applyEntry(entry({ date: "2026-11-02", slot: "lunch", protein_g: 150 }));
    });
    const s = logView(l, "2026-11-01", "2026-11-02", "days").summary;
    expect(s.average_per_logged_day?.protein_g).toBe(100);
    expect(s.days_judged_against_a_goal).toBe(1);
    expect(s.average_per_judged_day?.protein_g).toBe(150);
    expect(s.average_goal_per_judged_day?.protein_g).toBe(150);
    expect(s.average_delta_vs_goal?.protein_g).toBe(0);
  });

  it("the logging streak ends at `to`, follows back past `from`, and today with nothing logged does not break it", () => {
    expect(log.summary.logging_streak).toEqual({ days: 4, through: "2026-11-29" });
    // A two-day range still reports the four-day run.
    expect(logView(week, "2026-11-28", "2026-11-29", "days").summary.logging_streak).toEqual({ days: 4, through: "2026-11-29" });
    // 1 Dec is unlogged: as today it is a day in progress, as a past day it ends the streak.
    expect(logView(week, "2026-11-26", "2026-12-01", "days", { today: "2026-12-01" }).summary.logging_streak).toEqual({ days: 5, through: "2026-11-30" });
    expect(logView(week, "2026-11-26", "2026-12-01", "days").summary.logging_streak).toEqual({ days: 0, through: null });
    const none = logView(week, "2026-11-25", "2026-11-25", "days");
    expect(none.summary).toMatchObject({ days_logged: 0, average_per_logged_day: null, percent_within_goal: null, logging_streak: { days: 0, through: null } });
  });

  it("detail: entries lists the live entries in range", () => {
    const withEntries = logView(week, "2026-11-23", "2026-11-29", "entries");
    expect(withEntries.entries).toHaveLength(12);
    expect(withEntries.entries?.some((e) => e.id === "gone")).toBe(false);
  });
});

describe("a day", () => {
  it("totals, remaining, the alcohol ceiling and the current slot", () => {
    const l = ledgerWith((l) => {
      l.applyGoal(goal("2026-11-01", 160, 220, 75, 14));
      l.applyEntry(entry({ date: "2026-11-30", slot: "breakfast", protein_g: 32, carbs_g: 45, fat_g: 14 }));
      l.applyEntry(entry({ date: "2026-11-30", slot: "dinner", alcohol_g: 15 }));
    });
    const v = dayView(l, "2026-11-30", { currentSlot: "lunch" });
    expect(v.totals).toMatchObject({ protein_g: 32, carbs_g: 45, fat_g: 14, alcohol_g: 15 });
    expect(v.remaining).toMatchObject({ protein_g: 128, carbs_g: 175, fat_g: 61, alcohol_g: -1 });
    expect(v.alcohol_over).toBe(true);
    expect(v.current_slot).toBe("lunch");
    expect(v.slots.breakfast.entries).toHaveLength(1);
    expect(v.slots.lunch.totals.kcal).toBe(0);
  });
  it("no goal means no remaining, not a zero goal", () => {
    const v = dayView(new Ledger(), "2026-11-30", { currentSlot: null });
    expect(v.goal).toBeNull();
    expect(v.remaining).toBeNull();
  });
});
