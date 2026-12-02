/**
 * A stand-in for strad core's reach endpoint in front of the nutrition-facts
 * slug: canned answers shaped like that server's tools
 * (servers/nutrition-facts/shared/src/tools/), text JSON and all.
 *
 * Its FatSecret numbers are deliberately distinctive — 77.7 g of protein, and
 * names that start "FS ONLY" — so a test can search everything the diary ever
 * stored for them and prove none got there.
 */

export const NUTRITION = "nutrition-facts";

export const DECLARED_NUTRITION: Record<string, string[]> = {
  [`${NUTRITION}__search_foods`]: ["query", "sources", "restaurant", "brand", "kind", "limit"],
  [`${NUTRITION}__get_food`]: ["id"],
  [`${NUTRITION}__estimate_components`]: ["components", "alternatives"],
  [`${NUTRITION}__estimate_restaurant_item`]: ["restaurant", "item", "size", "quantity", "food_id", "buffer_pct", "alternatives"],
};

export const FS_PROTEIN = 77.7;
export const ATTRIBUTION = {
  text: "Powered by fatsecret Platform API",
  url: "https://platform.fatsecret.com",
  html: '<a href="https://platform.fatsecret.com">Powered by fatsecret Platform API</a>',
};

const RICE = {
  id: "usda:169756",
  name: "Rice, white, long-grain, regular, enriched, cooked",
  dataset: "sr_legacy",
  data_year: 2018,
  match: "strong",
  match_score: 0.81,
  per: "100 g",
  calories: 130,
  protein_g: 2.7,
  carbs_g: 28.2,
  fat_g: 0.3,
  portions: ["1 cup"],
};
const RICE_FNDDS = { ...RICE, id: "usda:2512381", name: "Rice, white, cooked, no added fat", dataset: "fndds", data_year: 2024, match_score: 0.7, match: "strong", protein_g: 2.9, carbs_g: 28.6, fat_g: 0.4 };
const FS_RICE = { id: "fatsecret:4501", name: "FS ONLY White Rice", data_year: 2026, match: "strong", match_score: 0.9, per: "1 cup", calories: 999, protein_g: FS_PROTEIN, carbs_g: 77.7, fat_g: 7.7, portions: ["1 cup"] };
const BURRITO_MENU = { id: "menustat:73418", name: "Chicken Burrito", restaurant: "Chipotle", data_year: 2018, match: "exact", match_score: 1, per: "1 item", calories: 1055, protein_g: 58, carbs_g: 113, fat_g: 40, portions: ["1 item"] };

const text = (payload: unknown) => ({ content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2) }] });

export interface NutritionCall {
  name: string;
  args: Record<string, unknown>;
}

