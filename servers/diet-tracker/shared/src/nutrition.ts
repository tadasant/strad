/**
 * The food database: strad's `nutrition-facts` slug, reached through core's
 * flow-through endpoint exactly as the sheet is (`reach.ts`). Four of its
 * tools, all reads: `search_foods`, `get_food`, `estimate_components` and
 * `estimate_restaurant_item`.
 *
 * Everything here turns that server's evidence into the four macros this
 * diary keeps (protein, carbs, fat, alcohol; kcal derived), and it holds ONE
 * RULE above all the others:
 *
 *   NOTHING FROM FATSECRET CAN BE LOGGED OR SAVED. FatSecret's terms let its
 *   nutrient values be kept for 24 hours at most, and the diary keeps
 *   everything forever. So FatSecret results come back in a separate
 *   `fatsecret` block marked `loggable: false`, carrying the attribution its
 *   Basic tier requires; a FatSecret id is refused by `estimate_food`; and an
 *   estimate's numbers (`expected` and its range) are worked out from USDA
 *   and MenuStat candidates only — never from nutrition-facts' own `range`,
 *   which may be built from FatSecret's. `tools.ts` checks every row a store
 *   is asked to append (`assertNoFatSecret`) as the last line of defence.
 *
 * nutrition-facts reports no alcohol, so every macro set from it has
 * `alcohol_g: 0`. Drinks come from the presets and the custom-drink form.
 *
 * Nothing here is cached. Each call is one reach call (two for nothing), so
 * there is no FatSecret value held in this process past the call that
 * fetched it.
 */

import type { MacrosOut } from "./diary.js";
import { kcalOf, round1 } from "./model.js";
import { ReachError, resultText, type ReachClient } from "./reach.js";

/**
 * nutrition-facts ANSWERED, with an error of its own ("No food usda:1", an
 * argument it refused). Not a reach failure: the grant worked. Its message is
 * shown as the database's.
 */
export class DatabaseError extends Error {}

/** The two sources a diary row may come from. */
export const LOGGABLE_SOURCES = ["usda", "menustat"] as const;
export type LoggableSource = (typeof LOGGABLE_SOURCES)[number];

/** FatSecret's required attribution (Basic tier), shown wherever its rows are. */
export const FATSECRET_ATTRIBUTION = {
  text: "Powered by fatsecret Platform API",
  url: "https://platform.fatsecret.com",
} as const;

/** True for anything naming FatSecret: an id (`fatsecret:123`), a source, a URL. */
export function namesFatSecret(value: unknown): boolean {
  return typeof value === "string" && /fat\s*secret/i.test(value);
}

/** The tools of the nutrition-facts slug this server calls, by bare name. */
export const NUTRITION_TOOLS = ["search_foods", "get_food", "estimate_components", "estimate_restaurant_item"] as const;

type Json = Record<string, unknown>;

