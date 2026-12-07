/**
 * The tools: seven reads and eleven writes. The diary's own slug lists them all;
 * an import-only slug on the same mount lists `import_scale_readings` alone.
 *
 *   get_day          a day: entries by slot, the goal in force, totals,
 *                    what is left, and per-slot one-tap suggestions
 *   get_log          a range of days: daily totals and deltas against the
 *                    goal in force on EACH day, and a summary — the weekly
 *                    report in one call
 *   search_library   foods, drinks and recipes, with per-serving macros
 *   log_entries      log items (or copy a slot from another day) — idempotent
 *                    on each item's id
 *   update_entry     amount, unit, slot, date, macros, delete and undo
 *   save_food        add or edit a library food
 *   set_goal         a dated goal
 *   search_food_database   USDA and MenuStat through nutrition-facts, with
 *                    FatSecret as read-only evidence (app-visible only)
 *   estimate_food    one database food's portions, or an estimate for a
 *                    named food or a restaurant item (app-visible only)
 *   get_recipe       a recipe, its ingredient lines and their flags
 *   sync_recipes     read the Cooking Journal and compute what changed
 *   save_recipe      servings, per-line fixes, a recipe by hand, archive
 *   get_body         the body log over a range: daily weight (the mean of
 *                    the day's weigh-ins), weekly averages, tape
 *                    measurements, which photo poses each week has
 *   log_measurements weigh-ins, body fat, tape measurements — idempotent on
 *                    each reading's id
 *   log_photos       progress photos BY LINK (front, side, back); never bytes
 *   update_body_entry  change, delete or undo one measurement or photo
 *   sync_scale       pull the smart scale's weigh-ins into the body log now
 *                    (get_body does it on read; `scale.ts`)
 *   import_scale_readings  a smart scale's weigh-ins and body fat, from a
 *                    device feed (Apple Health, through an iOS Shortcut) —
 *                    idempotent on source, metric and instant
 *
 * Every write is an append (see `model.ts`). Every result carries `store`,
 * and `durable: false` when the diary is in memory.
 *
 * NO FATSECRET VALUE IS EVER WRITTEN. `nutrition.ts` keeps FatSecret results
 * apart and unloggable; `assertNoFatSecret` below refuses, at the store, any
 * row that names FatSecret, whichever tool built it.
 */

import { randomUUID } from "node:crypto";
import {
  FOOD_KINDS,
  LENGTH_UNITS,
  MACRO_KEYS,
  METRICS,
  POSES,
  WEIGHT_UNITS,
  isTime,
  unitsFor,
  type Measurement,
  type MeasurementUnit,
  type Metric,
  type Photo,
  SLOTS,
  UNITS,
  addDays,
  daysBetween,
  isDate,
  kcalOf,
  localNow,
  pickMacros,
  round1,
  slotAt,
  withKcal,
  type Entry,
  type EntryKind,
  type Food,
  type FoodKind,
  type Ledger,
  type Macros,
  type Slot,
  type Unit,
} from "./model.js";
import {
  AmountError,
  MAX_LOG_DAYS,
  dayView,
  entryOut,
  findItem,
  libraryItems,
  libraryScores,
  logView,
  scaleItem,
  totalsOf,
  entriesOn,
  type LibraryItem,
} from "./diary.js";
import {
  IMPORT_SOURCE_RE,
  MAX_BODY_DAYS,
  WEEK_STARTS,
  bodyView,
  defaultUnits,
  importId,
  measurementOut,
  parseTakenAt,
  photoOut,
  photoSet,
} from "./body.js";
import {
  FATSECRET_ATTRIBUTION,
  NutritionClient,
  estimateFrom,
  fatSecretEvidence,
  foodFrom,
  namesFatSecret,
  scalePortion,
  searchDatabase,
  sourcesOf,
} from "./nutrition.js";
import type { ReachClient } from "./reach.js";
import {
  JournalClient,
  MAX_COMPUTE_PER_CALL,
  computeRecipe,
  ingredientOut,
  journalSource,
  journalUrl,
  manualRecipeId,
  overridesOf,
  planSync,
  recipeOut,
  reviseRecipe,
  type RecipeSource,
} from "./recipes.js";
import { normalise } from "./journal.js";
import { MAX_SYNC_DAYS, syncOnRead, syncRange, syncScale, type ScaleSyncState } from "./scale.js";
import { ConfigError, ENV as CONFIG_ENV } from "./config.js";
import type { IngredientOverride } from "./model.js";
import { appToolMeta, appOnlyMeta } from "./resources.js";
import type { Store, StoreSession } from "./store.js";

/** The caller's input was wrong. Its message is shown as-is. */
export class InputError extends Error {}

export interface ToolContext {
  /** The store, built on first use (so a misconfigured mount still lists its tools). */
  store: () => Store;
  timeZone: () => string;
  now: () => Date;
  newId: () => string;
  /** A reach client for one tool invocation (the food database's calls). */
  reach: () => ReachClient;
  /** The nutrition-facts slug the database tools reach. */
  nutritionSlug: () => string;
  /** The Notion slug, and the journal page, the recipe sync reads. */
  notionSlug: () => string;
  journalPageId: () => string;
  /** The smart-scale slug the body log syncs from; undefined when there is none. */
  scaleSlug: () => string | undefined;
  /** Which ranges this server instance has synced from the scale, and when. */
  scaleState: ScaleSyncState;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  /** `_meta` on the listed tool — `get_day`'s names the app (`resources.ts`). */
  _meta?: Record<string, unknown>;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Argument readers

type Args = Record<string, unknown>;

function optString(args: Args, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new InputError(`${key} must be a string.`);
  return v.trim();
}

function optNumber(args: Args, key: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new InputError(`${key} must be a number.`);
  return v;
}

function optBool(args: Args, key: string): boolean | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new InputError(`${key} must be true or false.`);
  return v;
}

function optEnum<T extends string>(args: Args, key: string, allowed: readonly T[]): T | undefined {
  const v = optString(args, key);
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) {
    throw new InputError(`${key} must be one of ${allowed.join(", ")}; got ${JSON.stringify(v)}.`);
  }
  return v as T;
}

function optDate(args: Args, key: string): string | undefined {
  const v = optString(args, key);
  if (v === undefined) return undefined;
  if (!isDate(v)) throw new InputError(`${key} must be a date as YYYY-MM-DD; got ${JSON.stringify(v)}.`);
  return v;
}

function nonNegative(key: string, v: number | undefined): number | undefined {
  if (v !== undefined && v < 0) throw new InputError(`${key} cannot be negative.`);
  return v;
}

function macrosArg(obj: Args, where: string, requireAll: boolean): Partial<Macros> {
  const out: Partial<Macros> = {};
  for (const k of MACRO_KEYS) {
    const v = nonNegative(`${where}${k}`, optNumber(obj, k));
    if (v === undefined) {
      if (requireAll && k !== "alcohol_g") throw new InputError(`${where}${k} is required.`);
      continue;
    }
    out[k] = v;
  }
  return out;
}

function today(ctx: ToolContext): { date: string; minutes: number } {
  return localNow(ctx.now(), ctx.timeZone());
}

function storeInfo(store: Store) {
  return store.durable
    ? { store: store.kind, durable: true }
    : {
        store: store.kind,
        durable: false,
        warning: "This diary is in process memory: a restart or a redeploy empties it.",
      };
}

/** Thrown when a row about to be stored names FatSecret. A bug, never the caller's input. */
export class FatSecretWriteError extends Error {}

/**
 * The last line of defence for FatSecret's 24-hour rule: a row that names
 * FatSecret in its id, its ref_id or its source is never appended, whatever
 * built it. Every append from every tool goes through `guarded` below.
 */
export function assertNoFatSecret(rows: ReadonlyArray<{ id?: string; ref_id?: string; source?: string }>): void {
  for (const r of rows) {
    if (namesFatSecret(r.id) || namesFatSecret(r.ref_id) || namesFatSecret(r.source)) {
      throw new FatSecretWriteError(
        "Refused to store a row that names FatSecret: its terms let its values be kept for 24 hours at most. " +
          "Use a USDA or MenuStat food, or enter the numbers yourself.",
      );
    }
  }
}

function guarded(session: StoreSession): StoreSession {
  return {
    load: (opts) => session.load(opts),
    appendEntries: async (rows) => {
      assertNoFatSecret(rows);
      return session.appendEntries(rows);
    },
    appendFoods: async (rows) => {
      assertNoFatSecret(rows);
      return session.appendFoods(rows);
    },
    appendGoals: (rows) => session.appendGoals(rows),
    appendMeasurements: (rows) => session.appendMeasurements(rows),
    appendPhotos: (rows) => session.appendPhotos(rows),
    appendRecipes: async (recipes, ingredients) => {
      assertNoFatSecret(recipes);
      assertNoFatSecret(ingredients.map((i) => ({ id: i.matched_id, source: i.source, ref_id: i.override?.matched_id })));
      return session.appendRecipes(recipes, ingredients);
    },
    close: () => session.close(),
  };
}

async function withSession<T>(ctx: ToolContext, fn: (s: StoreSession, store: Store) => Promise<T>) {
  const store = ctx.store();
  const session = guarded(store.session());
  try {
    return { ...storeInfo(store), ...(await fn(session, store)) };
  } finally {
    await session.close();
  }
}

/** One reach connection for one invocation of a food-database tool. */
async function withNutrition<T>(ctx: ToolContext, fn: (n: NutritionClient) => Promise<T>): Promise<T> {
  const reach = ctx.reach();
  try {
    return await fn(new NutritionClient(reach, ctx.nutritionSlug()));
  } finally {
    await reach.close();
  }
}

function libraryEntry(item: LibraryItem, lastUsed?: { amount: number; unit: Unit }) {
  return {
    id: item.id,
    kind: item.kind,
    name: item.name,
    brand: item.brand || null,
    serving_label: item.serving_label || null,
    serving_grams: item.serving_grams,
    per_serving: item.per_serving,
    source: item.source || null,
    ...(item.archived ? { archived: true } : {}),
    ...(lastUsed ? { last_used: lastUsed } : {}),
  };
}

/** Each item's most recent logged amount, for logging it again "at its last amount". */
function lastUsed(ledger: Ledger): Map<string, { amount: number; unit: Unit; at: string }> {
  const out = new Map<string, { amount: number; unit: Unit; at: string }>();
  for (const e of ledger.live()) {
    if (!e.ref_id) continue;
    const key = `${e.date} ${e.written_at}`;
    const cur = out.get(e.ref_id);
    if (!cur || key > cur.at) out.set(e.ref_id, { amount: e.amount, unit: e.unit, at: key });
  }
  return out;
}

