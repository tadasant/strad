import { describe, expect, it } from "vitest";
import { Ledger, dateCell, entryFromRecord, goalOn, kcalOf, slotAt } from "../src/index.js";
import { entry, food, goal } from "./helpers.js";

describe("the Entries fold", () => {
  it("the highest rev wins, whatever order the rows are in", () => {
    const l = new Ledger();
    l.applyEntry(entry({ id: "a", rev: 2, date: "2026-11-01", slot: "lunch", protein_g: 20 }));
    l.applyEntry(entry({ id: "a", rev: 1, date: "2026-11-01", slot: "lunch", protein_g: 10 }));
    l.applyEntry(entry({ id: "a", rev: 3, date: "2026-11-02", slot: "dinner", protein_g: 30 }));
    expect(l.entries.get("a")).toMatchObject({ rev: 3, date: "2026-11-02", slot: "dinner", protein_g: 30 });
    expect(l.live()).toHaveLength(1);
  });

  it("a tombstone hides the entry and keeps beating older revs; a later rev undoes it", () => {
    const l = new Ledger();
    l.applyEntry(entry({ id: "a", rev: 1, date: "2026-11-01", slot: "lunch" }));
    l.applyEntry(entry({ id: "a", rev: 2, date: "2026-11-01", slot: "lunch", deleted: true }));
    l.applyEntry(entry({ id: "a", rev: 1, date: "2026-11-01", slot: "lunch" })); // a stale row re-read
    expect(l.live()).toHaveLength(0);
    expect(l.entries.get("a")?.deleted).toBe(true);
    l.applyEntry(entry({ id: "a", rev: 3, date: "2026-11-01", slot: "lunch", deleted: false }));
    expect(l.live()).toHaveLength(1);
  });

  it("duplicate ids at the same rev (a retried append) fold to one entry, the later row", () => {
    const l = new Ledger();
    l.applyEntry(entry({ id: "a", rev: 1, date: "2026-11-01", slot: "lunch", note: "first" }));
    l.applyEntry(entry({ id: "a", rev: 1, date: "2026-11-01", slot: "lunch", note: "second" }));
    expect(l.live()).toHaveLength(1);
    expect(l.entries.get("a")?.note).toBe("second");
  });

  it("applying the same row twice changes nothing", () => {
    const l = new Ledger();
    const e = entry({ id: "a", rev: 4, date: "2026-11-01", slot: "lunch" });
    l.applyEntry(e);
    l.applyEntry(e);
    expect([...l.entries.values()]).toEqual([e]);
  });
});

describe("ties are decided by timestamps, not row order", () => {
  it("a same-rev duplicate folds to the later written_at, whichever row comes first", () => {
    const l = new Ledger();
    l.applyEntry(entry({ id: "a", rev: 1, date: "2026-11-01", slot: "lunch", note: "new", written_at: "2026-11-01T02:00:00Z" }));
    l.applyEntry(entry({ id: "a", rev: 1, date: "2026-11-01", slot: "lunch", note: "old", written_at: "2026-11-01T01:00:00Z" }));
    expect(l.entries.get("a")?.note).toBe("new");
  });
  it("a food edit and a goal re-set win by updated_at / set_at even when stored above the original", () => {
    const l = new Ledger();
    l.applyFood(food({ id: "f", name: "New", updated_at: "2026-11-02T00:00:00Z" }));
    l.applyFood(food({ id: "f", name: "Old", updated_at: "2026-11-01T00:00:00Z" }));
    expect(l.foods.get("f")?.name).toBe("New");
    l.applyGoal(goal("2026-11-01", 170, 200, 70, 14, "2026-11-02T00:00:00Z"));
    l.applyGoal(goal("2026-11-01", 150, 200, 70, 14, "2026-11-01T00:00:00Z"));
    expect(l.goals()[0].protein_g).toBe(170);
  });
});

describe("goals", () => {
  const goals = [goal("2026-11-01", 150, 200, 70, 14), goal("2026-11-04", 160, 180, 70, 0)];
  it("the goal for a day is the latest effective_from at or before it", () => {
    expect(goalOn(goals, "2026-10-31")).toBeNull();
    expect(goalOn(goals, "2026-11-01")?.protein_g).toBe(150);
    expect(goalOn(goals, "2026-11-03")?.protein_g).toBe(150);
    expect(goalOn(goals, "2026-11-04")?.protein_g).toBe(160);
    expect(goalOn(goals, "2027-01-01")?.protein_g).toBe(160);
  });
  it("a second goal for the same day replaces the first", () => {
    const l = new Ledger();
    l.applyGoal(goal("2026-11-01", 150, 200, 70, 14));
    l.applyGoal(goal("2026-11-01", 170, 200, 70, 14));
    expect(l.goals()).toHaveLength(1);
    expect(l.goals()[0].protein_g).toBe(170);
  });
});

describe("cells", () => {
  it("reads a date a person typed (a serial) and one written as text", () => {
    expect(dateCell("2026-11-30")).toBe("2026-11-30");
    expect(dateCell(46356)).toBe("2026-11-30");
    expect(dateCell("11/30/2026")).toBe("");
  });
  it("skips a row that is not an entry, and derives kcal rather than reading it", () => {
    expect(entryFromRecord({ id: "", date: "2026-11-30", slot: "lunch" })).toBeNull();
    expect(entryFromRecord({ id: "a", date: "2026-11-30", slot: "brunch" })).toBeNull();
    const e = entryFromRecord({ id: "a", rev: "2", date: "2026-11-30", slot: "Lunch", protein_g: "10", fat_g: 1, kcal: 9999, deleted: "TRUE" });
    expect(e).toMatchObject({ rev: 2, slot: "lunch", protein_g: 10, kcal: 49, deleted: true });
  });
  it("kcal is 4P + 4C + 9F + 7A", () => {
    expect(kcalOf({ protein_g: 10, carbs_g: 10, fat_g: 10, alcohol_g: 10 })).toBe(240);
  });
  it("slots follow the time of day", () => {
    expect(slotAt(7 * 60)).toBe("breakfast");
    expect(slotAt(10 * 60 + 30)).toBe("lunch");
    expect(slotAt(15 * 60 + 30)).toBe("snack");
    expect(slotAt(19 * 60)).toBe("dinner");
    expect(slotAt(22 * 60)).toBe("snack");
  });
});
