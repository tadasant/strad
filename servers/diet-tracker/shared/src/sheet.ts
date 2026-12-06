/**
 * `SheetStore`: the diary as a Google Sheet, through strad core's reach
 * endpoint. Four target tools and nothing else — `get_sheet_values`,
 * `append_sheet_rows`, `update_sheet_values` (only ever a header row) and
 * `add_sheet` — each with `spreadsheet_id` pinned by the grant.
 *
 * THE RULES
 *
 *   1. A column is found by its HEADER TEXT, at read time, never by letter. A
 *      person may reorder or add columns: every append re-reads the header row
 *      first and is written in the order the sheet has at that moment.
 *   2. Nothing is rewritten in place. Every write is one `append_sheet_rows`
 *      (`model.ts` has the fold that makes that enough).
 *   3. Reads are BOUNDED. The folded state is cached in process memory. A call
 *      reads only the rows below the last one it has seen — the tail — of the
 *      three logs a second writer appends to: `Entries`, `Measurements` and
 *      `Photos`. The whole sheet is re-read on a cold start, after `TTL_MS`, or when
 *      a caller asks for `fresh`. That re-read is what picks up a hand edit to a
 *      row already seen; an appended row is picked up on the next call.
 *   4. The schema ensures itself. A missing tab is created and given its
 *      header; a header missing a column this server writes gets that column
 *      added at its right-hand end. Nothing existing is moved or renamed.
 *
 * Reads ask for `format: "json"` and `UNFORMATTED_VALUE`, so numbers arrive as
 * numbers. `batch_get_sheet_values` would be one call instead of eight, but it
 * renders a markdown table that it may truncate, which cannot be parsed back
 * into cells safely.
 *
 * Writes are `RAW`, so `2026-11-30` stays text instead of becoming a date
 * serial. A person typing a date into the sheet still makes a serial, which
 * `dateCell` (`model.ts`) reads either way.
 */

import type { SheetTargets } from "./config.js";
import {
  COLUMNS,
  Ledger,
  SCHEMA_VERSION,
  TABS,
  entryFromRecord,
  entryRecord,
  foodFromRecord,
  foodRecord,
  goalFromRecord,
  ingredientFromRecord,
  ingredientRecord,
  measurementFromRecord,
  photoFromRecord,
  recipeFromRecord,
  recipeRecord,
  toRow,
  type Cell,
  type Entry,
  type Food,
  type Goal,
  type Measurement,
  type Photo,
  type Recipe,
  type RecipeIngredient,
  type TabName,
} from "./model.js";
import { callOrThrow, ReachError, resultText, type ReachClient, type ReachFactory } from "./reach.js";
import type { Store, StoreSession } from "./store.js";

/** The tabs a warm call reads the new rows of. */
export const TAILED_TABS = ["Entries", "Measurements", "Photos"] as const;
type TailedTab = (typeof TAILED_TABS)[number];

/** How long a cached whole-sheet read stands before the next call re-reads it all. */
export const TTL_MS = 15 * 60 * 1000;

/** Columns read past the known header when re-reading it, for any a person added. */
const HEADER_SLACK = 20;