function searchLibrary(ledger: Ledger, opts: { query?: string; kind?: string; includeArchived: boolean; limit: number; today: string }) {
  const scores = libraryScores(ledger, opts.today);
  const used = lastUsed(ledger);
  const tokens = (opts.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const items = libraryItems(ledger)
    .filter((i) => opts.includeArchived || !i.archived)
    .filter((i) => !opts.kind || i.kind === opts.kind)
    .filter((i) => {
      const hay = `${i.name} ${i.brand}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    })
    .sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) || a.name.localeCompare(b.name));
  return {
    total: items.length,
    items: items.slice(0, opts.limit).map((i) => {
      const u = used.get(i.id);
      return libraryEntry(i, u ? { amount: u.amount, unit: u.unit } : undefined);
    }),
  };
}

// ---------------------------------------------------------------------------
// Shared schema pieces

const DATE_SCHEMA = { type: "string", description: "A calendar date, YYYY-MM-DD." };
const SLOT_SCHEMA = { type: "string", enum: [...SLOTS] };
const MACRO_PROPS = {
  protein_g: { type: "number", minimum: 0 },
  carbs_g: { type: "number", minimum: 0 },
  fat_g: { type: "number", minimum: 0 },
  alcohol_g: { type: "number", minimum: 0, description: "Grams of ethanol. Defaults to 0." },
};

// ---------------------------------------------------------------------------
// The tools

const getDay: ToolDefinition = {
  name: "get_day",
  description:
    "One day of the macro diary (protein, carbs, fat, alcohol; kcal is derived as 4P + 4C + 9F + 7A). " +
    "Returns the entries by slot (breakfast, lunch, dinner, snack), the goal in force that day, totals, " +
    "what is left, and for each slot one-tap suggestions: `repeat` (the most recent day in the last week " +
    "with that slot logged) and up to six `usuals` (items logged in that slot over eight weeks, ranked by " +
    "how often and how recently, each at its last amount, minus what is already logged). Re-log a " +
    "suggestion with log_entries. `date` defaults to today in the diary's time zone. " +
    "`include_library` adds the whole library (foods, drinks, recipes) so a client can search it locally.",
  inputSchema: {
    type: "object",
    properties: {
      date: DATE_SCHEMA,
      include_library: { type: "boolean", description: "Also return the whole library. Default false." },
      reload: {
        type: "boolean",
        description: "Re-read the whole sheet first, picking up hand edits now rather than within 15 minutes.",
      },
    },
    additionalProperties: false,
  },
  annotations: { title: "Get a day", readOnlyHint: true, openWorldHint: false },
  _meta: appToolMeta(),
  handler: async (args, ctx) => {
    const now = today(ctx);
    const date = optDate(args, "date") ?? now.date;
    const includeLibrary = optBool(args, "include_library") ?? false;
    const fresh = optBool(args, "reload") ?? false;
    return withSession(ctx, async (s) => {
      const ledger = await s.load({ fresh });
      const view = dayView(ledger, date, { currentSlot: date === now.date ? slotAt(now.minutes) : null });
      return {
        today: now.date,
        ...view,
        ...(includeLibrary
          ? { library: searchLibrary(ledger, { includeArchived: false, limit: 10_000, today: now.date }).items }
          : {}),
      };
    });
  },
};

const getLog: ToolDefinition = {
  name: "get_log",
  description:
    "The diary over a range of days, for a weekly (or any) report in ONE call. Each day has its totals, " +
    "the goal in force on THAT day (goals are dated, so a past day is judged against the goal it had), " +
    "the delta against it, and whether each macro was within goal (protein, carbs and fat within 10%; " +
    "alcohol at or under its ceiling). A day with nothing logged is a gap — `logged: false`, no delta — " +
    "and is left out of the averages. `summary` has the average per logged day, the days within goal per " +
    "macro (count and percent of the days judged — logged, with a goal in force), the average intake, the " +
    "average goal and the delta over those same judged days, the number of unlogged days, and the logging " +
    "streak ending at `to`, followed back past `from` (today with nothing logged yet does not break it). " +
    `At most ${MAX_LOG_DAYS} days. ` +
    '`detail: "entries"` adds every entry.',
  inputSchema: {
    type: "object",
    properties: {
      from: { ...DATE_SCHEMA, description: "First day, YYYY-MM-DD, inclusive." },
      to: { ...DATE_SCHEMA, description: "Last day, YYYY-MM-DD, inclusive." },
      detail: { type: "string", enum: ["days", "entries"], description: 'Default "days".' },
    },
    required: ["from", "to"],
    additionalProperties: false,
  },
  annotations: { title: "Get the log for a range", readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const from = optDate(args, "from");
    const to = optDate(args, "to");
    if (!from || !to) throw new InputError("from and to are both required, as YYYY-MM-DD.");
    if (to < from) throw new InputError(`to (${to}) is before from (${from}).`);
    const span = daysBetween(from, to) + 1;
    if (span > MAX_LOG_DAYS) {
      throw new InputError(`That is ${span} days; get_log answers at most ${MAX_LOG_DAYS} per call.`);
    }
    const detail = optEnum(args, "detail", ["days", "entries"] as const) ?? "days";
    const now = today(ctx).date;
    return withSession(ctx, async (s) => logView(await s.load(), from, to, detail, { today: now }));
  },
};

const searchLibraryTool: ToolDefinition = {
  name: "search_library",
  description:
    "Search the diary's own library — foods, drinks, restaurant items and recipes already saved — by name " +
    "or brand (every word must match). Each result has its id (for log_entries), per-serving macros and " +
    "the amount it was last logged at. Ordered by how often and how recently it has been logged. With no " +
    "query, lists the library. This does NOT search a nutrition database; for a food that is not here, " +
    "look it up (e.g. with nutrition-facts) and add it with save_food.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string" },
      kind: { type: "string", enum: [...FOOD_KINDS, "recipe"] },
      include_archived: { type: "boolean", description: "Default false." },
      limit: { type: "number", minimum: 1, maximum: 500, description: "Default 50." },
    },
    additionalProperties: false,
  },
  annotations: { title: "Search the library", readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const query = optString(args, "query");
    const kind = optEnum(args, "kind", [...FOOD_KINDS, "recipe"] as const);
    const includeArchived = optBool(args, "include_archived") ?? false;
    const limit = Math.min(500, Math.max(1, Math.floor(optNumber(args, "limit") ?? 50)));
    const now = today(ctx);
    return withSession(ctx, async (s) =>
      searchLibrary(await s.load(), { query, kind, includeArchived, limit, today: now.date }),
    );
  },
};

interface ItemInput {
  id?: string;
  food_id?: string;
  recipe_id?: string;
  quick?: Args;
  amount?: number;
  unit?: Unit;
  note?: string;
}

function readItems(raw: unknown): ItemInput[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new InputError("items must be a non-empty array.");
  if (raw.length > 50) throw new InputError("At most 50 items per call.");
  return raw.map((r, i) => {
    if (typeof r !== "object" || r === null || Array.isArray(r)) throw new InputError(`items[${i}] must be an object.`);
    const a = r as Args;
    const item: ItemInput = {
      id: optString(a, "id"),
      food_id: optString(a, "food_id"),
      recipe_id: optString(a, "recipe_id"),
      amount: optNumber(a, "amount"),
      unit: optEnum(a, "unit", UNITS),
      note: optString(a, "note"),
    };
    if (a.quick !== undefined && a.quick !== null) {
      if (typeof a.quick !== "object" || Array.isArray(a.quick)) throw new InputError(`items[${i}].quick must be an object.`);
      item.quick = a.quick as Args;
    }
    const sources = [item.food_id, item.recipe_id, item.quick].filter((x) => x !== undefined).length;
    if (sources !== 1) throw new InputError(`items[${i}] needs exactly one of food_id, recipe_id or quick.`);
    if (item.id !== undefined && !/^[A-Za-z0-9_.:-]{1,64}$/.test(item.id)) {
      throw new InputError(`items[${i}].id must be 1–64 letters, digits, or . _ : -`);
    }
    return item;
  });
}

function nowIso(ctx: ToolContext): string {
  return ctx.now().toISOString();
}

function buildEntry(
  ledger: Ledger,
  item: ItemInput,
  base: { date: string; slot: Slot; writtenAt: string; writtenBy: "app" | "mcp"; id: string },
  used: Map<string, { amount: number; unit: Unit }>,
  i: number,
): Entry {
  const common = {
    id: base.id,
    rev: 1,
    date: base.date,
    slot: base.slot,
    note: item.note ?? "",
    deleted: false,
    written_at: base.writtenAt,
    written_by: base.writtenBy,
  };
  if (item.quick) {
    const m = macrosArg(item.quick, `items[${i}].quick.`, true) as Macros;
    const macros = { protein_g: m.protein_g, carbs_g: m.carbs_g, fat_g: m.fat_g, alcohol_g: m.alcohol_g ?? 0 };
    const name = optString(item.quick, "name") ?? "Quick add";
    return {
      ...common,
      kind: "quick",
      ref_id: "",
      name,
      amount: 1,
      unit: "serving",
      grams: null,
      ...macros,
      kcal: kcalOf(macros),
      source: "manual",
    };
  }
  const refId = (item.food_id ?? item.recipe_id)!;
  const found = findItem(ledger, refId);
  if (!found || (item.recipe_id ? found.kind !== "recipe" : found.kind === "recipe")) {
    throw new InputError(
      `items[${i}]: no ${item.recipe_id ? "recipe" : "food"} with id ${JSON.stringify(refId)}. ` +
        `search_library lists the library's ids.`,
    );
  }
  // No amount: the last amount, in its unit (or 1 serving). An amount with no
  // unit is servings — never "whatever unit it was last logged in".
  const last = used.get(refId);
  let amount: number;
  let unit: Unit;
  if (item.amount !== undefined) {
    amount = item.amount;
    unit = item.unit ?? "serving";
  } else if (last && (item.unit === undefined || item.unit === last.unit)) {
    amount = last.amount;
    unit = last.unit;
  } else {
    amount = 1;
    unit = item.unit ?? "serving";
    if (unit !== "serving") throw new InputError(`items[${i}]: give an amount in ${unit}.`);
  }
  if (unit === "ml" && found.kind !== "drink") {
    throw new InputError(`items[${i}]: ml is for drinks; log "${found.name}" in servings or g.`);
  }
  if (found.kind === "recipe" && unit !== "serving") {
    throw new InputError(`items[${i}]: a recipe is logged in servings.`);
  }
  let scaled;
  try {
    scaled = scaleItem(found, amount, unit);
  } catch (e) {
    if (e instanceof AmountError) throw new InputError(`items[${i}]: ${e.message}`);
    throw e;
  }
  const kind: EntryKind = found.kind === "recipe" ? "recipe" : found.kind === "drink" ? "drink" : "food";
  return {
    ...common,
    kind,
    ref_id: refId,
    name: found.brand ? `${found.name} (${found.brand})` : found.name,
    amount,
    unit,
    grams: scaled.grams,
    ...scaled.macros,
    kcal: kcalOf(scaled.macros),
    source: found.source,
  };
}

const logEntries: ToolDefinition = {
  name: "log_entries",
  description:
    "Log food into one slot of one day. Either `items` — each exactly one of `food_id`, `recipe_id` " +
    "(ids from search_library or get_day's suggestions) or `quick` ({protein_g, carbs_g, fat_g, " +
    "alcohol_g?, name?}), with an optional `amount` and `unit` (serving, g, or ml for a drink; default: " +
    "the amount it was last logged at, else 1 serving) — or `copy_from: {date, slot}` to copy every " +
    "entry of another slot. IDEMPOTENT on an item's `id`: pass a client-generated id and a retry that " +
    "already landed logs nothing twice. Macros are snapshotted at logging time. Returns the entries " +
    "written and the day's new totals. `date` defaults to today.",
  inputSchema: {
    type: "object",
    properties: {
      date: DATE_SCHEMA,
      slot: SLOT_SCHEMA,
      items: {
        type: "array",
        maxItems: 50,
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Client-generated id; makes the write safe to retry." },
            food_id: { type: "string" },
            recipe_id: { type: "string" },
            quick: {
              type: "object",
              properties: { ...MACRO_PROPS, name: { type: "string" } },
              required: ["protein_g", "carbs_g", "fat_g"],
            },
            amount: { type: "number", exclusiveMinimum: 0 },
            unit: { type: "string", enum: [...UNITS] },
            note: { type: "string" },
          },
        },
      },
      copy_from: {
        type: "object",
        properties: { date: DATE_SCHEMA, slot: SLOT_SCHEMA },
        required: ["date", "slot"],
      },
      written_by: { type: "string", enum: ["app", "mcp"], description: 'Who wrote it. Default "mcp".' },
    },
    required: ["slot"],
    additionalProperties: false,
  },
  // Idempotent only for items that carry an `id`, so not declared idempotent.
  annotations: { title: "Log entries", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: async (args, ctx) => {
    const now = today(ctx);
    const date = optDate(args, "date") ?? now.date;
    const slot = optEnum(args, "slot", SLOTS);
    if (!slot) throw new InputError(`slot is required: one of ${SLOTS.join(", ")}.`);
    const writtenBy = optEnum(args, "written_by", ["app", "mcp"] as const) ?? "mcp";
    const hasItems = args.items !== undefined && args.items !== null;
    const copy = args.copy_from;
    if (hasItems === (copy !== undefined && copy !== null)) {
      throw new InputError("Pass exactly one of items or copy_from.");
    }
    return withSession(ctx, async (s) => {
      const ledger = await s.load();
      const writtenAt = nowIso(ctx);
      const written: Entry[] = [];
      const skipped: Entry[] = [];

      if (hasItems) {
        const items = readItems(args.items);
        const used = lastUsed(ledger);
        const seen = new Set<string>();
        items.forEach((item, i) => {
          const existing = item.id ? ledger.entries.get(item.id) : undefined;
          if (existing) {
            skipped.push(existing);
            return;
          }
          const id = item.id ?? ctx.newId();
          if (seen.has(id)) throw new InputError(`items[${i}].id ${JSON.stringify(id)} appears twice in this call.`);
          seen.add(id);
          written.push(buildEntry(ledger, item, { date, slot, writtenAt, writtenBy, id }, used, i));
        });
      } else {
        if (typeof copy !== "object" || Array.isArray(copy)) throw new InputError("copy_from must be {date, slot}.");
        const fromDate = optDate(copy as Args, "date");
        const fromSlot = optEnum(copy as Args, "slot", SLOTS);
        if (!fromDate || !fromSlot) throw new InputError("copy_from needs both date and slot.");
        const source = entriesOn(ledger, fromDate).filter((e) => e.slot === fromSlot);
        if (source.length === 0) throw new InputError(`Nothing is logged in ${fromSlot} on ${fromDate}.`);
        for (const e of source) {
          written.push({
            ...e,
            id: ctx.newId(),
            rev: 1,
            date,
            slot,
            deleted: false,
            written_at: writtenAt,
            written_by: writtenBy,
          });
        }
      }

      if (written.length > 0) await s.appendEntries(written);
      const day = entriesOn(ledger, date);
      return {
        date,
        slot,
        logged: written.map(entryOut),
        already_logged: skipped.map(entryOut),
        day_totals: totalsOf(day),
        slot_totals: totalsOf(day.filter((e) => e.slot === slot)),
      };
    });
  },
};

