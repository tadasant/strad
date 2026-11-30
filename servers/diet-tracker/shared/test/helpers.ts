import type { Entry, Food, Goal, Slot } from "../src/index.js";
import { kcalOf } from "../src/index.js";

let seq = 0;

/** An entry with sensible defaults; macros are the per-entry totals. */
export function entry(p: Partial<Entry> & { date: string; slot: Slot }): Entry {
  seq += 1;
  const m = {
    protein_g: p.protein_g ?? 0,
    carbs_g: p.carbs_g ?? 0,
    fat_g: p.fat_g ?? 0,
    alcohol_g: p.alcohol_g ?? 0,
  };
  return {
    id: p.id ?? `t${seq}`,
    rev: p.rev ?? 1,
    date: p.date,
    slot: p.slot,
    kind: p.kind ?? (p.ref_id ? "food" : "quick"),
    ref_id: p.ref_id ?? "",
    name: p.name ?? "x",
    amount: p.amount ?? 1,
    unit: p.unit ?? "serving",
    grams: p.grams ?? null,
    ...m,
    kcal: kcalOf(m),
    source: p.source ?? "",
    note: p.note ?? "",
    deleted: p.deleted ?? false,
    written_at: p.written_at ?? `2026-01-01T00:00:${String(seq % 60).padStart(2, "0")}.${String(seq).padStart(3, "0")}Z`,
    written_by: p.written_by ?? "mcp",
  };
}

export function food(p: Partial<Food> & { id: string; name: string }): Food {
  const m = {
    protein_g: p.protein_g ?? 10,
    carbs_g: p.carbs_g ?? 10,
    fat_g: p.fat_g ?? 10,
    alcohol_g: p.alcohol_g ?? 0,
  };
  return {
    brand: "",
    kind: "food",
    serving_label: "",
    serving_grams: null,
    source: "manual",
    archived: false,
    updated_at: "",
    ...p,
    ...m,
    kcal: kcalOf(m),
  };
}

export function goal(effective_from: string, p: number, c: number, f: number, a: number, set_at = "x"): Goal {
  return { effective_from, protein_g: p, carbs_g: c, fat_g: f, alcohol_g: a, set_at };
}