function obj(v: unknown): Json {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function n(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function s(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** The four macros (alcohol 0) and derived kcal from a nutrition-facts nutrient set, or null when it lacks one. */
export function macrosFromNutrients(raw: unknown): MacrosOut | null {
  const o = obj(raw);
  const p = n(o.protein_g);
  const c = n(o.carbs_g);
  const f = n(o.fat_g);
  if (p === null || c === null || f === null) return null;
  const m = { protein_g: round1(p), carbs_g: round1(c), fat_g: round1(f), alcohol_g: 0 };
  return { ...m, kcal: kcalOf(m) };
}

export function scaleOut(m: MacrosOut, factor: number): MacrosOut {
  const r = {
    protein_g: round1(m.protein_g * factor),
    carbs_g: round1(m.carbs_g * factor),
    fat_g: round1(m.fat_g * factor),
    alcohol_g: round1(m.alcohol_g * factor),
  };
  return { ...r, kcal: kcalOf(r) };
}

function sourceOf(id: string): string {
  const i = id.indexOf(":");
  return i > 0 ? id.slice(0, i) : "";
}

// ---------------------------------------------------------------------------
// The reach calls

export class NutritionClient {
  constructor(
    private readonly reach: ReachClient,
    readonly slug: string,
  ) {}

  private async call(tool: (typeof NUTRITION_TOOLS)[number], args: Json): Promise<Json> {
    const name = `${this.slug}__${tool}`;
    const result = await this.reach.callTool(name, args);
    const text = resultText(result);
    if (result.isError) {
      // Core's refusals ("not granted", a pin) arrive as an MCP error or a
      // transport failure, both thrown by the reach client; an isError
      // RESULT is the target's own answer.
      if (/not granted|reach_not_granted|pinned/i.test(text)) throw new ReachError(name, text);
      throw new DatabaseError(`The food database said: ${text || "an error with no text"}`);
    }
    try {
      return obj(JSON.parse(text));
    } catch {
      throw new ReachError(name, `expected JSON, got: ${text.slice(0, 200)}`);
    }
  }

  searchFoods(args: Json) {
    return this.call("search_foods", args);
  }
  getFood(id: string) {
    return this.call("get_food", { id });
  }
  estimateComponents(args: Json) {
    return this.call("estimate_components", args);
  }
  estimateRestaurantItem(args: Json) {
    return this.call("estimate_restaurant_item", args);
  }
}

// ---------------------------------------------------------------------------
// search_food_database

/** One search hit, in the diary's macros on the source's own basis (`per`). */
export interface DatabaseHit {
  id: string;
  source: string;
  name: string;
  brand: string | null;
  restaurant: string | null;
  dataset: string | null;
  data_year: number | null;
  match: string;
  match_score: number;
  /** What `macros` are for: "100 g", "1 item", "1 cup". Null when the source gave no numbers. */
  per: string | null;
  macros: MacrosOut | null;
  portions: string[];
}

export function hitFrom(raw: unknown, source: string): DatabaseHit | null {
  const o = obj(raw);
  const id = s(o.id);
  const name = s(o.name);
  if (!id || !name) return null;
  return {
    id,
    source: sourceOf(id) || source,
    name,
    brand: s(o.brand) || null,
    restaurant: s(o.restaurant) || null,
    dataset: s(o.dataset) || null,
    data_year: n(o.data_year),
    match: s(o.match),
    match_score: n(o.match_score) ?? 0,
    per: s(o.per) || null,
    macros: macrosFromNutrients(o),
    portions: arr(o.portions).map(s).filter(Boolean),
  };
}

export interface SourceStatus {
  status: string;
  detail?: string;
}

function statusOf(raw: unknown): SourceStatus {
  const o = obj(raw);
  const status = s(o.status) || "not_queried";
  const detail = s(o.detail);
  return detail ? { status, detail } : { status };
}

/** The FatSecret block: evidence to read, never to log. Null when FatSecret was not asked. */
export interface FatSecretEvidence {
  loggable: false;
  status: string;
  detail?: string;
  results: unknown[];
  attribution: typeof FATSECRET_ATTRIBUTION;
  note: string;
}

const FATSECRET_NOTE =
  "Read-only evidence. FatSecret's terms let its values be kept for 24 hours at most, so they cannot be " +
  "logged or saved; type what you read into Quick add if you want it in the diary.";

function evidence(status: SourceStatus, results: unknown[]): FatSecretEvidence {
  return { loggable: false, ...status, results, attribution: { ...FATSECRET_ATTRIBUTION }, note: FATSECRET_NOTE };
}

export interface DatabaseSearch {
  query: string;
  /** USDA and MenuStat hits, best match first. Each can be picked with `estimate_food`. */
  results: DatabaseHit[];
  sources: Record<string, SourceStatus>;
  fatsecret: FatSecretEvidence | null;
  matched_restaurant: string | null;
}

export async function searchDatabase(
  client: NutritionClient,
  input: { query: string; brand?: string; restaurant?: string; includeFatSecret: boolean; limit: number },
): Promise<DatabaseSearch> {
  const sources = input.includeFatSecret ? ["usda", "menustat", "fatsecret"] : ["usda", "menustat"];
  const raw = await client.searchFoods({
    query: input.query,
    sources,
    limit: input.limit,
    ...(input.brand ? { brand: input.brand } : {}),
    ...(input.restaurant ? { restaurant: input.restaurant } : {}),
  });
  const results = obj(raw.results);
  const hits: DatabaseHit[] = [];
  for (const src of LOGGABLE_SOURCES) {
    for (const r of arr(obj(results[src]).results)) {
      const h = hitFrom(r, src);
      // A hit that names FatSecret in any way is not a USDA or MenuStat hit.
      if (h && !namesFatSecret(h.id) && (LOGGABLE_SOURCES as readonly string[]).includes(h.source)) hits.push(h);
    }
  }
  // Best match first; within a tie, the order each source ranked them in.
  hits.sort((a, b) => b.match_score - a.match_score);
  const fs = obj(results.fatsecret);
  return {
    query: input.query,
    results: hits,
    sources: {
      usda: statusOf(results.usda),
      menustat: statusOf(results.menustat),
      fatsecret: input.includeFatSecret ? statusOf(fs) : { status: "not_queried" },
    },
    fatsecret: input.includeFatSecret
      ? evidence(
          statusOf(fs),
          arr(fs.results)
            .map((r) => hitFrom(r, "fatsecret"))
            .filter((h): h is DatabaseHit => h !== null),
        )
      : null,
    matched_restaurant: s(obj(results.menustat).matched_restaurant) || null,
  };
}

// ---------------------------------------------------------------------------
// estimate_food, by id: one food's portions

export interface Portion {
  label: string;
  grams: number | null;
  macros: MacrosOut;
}

export interface DatabaseFood {
  id: string;
  source: string;
  name: string;
  brand: string | null;
  restaurant: string | null;
  dataset: string | null;
  data_year: number | null;
  url: string | null;
  per_100g: MacrosOut | null;
  /** Every portion the source published that the macros can be worked out for, "100 g" first when there is weight. */
  portions: Portion[];
  /** The label of the portion to start the amount editor on. */
  default_portion: string | null;
}

export function foodFrom(raw: Json): DatabaseFood {
  const per100 = macrosFromNutrients(raw.per_100g);
  const portions: Portion[] = [];
  const seen = new Set<string>();
  for (const p of arr(raw.portions)) {
    const o = obj(p);
    const label = s(o.label);
    if (!label || seen.has(label)) continue;
    const grams = n(o.grams);
    const own = macrosFromNutrients(o.nutrients);
    const macros = own ?? (per100 && grams && grams > 0 ? scaleOut(per100, grams / 100) : null);
    if (!macros) continue;
    seen.add(label);
    portions.push({ label, grams: grams && grams > 0 ? round1(grams) : null, macros });
  }
  if (per100 && !seen.has("100 g")) portions.unshift({ label: "100 g", grams: 100, macros: per100 });
  const def = s(raw.default_serving);
  const firstReal = portions.find((p) => p.label !== "100 g");
  return {
    id: s(raw.id),
    source: s(raw.source) || sourceOf(s(raw.id)),
    name: s(raw.name),
    brand: s(raw.brand) || null,
    restaurant: s(raw.restaurant) || null,
    dataset: s(raw.dataset) || null,
    data_year: n(raw.data_year),
    url: s(raw.url) || null,
    per_100g: per100,
    portions,
    default_portion: portions.some((p) => p.label === def) ? def : (firstReal ?? portions[0])?.label ?? null,
  };
}

/** `quantity` of a portion (by label) or of grams, for a food. Null when it cannot be worked out. */
export function scalePortion(food: DatabaseFood, quantity: number, unit: string): { grams: number | null; macros: MacrosOut } | null {
  if (!(quantity > 0)) return null;
  if (unit === "g") {
    if (!food.per_100g) return null;
    return { grams: round1(quantity), macros: scaleOut(food.per_100g, quantity / 100) };
  }
  const p = food.portions.find((x) => x.label === unit);
  if (!p) return null;
  return { grams: p.grams === null ? null : round1(p.grams * quantity), macros: scaleOut(p.macros, quantity) };
}

// ---------------------------------------------------------------------------
// estimate_food, by name or restaurant item: an estimate from USDA and MenuStat only

/** A candidate an estimate was (or could have been) made from. */
export interface EstimateCandidate {
  id: string;
  source: string;
  name: string;
  restaurant: string | null;
  brand: string | null;
  data_year: number | null;
  match: string;
  grams_assumed: number | null;
  grams_basis: string | null;
  macros: MacrosOut;
  in_range: boolean;
}

export interface Range {
  low: number;
  high: number;
}

export interface FoodEstimate {
  /** The macros an Add logs: the best USDA or MenuStat candidate's. */
  expected: MacrosOut;
  expected_from: EstimateCandidate;
  /**
   * Low and high per macro across the USDA and MenuStat candidates in range.
   * nutrition-facts gives one candidate per source, so this is often one
   * number; fat's high carries the restaurant buffer.
   */
  range: Record<"protein_g" | "carbs_g" | "fat_g", Range> & { kcal: Range };
  candidates: EstimateCandidate[];
  flags: string[];
  notes: string[];
}

function candidateFrom(raw: unknown): EstimateCandidate | null {
  const o = obj(raw);
  const id = s(o.id);
  const macros = macrosFromNutrients(o.nutrients);
  if (!id || !macros) return null;
  return {
    id,
    source: s(o.source) || sourceOf(id),
    name: s(o.name),
    restaurant: s(o.restaurant) || null,
    brand: s(o.brand) || null,
    data_year: n(o.data_year),
    match: s(o.match),
    grams_assumed: n(o.grams_assumed),
    grams_basis: s(o.grams_basis) || null,
    macros,
    in_range: o.in_range === true,
  };
}

const isLoggable = (c: { id: string; source: string }) =>
  !namesFatSecret(c.id) && !namesFatSecret(c.source) && (LOGGABLE_SOURCES as readonly string[]).includes(c.source);

/**
 * An estimate from ONE nutrition-facts component result, using only its USDA
 * and MenuStat candidates. `preferRestaurant` puts a MenuStat candidate ahead
 * of a USDA one (the chain's own menu over a generic dish).
 */
export function estimateFrom(
  component: Json,
  opts: { preferRestaurant: boolean },
): { estimate: FoodEstimate | null; fatsecret: EstimateCandidate[] } {
  const all = arr(component.candidates)
    .map(candidateFrom)
    .filter((c): c is EstimateCandidate => c !== null);
  const fatsecret = all.filter((c) => !isLoggable(c) && (c.source === "fatsecret" || namesFatSecret(c.id)));
  const ours = all.filter(isLoggable);
  const notes = arr(component.notes).map(s).filter(Boolean);
  const flags = arr(component.flags).map(s).filter(Boolean);
  if (ours.length === 0) return { estimate: null, fatsecret };

  // In range first. For a restaurant, the chain's own menu next — unless no
  // USDA or MenuStat candidate is in range, which happens when only FatSecret
  // matched the chain: then a weak menu item is worse than the generic dish.
  const anyInRange = ours.some((c) => c.in_range);
  const rank = (c: EstimateCandidate) =>
    (c.in_range ? 2 : 0) +
    (opts.preferRestaurant && (anyInRange ? c.source === "menustat" : c.source === "usda") ? 1 : 0);
  const best = [...ours].sort((a, b) => rank(b) - rank(a))[0];
  const inRange = ours.filter((c) => c.in_range);
  const pool = inRange.length ? inRange : [best];
  const span = (k: "protein_g" | "carbs_g" | "fat_g" | "kcal"): Range => {
    const vals = pool.map((c) => c.macros[k]);
    return { low: Math.min(...vals), high: Math.max(...vals) };
  };
  const range = { protein_g: span("protein_g"), carbs_g: span("carbs_g"), fat_g: span("fat_g"), kcal: span("kcal") };
  const buffer = obj(component.buffer);
  const pct = n(buffer.pct);
  if (pct && pct > 0) {
    // The kitchen's oil and butter: nutrition-facts widens fat's high by this much.
    range.fat_g.high = round1(range.fat_g.high * (1 + pct / 100));
    range.kcal.high = Math.round(range.kcal.high + 9 * (range.fat_g.high - Math.max(...pool.map((c) => c.macros.fat_g))));
  }
  const outFlags = [...flags.filter((f) => f !== "sources_disagree")];
  if (!best.in_range) outFlags.push("low_confidence_match");
  if (opts.preferRestaurant && best.source === "usda") outFlags.push("independent_restaurant_estimate");
  return {
    estimate: {
      expected: best.macros,
      expected_from: best,
      range,
      candidates: ours,
      flags: [...new Set(outFlags)],
      notes,
    },
    fatsecret,
  };
}

export function sourcesOf(raw: Json): Record<string, SourceStatus> {
  const out: Record<string, SourceStatus> = {};
  for (const [k, v] of Object.entries(obj(raw.sources))) out[k] = statusOf(v);
  return out;
}

export function fatSecretEvidence(cands: EstimateCandidate[], sources: Record<string, SourceStatus>): FatSecretEvidence | null {
  if (cands.length === 0 && !sources.fatsecret) return null;
  return evidence(sources.fatsecret ?? { status: cands.length ? "answered" : "no_match" }, cands);
}