const updateEntry: ToolDefinition = {
  name: "update_entry",
  description:
    "Change one logged entry: its `amount` and/or `unit` (the macros scale with it), `slot`, `date`, " +
    "`macros` (set the four directly), `note`, or `deleted` — true deletes it, false undoes a delete. " +
    "Each change is a new revision of the entry; nothing is lost. Returns the entry as it now stands.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      amount: { type: "number", exclusiveMinimum: 0 },
      unit: { type: "string", enum: [...UNITS] },
      slot: SLOT_SCHEMA,
      date: DATE_SCHEMA,
      macros: { type: "object", properties: MACRO_PROPS },
      note: { type: "string" },
      deleted: { type: "boolean" },
      written_by: { type: "string", enum: ["app", "mcp"] },
    },
    required: ["id"],
    additionalProperties: false,
  },
  annotations: { title: "Update an entry", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: async (args, ctx) => {
    const id = optString(args, "id");
    if (!id) throw new InputError("id is required.");
    const amount = optNumber(args, "amount");
    if (amount !== undefined && !(amount > 0)) throw new InputError("amount must be greater than 0.");
    const unit = optEnum(args, "unit", UNITS);
    const slot = optEnum(args, "slot", SLOTS);
    const date = optDate(args, "date");
    const note = typeof args.note === "string" ? args.note : undefined;
    const deleted = optBool(args, "deleted");
    const writtenBy = optEnum(args, "written_by", ["app", "mcp"] as const) ?? "mcp";
    let macros: Partial<Macros> | undefined;
    if (args.macros !== undefined && args.macros !== null) {
      if (typeof args.macros !== "object" || Array.isArray(args.macros)) throw new InputError("macros must be an object.");
      macros = macrosArg(args.macros as Args, "macros.", false);
    }
    if ([amount, unit, slot, date, note, deleted, macros].every((x) => x === undefined)) {
      throw new InputError("Nothing to change: pass at least one of amount, unit, slot, date, macros, note, deleted.");
    }

    return withSession(ctx, async (s) => {
      const ledger = await s.load();
      const current = ledger.entries.get(id);
      if (!current) throw new InputError(`No entry with id ${JSON.stringify(id)}.`);
      const next: Entry = { ...current, rev: current.rev + 1, written_at: nowIso(ctx), written_by: writtenBy };

      if (amount !== undefined || unit !== undefined) {
        const newAmount = amount ?? current.amount;
        const newUnit = unit ?? current.unit;
        if (current.kind === "quick" && newUnit !== "serving") {
          throw new InputError("A quick add has no weight; change its amount (as servings) or its macros.");
        }
        let factor: number;
        let newGrams: number | null;
        if (newUnit === current.unit) {
          factor = newAmount / current.amount;
          newGrams = current.grams === null ? null : round1(current.grams * factor);
        } else {
          // Across units, the entry's weight is the bridge, and a serving's
          // weight comes from the entry itself or its food.
          const foodServing = findItem(ledger, current.ref_id)?.serving_grams ?? null;
          const gramsPerServing =
            current.unit === "serving" && current.grams ? current.grams / current.amount : foodServing;
          const currentGrams =
            current.grams ?? (current.unit === "serving" && foodServing ? current.amount * foodServing : null);
          if ((newUnit === "ml") !== (current.unit === "ml") && current.kind !== "drink") {
            throw new InputError("ml is for drinks; use serving or g.");
          }
          if (!currentGrams || (newUnit === "serving" && !gramsPerServing)) {
            throw new InputError(
              `This entry's weight per serving is not known, so it cannot change from ${current.unit} to ` +
                `${newUnit}. Change its amount in ${current.unit}, or set its macros.`,
            );
          }
          newGrams = round1(newUnit === "serving" ? newAmount * gramsPerServing! : newAmount);
          factor = newGrams / currentGrams;
        }
        const scaled = {
          protein_g: round1(current.protein_g * factor),
          carbs_g: round1(current.carbs_g * factor),
          fat_g: round1(current.fat_g * factor),
          alcohol_g: round1(current.alcohol_g * factor),
        };
        Object.assign(next, scaled, {
          amount: newAmount,
          unit: newUnit,
          grams: newGrams,
        });
      }
      if (macros) Object.assign(next, macros);
      if (slot) next.slot = slot;
      if (date) next.date = date;
      if (note !== undefined) next.note = note;
      if (deleted !== undefined) next.deleted = deleted;
      next.kcal = kcalOf(next);

      await s.appendEntries([next]);
      return { entry: entryOut(next), day_totals: totalsOf(entriesOn(ledger, next.date)) };
    });
  },
};