/** 0 -> "A", 25 -> "Z", 26 -> "AA". */
export function columnLetter(index: number): string {
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** A tab name quoted for A1 notation, with `'` doubled. */
export function quoteTab(tab: string): string {
  return `'${tab.replace(/'/g, "''")}'`;
}

/** Google's wording for a range on a tab that does not exist. */
function isMissingTab(err: unknown): boolean {
  return err instanceof ReachError && /Unable to parse range/i.test(err.message);
}

interface TabState {
  /** The header row as the sheet has it (trimmed). Blank headers keep their column. */
  headers: string[];
}

export interface SheetStoreOptions {
  targets: SheetTargets;
  reach: ReachFactory;
  now?: () => number;
}

export class SheetStore implements Store {
  readonly kind = "sheet" as const;
  readonly durable = true;

  readonly targets: SheetTargets;
  private readonly reach: ReachFactory;
  private readonly now: () => number;

  ledger: Ledger | null = null;
  loadedAt = 0;
  /**
   * Rows already folded of each TAILED tab, the header row included. The tail
   * starts below them. The logs a second writer appends to — the diary and
   * the body log — are tailed; the library, recipes and goals wait for the
   * full re-read.
   */
  readonly rowsRead = new Map<TailedTab, number>();
  readonly tabs = new Map<TabName, TabState>();
  /** Loads are serialised, so two concurrent calls never fold the same tail twice into a wrong count. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: SheetStoreOptions) {
    this.targets = opts.targets;
    this.reach = opts.reach;
    this.now = opts.now ?? Date.now;
  }

  session(): StoreSession {
    let client: ReachClient | undefined;
    const reach = () => (client ??= this.reach());
    return {
      load: (opts) => this.serial(() => this.load(reach(), opts?.fresh ?? false)),
      appendEntries: (rows) => this.serial(() => this.appendEntries(reach(), rows)),
      appendFoods: (rows) => this.serial(() => this.appendFoods(reach(), rows)),
      appendGoals: (rows) => this.serial(() => this.appendGoals(reach(), rows)),
      appendRecipes: (recipes, ingredients) => this.serial(() => this.appendRecipes(reach(), recipes, ingredients)),
      appendMeasurements: (rows) => this.serial(() => this.appendMeasurements(reach(), rows)),
      appendPhotos: (rows) => this.serial(() => this.appendPhotos(reach(), rows)),
      close: async () => {
        const c = client;
        client = undefined;
        if (c) await c.close();
      },
    };
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private tool(name: string): string {
    return `${this.targets.sheetsSlug}__${name}`;
  }

  private async read(reach: ReachClient, range: string): Promise<Cell[][]> {
    const tool = this.tool("get_sheet_values");
    const result = await callOrThrow(reach, tool, {
      spreadsheet_id: this.targets.spreadsheetId,
      range,
      format: "json",
      value_render_option: "UNFORMATTED_VALUE",
    });
    const text = resultText(result);
    let parsed: { values?: unknown };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ReachError(tool, `expected a JSON valueRange, got: ${text.slice(0, 200)}`);
    }
    if (!Array.isArray(parsed.values)) return [];
    return parsed.values.map((row) => (Array.isArray(row) ? (row as Cell[]) : []));
  }

  // -------------------------------------------------------------------------
  // Loading

  private async load(reach: ReachClient, fresh: boolean): Promise<Ledger> {
    const stale = this.now() - this.loadedAt >= TTL_MS;
    if (!this.ledger || fresh || stale) return this.fullLoad(reach);
    const ledger = this.ledger;
    await Promise.all(TAILED_TABS.map((tab) => this.readTail(reach, ledger, tab)));
    return ledger;
  }

  /** Read (and if need be create) every tab, and fold from scratch. */
  private async fullLoad(reach: ReachClient): Promise<Ledger> {
    const values = new Map<TabName, Cell[][]>();
    // One connection; the reads are independent, so they go together.
    await Promise.all(
      TABS.map(async (tab) => {
        values.set(tab, await this.ensureTab(reach, tab));
      }),
    );

    const ledger = new Ledger();
    const records = (tab: TabName) => {
      const rows = values.get(tab) ?? [];
      const headers = this.tabs.get(tab)!.headers;
      return rows.slice(1).map((row) => recordOf(headers, row));
    };
    for (const r of records("Entries")) {
      const e = entryFromRecord(r);
      if (e) ledger.applyEntry(e);
    }
    for (const r of records("Foods")) {
      const f = foodFromRecord(r);
      if (f) ledger.applyFood(f);
    }
    for (const r of records("Recipes")) {
      const x = recipeFromRecord(r);
      if (x) ledger.applyRecipe(x);
    }
    for (const r of records("RecipeIngredients")) {
      const x = ingredientFromRecord(r);
      if (x) ledger.applyIngredient(x);
    }
    for (const r of records("Goals")) {
      const g = goalFromRecord(r);
      if (g) ledger.applyGoal(g);
    }
    for (const r of records("Measurements")) {
      const m = measurementFromRecord(r);
      if (m) ledger.applyMeasurement(m);
    }
    for (const r of records("Photos")) {
      const p = photoFromRecord(r);
      if (p) ledger.applyPhoto(p);
    }

    for (const tab of TAILED_TABS) this.rowsRead.set(tab, Math.max(1, (values.get(tab) ?? []).length));
    this.ledger = ledger;
    this.loadedAt = this.now();
    return ledger;
  }

  /** One tailed tab's rows below the last one read. */
  private async readTail(reach: ReachClient, ledger: Ledger, tab: TailedTab): Promise<void> {
    const state = this.tabs.get(tab)!;
    const last = columnLetter(Math.max(state.headers.length, 1) - 1);
    const start = (this.rowsRead.get(tab) ?? 1) + 1;
    const rows = await this.read(reach, `${quoteTab(tab)}!A${start}:${last}`);
    for (const row of rows) {
      const r = recordOf(state.headers, row);
      if (tab === "Entries") {
        const e = entryFromRecord(r);
        if (e) ledger.applyEntry(e);
      } else if (tab === "Measurements") {
        const m = measurementFromRecord(r);
        if (m) ledger.applyMeasurement(m);
      } else {
        const p = photoFromRecord(r);
        if (p) ledger.applyPhoto(p);
      }
    }
    this.rowsRead.set(tab, (this.rowsRead.get(tab) ?? 1) + rows.length);
  }

  /**
   * The whole tab, header first, after making sure it exists and carries every
   * column this server writes.
   */
  private async ensureTab(reach: ReachClient, tab: TabName): Promise<Cell[][]> {
    let rows: Cell[][];
    let created = false;
    try {
      rows = await this.read(reach, quoteTab(tab));
    } catch (err) {
      if (!isMissingTab(err)) throw err;
      await callOrThrow(reach, this.tool("add_sheet"), {
        spreadsheet_id: this.targets.spreadsheetId,
        title: tab,
      });
      rows = [];
      created = true;
    }

    const headers = await this.completeHeader(reach, tab, rows[0] ?? []);
    if (rows.length === 0) rows = [headers];
    else rows[0] = headers;

    if (created && tab === "Meta") {
      await this.append(reach, "Meta", [{ key: "schema_version", value: SCHEMA_VERSION }]);
    }
    return rows;
  }

  /**
   * The header row as the sheet has it, with any column this server writes and
   * the sheet lacks added at the right-hand end. Remembered for parsing reads.
   */
  private async completeHeader(reach: ReachClient, tab: TabName, row: readonly Cell[]): Promise<string[]> {
    const headers = row.map((h) => (h === null || h === undefined ? "" : String(h).trim()));
    const missing = COLUMNS[tab].filter((c) => !headers.includes(c));
    if (missing.length > 0) {
      const from = headers.length;
      const to = from + missing.length - 1;
      await callOrThrow(reach, this.tool("update_sheet_values"), {
        spreadsheet_id: this.targets.spreadsheetId,
        range: `${quoteTab(tab)}!${columnLetter(from)}1:${columnLetter(to)}1`,
        values: [missing],
        value_input_option: "RAW",
      });
      headers.push(...missing);
    }
    this.tabs.set(tab, { headers });
    return headers;
  }

  // -------------------------------------------------------------------------
  // Appending

  private async ensureLoaded(reach: ReachClient): Promise<Ledger> {
    return this.ledger ?? this.fullLoad(reach);
  }

  private async append(reach: ReachClient, tab: TabName, records: Record<string, unknown>[]): Promise<void> {
    if (records.length === 0) return;
    // The header as it is NOW, not as it was at the last full read: a column a
    // person moved since then would otherwise take every value written below it.
    const known = this.tabs.get(tab)!.headers;
    const width = Math.max(known.length, COLUMNS[tab].length) + HEADER_SLACK;
    const current = await this.read(reach, `${quoteTab(tab)}!A1:${columnLetter(width - 1)}1`);
    const headers = await this.completeHeader(reach, tab, current[0] ?? []);
    const last = columnLetter(headers.length - 1);
    await callOrThrow(reach, this.tool("append_sheet_rows"), {
      spreadsheet_id: this.targets.spreadsheetId,
      range: `${quoteTab(tab)}!A1:${last}1`,
      values: records.map((r) => toRow(r, headers)),
      value_input_option: "RAW",
    });
  }

  /**
   * Append, then apply locally. The rows are NOT counted as read: the next
   * tail read reads them back, and folding a row twice changes nothing.
   */
  private async appendEntries(reach: ReachClient, entries: Entry[]): Promise<void> {
    const ledger = await this.ensureLoaded(reach);
    await this.append(reach, "Entries", entries.map(entryRecord));
    for (const e of entries) ledger.applyEntry(e);
  }

  private async appendFoods(reach: ReachClient, foods: Food[]): Promise<void> {
    const ledger = await this.ensureLoaded(reach);
    await this.append(reach, "Foods", foods.map(foodRecord));
    for (const f of foods) ledger.applyFood(f);
  }

  /** Ingredients before the recipe row: a recipe row never names a compute whose lines did not land. */
  private async appendRecipes(reach: ReachClient, recipes: Recipe[], ingredients: RecipeIngredient[]): Promise<void> {
    const ledger = await this.ensureLoaded(reach);
    await this.append(reach, "RecipeIngredients", ingredients.map(ingredientRecord));
    for (const i of ingredients) ledger.applyIngredient(i);
    await this.append(reach, "Recipes", recipes.map(recipeRecord));
    for (const r of recipes) ledger.applyRecipe(r);
  }

  private async appendMeasurements(reach: ReachClient, rows: Measurement[]): Promise<void> {
    const ledger = await this.ensureLoaded(reach);
    await this.append(reach, "Measurements", rows.map((m) => ({ ...m })));
    for (const m of rows) ledger.applyMeasurement(m);
  }

  private async appendPhotos(reach: ReachClient, rows: Photo[]): Promise<void> {
    const ledger = await this.ensureLoaded(reach);
    await this.append(reach, "Photos", rows.map((p) => ({ ...p })));
    for (const p of rows) ledger.applyPhoto(p);
  }

  private async appendGoals(reach: ReachClient, goals: Goal[]): Promise<void> {
    const ledger = await this.ensureLoaded(reach);
    await this.append(reach, "Goals", goals.map((g) => ({ ...g })));
    for (const g of goals) ledger.applyGoal(g);
  }
}

function recordOf(headers: readonly string[], row: readonly Cell[]): Record<string, Cell> {
  const r: Record<string, Cell> = {};
  headers.forEach((h, i) => {
    if (h && !(h in r)) r[h] = row[i];
  });
  return r;
}
