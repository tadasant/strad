/**
 * Recipes: the Cooking Journal's ingredient lines turned into per-serving
 * macros, through nutrition-facts.
 *
 *   sync    ONE `notion-fetch` of the journal (`journal.ts` parses it). A
 *           recipe whose ingredient lines hash the same as when it was last
 *           computed costs nothing more, so a sync with no journal change is
 *           that one call. A new or changed recipe is computed, at most
 *           `MAX_COMPUTE_PER_CALL` per call; `remaining` says how many wait.
 *   compute ONE `estimate_components` call per recipe (25 lines per call; a
 *           longer recipe takes more), `kind: "ingredient"`, taking each
 *           line's best USDA candidate — never MenuStat (a chain's menu is
 *           not an ingredient), never FatSecret (its values cannot be kept).
 *
 * An ingredient with no estimate is FLAGGED `unresolved`, counts as zero, and
 * makes the recipe `partial` ("2 of 11 unresolved") — never a silent zero.
 * "Salt to taste" is flagged `to_taste` and counts as zero on purpose.
 *
 * A person's fix for a line — grams, a different USDA match, the macros
 * outright, or excluding it — is an OVERRIDE keyed by the line's text. It is
 * carried into every recompute of that recipe for as long as the line reads
 * the same; edit the line in the journal and the override no longer applies.
 *
 * Servings come from the journal ("serves 4"), else 4, and the recipe stays
 * `needs_review` until a person confirms them once with `save_recipe`.
 */

import { contentHash, normalise, parseJournal, parseLine, recipeId, type JournalRecipe } from "./journal.js";
import {
  addMacros,
  kcalOf,
  round1,
  zeroMacros,
  type IngredientOverride,
  type Ledger,
  type Macros,
  type Recipe,
  type RecipeIngredient,
} from "./model.js";
import { DatabaseError, macrosFromNutrients, namesFatSecret, type NutritionClient } from "./nutrition.js";
import { ReachError, resultText, type ReachClient } from "./reach.js";

export const MAX_COMPUTE_PER_CALL = 5;
export const DEFAULT_SERVINGS = 4;
/** nutrition-facts' own limit on components per `estimate_components` call. */
export const COMPONENTS_PER_CALL = 25;

// ---------------------------------------------------------------------------
// The journal, through flow-through

export class JournalClient {
  constructor(
    private readonly reach: ReachClient,
    readonly slug: string,
    readonly pageId: string,
  ) {}

  /** The page's text: one `notion-fetch` with the page id the grant pins. */
  async fetch(): Promise<string> {
    const name = `${this.slug}__notion-fetch`;
    const result = await this.reach.callTool(name, { id: this.pageId });
    const text = resultText(result);
    if (result.isError) {
      if (/not granted|reach_not_granted|pinned/i.test(text)) throw new ReachError(name, text);
      throw new DatabaseError(`The Cooking Journal could not be read: ${text || "Notion returned an error with no text"}`);
    }
    return text;
  }
}

/** The journal page's own URL, for "open in Notion". */
export function journalUrl(pageId: string): string {
  return `https://www.notion.so/${pageId.replace(/-/g, "")}`;
}

// ---------------------------------------------------------------------------
// Computing one recipe

export interface RecipeSource {
  id: string;
  name: string;
  origin: "journal" | "manual";
  notion_ref: string;
  lines: string[];
  /** Servings the journal states, if it does. */
  servings_hint: number | null;
}

/** Overrides and exclusions from a recipe's last compute, by normalised line. */
export function overridesOf(rows: readonly RecipeIngredient[]): Map<string, { override: IngredientOverride | null; excluded: boolean }> {
  const out = new Map<string, { override: IngredientOverride | null; excluded: boolean }>();
  for (const r of rows) if (r.override || r.excluded) out.set(normalise(r.line), { override: r.override, excluded: r.excluded });
  return out;
}

interface Candidate {
  id: string;
  source: string;
  name: string;
  match: string;
  match_score: number;
  grams: number | null;
  macros: Macros;
  in_range: boolean;
}

function usdaCandidates(component: unknown): Candidate[] {
  const c = (component && typeof component === "object" ? (component as Record<string, unknown>) : {}).candidates;
  if (!Array.isArray(c)) return [];
  const out: Candidate[] = [];
  for (const raw of c) {
    const o = (raw ?? {}) as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id : "";
    const source = typeof o.source === "string" ? o.source : id.split(":")[0];
    // USDA only: MenuStat is a chain's menu, and FatSecret's values cannot be kept.
    if (source !== "usda" || !id.startsWith("usda:") || namesFatSecret(id)) continue;
    const m = macrosFromNutrients(o.nutrients);
    if (!m) continue;
    out.push({
      id,
      source,
      name: typeof o.name === "string" ? o.name : "",
      match: typeof o.match === "string" ? o.match : "",
      match_score: typeof o.match_score === "number" ? o.match_score : 0,
      grams: typeof o.grams_assumed === "number" ? o.grams_assumed : null,
      macros: { protein_g: m.protein_g, carbs_g: m.carbs_g, fat_g: m.fat_g, alcohol_g: 0 },
      in_range: o.in_range === true,
    });
  }
  return out;
}