const saveFood: ToolDefinition = {
  name: "save_food",
  description:
    "Add a food, drink or restaurant item to the library, or edit one (pass its `id`; fields you omit " +
    "keep their values). Macros are PER SERVING; `serving_grams` (ml for a drink) lets it be logged by " +
    "weight. `archived: true` hides it from the library and suggestions without touching past entries. " +
    "Values read from FatSecret cannot be saved: its terms allow keeping them for 24 hours only.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Omit to add a new food." },
      name: { type: "string" },
      brand: { type: "string" },
      kind: { type: "string", enum: [...FOOD_KINDS], description: 'Default "food".' },
      serving_label: { type: "string", description: 'e.g. "1 cup (158 g)".' },
      serving_grams: { type: ["number", "null"], exclusiveMinimum: 0, description: "null clears it." },
      ...MACRO_PROPS,
      source: { type: "string", description: 'Where the numbers came from: "usda:<fdc id>", "menustat:<id>", "manual".' },
      archived: { type: "boolean" },
    },
    additionalProperties: false,
  },
  // A call without an `id` adds a new food each time.
  annotations: { title: "Save a food", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: async (args, ctx) => {
    const id = optString(args, "id");
    const name = optString(args, "name");
    const brand = optString(args, "brand");
    const kind = optEnum(args, "kind", FOOD_KINDS);
    const servingLabel = optString(args, "serving_label");
    // `null` clears a serving size the food no longer has (a re-picked portion with no weight).
    const clearGrams = args.serving_grams === null;
    const servingGrams = optNumber(args, "serving_grams");
    if (servingGrams !== undefined && !(servingGrams > 0)) throw new InputError("serving_grams must be greater than 0.");
    const source = optString(args, "source");
    const archived = optBool(args, "archived");
    const macros = macrosArg(args, "", false);
    if (namesFatSecret(source) || namesFatSecret(id)) {
      throw new InputError(
        "FatSecret values cannot be saved: its terms allow keeping them for at most 24 hours. Use a USDA or " +
          "MenuStat match, or enter the numbers yourself with source \"manual\".",
      );
    }
    if (id !== undefined && !/^[A-Za-z0-9_.:-]{1,64}$/.test(id)) throw new InputError("id must be 1–64 letters, digits, or . _ : -");

    return withSession(ctx, async (s) => {
      const ledger = await s.load();
      const current = id ? ledger.foods.get(id) : undefined;
      if (!current) {
        if (!name) throw new InputError("name is required for a new food.");
        for (const k of ["protein_g", "carbs_g", "fat_g"] as const) {
          if (macros[k] === undefined) throw new InputError(`${k} is required for a new food.`);
        }
      }
      const base: Food = current ?? {
        id: id ?? ctx.newId(),
        name: "",
        brand: "",
        kind: "food" as FoodKind,
        serving_label: "",
        serving_grams: null,
        protein_g: 0,
        carbs_g: 0,
        fat_g: 0,
        alcohol_g: 0,
        kcal: 0,
        source: "manual",
        archived: false,
        updated_at: "",
      };
      const food: Food = {
        ...base,
        ...(name !== undefined ? { name } : {}),
        ...(brand !== undefined ? { brand } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(servingLabel !== undefined ? { serving_label: servingLabel } : {}),
        ...(servingGrams !== undefined ? { serving_grams: servingGrams } : clearGrams ? { serving_grams: null } : {}),
        ...macros,
        ...(source !== undefined ? { source } : {}),
        ...(archived !== undefined ? { archived } : {}),
        updated_at: nowIso(ctx),
      };
      food.kcal = kcalOf(food);
      await s.appendFoods([food]);
      return { created: !current, food: libraryEntry(findItem(ledger, food.id)!) };
    });
  },
};

const setGoal: ToolDefinition = {
  name: "set_goal",
  description:
    "Set the daily macro goal, in grams, from `effective_from` (default today) onward. Goals are dated: " +
    "days before it keep the goal they had, so past reports do not change. alcohol_g is a ceiling. kcal " +
    "is derived (4P + 4C + 9F + 7A) and is never a goal of its own.",
  inputSchema: {
    type: "object",
    properties: { ...MACRO_PROPS, alcohol_g: { type: "number", minimum: 0, description: "A ceiling, in grams of ethanol." }, effective_from: DATE_SCHEMA },
    required: ["protein_g", "carbs_g", "fat_g", "alcohol_g"],
    additionalProperties: false,
  },
  annotations: { title: "Set the goal", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const m = macrosArg(args, "", true);
    if (m.alcohol_g === undefined) throw new InputError("alcohol_g is required (0 for none).");
    const effectiveFrom = optDate(args, "effective_from") ?? today(ctx).date;
    const goal = { effective_from: effectiveFrom, ...pickMacros(m as Macros), set_at: nowIso(ctx) };
    return withSession(ctx, async (s) => {
      const ledger = await s.load();
      await s.appendGoals([goal]);
      const later = ledger.goals().filter((g) => g.effective_from > effectiveFrom);
      return {
        goal: { effective_from: effectiveFrom, ...withKcal(goal) },
        ...(later.length
          ? { note: `A later goal starts ${later[0].effective_from}; this one applies until the day before (${addDays(later[0].effective_from, -1)}).` }
          : {}),
      };
    });
  },
};

// ---------------------------------------------------------------------------
// The body log: weigh-ins, tape measurements, progress photos.

const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A typo guard, not a judgement: a reading at or above this is refused, so "824" kg never skews an average. */
const MEASUREMENT_CEILING: Record<MeasurementUnit, number> = { kg: 700, lb: 1500, cm: 300, in: 120, "%": 100 };

/** A non-negative, finite reading for `metric`, in a unit that metric allows. */
function readMeasurementValue(metric: Metric, value: number | undefined, unit: string | undefined, where: string): { value: number; unit: MeasurementUnit } {
  if (value === undefined) throw new InputError(`${where}value is required.`);
  if (!(value > 0)) throw new InputError(`${where}value must be greater than 0.`);
  const allowed = unitsFor(metric);
  const u = (metric === "body_fat" ? (unit ?? "%") : unit) as MeasurementUnit | undefined;
  if (!u) throw new InputError(`${where}unit is required for ${metric}: one of ${allowed.join(", ")}.`);
  if (!allowed.includes(u)) throw new InputError(`${where}unit for ${metric} must be one of ${allowed.join(", ")}; got ${JSON.stringify(u)}.`);
  if (metric === "body_fat" && value >= 100) throw new InputError(`${where}body_fat is a percentage, under 100.`);
  const ceiling = MEASUREMENT_CEILING[u];
  if (value >= ceiling) {
    throw new InputError(`${where}${value} ${u} is not a plausible ${metric}; it must be under ${ceiling} ${u}. Check the number and the unit.`);
  }
  return { value, unit: u };
}

function optTime(obj: Args, key: string, where = ""): string | undefined {
  const v = optString(obj, key);
  if (v === undefined) return undefined;
  if (!isTime(v)) throw new InputError(`${where}${key} must be a 24-hour local time, HH:MM; got ${JSON.stringify(v)}.`);
  return v;
}

/**
 * A progress photo's link. A link and nothing else: the image lives where it
 * points, and image bytes never go in the sheet.
 */
function readLink(v: string | undefined, where: string): string {
  if (!v) throw new InputError(`${where}link is required: an https link to the photo, such as its Google Drive link.`);
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw new InputError(`${where}link must be an https URL; got ${JSON.stringify(v.slice(0, 40))}.`);
  }
  if (url.protocol !== "https:") throw new InputError(`${where}link must be an https URL, not ${url.protocol}. Upload the photo somewhere first (a Drive folder) and pass its link.`);
  if (v.length > 2000) throw new InputError(`${where}link is longer than 2000 characters.`);
  return v;
}

function readArray(raw: unknown, key: string): Args[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new InputError(`${key} must be a non-empty array.`);
  if (raw.length > 50) throw new InputError(`At most 50 ${key} per call.`);
  return raw.map((r, i) => {
    if (typeof r !== "object" || r === null || Array.isArray(r)) throw new InputError(`${key}[${i}] must be an object.`);
    const id = optString(r as Args, "id");
    if (id !== undefined && !ID_RE.test(id)) throw new InputError(`${key}[${i}].id must be 1–64 letters, digits, or . _ : -`);
    return r as Args;
  });
}

const UNITS_PROPS = {
  weight_unit: { type: "string", enum: [...WEIGHT_UNITS], description: "Report weights in this unit. Default: the unit of the latest weigh-in, else kg." },
  length_unit: { type: "string", enum: [...LENGTH_UNITS], description: "Report tape measurements in this unit. Default: the unit of the latest one, else cm." },
};

const getBody: ToolDefinition = {
  name: "get_body",
  description:
    "The body log over a range of days: weigh-ins, body fat, tape measurements and progress photos — the " +
    "weekly check-in in ONE call. `days` lists only days with something recorded: `weight` (the MEAN of " +
    "that day's weigh-ins; every reading is in `records` with its time), `body_fat_pct`, the tape " +
    "`measurements`, which photo poses exist, and each record's id (for update_body_entry). `weeks` covers " +
    "every week the range touches, empty ones included: `average_weight` (the mean of its DAILY weights, " +
    "so a day weighed twice counts once), `days_weighed`, `change_vs_previous_week`, the latest tape " +
    "measurement of each kind, and `photos` {front, side, back, complete}. A day or week with no weigh-in " +
    "has `null`, never an estimate. `summary` has the first and last weight, the change, the change " +
    "between the first and last weekly averages, the latest of each tape measurement, and how many weeks " +
    "have a complete photo set. Photos are links; this never returns image bytes. " +
    `At most ${MAX_BODY_DAYS} days. Weeks start on Monday unless \`week_start\` says sunday. ` +
    "With a smart scale configured, it first files the scale's new weigh-ins for the range (up to today) " +
    "and reports how under `scale_sync` {status: synced | current | failed, imported, error?}; a failed " +
    "sync still answers from the log.",
  inputSchema: {
    type: "object",
    properties: {
      from: { ...DATE_SCHEMA, description: "First day, YYYY-MM-DD, inclusive." },
      to: { ...DATE_SCHEMA, description: "Last day, YYYY-MM-DD, inclusive." },
      ...UNITS_PROPS,
      week_start: { type: "string", enum: [...WEEK_STARTS], description: 'Default "monday".' },
      reload: { type: "boolean", description: "Re-read the whole sheet first, picking up hand edits now rather than within 15 minutes." },
    },
    required: ["from", "to"],
    additionalProperties: false,
  },
  annotations: { title: "Get the body log for a range", readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const from = optDate(args, "from");
    const to = optDate(args, "to");
    if (!from || !to) throw new InputError("from and to are both required, as YYYY-MM-DD.");
    if (to < from) throw new InputError(`to (${to}) is before from (${from}).`);
    const span = daysBetween(from, to) + 1;
    if (span > MAX_BODY_DAYS) throw new InputError(`That is ${span} days; get_body answers at most ${MAX_BODY_DAYS} per call.`);
    const units = { weight: optEnum(args, "weight_unit", WEIGHT_UNITS), length: optEnum(args, "length_unit", LENGTH_UNITS) };
    const weekStart = optEnum(args, "week_start", WEEK_STARTS);
    const fresh = optBool(args, "reload") ?? false;
    const slug = ctx.scaleSlug();
    return withSession(ctx, async (s) => {
      const ledger = await s.load({ fresh });
      // On read: the scale's new weigh-ins are filed before the log is read back.
      const range = slug ? syncRange(from, to, today(ctx).date) : null;
      const sync = slug && range ? await syncOnRead(ctx, s, ledger, importReadings, ctx.scaleState, slug, range) : undefined;
      return { ...bodyView(ledger, from, to, { units, weekStart }), ...(sync ? { scale_sync: sync } : {}) };
    });
  },
};

