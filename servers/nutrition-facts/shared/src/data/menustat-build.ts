/**
 * MenuStat's CSV → one record per menu item, at its LATEST year.
 *
 * The NYC Open Data export has a row per item per year (2017 and 2018). The
 * spec says to use the latest year available, so an item that appears in both
 * keeps 2018's numbers, and an item MenuStat only has for 2017 (dropped from
 * the menu, or not re-collected) keeps 2017's and says so in its year. Rows
 * with no calories — 9,904 of them, mostly beverages MenuStat listed without
 * values — carry no evidence and are dropped.
 *
 * A missing column or a number that does not parse THROWS. Read as "no value"
 * instead, either would drop items while the image build stayed green.
 */

import type { NutrientTuple } from "../nutrients.js";
import { squash } from "../text.js";
import { csvRecords } from "./csv.js";
import type { MenuStatRecord } from "./format.js";

/** MenuStat columns in `NUTRIENT_KEYS` order. */
const COLUMNS = [
  "calories",
  "protein",
  "carbohydrates",
  "total_fat",
  "dietary_fiber",
  "sugar",
  "saturated_fat",
  "sodium",
];

function cell(r: Record<string, string>, column: string): string {
  const text = r[column];
  if (text === undefined) {
    throw new Error(`MenuStat CSV has no "${column}" column; it has: ${Object.keys(r).join(", ")}`);
  }
  return text.trim();
}

function num(r: Record<string, string>, column: string): number | null {
  const text = cell(r, column);
  if (text === "") return null;
  const n = Number(text);
  if (!Number.isFinite(n)) {
    throw new Error(
      `MenuStat CSV: "${text}" in column "${column}" is not a number (menu_item_id ${r.menu_item_id})`,
    );
  }
  return n;
}

function integer(r: Record<string, string>, column: string): number {
  const n = num(r, column);
  if (n === null || !Number.isInteger(n)) {
    throw new Error(`MenuStat CSV: "${r[column]}" in column "${column}" is not an integer`);
  }
  return n;
}

export function buildMenuStat(csv: string): MenuStatRecord[] {
  const groups = new Map<string, MenuStatRecord[]>();
  for (const r of csvRecords(csv)) {
    const k: NutrientTuple = COLUMNS.map((c) => num(r, c));
    if (k[0] === null) continue;
    const name = cell(r, "item_name");
    const restaurant = cell(r, "restaurant");
    const id = integer(r, "menu_item_id");
    if (name === "" || restaurant === "") continue;

    const size = num(r, "serving_size");
    const unit = cell(r, "serving_size_unit").toLowerCase();
    const grams =
      size === null ? null : unit === "g" ? size : unit === "oz" ? size * 28.3495 : null;
    const household = cell(r, "serving_size_household");
    const servingText =
      household !== ""
        ? household
        : size !== null && unit !== ""
          ? `${size} ${unit}`
          : null;

    const rec: MenuStatRecord = {
      i: id,
      r: restaurant,
      n: name,
      ds: cell(r, "item_description"),
      c: cell(r, "food_category"),
      y: integer(r, "year"),
      g: grams === null ? null : Math.round(grams * 10) / 10,
      s: servingText,
      k,
    };
    // Grouped by restaurant and item name; the group keeps every row of its
    // latest year. Two rows in one year are two items (a lunch and a dinner
    // portion of the same entrée, or two sizes), not a duplicate.
    const key = `${squash(restaurant)}|${squash(name)}`;
    const group = groups.get(key);
    if (!group || rec.y > group[0]!.y) groups.set(key, [rec]);
    else if (rec.y === group[0]!.y && !group.some((g) => g.ds === rec.ds && g.s === rec.s)) {
      group.push(rec);
    }
  }
  if (groups.size === 0) throw new Error("MenuStat CSV: no items");
  // MenuStat reuses an id across years under a changed name, and a lookup by id
  // serves the last such record: year breaks the tie, so that is the latest.
  return [...groups.values()].flat().sort((a, b) => a.i - b.i || a.y - b.y);
}
