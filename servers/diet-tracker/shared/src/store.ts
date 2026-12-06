import { Ledger, type Entry, type Food, type Goal, type Measurement, type Photo, type Recipe, type RecipeIngredient } from "./model.js";

/**
 * Where the diary lives. Two implementations: `SheetStore` (`sheet.ts`), the
 * Google Sheet reached through strad core, and `MemoryStore` below.
 *
 * A tool call opens ONE session, does its reads and appends through it, and
 * closes it — so a call that reads and then writes shares one connection to
 * core. The session is the whole of what a tool may do to storage: read the
 * folded state, and APPEND. There is no update and no delete; `model.ts` says
 * why every tab is a log.
 */
export interface Store {
  readonly kind: "sheet" | "memory";
  /** Durable across a restart. */
  readonly durable: boolean;
  session(): StoreSession;
}

export interface StoreSession {
  /**
   * The folded state. `fresh` forces a full re-read where the store caches;
   * otherwise a store serves its cache plus whatever was appended since.
   */
  load(opts?: { fresh?: boolean }): Promise<Ledger>;
  appendEntries(entries: Entry[]): Promise<void>;
  appendFoods(foods: Food[]): Promise<void>;
  appendGoals(goals: Goal[]): Promise<void>;
  /** A recipe's new rows: its ingredient set (when recomputed) first, then the recipe row that names it. */
  appendRecipes(recipes: Recipe[], ingredients: RecipeIngredient[]): Promise<void>;
  appendMeasurements(rows: Measurement[]): Promise<void>;
  appendPhotos(rows: Photo[]): Promise<void>;
  close(): Promise<void>;
}

/**
 * The diary in process memory. NOT DURABLE: a restart, a redeploy or a second
 * container is an empty diary. Staging runs it, because staging has no Sheets
 * slug to reach; the tests run it; every tool result says `durable: false`.
 */
export class MemoryStore implements Store, StoreSession {
  readonly kind = "memory" as const;
  readonly durable = false;
  private readonly ledger = new Ledger();

  session(): StoreSession {
    return this;
  }

  async load(): Promise<Ledger> {
    return this.ledger;
  }

  async appendEntries(entries: Entry[]): Promise<void> {
    for (const e of entries) this.ledger.applyEntry(e);
  }

  async appendFoods(foods: Food[]): Promise<void> {
    for (const f of foods) this.ledger.applyFood(f);
  }

  async appendGoals(goals: Goal[]): Promise<void> {
    for (const g of goals) this.ledger.applyGoal(g);
  }

  async appendRecipes(recipes: Recipe[], ingredients: RecipeIngredient[]): Promise<void> {
    for (const i of ingredients) this.ledger.applyIngredient(i);
    for (const r of recipes) this.ledger.applyRecipe(r);
  }

  async appendMeasurements(rows: Measurement[]): Promise<void> {
    for (const m of rows) this.ledger.applyMeasurement(m);
  }

  async appendPhotos(rows: Photo[]): Promise<void> {
    for (const p of rows) this.ledger.applyPhoto(p);
  }

  async close(): Promise<void> {}
}