const syncScaleTool: ToolDefinition = {
  name: "sync_scale",
  description:
    "Pull the smart scale's weigh-ins into the body log now. get_body already does this for the range it " +
    "reads, so this is for a sync on request: after a weigh-in, or to backfill a range. Files only what " +
    "the scale produced — weight from every scale reading, body fat from one with an impedance reading — " +
    "and never a reading typed into the scale's app. IDEMPOTENT: each reading is keyed on the scale, the " +
    "metric and its instant, so syncing a range twice files nothing twice, and a reading deleted with " +
    "update_body_entry stays deleted. `from` and `to` are YYYY-MM-DD, inclusive; the default is the last 14 " +
    `days, at most ${MAX_SYNC_DAYS}. Returns {status, slug, from, to, imported, already_imported, ` +
    "readings, not_from_scale, skipped?: [{taken_at, source, reason}], rejected?}: `imported` counts rows " +
    "(a weigh-in with body fat is two), and every reading left out is counted and says why. Fails, naming " +
    "the variable, when no scale is configured.",
  inputSchema: {
    type: "object",
    properties: { from: DATE_SCHEMA, to: DATE_SCHEMA },
    additionalProperties: false,
  },
  annotations: { title: "Sync the smart scale", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  handler: async (args, ctx) => {
    const slug = ctx.scaleSlug();
    if (!slug) {
      throw new ConfigError(
        `No smart scale is configured: ${CONFIG_ENV.scaleSlug} is not set. Set it to the scale's slug (e.g. yunmai), and grant ` +
          `this slug its list_weigh_ins with reaches:. Weigh-ins can still be logged with log_measurements.`,
      );
    }
    const now = today(ctx).date;
    const to = optDate(args, "to") ?? now;
    const from = optDate(args, "from") ?? addDays(to, -13);
    if (to < from) throw new InputError(`to (${to}) is before from (${from}).`);
    const span = daysBetween(from, to) + 1;
    if (span > MAX_SYNC_DAYS) throw new InputError(`That is ${span} days; sync_scale syncs at most ${MAX_SYNC_DAYS} per call.`);
    const range = syncRange(from, to, now);
    if (!range) throw new InputError(`${from} is after today (${now}); there is nothing to sync yet.`);
    return withSession(ctx, async (s) => {
      const result = await syncScale(ctx, s, await s.load(), importReadings, slug, range.from, range.to);
      ctx.scaleState.synced.push({ ...range, at: ctx.now().getTime() });
      ctx.scaleState.failed = undefined;
      return result;
    });
  },
};

const logMeasurements: ToolDefinition = {
  name: "log_measurements",
  description:
    "Record body measurements: a weigh-in, a body-fat reading, or tape measurements. Each reading is " +
    "{metric, value, unit, time?, note?, id?}. `metric` is weight (unit kg or lb), body_fat (percent; " +
    "unit may be left out), or a tape measurement — waist, hips, chest, neck, arm, thigh, calf — in cm or " +
    "in. The unit is required for weight and tape measurements and is stored as given, never converted. " +
    "Several weigh-ins on one day are fine: get_body averages them. `time` is the local time of the reading " +
    "(HH:MM); leave it out when unknown. `source` says where the numbers came from (\"scale\" for a " +
    "reading off a smart scale; default \"manual\"). IDEMPOTENT on a reading's `id`: pass a client-generated " +
    "id (or an importer's own record id) and a retry that already landed records nothing twice. " +
    "`date` defaults to today. Example: {readings: [{metric: \"weight\", value: 82.4, unit: \"kg\", " +
    "time: \"07:10\"}, {metric: \"body_fat\", value: 18.2}], source: \"scale\"}.",
  inputSchema: {
    type: "object",
    properties: {
      date: DATE_SCHEMA,
      readings: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Client-generated id; makes the write safe to retry." },
            metric: { type: "string", enum: [...METRICS] },
            value: { type: "number", exclusiveMinimum: 0 },
            unit: { type: "string", enum: ["kg", "lb", "cm", "in", "%"] },
            time: { type: "string", description: "Local time of the reading, HH:MM (24-hour)." },
            note: { type: "string" },
          },
          required: ["metric", "value"],
        },
      },
      source: { type: "string", description: 'Where the readings came from: "manual" (default), "scale", …' },
      written_by: { type: "string", enum: ["app", "mcp"], description: 'Who wrote it. Default "mcp".' },
    },
    required: ["readings"],
    additionalProperties: false,
  },
  // Idempotent only for readings that carry an `id`, so not declared idempotent.
  annotations: { title: "Log body measurements", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: async (args, ctx) => {
    const date = optDate(args, "date") ?? today(ctx).date;
    const source = optString(args, "source") ?? "manual";
    if (source.length > 64) throw new InputError("source is at most 64 characters.");
    const writtenBy = optEnum(args, "written_by", ["app", "mcp"] as const) ?? "mcp";
    const readings = readArray(args.readings, "readings");
    // Validate everything before anything is written.
    const parsed = readings.map((r, i) => {
      const where = `readings[${i}].`;
      const metric = optEnum(r, "metric", METRICS);
      if (!metric) throw new InputError(`${where}metric is required: one of ${METRICS.join(", ")}.`);
      const v = readMeasurementValue(metric, optNumber(r, "value"), optString(r, "unit"), where);
      return { id: optString(r, "id"), metric, ...v, time: optTime(r, "time", where) ?? "", note: optString(r, "note") ?? "" };
    });
    return withSession(ctx, async (s) => {
      const ledger = await s.load();
      const writtenAt = nowIso(ctx);
      const written: Measurement[] = [];
      const skipped: Measurement[] = [];
      const seen = new Set<string>();
      parsed.forEach((p, i) => {
        const existing = p.id ? ledger.measurements.get(p.id) : undefined;
        if (p.id && ledger.photos.has(p.id)) throw new InputError(`readings[${i}].id ${JSON.stringify(p.id)} is already a photo's id.`);
        if (existing) {
          skipped.push(existing);
          return;
        }
        const id = p.id ?? ctx.newId();
        if (seen.has(id)) throw new InputError(`readings[${i}].id ${JSON.stringify(id)} appears twice in this call.`);
        seen.add(id);
        written.push({
          id, rev: 1, date, time: p.time, metric: p.metric, value: p.value, unit: p.unit,
          source, note: p.note, deleted: false, written_at: writtenAt, written_by: writtenBy,
        });
      });
      if (written.length > 0) await s.appendMeasurements(written);
      const units = defaultUnits(ledger);
      const day = bodyView(ledger, date, date, { units }).days[0] ?? null;
      return {
        date,
        logged: written.map((m) => measurementOut(m, units)),
        already_logged: skipped.map((m) => measurementOut(m, units)),
        day: day ? { weight: day.weight, weigh_ins: day.weigh_ins, body_fat_pct: day.body_fat_pct, measurements: day.measurements } : null,
        units: { weight: units.weight, length: units.length },
      };
    });
  },
};

/** The metrics a scale feed may carry. Tape measurements come from a tape, by hand. */
const IMPORT_METRICS = ["weight", "body_fat"] as const satisfies readonly Metric[];
/** One call's ceiling: a fortnight of a scale's weight and body fat several times over. */
const MAX_IMPORT_READINGS = 200;
/** A reading this far past the server's clock is refused: no scale weighs the future. */
const FUTURE_SLACK_MS = 10 * 60_000;
/** The sources a hand-typed reading carries. An import may not claim one, or it would pass for typed. */
const RESERVED_SOURCES = new Set(["manual", "app", "mcp", "scale"]);

/**
 * An importer's unit, spelled the way a phone spells it: "LB", "lbs", "kgs".
 * Only the spelling is normalised; the value is never converted.
 */
function importUnit(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") throw new InputError("unit must be a string.");
  const u = raw.trim().toLowerCase();
  return ({ lbs: "lb", kgs: "kg", percent: "%" } as Record<string, string>)[u] ?? u;
}

/**
 * An importer's number. A Shortcut's dictionary sends a magic variable as text
 * unless the field is set to Number, so a plain decimal string ("181.4", or
 * "181,4" in a comma locale) is read as the number it spells. Anything else is
 * refused.
 */
function importNumber(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && /^\d+(?:[.,]\d+)?$/.test(raw.trim())) return Number(raw.trim().replace(",", "."));
  throw new InputError(`value must be a number; got ${JSON.stringify(String(raw).slice(0, 20))}.`);
}

/**
 * A device feed's readings, filed into the Measurements tab. The importer is a
 * machine on a schedule (an iOS Shortcut sending Apple Health samples), so one
 * bad reading is REJECTED on its own, with its reason, and the rest still land:
 * failing the batch would block every later morning behind the one sample that
 * never parses. Nothing is converted, rounded or invented. A reading is filed
 * under the id `importId()` derives, so the same sample sent every morning for a
 * fortnight is one row, and a row deleted by hand stays deleted.
 */
const importScaleReadings: ToolDefinition = {
  name: "import_scale_readings",
  description:
    "Import a smart scale's readings — weigh-ins and body-fat percentages — into the body log, where " +
    "get_body averages them by day and week. Built for an automatic feed: an iOS Shortcut that finds the " +
    "scale's samples in Apple Health (the Yunmai app writes there) and sends them here every morning. " +
    "Each reading is {taken_at, metric, value, unit}: `taken_at` is the sample's ISO 8601 date-time WITH " +
    "its offset (2026-12-06T07:12:03-08:00) and decides the date and time it is filed under; `metric` is " +
    "weight (unit kg or lb, stored as given) or body_fat (unit \"%\", value in percent: 18.2, not 0.182). " +
    "`source` names the device, e.g. \"yunmai\", and is stored on every row so imported readings stay " +
    "distinct from hand-entered ones (\"manual\", \"app\", \"mcp\" and \"scale\" are refused). IDEMPOTENT: a reading's id is source:metric:instant, so re-sending the " +
    "last 14 days every morning records each reading once, and a reading deleted with update_body_entry is " +
    "never re-imported. A reading that cannot be filed honestly (no offset, a fraction for body fat, a time " +
    "in the future, an implausible number) is listed under `rejected` with its reason and the rest still " +
    "land; so does a second reading at the same instant in one call. Returns {imported, already_imported, " +
    "rejected: [{index, taken_at, metric, reason}], days: [{date, weight, " +
    "weigh_ins, body_fat_pct}]}. Use log_measurements instead for a reading typed in by hand.",
  inputSchema: {
    type: "object",
    properties: {
      source: {
        type: "string",
        pattern: IMPORT_SOURCE_RE.source,
        description: 'The device the readings came off, lowercase: "yunmai". Stored as each row\'s source.',
      },
      readings: {
        type: "array",
        minItems: 1,
        maxItems: MAX_IMPORT_READINGS,
        items: {
          type: "object",
          properties: {
            taken_at: { type: "string", description: "When the scale took it: ISO 8601 with the UTC offset, e.g. 2026-12-06T07:12:03-08:00." },
            metric: { type: "string", enum: [...IMPORT_METRICS] },
            value: { type: ["number", "string"], description: "The reading: 181.4. A plain decimal string (\"181.4\") is read as the number it spells." },
            unit: { type: "string", description: "kg or lb for weight (case and a trailing s are forgiven: \"LBS\"); \"%\" (or left out) for body_fat." },
          },
          required: ["taken_at", "metric", "value"],
        },
      },
    },
    required: ["source", "readings"],
    additionalProperties: false,
  },
  annotations: { title: "Import smart-scale readings", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const source = optString(args, "source");
    if (!source || !IMPORT_SOURCE_RE.test(source)) {
      throw new InputError('source is required: the device\'s name in lowercase, 2–24 letters, digits or -, e.g. "yunmai".');
    }
    if (RESERVED_SOURCES.has(source)) {
      throw new InputError(`source ${JSON.stringify(source)} is what a typed reading carries; name the device, e.g. "yunmai".`);
    }
    if (!Array.isArray(args.readings) || args.readings.length === 0) throw new InputError("readings must be a non-empty array.");
    if (args.readings.length > MAX_IMPORT_READINGS) throw new InputError(`At most ${MAX_IMPORT_READINGS} readings per call.`);
    const readings = args.readings as unknown[];
    return withSession(ctx, async (s) => importReadings(ctx, s, await s.load(), source, readings));
  },
};