/** Handles `nutrition-facts__*` tool calls; null for any other name. */
export function nutritionHandler(calls: NutritionCall[]) {
  return async (name: string, args: Record<string, unknown>) => {
    if (!name.startsWith(`${NUTRITION}__`)) return null;
    calls.push({ name, args: JSON.parse(JSON.stringify(args)) });
    const declared = DECLARED_NUTRITION[name];
    if (!declared) return { ...text(`tool ${name} is not granted`), isError: true };
    const undeclared = Object.keys(args).filter((k) => !declared.includes(k));
    if (undeclared.length) return { ...text(`argument(s) ${undeclared.join(", ")} are not declared by ${name}`), isError: true };

    if (name === `${NUTRITION}__search_foods`) {
      const sources = (args.sources as string[] | undefined) ?? ["usda", "menustat", "fatsecret"];
      const q = String(args.query).toLowerCase();
      const usda = q.includes("rice") ? [RICE, RICE_FNDDS] : [];
      const menustat = q.includes("burrito") ? [BURRITO_MENU] : [];
      const results: Record<string, unknown> = {};
      const skip = { status: "not_queried", detail: "not in `sources`", results: [] };
      results.usda = sources.includes("usda") ? { status: usda.length ? "answered" : "no_match", results: usda } : skip;
      results.menustat = sources.includes("menustat")
        ? { status: menustat.length ? "answered" : "no_match", results: menustat, ...(menustat.length ? { matched_restaurant: "Chipotle" } : {}) }
        : skip;
      results.fatsecret = sources.includes("fatsecret") ? { status: "answered", results: [FS_RICE] } : skip;
      return text({ results, ...(sources.includes("fatsecret") ? { attribution: ATTRIBUTION } : {}) });
    }
    if (name === `${NUTRITION}__get_food`) {
      const id = String(args.id);
      if (id === RICE.id) {
        return text({
          id,
          source: "usda",
          dataset: "sr_legacy",
          name: RICE.name,
          data_year: 2018,
          per_100g: { calories: 130, protein_g: 2.7, carbs_g: 28.2, fat_g: 0.3, fiber_g: 0.4, sugar_g: 0.1, saturated_fat_g: 0.1, sodium_mg: 1 },
          portions: [{ label: "1 cup", grams: 158 }],
          default_serving: "1 cup",
          url: "https://fdc.nal.usda.gov/food-details/169756/nutrients",
        });
      }
      if (id === BURRITO_MENU.id) {
        return text({
          id,
          source: "menustat",
          name: "Chicken Burrito",
          restaurant: "Chipotle",
          data_year: 2018,
          per_100g: null,
          portions: [{ label: "1 item", grams: null, nutrients: { calories: 1055, protein_g: 58, carbs_g: 113, fat_g: 40 } }],
          default_serving: "1 item",
        });
      }
      if (id.startsWith("fatsecret:")) {
        return text({ id, source: "fatsecret", name: "FS ONLY", per_100g: { protein_g: FS_PROTEIN, carbs_g: 1, fat_g: 1 }, portions: [], attribution: ATTRIBUTION });
      }
      return { ...text(`No food ${id}.`), isError: true };
    }
    const fsCandidate = {
      id: "fatsecret:4501",
      source: "fatsecret",
      name: "FS ONLY White Rice",
      data_year: 2026,
      match: "exact",
      match_score: 1,
      grams_assumed: 158,
      grams_basis: "1 cup",
      nutrients: { calories: 999, protein_g: FS_PROTEIN, carbs_g: 77.7, fat_g: 7.7 },
      in_range: true,
    };
    if (name === `${NUTRITION}__estimate_components`) {
      // Each component in order, as nutrition-facts answers. A FatSecret
      // candidate always comes FIRST, with distinctive numbers, so anything
      // that took "the first candidate" would show. "rice" is SR Legacy's
      // rice; a name with "mystery" or "unobtainium" has no USDA match; a
      // pinned food_id comes back as itself; anything else gets a USDA
      // candidate whose macros scale with the grams it assumed.
      const comps = args.components as Array<Record<string, unknown>>;
      const components = comps.map((comp, k) => {
        const q = String(comp.name).toLowerCase();
        const qty = Number(comp.quantity);
        const grams = comp.unit === "g" ? qty : comp.unit === "cup" ? qty * 158 : comp.unit === "tbsp" ? qty * 14 : comp.unit === "tsp" ? qty * 5 : comp.unit === "oz" ? qty * 28.35 : comp.unit === "lb" ? qty * 453.6 : qty * 100;
        let usda: Array<Record<string, unknown>> = [];
        if (comp.food_id) {
          usda = [{ id: comp.food_id, source: "usda", name: `Pinned ${comp.food_id}`, data_year: 2018, match: "pinned", match_score: 1, grams_assumed: grams, grams_basis: "pinned", nutrients: { calories: 0, protein_g: 1, carbs_g: 1, fat_g: 1 }, in_range: true }];
        } else if (q.includes("rice") && comps.length === 1) {
          usda = [{ id: RICE.id, source: "usda", dataset: "sr_legacy", name: RICE.name, data_year: 2018, match: "strong", match_score: 0.81, grams_assumed: 158, grams_basis: '1 cup via source portion "1 cup" = 158 g', nutrients: { calories: 205, protein_g: 4.3, carbs_g: 44.6, fat_g: 0.4 }, in_range: true }];
        } else if (!/mystery|unobtainium/.test(q)) {
          const r1 = (n: number) => Math.round(n * 10) / 10;
          usda = [{ id: `usda:${100 + k}${q.length}`, source: "usda", dataset: "sr_legacy", name: `USDA ${q}`, data_year: 2018, match: "strong", match_score: 0.8, grams_assumed: r1(grams), grams_basis: `${qty} ${comp.unit}`, nutrients: { calories: 0, protein_g: r1(grams / 10), carbs_g: r1(grams / 5), fat_g: r1(grams / 20) }, in_range: true }];
        }
        // A MenuStat candidate too, which an ingredient must never take.
        const menu = { id: "menustat:9", source: "menustat", name: "Menu thing", restaurant: "Chain", data_year: 2018, match: "exact", match_score: 1, grams_assumed: null, grams_basis: "1 item", nutrients: { calories: 1, protein_g: 66.6, carbs_g: 1, fat_g: 1 }, in_range: true };
        return {
          input: comp,
          expected_from: usda.length ? usda[0].id : fsCandidate.id,
          // nutrition-facts' own range spans FatSecret too; the diary must not use it.
          range: { protein_g: { low: 1, expected: usda.length ? 1 : FS_PROTEIN, high: FS_PROTEIN } },
          flags: usda.length ? ["sources_disagree"] : [],
          candidates: [fsCandidate, ...(comps.length > 1 ? [menu] : []), ...usda],
          alternatives: {},
          source_status: {},
        };
      });
      const anyUsda = components.some((c) => c.candidates.some((x: any) => x.source === "usda"));
      return text({
        components,
        totals: {},
        sources: { usda: { status: anyUsda ? "answered" : "no_match" }, menustat: { status: "not_queried" }, fatsecret: { status: "answered" } },
        attribution: ATTRIBUTION,
      });
    }
    if (name === `${NUTRITION}__estimate_restaurant_item` && String(args.item).includes("secret")) {
      // Only FatSecret matched the chain: nutrition-facts leaves the generic dish
      // and a weak menu item out of range (estimate.ts, chainMatched).
      const weakMenu = { id: "menustat:1", source: "menustat", name: "Kids Quesadilla", restaurant: "Chipotle", data_year: 2018, match: "weak", match_score: 0.3, grams_assumed: null, grams_basis: "1 item", nutrients: { calories: 400, protein_g: 20, carbs_g: 40, fat_g: 18 }, in_range: false };
      const generic = { id: "usda:2709", source: "usda", dataset: "fndds", name: "Burrito with chicken", data_year: 2024, match: "strong", match_score: 0.8, grams_assumed: 400, grams_basis: "1 burrito", nutrients: { calories: 800, protein_g: 40, carbs_g: 90, fat_g: 30 }, in_range: false };
      return text({
        components: [{ input: args, expected_from: fsCandidate.id, range: {}, flags: [], candidates: [fsCandidate, weakMenu, generic], alternatives: {}, source_status: {} }],
        totals: {},
        sources: { fatsecret: { status: "answered" } },
        attribution: ATTRIBUTION,
      });
    }
    if (name === `${NUTRITION}__estimate_restaurant_item`) {
      const generic = { id: "usda:2709", source: "usda", dataset: "fndds", name: "Burrito with chicken", data_year: 2024, match: "strong", match_score: 0.8, grams_assumed: 400, grams_basis: "1 burrito", nutrients: { calories: 800, protein_g: 40, carbs_g: 90, fat_g: 30 }, in_range: false, not_in_range_because: "a chain item matched" };
      const menu = { id: BURRITO_MENU.id, source: "menustat", name: "Chicken Burrito", restaurant: "Chipotle", data_year: 2018, match: "exact", match_score: 1, grams_assumed: null, grams_basis: "1 item", nutrients: { calories: 1055, protein_g: 58, carbs_g: 113, fat_g: 40 }, in_range: true };
      return text({
        components: [
          {
            input: args,
            expected_from: menu.id,
            range: {},
            flags: [],
            buffer: { applied_to: "high", nutrients: ["calories", "fat_g", "saturated_fat_g"], pct: 15, reason: "kitchen oil" },
            candidates: [menu, { ...fsCandidate, restaurant: "Chipotle", name: "FS ONLY Chicken Burrito" }, generic],
            alternatives: {},
            source_status: { menustat: "answered", fatsecret: "answered", usda: "answered" },
          },
        ],
        totals: {},
        sources: { usda: { status: "answered" }, menustat: { status: "answered" }, fatsecret: { status: "answered" } },
        attribution: ATTRIBUTION,
      });
    }
    return { ...text(`Unknown tool: ${name}`), isError: true };
  };
}

/** A reach factory for the nutrition tools alone, recording every call. */
export function fakeNutrition() {
  const calls: NutritionCall[] = [];
  const handle = nutritionHandler(calls);
  const state = { calls, connections: 0, closed: 0 };
  const factory = () => {
    state.connections += 1;
    return {
      async callTool(name: string, args: Record<string, unknown>) {
        const r = await handle(name, args);
        if (!r) return { content: [{ type: "text", text: `tool ${name} is not granted` }], isError: true };
        return r;
      },
      async close() {
        state.closed += 1;
      },
    };
  };
  return { state, factory };
}
