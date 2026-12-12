/**
 * The app's pure pieces (ui/pure.js): routes, amounts, drinks, the library
 * filter, and the op model that makes every write optimistic and every retry
 * safe. The file is loaded exactly as the page gets it — as a plain script —
 * so what is tested is what is inlined into the served HTML.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const src = readFileSync(new URL("../ui/pure.js", import.meta.url), "utf8");
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const P = new Function(`${src}\n;return DietPure;`)() as Record<string, any>;

const goal = { effective_from: "2026-11-01", protein_g: 160, carbs_g: 220, fat_g: 75, alcohol_g: 14, kcal: 2293 };
const entry = (p: Record<string, unknown>) => ({
  id: "e1", rev: 1, date: "2026-11-30", slot: "lunch", kind: "food", ref_id: "f_bowl", name: "Chicken rice bowl",
  amount: 1, unit: "serving", grams: 450, protein_g: 41, carbs_g: 60, fat_g: 16, alcohol_g: 0, kcal: 548, deleted: false, ...p,
});
const bowl = { id: "f_bowl", kind: "food", name: "Chicken rice bowl", brand: null, serving_label: "1 bowl", serving_grams: 450, per_serving: { protein_g: 41, carbs_g: 60, fat_g: 16, alcohol_g: 0, kcal: 548 } };
const emptySlots = () => Object.fromEntries(P.SLOTS.map((s: string) => [s, { entries: [], totals: {}, suggestions: { repeat: null, usuals: [] } }]));
const serverDay = (entries: any[] = [], extra: Record<string, any> = {}) => {
  const slots = emptySlots();
  for (const e of entries) slots[e.slot].entries.push(e);
  return { date: "2026-11-30", goal, slots, ...extra };
};

describe("arithmetic and dates", () => {
  it("derives kcal as 4P + 4C + 9F + 7A, the server's rule", () => {
    expect(P.kcalOf({ protein_g: 160, carbs_g: 220, fat_g: 75, alcohol_g: 14 })).toBe(2293);
  });
  it("picks the slot for a time of day the way the server does", () => {
    expect(P.slotAt(10 * 60 + 29)).toBe("breakfast");
    expect(P.slotAt(10 * 60 + 30)).toBe("lunch");
    expect(P.slotAt(15 * 60)).toBe("snack");
    expect(P.slotAt(17 * 60)).toBe("dinner");
    expect(P.slotAt(21 * 60 + 30)).toBe("snack");
  });
  it("titles a day, relative to today", () => {
    expect(P.dayTitle("2026-11-30", "2026-11-30")).toBe("Today · Mon Nov 30");
    expect(P.dayTitle("2026-11-29", "2026-11-30")).toBe("Yesterday · Sun Nov 29");
    expect(P.dayTitle("2026-11-20", "2026-11-30")).toBe("Fri Nov 20");
    expect(P.repeatLabel("2026-11-29", "2026-11-30", "lunch")).toBe("Yesterday's lunch");
    expect(P.repeatLabel("2026-11-28", "2026-11-30", "lunch")).toBe("Sat's lunch");
  });
  it("reads the device's local date, not UTC", () => {
    expect(P.localNow(new Date(2026, 10, 30, 23, 59))).toEqual({ date: "2026-11-30", minutes: 23 * 60 + 59 });
  });
});

describe("routes", () => {
  const cases: Array<[string, unknown]> = [
    ["", { tab: "today", date: null, sheet: null }],
    ["day/2026-11-29", { tab: "today", date: "2026-11-29", sheet: null }],
    ["add/lunch", { tab: "today", date: null, sheet: { type: "add", slot: "lunch" } }],
    ["day/2026-11-29/entry/a_x1", { tab: "today", date: "2026-11-29", sheet: { type: "entry", id: "a_x1" } }],
    ["library", { tab: "library", date: null, sheet: null }],
    ["library/goal", { tab: "library", date: null, sheet: { type: "goal" } }],
    ["trends", { tab: "trends", date: null, sheet: null, range: 7 }],
    ["progress", { tab: "progress", date: null, sheet: null, range: 30 }],
    ["progress/all", { tab: "progress", date: null, sheet: null, range: "all" }],
    ["progress/90", { tab: "progress", date: null, sheet: null, range: 90 }],
  ];
  it.each(cases)("parses and rebuilds %j", (hash, route) => {
    expect(P.parseRoute(`#${hash}`)).toEqual(route);
    expect(P.buildRoute(route)).toBe(hash);
  });
  it("treats a hostile or malformed hash as today", () => {
    expect(P.parseRoute("#day/2026-02-31")).toEqual({ tab: "today", date: null, sheet: null });
    expect(P.parseRoute("#entry/<img onerror=x>")).toEqual({ tab: "today", date: null, sheet: null });
    expect(P.parseRoute("#%E0%A4%A")).toEqual({ tab: "today", date: null, sheet: null });
    expect(P.parseRoute("#add/brunch").sheet).toEqual({ type: "add", slot: null });
  });
});

describe("amounts", () => {
  it("steps a quarter serving, or 10 g, never below one step", () => {
    expect(P.stepAmount(1, "serving", 1)).toBe(1.25);
    expect(P.stepAmount(0.25, "serving", -1)).toBe(0.25);
    expect(P.stepAmount(170, "g", 1)).toBe(180);
    expect(P.stepAmount(10, "g", -1)).toBe(10);
  });
  it("labels amounts with two decimals for servings", () => {
    expect(P.amountLabel(1, "serving")).toBe("1 serving");
    expect(P.amountLabel(1.25, "serving")).toBe("1.25 servings");
    expect(P.amountLabel(170, "g")).toBe("170 g");
  });
  it("scales an item the way the server's scaleItem does", () => {
    expect(P.scaleItem(bowl, 2, "serving")).toEqual({ macros: { protein_g: 82, carbs_g: 120, fat_g: 32, alcohol_g: 0 }, grams: 900 });
    expect(P.scaleItem(bowl, 225, "g").macros.protein_g).toBe(20.5);
    expect(P.scaleItem({ ...bowl, serving_grams: null }, 100, "g")).toBeNull();
  });
  it("rescales an entry within and across units, as update_entry does", () => {
    const e = entry({});
    expect(P.rescaleEntry(e, 1.5, "serving", 450)).toMatchObject({ amount: 1.5, unit: "serving", grams: 675, protein_g: 61.5 });
    expect(P.rescaleEntry(e, 225, "g", 450)).toMatchObject({ amount: 225, unit: "g", grams: 225, protein_g: 20.5 });
    expect(P.rescaleEntry(entry({ kind: "quick", ref_id: null, grams: null }), 100, "g", null)).toBeNull();
    expect(P.weightUnit(entry({ kind: "drink", grams: 355 }), 355)).toBe("ml");
    expect(P.weightUnit(entry({ kind: "recipe" }), null)).toBeNull();
  });
});

describe("drinks", () => {
  it("gives the spec's standard drinks: 14.0 g, 15.2 g and 14.0 g of alcohol", () => {
    const grams = P.DRINK_PRESETS.map((d: any) => P.drinkFood(d).alcohol_g);
    expect(grams).toEqual([14, 15.2, 14]);
    expect(P.DRINK_PRESETS.map((d: any) => d.carbs_g)).toEqual([13, 4, 0]);
    expect(P.drinkFood(P.DRINK_PRESETS[0])).toMatchObject({ id: "drink_beer", kind: "drink", serving_grams: 355 });
  });
});

describe("the Add sheet's list", () => {
  const lib = [
    { ...bowl, last_used: { amount: 1, unit: "serving" } },
    { id: "f_yog", kind: "food", name: "Greek yogurt", brand: "Fage", serving_grams: 170, per_serving: bowl.per_serving },
    { id: "r1", kind: "recipe", name: "Farro carbonara", per_serving: bowl.per_serving },
    { id: "drink_wine", kind: "drink", name: "Wine", serving_grams: 148, per_serving: bowl.per_serving, last_used: { amount: 2, unit: "serving" } },
  ];
  it("keeps the server's frecency order and filters by every word, name or brand", () => {
    expect(P.filterLibrary(lib, "fage yog", "recent").map((i: any) => i.id)).toEqual(["f_yog"]);
    expect(P.filterLibrary(lib, "", "recent").map((i: any) => i.id)).toEqual(["f_bowl", "drink_wine"]);
    expect(P.filterLibrary(lib, "", "recipes").map((i: any) => i.id)).toEqual(["r1"]);
    expect(P.filterLibrary(lib, "", "drinks").map((i: any) => i.id)).toEqual(["drink_wine"]);
  });
  it("logs a row at its last amount, else one serving", () => {
    expect(P.defaultAmount(lib[3])).toEqual({ amount: 2, unit: "serving" });
    expect(P.defaultAmount(lib[1])).toEqual({ amount: 1, unit: "serving" });
    expect(P.defaultAmount({ ...lib[1], serving_grams: null, last_used: { amount: 100, unit: "g" } })).toEqual({ amount: 1, unit: "serving" });
  });
});

describe("the day as drawn", () => {
  it("draws four bars; alcohol is a ceiling and turns amber over it", () => {
    const m = P.dayModel(serverDay([entry({ alcohol_g: 20, protein_g: 98 })]), [], { today: "2026-11-30", minutes: 12 * 60 });
    const byKey = Object.fromEntries(m.bars.map((b: any) => [b.key, b]));
    expect(byKey.protein_g).toMatchObject({ total: 98, goal: 160, note: "62 to go", tone: "ok", pct: 61 });
    expect(byKey.alcohol_g).toMatchObject({ tone: "over", note: "6 g over", ceiling: true, pct: 100 });
    expect(m.totals.kcal).toBe(P.kcalOf(m.totals));
  });
  it("expands the slot for the time today, and the logged slots on another day", () => {
    expect(P.dayModel(serverDay(), [], { today: "2026-11-30", minutes: 12 * 60 }).expanded).toEqual(["lunch"]);
    expect(P.dayModel(serverDay([entry({ slot: "dinner" })]), [], { today: "2026-12-01", minutes: 12 * 60 }).expanded).toEqual(["dinner"]);
  });
  it("draws a log at once, takes the usual it logged off the chips, and adds it to the totals", () => {
    const day = serverDay();
    day.slots.lunch.suggestions.usuals = [{ ref_id: "f_bowl", kind: "food", name: "Chicken rice bowl", amount: 1, unit: "serving", macros: bowl.per_serving }];
    const e = P.entryFor("a_1", "2026-11-30", "lunch", day.slots.lunch.suggestions.usuals[0], 1, "serving");
    const op = P.logOp(1, "2026-11-30", "lunch", [e]);
    const m = P.dayModel(day, [op], { today: "2026-11-30", minutes: 0 });
    expect(m.slots.lunch.entries).toHaveLength(1);
    expect(m.slots.lunch.entries[0].status).toBe("pending");
    expect(m.slots.lunch.usuals).toHaveLength(0);
    expect(m.totals.protein_g).toBe(41);
  });
  it("marks an entry whose write failed, so it shows a retry chip", () => {
    const op = { ...P.logOp(1, "2026-11-30", "lunch", [P.entryFor("a_1", "2026-11-30", "lunch", bowl, 1, "serving")]), status: "failed" };
    expect(P.dayModel(serverDay(), [op], {}).slots.lunch.entries[0].status).toBe("failed");
  });
  it("does not draw a FAILED edit, so a failed delete or move keeps its row and its retry chip", () => {
    const e = entry({});
    const del = { ...P.updateOp(1, e, { ...e, deleted: true }), status: "failed" };
    const m = P.dayModel(serverDay([e]), [del], {});
    expect(m.slots.lunch.entries).toHaveLength(1);
    expect(m.slots.lunch.entries[0]).toMatchObject({ status: "failed", deleted: false });
    const move = { ...P.updateOp(2, e, { ...e, slot: "dinner" }), status: "failed" };
    expect(P.dayModel(serverDay([e]), [move], {}).slots.lunch.entries[0].status).toBe("failed");
  });
  it("hides the Repeat chip once that meal is logged, so a second tap cannot log it twice", () => {
    const day = serverDay();
    const item = { ref_id: "f_bowl", kind: "food", name: "Chicken rice bowl", amount: 1, unit: "serving", macros: bowl.per_serving };
    day.slots.lunch.suggestions.repeat = { date: "2026-11-29", items: [item], totals: bowl.per_serving };
    expect(P.dayModel(day, [], {}).slots.lunch.repeat).not.toBeNull();
    const op = P.logOp(1, "2026-11-30", "lunch", [P.entryFor("a_1", "2026-11-30", "lunch", item, 1, "serving")]);
    expect(P.dayModel(day, [op], {}).slots.lunch.repeat).toBeNull();
  });
  it("does not draw a landed log twice once the server returns it", () => {
    const e = P.entryFor("a_1", "2026-11-30", "lunch", bowl, 1, "serving");
    const op = { ...P.logOp(1, "2026-11-30", "lunch", [e]), status: "done", doneAt: 5 };
    expect(P.dayModel(serverDay([{ ...e }]), [op], {}).slots.lunch.entries).toHaveLength(1);
  });
  it("applies an edit, a move and a delete on top of the server's day", () => {
    const e = entry({});
    const day = serverDay([e]);
    const more = P.updateOp(1, e, P.rescaleEntry(e, 2, "serving", 450));
    expect(P.dayModel(day, [more], {}).slots.lunch.entries[0]).toMatchObject({ amount: 2, protein_g: 82, status: "pending" });
    const moved = P.updateOp(2, e, { ...e, slot: "dinner" });
    const m = P.dayModel(day, [moved], {});
    expect(m.slots.lunch.entries).toHaveLength(0);
    expect(m.slots.dinner.entries).toHaveLength(1);
    expect(P.dayModel(day, [P.updateOp(3, e, { ...e, deleted: true })], {}).totals.kcal).toBe(0);
    // A move to another day leaves this one, and the other day draws it before it is re-read.
    const away = P.updateOp(4, e, { ...e, date: "2026-12-01" });
    expect(P.dayModel(day, [away], {}).totals.kcal).toBe(0);
    expect(P.dayModel({ ...serverDay(), date: "2026-12-01" }, [away], {}).totals.protein_g).toBe(41);
  });
});

describe("writes are safe to retry, and undo is a write", () => {
  it("sends the client-generated id with every logged item", () => {
    const e = P.entryFor("a_1", "2026-11-30", "lunch", bowl, 1.5, "serving");
    const q = P.entryFor("a_2", "2026-11-30", "lunch", { kind: "quick", name: "Snack", macros: { protein_g: 1, carbs_g: 2, fat_g: 3, alcohol_g: 0 } }, 1, "serving");
    const op = P.logOp(1, "2026-11-30", "lunch", [e, q]);
    expect(op.calls).toEqual([
      {
        name: "log_entries",
        arguments: {
          date: "2026-11-30",
          slot: "lunch",
          written_by: "app",
          items: [
            { id: "a_1", food_id: "f_bowl", amount: 1.5, unit: "serving" },
            { id: "a_2", quick: { protein_g: 1, carbs_g: 2, fat_g: 3, alcohol_g: 0, name: "Snack" } },
          ],
        },
      },
    ]);
  });
  it("logs a recipe by recipe_id", () => {
    const r = { ...bowl, id: "r1", kind: "recipe", serving_grams: null };
    expect(P.logItem(P.entryFor("a_3", "2026-11-30", "dinner", r, 1, "serving"))).toEqual({ id: "a_3", recipe_id: "r1", amount: 1, unit: "serving" });
  });
  it("sends an update as absolute values, so a repeat lands in the same place", () => {
    const e = entry({});
    const op = P.updateOp(1, e, { ...P.rescaleEntry(e, 2, "serving", 450), slot: "dinner" });
    expect(op.calls[0]).toEqual({ name: "update_entry", arguments: { id: "e1", written_by: "app", amount: 2, unit: "serving", slot: "dinner" } });
    expect(P.updateChanges(P.updateOp(2, e, { ...e }))).toBe(false);
  });
  it("undoes a log with a delete per entry, and an edit with its reverse", () => {
    const e = P.entryFor("a_1", "2026-11-30", "lunch", bowl, 1, "serving");
    const undoLog = P.undoOp(10, P.logOp(1, "2026-11-30", "lunch", [e]));
    expect(undoLog.map((o: any) => o.calls[0].arguments)).toEqual([{ id: "a_1", written_by: "app", deleted: true }]);
    const x = entry({});
    const edit = P.updateOp(2, x, P.rescaleEntry(x, 2, "serving", 450));
    expect(P.undoOp(11, edit)[0].calls[0].arguments).toEqual({ id: "e1", written_by: "app", amount: 1, unit: "serving" });
    const del = P.updateOp(3, x, { ...x, deleted: true });
    expect(P.undoOp(12, del)[0].calls[0].arguments).toEqual({ id: "e1", written_by: "app", deleted: false });
  });
  it("holds later writes to an entry behind its failed write, and lets other entries' writes through", () => {
    const a = entry({ id: "A" });
    const b = entry({ id: "B" });
    const failedA = { ...P.updateOp(1, a, P.rescaleEntry(a, 2, "serving", 450)), status: "failed" };
    const laterA = P.updateOp(2, a, P.rescaleEntry(a, 3, "serving", 450));
    const otherB = P.updateOp(3, b, { ...b, slot: "dinner" });
    expect(P.nextOp([failedA, laterA, otherB])).toBe(otherB);
    // Retried, the failed write goes first, and the later one after it.
    const retried = { ...failedA, status: "pending" };
    expect(P.nextOp([retried, laterA])).toBe(retried);
    expect(P.nextOp([{ ...retried, status: "done" }, laterA])).toBe(laterA);
    // A log that failed holds an edit of its own entry, which could not land before it.
    const log = { ...P.logOp(4, "2026-11-30", "lunch", [P.entryFor("a_9", "2026-11-30", "lunch", bowl, 1, "serving")]), status: "failed" };
    const e9 = log.entries[0];
    expect(P.nextOp([log, P.updateOp(5, e9, { ...e9, deleted: true })])).toBeNull();
  });
  it("lets a landed op go only once every date it touches is re-read after it landed", () => {
    const e = entry({});
    const move = { ...P.updateOp(1, e, { ...e, date: "2026-12-01" }), status: "done", doneAt: 5 };
    expect(P.settle([move], { "2026-11-30": 6 })).toHaveLength(1);
    expect(P.settle([move], { "2026-11-30": 6, "2026-12-01": 4 })).toHaveLength(1);
    expect(P.settle([move], { "2026-11-30": 6, "2026-12-01": 7 })).toHaveLength(0);
    expect(P.settle([{ ...move, status: "failed" }], { "2026-11-30": 9, "2026-12-01": 9 })).toHaveLength(1);
  });
});

describe("forms", () => {
  it("parses a goal, with alcohol defaulting to 0", () => {
    expect(P.parseGoal({ protein_g: "160", carbs_g: "220", fat_g: "75", alcohol_g: "" })).toEqual({ goal: { protein_g: 160, carbs_g: 220, fat_g: 75, alcohol_g: 0 } });
    expect(P.parseGoal({ protein_g: "-1", carbs_g: "1", fat_g: "1" }).error).toMatch(/Protein/);
    expect(P.goalSummary({ protein_g: 160, carbs_g: 220, fat_g: 75, alcohol_g: 14 })).toBe("2,293 kcal · 28% P 38% C 29% F 4% A");
  });
  it("parses a quick add, and refuses an empty one", () => {
    expect(P.parseQuick({ protein_g: "30", name: " Shake " })).toEqual({ macros: { protein_g: 30, carbs_g: 0, fat_g: 0, alcohol_g: 0 }, name: "Shake" });
    expect(P.parseQuick({}).error).toMatch(/at least one/);
  });
  it("makes ids the server accepts", () => {
    const id = P.makeId(new Uint8Array(16).fill(200));
    expect(id).toMatch(/^[A-Za-z0-9_.:-]{1,64}$/);
    expect(id).toHaveLength(18);
  });
});

describe("the food database", () => {
  const rice = {
    id: "usda:169756", source: "usda", name: "Rice, white, cooked", brand: null, restaurant: null,
    per_100g: { protein_g: 2.7, carbs_g: 28.2, fat_g: 0.3, alcohol_g: 0, kcal: 126 },
    portions: [
      { label: "100 g", grams: 100, macros: { protein_g: 2.7, carbs_g: 28.2, fat_g: 0.3, alcohol_g: 0, kcal: 126 } },
      { label: "1 cup", grams: 158, macros: { protein_g: 4.3, carbs_g: 44.6, fat_g: 0.5, alcohol_g: 0, kcal: 200 } },
    ],
    default_portion: "1 cup",
  };
  const burrito = {
    id: "menustat:73418", source: "menustat", name: "Chicken Burrito", restaurant: "Chipotle", per_100g: null,
    portions: [{ label: "1 item", grams: null, macros: { protein_g: 58, carbs_g: 113, fat_g: 40, alcohol_g: 0, kcal: 1044 } }],
    default_portion: "1 item",
  };

  it("routes to the database sheet over a day, for a slot", () => {
    expect(P.parseRoute("#day/2026-11-29/db/lunch")).toEqual({ tab: "today", date: "2026-11-29", sheet: { type: "db", slot: "lunch" } });
    expect(P.buildRoute({ tab: "today", date: null, sheet: { type: "db", slot: "snack" } })).toBe("db/snack");
  });

  it("offers each portion, then grams when the weight is known, and starts on the default portion", () => {
    expect(P.dbUnits(rice)).toEqual(["100 g", "1 cup", "g"]);
    expect(P.dbUnits(burrito)).toEqual(["1 item"]);
    expect(P.dbStart(rice)).toEqual({ unit: "1 cup", amount: 1 });
    expect(P.dbStart({ ...rice, default_portion: null, portions: [] })).toEqual({ unit: "g", amount: 100 });
  });

  it("scales by portion or by grams", () => {
    expect(P.dbScale(rice, 1.5, "1 cup")).toEqual({ grams: 237, macros: { protein_g: 6.5, carbs_g: 66.9, fat_g: 0.8, alcohol_g: 0, kcal: 301 } });
    expect(P.dbScale(rice, 200, "g").macros.carbs_g).toBe(56.4);
    expect(P.dbScale(burrito, 100, "g")).toBeNull();
    expect(P.dbStep(1, "1 cup", 1)).toBe(1.25);
    expect(P.dbStep(100, "g", -1)).toBe(90);
  });

  it("plans an Add as save_food under the source's own id, at the chosen portion", () => {
    const plan = P.dbPlan(rice, 1.5, "1 cup");
    expect(plan).toEqual({
      save: { id: "usda:169756", name: "Rice, white, cooked", kind: "food", serving_label: "1 cup (158 g)", serving_grams: 158, protein_g: 4.3, carbs_g: 44.6, fat_g: 0.5, alcohol_g: 0, source: "usda:169756", archived: false },
      amount: 1.5,
      unit: "serving",
    });
    // In grams, the food's serving is its default portion and the log is in g.
    expect(P.dbPlan(rice, 180, "g")).toMatchObject({ save: { serving_label: "1 cup (158 g)", serving_grams: 158 }, amount: 180, unit: "g" });
    expect(P.dbPlan(burrito, 1, "1 item").save).toMatchObject({ name: "Chipotle — Chicken Burrito", kind: "restaurant", serving_label: "1 item", source: "menustat:73418" });
    // Absolute, so a re-pick with no weight clears an older serving size.
    expect(P.dbPlan(burrito, 1, "1 item").save.serving_grams).toBeNull();
  });

  it("never plans a write for anything FatSecret", () => {
    expect(P.dbPlan({ ...rice, id: "fatsecret:1", source: "fatsecret" }, 1, "1 cup")).toBeNull();
    expect(P.dbPlan({ ...rice, source: "FatSecret" }, 1, "1 cup")).toBeNull();
    const fsRestaurant = { loggable: true, input: { restaurant: "x", item: "y" }, estimate: { expected: { protein_g: 1, carbs_g: 1, fat_g: 1, alcohol_g: 0 }, expected_from: { id: "fatsecret:9" } } };
    expect(P.restaurantPlan(fsRestaurant)).toBeNull();
    expect(P.restaurantPlan({ loggable: false, estimate: null })).toBeNull();
  });

  it("plans a restaurant item under a stable id, named by the menu when MenuStat matched", () => {
    const expected = { protein_g: 58, carbs_g: 113, fat_g: 40, alcohol_g: 0, kcal: 1044 };
    const menu = { loggable: true, input: { restaurant: "mcd", item: "big mac", size: "large" }, estimate: { expected, expected_from: { id: "menustat:5", source: "menustat", restaurant: "McDonald's", name: "Big Mac" } } };
    expect(P.restaurantPlan(menu)).toEqual({
      save: { id: "menustat:5", name: "McDonald's — Big Mac", kind: "restaurant", serving_label: "1 large", serving_grams: null, protein_g: 58, carbs_g: 113, fat_g: 40, alcohol_g: 0, source: "menustat:5", archived: false },
      amount: 1,
      unit: "serving",
    });
    // A generic dish: the typed words, title-cased without breaking an apostrophe, and an id made from them.
    const generic = { loggable: true, input: { restaurant: "joe's diner", item: "chicken burrito", size: "16 oz" }, estimate: { expected, expected_from: { id: "usda:2709", source: "usda", name: "Burrito with chicken" } } };
    const plan = P.restaurantPlan(generic);
    expect(plan.save).toMatchObject({ id: "rest:joe-s-diner-chicken-burrito", name: "Joe's Diner — Chicken Burrito", serving_label: "1 item", source: "usda:2709" });
    expect(P.restaurantPlan(generic).save.id).toBe(plan.save.id);
  });

  it("carries FatSecret's attribution, and filters the Restaurant chip to restaurant foods", () => {
    expect(P.FATSECRET).toEqual({ text: "Powered by fatsecret Platform API", url: "https://platform.fatsecret.com" });
    expect(P.CHIPS).toContain("restaurant");
    const lib = [{ ...bowl }, { ...bowl, id: "r", kind: "restaurant", name: "Chipotle — Bowl" }];
    expect(P.filterLibrary(lib, "", "restaurant").map((i: any) => i.id)).toEqual(["r"]);
    expect(P.rangeText({ low: 40, high: 46 })).toBe("40–46");
    expect(P.rangeText({ low: 58, high: 58 })).toBe("");
  });
});

describe("recipes", () => {
  it("routes to a recipe under the Library", () => {
    expect(P.parseRoute("#library/recipe/rcp_ab12")).toEqual({ tab: "library", date: null, sheet: { type: "recipe", id: "rcp_ab12" } });
    expect(P.buildRoute({ tab: "library", date: null, sheet: { type: "recipe", id: "rcp_ab12" } })).toBe("library/recipe/rcp_ab12");
    expect(P.parseRoute("#library/recipe/not%20an%20id").sheet).toBeNull();
  });

  it("badges a recipe by status, from the library item's source", () => {
    expect(P.recipeStatus({ source: "recipe:partial" })).toBe("partial");
    expect(P.recipeBadge("partial", 2)).toBe("2 unresolved");
    expect(P.recipeBadge("needs_review")).toBe("check servings");
    expect(P.recipeBadge("ok")).toBe("");
  });

  it("says what an ingredient line matched, or that it counts as zero", () => {
    const m = { protein_g: 16, carbs_g: 32, fat_g: 8, alcohol_g: 0, kcal: 264 };
    expect(P.ingredientSub({ matched_name: "Lentils, raw", grams: 192, macros: m, flags: [] })).toBe("Lentils, raw · 192 g · 16P 32C 8F");
    expect(P.ingredientSub({ matched_name: "", grams: null, macros: m, flags: ["unresolved"] })).toBe("no match: counted as 0");
    expect(P.ingredientSub({ matched_name: "", grams: null, macros: m, flags: ["to_taste"] })).toBe("to taste");
    expect(P.ingredientSub({ excluded: true, flags: ["excluded"], macros: m })).toBe("left out");
  });

  it("sums up a sync that took several calls", () => {
    expect(P.syncSummary([{ computed: [{ was: "new" }, { was: "new" }], remaining: 1 }, { computed: [{ was: "changed" }], remaining: 0 }])).toBe("2 new, 1 changed");
    expect(P.syncSummary([{ computed: [], remaining: 0 }])).toBe("no changes");
    expect(P.syncSummary([{ computed: [{ was: "new" }], remaining: 3 }])).toBe("1 new, 3 to go");
  });
});

describe("trends", () => {
  const goalDay = { protein_g: 160, carbs_g: 220, fat_g: 75, alcohol_g: 14, kcal: 2293 };
  const day = (date: string, logged: boolean, p = 0, c = 0, f = 0, a = 0, g: any = goalDay) => ({
    date, logged, totals: { protein_g: p, carbs_g: c, fat_g: f, alcohol_g: a, kcal: 4 * p + 4 * c + 9 * f + 7 * a }, goal: g,
  });

  it("routes to a range, 7 by default", () => {
    expect(P.parseRoute("#trends")).toMatchObject({ tab: "trends", range: 7 });
    expect(P.parseRoute("#trends/90")).toMatchObject({ tab: "trends", range: 90 });
    expect(P.parseRoute("#trends/5").range).toBe(7);
    expect(P.buildRoute({ tab: "trends", range: 28 })).toBe("trends/28");
    expect(P.buildRoute({ tab: "trends", range: 7 })).toBe("trends");
  });

  it("asks for the last N days ending today", () => {
    expect(P.trendRange("2026-11-30", 7)).toEqual({ from: "2026-11-24", to: "2026-11-30" });
    expect(P.trendRange("2026-11-30", 90)).toEqual({ from: "2026-09-02", to: "2026-11-30" });
  });

  it("draws an unlogged day as a gap: no bar, no segments", () => {
    const c = P.trendChart([day("2026-11-28", true, 100, 200, 50), day("2026-11-29", false), day("2026-11-30", true, 160, 220, 75, 14)], 300, 100);
    expect(c.bars.map((b: any) => b.gap)).toEqual([false, true, false]);
    expect(c.bars[1].segments).toEqual([]);
    // Stacked bottom-up: protein first, and the segments add up to the day's kcal.
    expect(c.bars[0].segments.map((s: any) => s.key)).toEqual(["protein_g", "carbs_g", "fat_g"]);
    expect(c.bars[2].kcal).toBe(4 * 160 + 4 * 220 + 9 * 75 + 7 * 14);
    expect(c.yMax).toBe(3000);
    const sum = c.bars[2].segments.reduce((a: number, s: any) => a + s.h, 0);
    // 14 px are kept above the bars for the scale's label.
    expect(sum).toBeCloseTo((c.bars[2].kcal / c.yMax) * (100 - 14), 0);
    expect(Math.min(...c.bars.flatMap((b: any) => b.segments.map((s: any) => s.y)))).toBeGreaterThanOrEqual(14);
  });

  it("draws nothing worse than an empty box for no days or zero kcal", () => {
    expect(P.trendChart([], 300, 100)).toMatchObject({ bars: [], goalLines: [], yMax: 500 });
    const z = P.trendChart([day("a", true, 0, 0, 0, 0, null)], 300, 100);
    expect(z.bars[0]).toMatchObject({ gap: false, segments: [] });
    expect(Number.isFinite(z.bars[0].x)).toBe(true);
  });

  it("draws the goal as one line per run of the same goal, broken where there is none", () => {
    const c = P.trendChart([day("a", true, 1), day("b", true, 1), day("c", true, 1, 0, 0, 0, null), day("d", true, 1, 0, 0, 0, { ...goalDay, protein_g: 100 })], 400, 100);
    expect(c.goalLines).toHaveLength(2);
    expect(c.goalLines[0]).toMatchObject({ x1: 0, x2: 200 });
    expect(c.goalLines[1]).toMatchObject({ x1: 300, x2: 400 });
  });

  it("lays 90 days across the width, each with its own slot", () => {
    const days = Array.from({ length: 90 }, (_, i) => day(`d${i}`, i % 3 !== 0, 100, 100, 50));
    const c = P.trendChart(days, 560, 160);
    expect(c.bars).toHaveLength(90);
    expect(c.bars.filter((b: any) => b.gap)).toHaveLength(30);
    expect(c.bars[89].x + c.bars[89].w).toBeLessThanOrEqual(560);
  });

  it("rows: the average against the average goal, and days within goal out of the days judged", () => {
    const rows = P.trendRows({
      // Logged days include ones before any goal; the rows compare like for like.
      average_per_logged_day: { protein_g: 1, carbs_g: 1, fat_g: 1, alcohol_g: 1, kcal: 0 },
      average_per_judged_day: { protein_g: 142.4, carbs_g: 250, fat_g: 70, alcohol_g: 20, kcal: 0 },
      average_goal_per_judged_day: { protein_g: 160, carbs_g: 220, fat_g: 75, alcohol_g: 14, kcal: 0 },
      days_judged_against_a_goal: 7,
      days_within_goal: { protein_g: 5, carbs_g: 2, fat_g: 6, alcohol_g: 4 },
    });
    expect(rows.map((r: any) => [r.key, r.average, r.goal, r.pct, r.over])).toEqual([
      ["protein_g", 142.4, 160, 89, false],
      ["carbs_g", 250, 220, 114, true],
      ["fat_g", 70, 75, 93, false],
      ["alcohol_g", 20, 14, 143, true],
    ]);
    expect(rows[0].within).toBe("5 of 7 days within goal");
    expect(rows[3].within).toBe("4 of 7 days at or under");
    const noGoal = P.trendRows({ average_per_logged_day: { protein_g: 90, carbs_g: 1, fat_g: 1, alcohol_g: 0 }, average_per_judged_day: null, average_goal_per_judged_day: null, days_judged_against_a_goal: 0, days_within_goal: { protein_g: 0 } });
    expect(noGoal[0]).toMatchObject({ average: 90, goal: null, within: "no goal to judge by" });
  });
});

describe("the body screen's pure pieces", () => {
  it("routes #body", () => {
    expect(P.parseRoute("#body")).toEqual({ tab: "body", date: null, sheet: null });
    expect(P.buildRoute({ tab: "body", date: null, sheet: null })).toBe("body");
  });

  it("reads eight whole Monday-start weeks through today", () => {
    expect(P.mondayOf("2026-12-02")).toBe("2026-11-30");
    expect(P.mondayOf("2026-11-30")).toBe("2026-11-30");
    expect(P.mondayOf("2026-12-06")).toBe("2026-11-30");
    expect(P.bodyRange("2026-12-02")).toEqual({ from: "2026-10-12", to: "2026-12-02" });
  });

  it("parses a typed reading and never guesses one", () => {
    expect(P.parseReading("82.4", "weight")).toEqual({ value: 82.4 });
    expect(P.parseReading(" 82,4 ", "weight")).toEqual({ value: 82.4 });
    expect(P.parseReading("", "weight").error).toMatch(/Type a number/);
    expect(P.parseReading("82kg", "weight").error).toMatch(/not a number/);
    expect(P.parseReading("0", "waist").error).toMatch(/more than 0/);
    expect(P.parseReading("100", "body_fat").error).toMatch(/under 100/);
    expect(P.parseReading("824", "weight", "kg").error).toMatch(/typo/);
    expect(P.parseReading("824", "weight", "lb")).toEqual({ value: 824 });
    expect(P.parseReading("130", "waist", "in").error).toMatch(/typo/);
  });

  it("formats values, changes, photo sets, times and links", () => {
    expect(P.bodyValue(82.44, "kg")).toBe("82.4 kg");
    expect(P.bodyValue(18.2, "%")).toBe("18.2%");
    expect(P.bodyValue(null, "kg")).toBe("—");
    expect(P.changeText(-0.64, "lb")).toBe("−0.6 lb");
    expect(P.changeText(0.4, "lb")).toBe("+0.4 lb");
    expect(P.changeText(0, "lb")).toBe("±0 lb");
    expect(P.changeText(null, "lb")).toBe("");
    expect(P.photoLine({ front: true, side: false, back: true })).toBe("Front ✓ · Side — · Back ✓");
    expect(P.hhmm(7 * 60 + 5)).toBe("07:05");
    expect(P.parseLink(" https://drive.google.com/file/d/x/view ")).toEqual({ link: "https://drive.google.com/file/d/x/view" });
    expect(P.parseLink("http://x").error).toMatch(/https/);
    expect(P.parseLink("data:image/png;base64,AA").error).toMatch(/https/);
  });
});

describe("progress", () => {
  const goal = { protein_g: 160, carbs_g: 220, fat_g: 75, alcohol_g: 14, kcal: 2293 };
  const logDay = (date: string, logged: boolean, p = 0, kcal = 0, g: any = goal) => ({
    date, logged, totals: { protein_g: p, carbs_g: 0, fat_g: 0, alcohol_g: 0, kcal }, goal: g,
  });

  it("routes to a range, a month by default, and refuses anything else", () => {
    expect(P.parseRoute("#progress/14")).toMatchObject({ tab: "progress", range: 14 });
    expect(P.parseRoute("#progress/7").range).toBe(30);
    expect(P.parseRoute("#progress/<x>").range).toBe(30);
    expect(P.buildRoute({ tab: "progress", range: 30 })).toBe("progress");
    expect(P.buildRoute({ tab: "progress" })).toBe("progress");
    expect(P.buildRoute({ tab: "progress", range: 14 })).toBe("progress/14");
    expect(P.PROGRESS_RANGES.map(P.progressLabel)).toEqual(["2 weeks", "1 month", "3 months", "All"]);
  });

  it("reads the body log six days early for the first average, never past one call's reach", () => {
    expect(P.progressRange("2026-11-30", 14)).toEqual({
      log: { from: "2026-11-17", to: "2026-11-30" },
      body: { from: "2026-11-11", to: "2026-11-30" },
    });
    const all = P.progressRange("2026-11-30", "all");
    expect(all.log).toEqual({ from: "2025-11-30", to: "2026-11-30" });
    expect(all.body).toEqual(all.log);
    expect(P.dateSpan(all.log.from, all.log.to)).toHaveLength(366);
  });

  it("averages the DAILY weights of the trailing seven days, on every day its week has one", () => {
    const ma = P.movingAverage([
      { date: "2026-11-01", weight: 80 },
      { date: "2026-11-03", weight: 82 },
      { date: "2026-11-02", weight: null },
      { date: "2026-11-07", weight: 81 },
      { date: "2026-11-08", weight: 79 },
    ], P.dateSpan("2026-11-01", "2026-11-16"));
    expect(ma.filter((p: any) => p.weight !== null).map((p: any) => [p.date, p.average, p.count])).toEqual([
      ["2026-11-01", 80, 1],
      ["2026-11-03", 81, 2],
      ["2026-11-07", 81, 3],
      // Nov 1 has left the window (Nov 2–8).
      ["2026-11-08", 80.7, 3],
    ]);
    // A day with no weigh-in of its own carries its week's average…
    expect(ma.find((p: any) => p.date === "2026-11-05")).toEqual({ date: "2026-11-05", weight: null, average: 81, count: 2 });
    // …until a whole week has none.
    expect(ma.find((p: any) => p.date === "2026-11-14").average).toBe(79);
    expect(ma.find((p: any) => p.date === "2026-11-15").average).toBeNull();
  });

  it("lines get_log and get_body up day by day, with gaps as null, never zero", () => {
    const log = { from: "2026-11-28", to: "2026-11-30", days: [logDay("2026-11-28", true, 150, 2100), logDay("2026-11-29", false), logDay("2026-11-30", true, 170, 2400, null)] };
    const body = { units: { weight: "lb" }, days: [{ date: "2026-11-24", weight: 182 }, { date: "2026-11-29", weight: 180 }] };
    const d = P.progressData(log, body, 14);
    expect(d.unit).toBe("lb");
    expect(d.days).toEqual([
      { date: "2026-11-28", weight: null, average: 182, kcal: 2100, protein: 150, kcalGoal: 2293, proteinGoal: 160, kcalWithin: true, proteinWithin: true },
      { date: "2026-11-29", weight: 180, average: 181, kcal: null, protein: null, kcalGoal: 2293, proteinGoal: 160, kcalWithin: null, proteinWithin: null },
      { date: "2026-11-30", weight: null, average: 181, kcal: 2400, protein: 170, kcalGoal: null, proteinGoal: null, kcalWithin: null, proteinWithin: null },
    ]);
    // Like for like: intake on the one judged day against that day's goal; within 10% on protein.
    expect(d.stats.protein).toEqual({ logged: 2, judged: 1, within: 1, average: 160, averageOnJudged: 150, goal: 160 });
    expect(d.stats.kcal.within).toBe(1);
    expect(d.stats).toMatchObject({ days: 3, weighIns: 1, latestAverage: 181, latestDate: "2026-11-30", change: -1 });
  });

  it("judges within 10% on unrounded totals, and takes get_log's own protein verdict", () => {
    // 176.04 g against 160 is 16.04 over, outside 10%; rounded to 176.0 it would pass.
    const edge = { from: "2026-11-30", to: "2026-11-30", days: [logDay("2026-11-30", true, 176.04, 2293)] };
    const d = P.progressData(edge, { days: [] }, 14);
    expect(d.days[0].protein).toBe(176);
    expect(d.stats.protein.within).toBe(0);
    expect(d.stats.kcal.within).toBe(1);
    // get_log's verdict wins where it gave one.
    const served = { ...edge, days: [{ ...edge.days[0], totals: { ...edge.days[0].totals, protein_g: 150 }, within_goal: { protein_g: false } }] };
    expect(P.progressData(served, { days: [] }, 14).stats.protein.within).toBe(0);
  });

  it("reports the weight change over the range, and nothing when nothing was recorded", () => {
    const log = { from: "2026-11-28", to: "2026-11-30", days: [logDay("2026-11-28", false), logDay("2026-11-29", false), logDay("2026-11-30", false)] };
    const empty = P.progressData(log, { days: [] }, 14).stats;
    expect(empty).toMatchObject({ weighIns: 0, latestAverage: null, change: null });
    expect(empty.kcal).toMatchObject({ logged: 0, judged: 0, within: 0, average: null });
    const s = P.progressData(log, { days: [{ date: "2026-11-28", weight: 82 }, { date: "2026-11-30", weight: 80 }] }, 14).stats;
    expect(s).toMatchObject({ weighIns: 2, latestAverage: 81, change: -1 });
  });

  it("starts 'all' at the first day with anything recorded", () => {
    const days = P.dateSpan("2026-11-01", "2026-11-10").map((date: string) => logDay(date, date >= "2026-11-06", 100, 1500));
    const log = { from: "2026-11-01", to: "2026-11-10", days };
    expect(P.progressData(log, { days: [{ date: "2026-11-04", weight: 80 }] }, "all").from).toBe("2026-11-04");
    expect(P.progressData(log, { days: [] }, "all").from).toBe("2026-11-06");
    expect(P.progressData({ ...log, days: days.map((d: any) => ({ ...d, logged: false })) }, { days: [] }, "all").from).toBe("2026-11-01");
  });

  it("picks round ticks", () => {
    expect(P.niceTicks(178.3, 184.9, 4)).toMatchObject({ min: 178, max: 186, step: 2, ticks: [178, 180, 182, 184, 186] });
    expect(P.niceTicks(0, 2400, 4).ticks).toEqual([0, 1000, 2000, 3000]);
    const flat = P.niceTicks(80, 80, 4);
    expect(flat.max).toBeGreaterThan(flat.min);
  });

  it("lays every day in its own slot, on the same axis in all three charts", () => {
    const log = { from: "2026-11-01", to: "2026-11-30", days: P.dateSpan("2026-11-01", "2026-11-30").map((date: string, i: number) => logDay(date, i % 4 !== 0, 140 + i, 2000 + i * 10)) };
    const body = { units: { weight: "kg" }, days: P.dateSpan("2026-11-01", "2026-11-30").filter((_: string, i: number) => i % 2 === 0).map((date: string, i: number) => ({ date, weight: 82 - i * 0.1 })) };
    const data = P.progressData(log, body, 30);
    const w = P.progressChart(data.days, "weight", 560, 190);
    const k = P.progressChart(data.days, "kcal", 560, 150);
    expect(w.dots).toHaveLength(15);
    expect(w.line.startsWith("M")).toBe(true);
    expect(k.bars).toHaveLength(22);
    expect(k.goalLines).toHaveLength(1);
    expect(k.goalLines[0]).toMatchObject({ x1: k.plot.x, x2: round(k.plot.x + k.plot.w) });
    // The same day sits at the same x in both charts.
    const dayX = w.dots[1].x;
    const bar = k.bars.find((b: any) => b.date === w.dots[1].date);
    expect(bar.x + bar.w / 2).toBeCloseTo(dayX, 0);
    // Bars stand on zero and stay in the plot.
    for (const b of k.bars) expect(b.y + b.h).toBeCloseTo(k.plot.y + k.plot.h, 0);
    expect(Math.min(...k.bars.map((b: any) => b.y))).toBeGreaterThanOrEqual(k.plot.y);
    // The pointer maps back to the day under it, clamped at both ends.
    expect(P.progressIndexAt(dayX, w, data.days.length)).toBe(2);
    expect(P.progressIndexAt(-50, w, data.days.length)).toBe(0);
    expect(P.progressIndexAt(9999, w, data.days.length)).toBe(29);
  });

  it("breaks the average line after a week with no weigh-in", () => {
    const row = (date: string, average: number | null) => ({ date, weight: null, average, kcal: null, protein: null, kcalGoal: null, proteinGoal: null });
    const c = P.progressChart([row("a", 80), row("b", 81), row("c", null), row("d", 82), row("e", 82)], "weight", 560, 190);
    expect(c.line.match(/M/g)).toHaveLength(2);
    expect(c.line.match(/L/g)).toHaveLength(2);
  });

  it("draws an empty range as an empty box, not NaN", () => {
    const c = P.progressChart([{ date: "2026-11-30", weight: null, average: null, kcal: null, protein: null, kcalGoal: null, proteinGoal: null }], "weight", 560, 190);
    expect(c.dots).toEqual([]);
    expect(c.line).toBe("");
    expect(c.ticks.every((t: any) => Number.isFinite(t.y))).toBe(true);
  });

  it("reads a day out", () => {
    const day = { date: "2026-11-30", weight: 180.2, average: 181, kcal: 2412, protein: 151, kcalGoal: 2293, proteinGoal: 160 };
    expect(P.progressTip(day, "weight", "lb")).toEqual({ title: "Mon Nov 30", lines: ["Weigh-in 180.2 lb", "7-day avg 181 lb"] });
    expect(P.progressTip(day, "kcal", "lb").lines).toEqual(["2,412 kcal", "Goal 2,293 (+119)"]);
    expect(P.progressTip(day, "protein", "lb").lines).toEqual(["151 g protein", "Goal 160 (\u22129)"]);
    expect(P.progressTip({ ...day, kcal: null }, "kcal", "lb").lines).toEqual(["Nothing logged", "Goal 2,293"]);
  });
});

const round = (n: number) => Math.round(n * 10) / 10;