export interface ImportResult {
  source: string;
  imported: ReturnType<typeof measurementOut>[];
  already_imported: ReturnType<typeof measurementOut>[];
  rejected: Array<{ index: number; taken_at: unknown; metric: unknown; reason: string }>;
  days: Array<{ date: string; weight: number | null; weigh_ins: number; body_fat_pct: number | null }>;
  units: { weight: string };
}

/**
 * Parse and file a device feed's readings, in a session the caller holds. The
 * one write path for a scale: `import_scale_readings` and the Yunmai sync both
 * come through here, so a reading is keyed, validated and refused the same way
 * whichever way it arrived.
 */
export async function importReadings(
  ctx: ToolContext,
  s: StoreSession,
  ledger: Ledger,
  source: string,
  readings: readonly unknown[],
): Promise<ImportResult> {
  const now = ctx.now().getTime();
  const rejected: ImportResult["rejected"] = [];
  const parsed: Array<Omit<Measurement, "rev" | "written_at" | "written_by" | "note" | "deleted"> & { index: number }> = [];
  readings.forEach((raw, index) => {
    const r = (typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {}) as Args;
    const reject = (reason: string) => rejected.push({ index, taken_at: r.taken_at ?? null, metric: r.metric ?? null, reason });
    try {
      const metric = optEnum(r, "metric", IMPORT_METRICS);
      if (!metric) return reject(`metric is required: one of ${IMPORT_METRICS.join(", ")}.`);
      const takenAt = parseTakenAt(optString(r, "taken_at") ?? "");
      if (typeof takenAt === "string") return reject(takenAt);
      if (takenAt.instant.getTime() > now + FUTURE_SLACK_MS) return reject("taken_at is in the future; a scale cannot have taken it yet.");
      const value = importNumber(r.value);
      if (metric === "body_fat" && value !== undefined && value > 0 && value < 1) {
        return reject(`body_fat ${value} looks like a fraction; send the percentage (${round1(value * 100)}), and fix the feed that sent a fraction.`);
      }
      const v = readMeasurementValue(metric, value, importUnit(r.unit), "");
      parsed.push({ index, id: importId(source, metric, takenAt.key), date: takenAt.date, time: takenAt.time, metric, ...v, source });
    } catch (err) {
      if (err instanceof InputError) return reject(err.message);
      throw err;
    }
  });

  const writtenAt = nowIso(ctx);
  const written: Measurement[] = [];
  const skipped: Measurement[] = [];
  const first = new Map<string, number>();
  const takenAtOf = (index: number) => ((readings[index] ?? {}) as Args).taken_at ?? null;
  for (const { index, ...p } of parsed) {
    // The same instant twice in one call is one reading: the first is kept and the
    // other is reported, so a second sample with a different value is never lost silently.
    const earlier = first.get(p.id);
    if (earlier !== undefined) {
      rejected.push({ index, taken_at: takenAtOf(index), metric: p.metric, reason: `same source, metric and instant (to the second) as readings[${earlier}], which was kept.` });
      continue;
    }
    first.set(p.id, index);
    if (ledger.photos.has(p.id)) {
      rejected.push({ index, taken_at: takenAtOf(index), metric: p.metric, reason: `${p.id} is already a photo's id.` });
      continue;
    }
    const existing = ledger.measurements.get(p.id);
    if (existing) {
      skipped.push(existing);
      continue;
    }
    written.push({ ...p, rev: 1, note: "", deleted: false, written_at: writtenAt, written_by: "mcp" });
  }
  rejected.sort((a, b) => a.index - b.index);
  if (written.length > 0) await s.appendMeasurements(written);
  const units = defaultUnits(ledger);
  const dates = [...new Set(written.map((m) => m.date))].sort();
  const days = dates.map((date) => {
    const day = bodyView(ledger, date, date, { units }).days[0];
    return { date, weight: day?.weight ?? null, weigh_ins: day?.weigh_ins ?? 0, body_fat_pct: day?.body_fat_pct ?? null };
  });
  return {
    source,
    imported: written.map((m) => measurementOut(m, units)),
    already_imported: skipped.map((m) => measurementOut(m, units)),
    rejected,
    days,
    units: { weight: units.weight },
  };
}

const logPhotos: ToolDefinition = {
  name: "log_photos",
  description:
    "Record progress photos BY LINK: one row per photo, {pose, link, note?, id?}, with `pose` front, side " +
    "or back. The image stays where `link` points (an https link, such as the photo's Google Drive " +
    "link); this server never stores or fetches image bytes, and does not check the link opens. Upload " +
    "the photos first, then record them here. A week's set is complete when it has all three poses, which " +
    "get_body reports. IDEMPOTENT on a photo's `id`. `date` defaults to today. Example: {photos: " +
    "[{pose: \"front\", link: \"https://drive.google.com/file/d/…/view\"}]}.",
  inputSchema: {
    type: "object",
    properties: {
      date: DATE_SCHEMA,
      photos: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Client-generated id; makes the write safe to retry." },
            pose: { type: "string", enum: [...POSES] },
            link: { type: "string", description: "An https link to the photo, e.g. its Google Drive link." },
            note: { type: "string" },
          },
          required: ["pose", "link"],
        },
      },
      written_by: { type: "string", enum: ["app", "mcp"], description: 'Who wrote it. Default "mcp".' },
    },
    required: ["photos"],
    additionalProperties: false,
  },
  annotations: { title: "Log progress photos", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: async (args, ctx) => {
    const date = optDate(args, "date") ?? today(ctx).date;
    const writtenBy = optEnum(args, "written_by", ["app", "mcp"] as const) ?? "mcp";
    const parsed = readArray(args.photos, "photos").map((r, i) => {
      const where = `photos[${i}].`;
      const pose = optEnum(r, "pose", POSES);
      if (!pose) throw new InputError(`${where}pose is required: one of ${POSES.join(", ")}.`);
      return { id: optString(r, "id"), pose, link: readLink(optString(r, "link"), where), note: optString(r, "note") ?? "" };
    });
    return withSession(ctx, async (s) => {
      const ledger = await s.load();
      const writtenAt = nowIso(ctx);
      const written: Photo[] = [];
      const skipped: Photo[] = [];
      const seen = new Set<string>();
      parsed.forEach((p, i) => {
        const existing = p.id ? ledger.photos.get(p.id) : undefined;
        if (p.id && ledger.measurements.has(p.id)) throw new InputError(`photos[${i}].id ${JSON.stringify(p.id)} is already a measurement's id.`);
        if (existing) {
          skipped.push(existing);
          return;
        }
        const id = p.id ?? ctx.newId();
        if (seen.has(id)) throw new InputError(`photos[${i}].id ${JSON.stringify(id)} appears twice in this call.`);
        seen.add(id);
        written.push({ id, rev: 1, date, pose: p.pose, link: p.link, note: p.note, deleted: false, written_at: writtenAt, written_by: writtenBy });
      });
      if (written.length > 0) await s.appendPhotos(written);
      return {
        date,
        logged: written.map(photoOut),
        already_logged: skipped.map(photoOut),
        day_photos: photoSet(ledger.livePhotos().filter((p) => p.date === date)),
      };
    });
  },
};

const updateBodyEntry: ToolDefinition = {
  name: "update_body_entry",
  description:
    "Change one body-log record by its `id` (from get_body or a log_ call): a measurement's `value`, " +
    "`unit`, `time`, `date` or `note`, or a photo's `pose`, `link`, `date` or `note`; `deleted: true` " +
    "deletes either, `false` undoes a delete. A changed unit does not convert the value: pass the value " +
    "as it reads in the new unit. Each change is a new revision; nothing is lost. Returns the record as " +
    "it now stands.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      value: { type: "number", exclusiveMinimum: 0, description: "A measurement's value." },
      unit: { type: "string", enum: ["kg", "lb", "cm", "in", "%"], description: "A measurement's unit." },
      time: { type: ["string", "null"], description: "A measurement's local time, HH:MM; null or \"\" clears it." },
      pose: { type: "string", enum: [...POSES], description: "A photo's pose." },
      link: { type: "string", description: "A photo's https link." },
      date: DATE_SCHEMA,
      note: { type: "string" },
      deleted: { type: "boolean" },
      written_by: { type: "string", enum: ["app", "mcp"] },
    },
    required: ["id"],
    additionalProperties: false,
  },
  annotations: { title: "Update a body-log record", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: async (args, ctx) => {
    const id = optString(args, "id");
    if (!id) throw new InputError("id is required.");
    const value = optNumber(args, "value");
    const unit = optString(args, "unit");
    const clearTime = args.time === null || args.time === "";
    const time = optTime(args, "time");
    const pose = optEnum(args, "pose", POSES);
    const linkArg = optString(args, "link");
    const date = optDate(args, "date");
    const note = typeof args.note === "string" ? args.note.trim() : undefined;
    const deleted = optBool(args, "deleted");
    const writtenBy = optEnum(args, "written_by", ["app", "mcp"] as const) ?? "mcp";
    if ([value, unit, time, pose, linkArg, date, note, deleted].every((x) => x === undefined) && !clearTime) {
      throw new InputError("Nothing to change: pass at least one of value, unit, time, pose, link, date, note, deleted.");
    }
    return withSession(ctx, async (s) => {
      const ledger = await s.load();
      const stamp = { written_at: nowIso(ctx), written_by: writtenBy };
      const m = ledger.measurements.get(id);
      if (m) {
        if (pose !== undefined || linkArg !== undefined) throw new InputError(`${id} is a measurement; pose and link are for photos.`);
        const v = readMeasurementValue(m.metric, value ?? m.value, unit ?? m.unit, "");
        const next: Measurement = {
          ...m, ...stamp, rev: m.rev + 1, ...v,
          ...(clearTime ? { time: "" } : time !== undefined ? { time } : {}),
          ...(date !== undefined ? { date } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(deleted !== undefined ? { deleted } : {}),
        };
        await s.appendMeasurements([next]);
        return { measurement: measurementOut(next, defaultUnits(ledger)) };
      }
      const p = ledger.photos.get(id);
      if (p) {
        if (value !== undefined || unit !== undefined || time !== undefined || clearTime) {
          throw new InputError(`${id} is a photo; value, unit and time are for measurements.`);
        }
        const next: Photo = {
          ...p, ...stamp, rev: p.rev + 1,
          ...(pose !== undefined ? { pose } : {}),
          ...(linkArg !== undefined ? { link: readLink(linkArg, "") } : {}),
          ...(date !== undefined ? { date } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(deleted !== undefined ? { deleted } : {}),
        };
        await s.appendPhotos([next]);
        return { photo: photoOut(next) };
      }
      throw new InputError(`No measurement or photo with id ${JSON.stringify(id)}. get_body lists them with their ids.`);
    });
  },
};

// ---------------------------------------------------------------------------
// The food database (nutrition-facts, through flow-through). App-visible only:
// an agent holds nutrition-facts itself, with its full evidence.

const searchFoodDatabase: ToolDefinition = {
  name: "search_food_database",
  description:
    "Search the nutrition database (USDA FoodData Central and MenuStat chain menus, through strad's " +
    "nutrition-facts) for a food that is not in the library yet. Each result has its id, source, name, " +
    "match, and protein, carbs and fat on the source's own basis (`per`: \"100 g\", \"1 item\"). Pick one " +
    "with estimate_food {food_id} for its portions. `include_fatsecret` adds FatSecret's matches as " +
    "READ-ONLY evidence (`fatsecret.loggable: false`): its terms allow keeping values 24 hours at most, " +
    `so they cannot be logged or saved, and they must be shown with "${FATSECRET_ATTRIBUTION.text}" ` +
    `linking to ${FATSECRET_ATTRIBUTION.url}. nutrition-facts reports no alcohol.`,
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: 'Food words: "greek yogurt", "brown rice cooked".' },
      brand: { type: "string", description: 'A brand, for a packaged food: "Chobani".' },
      restaurant: { type: "string", description: 'Search one chain\'s menu: "Chipotle".' },
      include_fatsecret: { type: "boolean", description: "Also show FatSecret's matches, read-only. Default false." },
      limit: { type: "number", minimum: 1, maximum: 20, description: "Results per source. Default 8." },
    },
    required: ["query"],
    additionalProperties: false,
  },
  annotations: { title: "Search the food database", readOnlyHint: true, openWorldHint: true },
  _meta: appOnlyMeta(),
  handler: async (args, ctx) => {
    const query = optString(args, "query");
    if (!query) throw new InputError("query is required.");
    if (query.length > 200) throw new InputError("query is at most 200 characters.");
    const brand = optString(args, "brand");
    const restaurant = optString(args, "restaurant");
    const includeFatSecret = optBool(args, "include_fatsecret") ?? false;
    const limit = Math.min(20, Math.max(1, Math.floor(optNumber(args, "limit") ?? 8)));
    return withNutrition(ctx, (n) => searchDatabase(n, { query, brand, restaurant, includeFatSecret, limit }));
  },
};