function best(cands: Candidate[], pinned: string | undefined): Candidate | null {
  if (pinned) return cands.find((c) => c.id === pinned) ?? null;
  return [...cands].sort((a, b) => Number(b.in_range) - Number(a.in_range) || b.match_score - a.match_score)[0] ?? null;
}

export interface Computed {
  recipe: Recipe;
  ingredients: RecipeIngredient[];
  /** How many `estimate_components` calls it took. */
  calls: number;
}

/**
 * Compute a recipe from its lines. `nutrition` is null only when no line
 * needs a lookup (every line overridden with macros, excluded or to taste).
 */
export async function computeRecipe(
  nutrition: () => NutritionClient,
  src: RecipeSource,
  opts: { existing?: Recipe; overrides: ReturnType<typeof overridesOf>; now: string },
): Promise<Computed> {
  const rows: RecipeIngredient[] = [];
  const lookups: Array<{ row: RecipeIngredient; component: Record<string, unknown>; pinned?: string }> = [];

  src.lines.forEach((line, idx) => {
    const parsed = parseLine(line);
    const o = opts.overrides.get(normalise(line));
    const override = o?.override ?? null;
    const excluded = o?.excluded ?? false;
    const row: RecipeIngredient = {
      recipe_id: src.id,
      idx,
      line,
      name: parsed.name,
      quantity: parsed.quantity,
      unit: parsed.unit,
      grams: null,
      matched_id: "",
      matched_name: "",
      source: "",
      good_eggs_url: "",
      ...zeroMacros(),
      flags: [...parsed.flags],
      override,
      excluded,
      computed_at: opts.now,
    };
    rows.push(row);
    if (excluded) {
      row.flags = ["excluded"];
      return;
    }
    if (override?.macros) {
      Object.assign(row, override.macros, { source: "manual", flags: ["overridden"], grams: override.grams ?? null });
      return;
    }
    if (parsed.flags.includes("to_taste") && !override?.grams) return;
    if (parsed.quantity === null && !override?.grams) {
      row.flags = [...new Set([...row.flags, "unresolved"])];
      return;
    }
    if (override) row.flags.push("overridden");
    const component: Record<string, unknown> = override?.grams
      ? { name: parsed.name || line, quantity: override.grams, unit: "g", kind: "ingredient" }
      : { name: parsed.name || line, quantity: parsed.quantity, unit: parsed.unit, kind: "ingredient" };
    if (override?.matched_id) component.food_id = override.matched_id;
    lookups.push({ row, component, pinned: override?.matched_id });
  });

  let calls = 0;
  if (lookups.length > 0) {
    const client = nutrition();
    for (let i = 0; i < lookups.length; i += COMPONENTS_PER_CALL) {
      const chunk = lookups.slice(i, i + COMPONENTS_PER_CALL);
      const raw = await client.estimateComponents({ components: chunk.map((l) => l.component), alternatives: 0 });
      calls += 1;
      const comps = Array.isArray(raw.components) ? raw.components : [];
      chunk.forEach((l, j) => {
        const pick = best(usdaCandidates(comps[j]), l.pinned);
        if (!pick) {
          l.row.flags = [...new Set([...l.row.flags, "unresolved"])];
          return;
        }
        Object.assign(l.row, pick.macros, {
          grams: pick.grams === null ? null : round1(pick.grams),
          matched_id: pick.id,
          matched_name: pick.name,
          source: pick.id,
        });
        if (!pick.in_range && !l.pinned) l.row.flags.push("low_confidence_match");
      });
    }
  }

  const totals = rows.reduce<Macros>((acc, r) => addMacros(acc, r), zeroMacros());
  const existing = opts.existing;
  const confirmed = existing?.servings_confirmed ?? false;
  const servings = (confirmed ? existing?.servings : null) ?? src.servings_hint ?? existing?.servings ?? DEFAULT_SERVINGS;
  const recipe = buildRecipe(src, { totals, servings, confirmed, rows, now: opts.now, existing });
  return { recipe, ingredients: rows, calls };
}

function statusOf(rows: readonly RecipeIngredient[], confirmed: boolean): string {
  if (rows.some((r) => r.flags.includes("unresolved"))) return "partial";
  return confirmed ? "ok" : "needs_review";
}

function perServing(totals: Macros, servings: number): Macros {
  return {
    protein_g: round1(totals.protein_g / servings),
    carbs_g: round1(totals.carbs_g / servings),
    fat_g: round1(totals.fat_g / servings),
    alcohol_g: round1(totals.alcohol_g / servings),
  };
}