const estimateFood: ToolDefinition = {
  name: "estimate_food",
  description:
    "Macros from the nutrition database, three ways (exactly one): `food_id` — a USDA or MenuStat id from " +
    "search_food_database — returns that food's portions, each with its grams and macros (and `scaled` " +
    "when `quantity` and `unit` — g, or a portion label — are given); `name` with `quantity` and `unit` " +
    "estimates a food by name; `restaurant` with `item` (and optional `size`) estimates a menu item. An " +
    "estimate's `expected` and its low–high range come from USDA and MenuStat only; FatSecret's numbers " +
    "come back as read-only `fatsecret` evidence that cannot be logged or saved, to be shown with its " +
    "attribution. A FatSecret id is refused. Nothing is written: log the result with save_food and log_entries.",
  inputSchema: {
    type: "object",
    properties: {
      food_id: { type: "string", description: 'A USDA or MenuStat id: "usda:169756", "menustat:73418".' },
      name: { type: "string", description: 'A food to estimate by name: "white rice, cooked".' },
      quantity: { type: "number", exclusiveMinimum: 0 },
      unit: { type: "string", description: 'With food_id: "g" or a portion label. With name: g, cup, tbsp, "medium", "serving".' },
      restaurant: { type: "string" },
      item: { type: "string" },
      size: { type: "string", description: 'A size word on the menu: "large", "grande".' },
    },
    additionalProperties: false,
  },
  annotations: { title: "Estimate a food", readOnlyHint: true, openWorldHint: true },
  _meta: appOnlyMeta(),
  handler: async (args, ctx) => {
    const foodId = optString(args, "food_id");
    const name = optString(args, "name");
    const restaurant = optString(args, "restaurant");
    const item = optString(args, "item");
    const size = optString(args, "size");
    const quantity = optNumber(args, "quantity");
    if (quantity !== undefined && !(quantity > 0)) throw new InputError("quantity must be greater than 0.");
    const unit = optString(args, "unit");
    const modes = [foodId !== undefined, name !== undefined, restaurant !== undefined || item !== undefined].filter(Boolean).length;
    if (modes !== 1) throw new InputError("Pass exactly one of food_id, name, or restaurant with item.");

    if (foodId !== undefined) {
      if ((quantity === undefined) !== (unit === undefined)) {
        throw new InputError("With food_id, give quantity and unit together, or neither.");
      }
      if (namesFatSecret(foodId)) {
        throw new InputError(
          "A FatSecret food cannot be picked: its terms let its values be kept for 24 hours at most. Pick a USDA " +
            "or MenuStat result, or type what you read into Quick add.",
        );
      }
      if (!/^(usda|menustat):[A-Za-z0-9_.-]{1,40}$/.test(foodId)) {
        throw new InputError(`food_id must be a USDA or MenuStat id from search_food_database, like "usda:169756"; got ${JSON.stringify(foodId)}.`);
      }
      return withNutrition(ctx, async (n) => {
        const food = foodFrom(await n.getFood(foodId));
        if (food.portions.length === 0) {
          throw new InputError(`${food.name || foodId} has no protein, carbs and fat in the database, so it cannot be logged.`);
        }
        const scaled = quantity !== undefined && unit !== undefined ? scalePortion(food, quantity, unit) : undefined;
        if (scaled === null) {
          throw new InputError(`${food.name} cannot be measured in "${unit}". Use "g"${food.per_100g ? "" : " (not available for this food)"} or one of: ${food.portions.map((p) => p.label).join(", ")}.`);
        }
        return { mode: "food", loggable: true, food, ...(scaled ? { scaled: { quantity, unit, ...scaled } } : {}) };
      });
    }

    const isRestaurant = restaurant !== undefined || item !== undefined;
    if (isRestaurant && (!restaurant || !item)) throw new InputError("A restaurant estimate needs both restaurant and item.");
    if (isRestaurant && quantity !== undefined && quantity > 100) throw new InputError("quantity is at most 100 items.");
    return withNutrition(ctx, async (n) => {
      const raw = isRestaurant
        ? await n.estimateRestaurantItem({ restaurant, item, ...(size ? { size } : {}), quantity: quantity ?? 1 })
        : await n.estimateComponents({ components: [{ name, quantity: quantity ?? 1, unit: unit ?? "serving" }], alternatives: 3 });
      const component = ((raw.components as unknown[]) ?? [])[0] as Record<string, unknown> | undefined;
      const { estimate, fatsecret } = estimateFrom(component ?? {}, { preferRestaurant: isRestaurant });
      const sources = sourcesOf(raw);
      return {
        mode: isRestaurant ? "restaurant" : "estimate",
        input: isRestaurant ? { restaurant, item, ...(size ? { size } : {}) } : { name, quantity: quantity ?? 1, unit: unit ?? "serving" },
        loggable: estimate !== null,
        estimate,
        ...(estimate
          ? {}
          : { note: "No USDA or MenuStat match could be scaled to that. FatSecret's numbers, if any, are evidence only: type them into Quick add." }),
        sources,
        fatsecret: fatSecretEvidence(fatsecret, sources),
      };
    });
  },
};

// ---------------------------------------------------------------------------
// Recipes (`recipes.ts`): the Cooking Journal, computed through nutrition-facts.

function recipeOrThrow(ledger: Ledger, id: string) {
  const r = ledger.recipes.get(id);
  if (!r) throw new InputError(`No recipe with id ${JSON.stringify(id)}. search_library with kind "recipe" lists them.`);
  return r;
}

function recipeView(ctx: ToolContext, ledger: Ledger, id: string) {
  const r = recipeOrThrow(ledger, id);
  const rows = ledger.ingredientsOf(id);
  let url: string | null = null;
  if (r.origin === "journal" && r.notion_ref) url = journalUrl(r.notion_ref);
  return { recipe: recipeOut(r, rows), ingredients: rows.map(ingredientOut), journal_url: url };
}

const getRecipe: ToolDefinition = {
  name: "get_recipe",
  description:
    "One recipe: per-serving and total macros, servings (and whether a person has confirmed them), its " +
    "status (ok; partial — an ingredient is unresolved and counted as zero; needs_review — servings not " +
    "confirmed), and every ingredient line with the USDA food it matched, the grams assumed, its macros, " +
    "its flags (unresolved, to_taste, low_confidence_match, overridden, excluded) and any override. Fix a " +
    "line with save_recipe.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  annotations: { title: "Get a recipe", readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const id = optString(args, "id");
    if (!id) throw new InputError("id is required.");
    return withSession(ctx, async (s) => recipeView(ctx, await s.load(), id));
  },
};

/**
 * One reach connection for an invocation that may read the journal and
 * compute, opened only if something needs it — a recipe change that needs no
 * lookup makes no reach call at all.
 */
async function withReach<T>(ctx: ToolContext, fn: (reach: () => ReachClient, nutrition: () => NutritionClient) => Promise<T>): Promise<T> {
  let reach: ReachClient | undefined;
  const get = () => (reach ??= ctx.reach());
  let n: NutritionClient | undefined;
  try {
    return await fn(get, () => (n ??= new NutritionClient(get(), ctx.nutritionSlug())));
  } finally {
    if (reach) await reach.close();
  }
}

const syncRecipes: ToolDefinition = {
  name: "sync_recipes",
  description:
    "Read the Cooking Journal (one Notion fetch) and bring the recipe library up to date. A recipe whose " +
    "ingredient lines are unchanged since it was last computed costs nothing more, so a sync with no journal " +
    "change is that one fetch. A new or changed recipe is computed through nutrition-facts — one estimate " +
    `call per recipe, USDA matches only — at most ${MAX_COMPUTE_PER_CALL} per call; \`remaining\` says how many ` +
    "still wait, so call again until it is 0. `recompute` forces some: \"partial\" (every recipe with an " +
    "unresolved line) or a list of ids. Overrides made with save_recipe survive a recompute while the line " +
    "reads the same. A recipe the journal no longer has is reported, not removed.",
  inputSchema: {
    type: "object",
    properties: {
      recompute: {
        description: '"partial", or an array of recipe ids.',
        oneOf: [{ type: "string", enum: ["partial"] }, { type: "array", items: { type: "string" }, maxItems: 50 }],
      },
    },
    additionalProperties: false,
  },
  annotations: { title: "Sync recipes from the journal", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  handler: async (args, ctx) => {
    const r = args.recompute;
    let partial = false;
    const ids = new Set<string>();
    if (r === "partial") {
      partial = true;
    } else if (Array.isArray(r)) {
      for (const x of r) {
        if (typeof x !== "string") throw new InputError("recompute's ids must be strings.");
        ids.add(x);
      }
    } else if (r !== undefined && r !== null) {
      throw new InputError('recompute must be "partial" or an array of recipe ids.');
    }
    const pageId = ctx.journalPageId();
    return withSession(ctx, async (s) =>
      withReach(ctx, async (reach, nutrition) => {
        const ledger = await s.load();
        const text = await new JournalClient(reach(), ctx.notionSlug(), pageId).fetch();
        const plan = planSync(ledger, text, { partial, ids });
        const now = nowIso(ctx);
        // Servings changed in the journal and not yet confirmed: a new row, no lookup.
        const reserved = plan.reserve.map((jr) => {
          const have = ledger.recipes.get(jr.id)!;
          return reviseRecipe(have, ledger.ingredientsOf(jr.id), { servings: jr.servings!, confirm: false }, now);
        });
        if (reserved.length) await s.appendRecipes(reserved, []);
        const computed = [];
        const failed = [];
        // A recipe that fails is reported and skipped, never a wall in front of the rest:
        // the batch takes the next pending ones up to the limit.
        for (const jr of plan.pending) {
          if (computed.length >= MAX_COMPUTE_PER_CALL) break;
          const existing = ledger.recipes.get(jr.id);
          try {
            const c = await computeRecipe(nutrition, journalSource(jr, pageId), {
              existing,
              overrides: overridesOf(ledger.ingredientsOf(jr.id)),
              now,
            });
            await s.appendRecipes([c.recipe], c.ingredients);
            computed.push({ ...recipeOut(c.recipe, c.ingredients), was: existing ? "changed" : "new" });
          } catch (e) {
            if (e instanceof FatSecretWriteError) throw e;
            failed.push({ id: jr.id, name: jr.name, error: e instanceof Error ? e.message : String(e) });
          }
        }
        const attempted = computed.length + failed.length;
        return {
          synced_at: now,
          journal_url: journalUrl(pageId),
          in_journal: plan.parsed.recipes.length,
          unchanged: plan.unchanged.length,
          computed,
          ...(failed.length ? { failed } : {}),
          ...(reserved.length ? { servings_updated: reserved.map((x) => ({ id: x.id, name: x.name, servings: x.servings })) } : {}),
          remaining: Math.max(0, plan.pending.length - attempted),
          ...(plan.unknownIds.length ? { unknown_ids: plan.unknownIds } : {}),
          ...(plan.parsed.skipped.length ? { skipped: plan.parsed.skipped.map((n) => `${n}: no ingredient list found`) } : {}),
          ...(plan.missing.length ? { not_in_journal: plan.missing.map((x) => ({ id: x.id, name: x.name })) } : {}),
        };
      }),
    );
  },
};

function readOverride(raw: unknown, i: number): { line: string; override: IngredientOverride | null; excluded?: boolean; clear: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new InputError(`overrides[${i}] must be an object.`);
  const a = raw as Args;
  const line = optString(a, "line");
  if (!line) throw new InputError(`overrides[${i}].line is required: the ingredient line as get_recipe shows it.`);
  const clear = optBool(a, "clear") ?? false;
  const grams = optNumber(a, "grams");
  if (grams !== undefined && !(grams > 0)) throw new InputError(`overrides[${i}].grams must be greater than 0.`);
  const matched = optString(a, "matched_id");
  if (matched !== undefined) {
    if (namesFatSecret(matched)) throw new InputError("A FatSecret food cannot be matched: its values can be kept for 24 hours at most.");
    if (!/^usda:[A-Za-z0-9_.-]{1,40}$/.test(matched)) throw new InputError(`overrides[${i}].matched_id must be a USDA id, like "usda:169756".`);
  }
  let macros: Macros | undefined;
  if (a.macros !== undefined && a.macros !== null) {
    if (typeof a.macros !== "object" || Array.isArray(a.macros)) throw new InputError(`overrides[${i}].macros must be an object.`);
    const m = macrosArg(a.macros as Args, `overrides[${i}].macros.`, true);
    macros = { protein_g: m.protein_g!, carbs_g: m.carbs_g!, fat_g: m.fat_g!, alcohol_g: m.alcohol_g ?? 0 };
  }
  const o: IngredientOverride = {
    ...(grams !== undefined ? { grams } : {}),
    ...(matched !== undefined ? { matched_id: matched } : {}),
    ...(macros ? { macros } : {}),
  };
  return { line, override: Object.keys(o).length ? o : null, excluded: optBool(a, "excluded"), clear };
}

const saveRecipe: ToolDefinition = {
  name: "save_recipe",
  description:
    "Change a recipe, or add one by hand. With `id`: `servings` (also confirms them, which ends " +
    "needs_review), `name`, `archived`, and `overrides` — per ingredient LINE (as get_recipe shows it): " +
    "`grams` (the amount, in place of what the line says), `matched_id` (a USDA id to use instead of the " +
    "best match), `macros` (the line's protein, carbs, fat and alcohol outright, e.g. for wine in a sauce), " +
    "`excluded` (leave the line out), or `clear: true` to drop the line's override. Overrides recompute the " +
    "recipe (one nutrition-facts call) and are kept across later syncs while the line reads the same. " +
    "Without `id`: a recipe that is not in the journal, from `name`, `ingredients` (lines like \"200 g rice\") " +
    "and optional `servings`. FatSecret matches are refused.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      ingredients: { type: "array", items: { type: "string" }, maxItems: 100, description: "A new recipe's lines." },
      servings: { type: "number", exclusiveMinimum: 0, maximum: 100 },
      archived: { type: "boolean" },
      overrides: {
        type: "array",
        maxItems: 100,
        items: {
          type: "object",
          properties: {
            line: { type: "string" },
            grams: { type: "number", exclusiveMinimum: 0 },
            matched_id: { type: "string" },
            macros: { type: "object", properties: MACRO_PROPS },
            excluded: { type: "boolean" },
            clear: { type: "boolean" },
          },
          required: ["line"],
        },
      },
    },
    additionalProperties: false,
  },
  annotations: { title: "Save a recipe", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  handler: async (args, ctx) => {
    const id = optString(args, "id");
    const name = optString(args, "name");
    const servings = optNumber(args, "servings");
    if (servings !== undefined && !(servings > 0 && servings <= 100)) throw new InputError("servings must be between 0 and 100.");
    const archived = optBool(args, "archived");
    const rawOverrides = args.overrides;
    if (rawOverrides !== undefined && rawOverrides !== null && !Array.isArray(rawOverrides)) throw new InputError("overrides must be an array.");
    const overrides = (Array.isArray(rawOverrides) ? rawOverrides : []).map(readOverride);
    const rawLines = args.ingredients;
    if (rawLines !== undefined && rawLines !== null && (!Array.isArray(rawLines) || rawLines.some((l) => typeof l !== "string"))) {
      throw new InputError("ingredients must be an array of lines.");
    }
    const lines = Array.isArray(rawLines) ? (rawLines as string[]).map((l) => l.trim()).filter(Boolean) : undefined;
    if (lines !== undefined && lines.length === 0) throw new InputError("ingredients must have at least one line.");

    return withSession(ctx, async (s) => {
      const ledger = await s.load();
      const now = nowIso(ctx);

      if (!id) {
        if (!name || !lines?.length) throw new InputError("A new recipe needs a name and its ingredients (lines like \"200 g rice\").");
        const rid = manualRecipeId(name);
        if (ledger.recipes.has(rid)) throw new InputError(`A recipe named ${JSON.stringify(name)} exists (${rid}); pass its id to change it.`);
        const src: RecipeSource = { id: rid, name, origin: "manual", notion_ref: "", lines, servings_hint: servings ?? null };
        const c = await withReach(ctx, (_r, nutrition) =>
          computeRecipe(nutrition, src, { overrides: new Map(), now, existing: undefined }),
        );
        const recipe = servings !== undefined ? reviseRecipe(c.recipe, c.ingredients, { servings }, now) : c.recipe;
        await s.appendRecipes([recipe], c.ingredients);
        return { created: true, ...recipeView(ctx, ledger, rid) };
      }

      const current = recipeOrThrow(ledger, id);
      const rows = ledger.ingredientsOf(id);
      if (lines && current.origin === "journal") {
        throw new InputError("A journal recipe's ingredients come from the journal: edit them there and sync, or override a line.");
      }
      const recompute = overrides.length > 0 || lines !== undefined;
      if (!recompute) {
        if (servings === undefined && archived === undefined && name === undefined) {
          throw new InputError("Nothing to change: pass servings, name, archived, overrides or (for a manual recipe) ingredients.");
        }
        const next = reviseRecipe(current, rows, { servings, archived, name }, now);
        await s.appendRecipes([next], []);
        return { created: false, ...recipeView(ctx, ledger, id) };
      }

      const map = overridesOf(rows);
      const known = new Set(rows.map((r) => normalise(r.line)));
      for (const [i, o] of overrides.entries()) {
        const key = normalise(o.line);
        if (!known.has(key) && !lines) throw new InputError(`overrides[${i}].line matches no ingredient line of this recipe; get_recipe lists them.`);
        if (o.clear) {
          map.delete(key);
          continue;
        }
        const prev = map.get(key);
        // A new fix REPLACES the kind it competes with: macros outright beat any
        // lookup, so new grams or a new match drop old macros, and new macros drop
        // old grams and match. A fix also brings an excluded line back unless it
        // says otherwise.
        let override = prev?.override ?? null;
        if (o.override) {
          const base = { ...(override ?? {}) };
          if (o.override.macros) {
            delete base.grams;
            delete base.matched_id;
          } else delete base.macros;
          override = { ...base, ...o.override };
        }
        map.set(key, { override, excluded: o.excluded ?? (o.override ? false : prev?.excluded ?? false) });
      }
      const src: RecipeSource = {
        id,
        name: name ?? current.name,
        origin: current.origin,
        notion_ref: current.notion_ref,
        lines: lines ?? rows.map((r) => r.line),
        servings_hint: null,
      };
      const c = await withReach(ctx, (_r, nutrition) => computeRecipe(nutrition, src, { existing: current, overrides: map, now }));
      // A recompute from the stored lines keeps the hash the journal last had, so the next sync does not redo it.
      const recipe = reviseRecipe(
        { ...c.recipe, content_hash: lines ? c.recipe.content_hash : current.content_hash, synced_at: current.synced_at },
        c.ingredients,
        { ...(servings !== undefined ? { servings } : {}), ...(archived !== undefined ? { archived } : {}) },
        now,
      );
      await s.appendRecipes([recipe], c.ingredients);
      return { created: false, ...recipeView(ctx, ledger, id) };
    });
  },
};

export const TOOLS: ToolDefinition[] = [
  getDay,
  getLog,
  searchLibraryTool,
  logEntries,
  updateEntry,
  saveFood,
  setGoal,
  searchFoodDatabase,
  estimateFood,
  getRecipe,
  syncRecipes,
  saveRecipe,
  getBody,
  logMeasurements,
  logPhotos,
  updateBodyEntry,
  importScaleReadings,
  syncScaleTool,
];
export const TOOL_NAMES = TOOLS.map((t) => t.name);

export function defaultNewId(): string {
  return `e_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}