function buildRecipe(
  src: Pick<RecipeSource, "id" | "name" | "origin" | "notion_ref" | "lines">,
  o: { totals: Macros; servings: number; confirmed: boolean; rows: readonly RecipeIngredient[]; now: string; existing?: Recipe },
): Recipe {
  const t = { protein_g: round1(o.totals.protein_g), carbs_g: round1(o.totals.carbs_g), fat_g: round1(o.totals.fat_g), alcohol_g: round1(o.totals.alcohol_g) };
  const per = perServing(t, o.servings);
  return {
    id: src.id,
    name: src.name,
    origin: src.origin,
    notion_ref: src.notion_ref,
    content_hash: contentHash(src.lines),
    servings: o.servings,
    servings_confirmed: o.confirmed,
    ...per,
    kcal: kcalOf(per),
    totals: { ...t, kcal: kcalOf(t) },
    status: statusOf(o.rows, o.confirmed),
    computed_at: o.now,
    synced_at: src.origin === "journal" ? o.now : o.existing?.synced_at ?? "",
    archived: o.existing?.archived ?? false,
    updated_at: o.now,
  };
}

/**
 * A new recipe row for a change that needs no lookup: servings, a name,
 * archived. Servings a person gives confirm them; servings the journal
 * changed (`confirm: false`) do not.
 */
export function reviseRecipe(
  r: Recipe,
  rows: readonly RecipeIngredient[],
  patch: { servings?: number; archived?: boolean; name?: string; confirm?: boolean },
  now: string,
): Recipe {
  const servings = patch.servings ?? r.servings ?? DEFAULT_SERVINGS;
  const confirmed = patch.servings !== undefined ? (patch.confirm ?? true) || r.servings_confirmed : r.servings_confirmed;
  const per = perServing(r.totals, servings);
  return {
    ...r,
    ...(patch.name ? { name: patch.name } : {}),
    servings,
    servings_confirmed: confirmed,
    ...per,
    kcal: kcalOf(per),
    status: statusOf(rows, confirmed),
    archived: patch.archived ?? r.archived,
    updated_at: now,
  };
}

// ---------------------------------------------------------------------------
// The sync

export interface SyncPlan {
  parsed: { recipes: JournalRecipe[]; skipped: string[] };
  /** Journal recipes whose lines differ from what was last computed (or never computed). */
  pending: JournalRecipe[];
  unchanged: JournalRecipe[];
  /** Unchanged recipes whose servings the journal changed while no person had confirmed them. */
  reserve: JournalRecipe[];
  /** Journal recipes in the library that the journal no longer has. */
  missing: Recipe[];
  /** `recompute` ids no journal recipe has (a manual recipe, a typo). */
  unknownIds: string[];
}

export function planSync(ledger: Ledger, journalText: string, recompute: { partial: boolean; ids: Set<string> }): SyncPlan {
  const parsed = parseJournal(journalText);
  const pending: JournalRecipe[] = [];
  const unchanged: JournalRecipe[] = [];
  for (const r of parsed.recipes) {
    const have = ledger.recipes.get(r.id);
    const forced = recompute.ids.has(r.id) || (recompute.partial && have?.status === "partial");
    if (!have || have.content_hash !== r.content_hash || forced) pending.push(r);
    else unchanged.push(r);
  }
  const inJournal = new Set(parsed.recipes.map((r) => r.id));
  const missing = [...ledger.recipes.values()].filter((r) => r.origin === "journal" && !r.archived && !inJournal.has(r.id));
  const reserve = unchanged.filter((r) => {
    const have = ledger.recipes.get(r.id)!;
    return !have.servings_confirmed && r.servings !== null && r.servings !== have.servings;
  });
  return { parsed, pending, unchanged, reserve, missing, unknownIds: [...recompute.ids].filter((id) => !inJournal.has(id)) };
}

export function journalSource(r: JournalRecipe, pageId: string): RecipeSource {
  return { id: r.id, name: r.name, origin: "journal", notion_ref: pageId, lines: r.lines, servings_hint: r.servings };
}

/** A manual recipe's id: distinct from any journal recipe of the same name. */
export function manualRecipeId(name: string): string {
  return recipeId(`manual: ${name}`);
}

// ---------------------------------------------------------------------------
// Output

export function recipeOut(r: Recipe, rows: readonly RecipeIngredient[]) {
  const unresolved = rows.filter((x) => x.flags.includes("unresolved")).length;
  return {
    id: r.id,
    name: r.name,
    origin: r.origin,
    status: r.status,
    servings: r.servings,
    servings_confirmed: r.servings_confirmed,
    per_serving: { protein_g: r.protein_g, carbs_g: r.carbs_g, fat_g: r.fat_g, alcohol_g: r.alcohol_g, kcal: r.kcal },
    totals: r.totals,
    ingredient_count: rows.length,
    unresolved,
    ...(unresolved ? { summary: `${unresolved} of ${rows.length} ingredient${rows.length === 1 ? "" : "s"} unresolved` } : {}),
    computed_at: r.computed_at || null,
    archived: r.archived,
  };
}

export function ingredientOut(i: RecipeIngredient) {
  return {
    idx: i.idx,
    line: i.line,
    name: i.name,
    quantity: i.quantity,
    unit: i.unit || null,
    grams: i.grams,
    matched_id: i.matched_id || null,
    matched_name: i.matched_name || null,
    macros: { protein_g: i.protein_g, carbs_g: i.carbs_g, fat_g: i.fat_g, alcohol_g: i.alcohol_g, kcal: kcalOf(i) },
    flags: i.flags,
    override: i.override,
    excluded: i.excluded,
  };
}
