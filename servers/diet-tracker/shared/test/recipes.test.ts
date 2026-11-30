/**
 * Recipes end to end: sync_recipes over a fake Notion (the representative
 * journal fixture) and a fake nutrition-facts, then get_recipe and
 * save_recipe. Every reach call is counted, because the acceptance criteria
 * are about how many there are.
 */
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { afterEach, describe, expect, it } from "vitest";

import { MemoryStore, createMCPServer } from "../src/index.js";
import { FS_PROTEIN, nutritionHandler, type NutritionCall } from "./fake-nutrition.js";
import { fakeReach, SPREADSHEET_ID } from "./fake-reach.js";

const FIXTURE = readFileSync(new URL("./fixtures/cooking-journal.notion-fetch.json", import.meta.url), "utf8");
const PAGE = "cb42d008-7808-4739-a92e-90bcd8472fd9";
const NOTION = "notion-t3s-marketing";

const open: Client[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

/** Core's reach endpoint in front of Notion (the journal, pinned to PAGE) and nutrition-facts. */
function fakeWorld() {
  const journal = { text: FIXTURE };
  const calls: NutritionCall[] = [];
  const nutrition = nutritionHandler(calls);
  const notion = async (name: string, args: Record<string, unknown>) => {
    if (!name.startsWith(`${NOTION}__`)) return null;
    calls.push({ name, args });
    if (name !== `${NOTION}__notion-fetch`) return { content: [{ type: "text", text: `tool ${name} is not granted` }], isError: true };
    if (args.id !== PAGE) return { content: [{ type: "text", text: `argument id is pinned to ${PAGE}` }], isError: true };
    return { content: [{ type: "text", text: journal.text }] };
  };
  const handle = async (name: string, args: Record<string, unknown>) => (await notion(name, args)) ?? (await nutrition(name, args));
  const factory = () => ({
    callTool: async (name: string, args: Record<string, unknown>) =>
      (await handle(name, args)) ?? { content: [{ type: "text", text: `tool ${name} is not granted` }], isError: true },
    close: async () => {},
  });
  return { journal, calls, handle, factory };
}

async function connect(opts: Parameters<typeof createMCPServer>[0]) {
  const created = createMCPServer(opts);
  const server = new Server({ name: "t", version: "0" }, { capabilities: { tools: {}, resources: {} } });
  await created.registerHandlers(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  open.push(client);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    if (r.isError) return { error: r.content[0].text } as Record<string, any>;
    return JSON.parse(r.content[0].text) as Record<string, any>;
  };
}

const ENV = { DIET_TRACKER_STORE: "memory", DIET_TRACKER_JOURNAL_PAGE_ID: PAGE };
let tick = 0;
const clock = () => new Date(Date.UTC(2026, 10, 30, 20, 0, 0, tick++));

async function memory() {
  const world = fakeWorld();
  const call = await connect({ version: "t", env: ENV, store: new MemoryStore(), reach: world.factory, now: clock });
  return { call, world };
}

const byName = (sync: Record<string, any>, name: string) => sync.computed.find((r: any) => r.name === name);

describe("sync_recipes", () => {
  it("first sync: one journal fetch, one estimate call per recipe, the library gains each", async () => {
    const { call, world } = await memory();
    const s = await call("sync_recipes");
    expect(s).toMatchObject({ in_journal: 3, unchanged: 0, remaining: 0, journal_url: `https://www.notion.so/${PAGE.replace(/-/g, "")}` });
    expect(s.skipped).toEqual(["Ideas to try: no ingredient list found", "Pantry: no ingredient list found"]);
    expect(s.computed.map((r: any) => r.name)).toEqual(["Farro Carbonara", "Chicken Tikka Masala", "Lemon Lentil Soup"]);
    expect(world.calls.map((c) => c.name)).toEqual([
      "notion-t3s-marketing__notion-fetch",
      "nutrition-facts__estimate_components",
      "nutrition-facts__estimate_components",
      "nutrition-facts__estimate_components",
    ]);
    expect(world.calls[0].args).toEqual({ id: PAGE });
    // Every line that can be measured goes in as an ingredient.
    expect(world.calls[1].args).toMatchObject({ alternatives: 0, components: [{ name: "farro", quantity: 300, unit: "g", kind: "ingredient" }, { name: "pancetta" }, { name: "eggs" }, { name: "grated parmesan" }] });
    const lib = await call("search_library", { kind: "recipe" });
    expect(lib.items).toHaveLength(3);
  });

  it("A SECOND SYNC WITH NO JOURNAL CHANGE MAKES ONE REACH CALL", async () => {
    const { call, world } = await memory();
    await call("sync_recipes");
    world.calls.length = 0;
    const s = await call("sync_recipes");
    expect(s).toMatchObject({ unchanged: 3, computed: [], remaining: 0 });
    expect(world.calls.map((c) => c.name)).toEqual(["notion-t3s-marketing__notion-fetch"]);
  });

  it("a changed ingredient line recomputes ONLY that recipe; a changed step recomputes nothing", async () => {
    const { call, world } = await memory();
    await call("sync_recipes");
    world.journal.text = FIXTURE.replace("Cook the farro.", "Cook the farro in stock.");
    world.calls.length = 0;
    expect((await call("sync_recipes")).computed).toEqual([]);

    world.journal.text = FIXTURE.replace("1 cup red lentils", "2 cups red lentils");
    world.calls.length = 0;
    const s = await call("sync_recipes");
    expect(s.computed.map((r: any) => [r.name, r.was])).toEqual([["Lemon Lentil Soup", "changed"]]);
    expect(world.calls.map((c) => c.name)).toEqual(["notion-t3s-marketing__notion-fetch", "nutrition-facts__estimate_components"]);
    expect((world.calls[1].args.components as any[])[0]).toMatchObject({ name: "red lentils", quantity: 2, unit: "cup" });
  });

  it("an unresolved ingredient is flagged and the recipe partial — never a silent zero", async () => {
    const { call } = await memory();
    const s = await call("sync_recipes");
    const soup = byName(s, "Lemon Lentil Soup");
    expect(soup).toMatchObject({ status: "partial", unresolved: 1, summary: "1 of 4 ingredients unresolved" });
    const r = await call("get_recipe", { id: soup.id });
    const line = r.ingredients.find((i: any) => i.line === "1 tbsp unobtainium powder");
    expect(line).toMatchObject({ flags: ["unresolved"], matched_id: null, macros: { protein_g: 0, carbs_g: 0, fat_g: 0 } });
    // A line with no amount at all is unresolved too; "to taste" is flagged, on purpose zero, and not unresolved.
    const tikka = await call("get_recipe", { id: byName(s, "Chicken Tikka Masala").id });
    expect(tikka.ingredients.find((i: any) => i.line === "A handful of cilantro").flags).toEqual(["no_quantity", "unresolved"]);
    const carbonara = await call("get_recipe", { id: byName(s, "Farro Carbonara").id });
    expect(carbonara.ingredients.find((i: any) => i.line === "Black pepper to taste").flags).toEqual(["to_taste"]);
    expect(carbonara.recipe.unresolved).toBe(0);
  });

  it("takes USDA only: never FatSecret's (listed first) nor MenuStat's numbers", async () => {
    const { call } = await memory();
    const s = await call("sync_recipes");
    for (const r of s.computed) {
      const full = await call("get_recipe", { id: r.id });
      for (const i of full.ingredients) {
        expect(i.macros.protein_g).not.toBe(FS_PROTEIN);
        expect(i.macros.protein_g).not.toBe(66.6);
        if (i.matched_id) expect(i.matched_id).toMatch(/^usda:/);
      }
    }
  });

  it("computes per serving from the journal's servings, needs_review until confirmed", async () => {
    const { call } = await memory();
    const s = await call("sync_recipes");
    const carbonara = byName(s, "Farro Carbonara");
    // 300 g farro + 150 g pancetta + 3 eggs (300 g) + 1/2 cup (79 g): grams / 10 protein, over 4 servings.
    expect(carbonara).toMatchObject({ servings: 4, servings_confirmed: false, status: "needs_review" });
    expect(carbonara.per_serving.protein_g).toBeCloseTo(carbonara.totals.protein_g / 4, 1);
    expect(byName(s, "Lemon Lentil Soup").servings).toBe(4); // none stated: 4
    const confirmed = await call("save_recipe", { id: carbonara.id, servings: 2 });
    expect(confirmed.recipe).toMatchObject({ servings: 2, servings_confirmed: true, status: "ok" });
    expect(confirmed.recipe.per_serving.protein_g).toBeCloseTo(carbonara.totals.protein_g / 2, 1);
  });

  it("computes at most five per call and says how many remain", async () => {
    const { call, world } = await memory();
    const many = Array.from({ length: 7 }, (_, k) => `<details>\n<summary>Dish ${k}</summary>\n\tIngredients\n\t- ${k + 1} cup rice\n</details>`).join("\n");
    world.journal.text = JSON.stringify({ text: `<page><content>\n${many}\n</content></page>` });
    const a = await call("sync_recipes");
    expect(a).toMatchObject({ in_journal: 7, remaining: 2 });
    expect(a.computed).toHaveLength(5);
    const b = await call("sync_recipes");
    expect(b).toMatchObject({ unchanged: 5, remaining: 0 });
    expect(b.computed).toHaveLength(2);
  });

  it("reports a recipe the journal no longer has, and keeps it", async () => {
    const { call, world } = await memory();
    await call("sync_recipes");
    world.journal.text = FIXTURE.replace("Lemon Lentil Soup", "Lemon Lentil Soup II");
    const s = await call("sync_recipes");
    expect(s.not_in_journal.map((r: any) => r.name)).toEqual(["Lemon Lentil Soup"]);
    expect((await call("search_library", { kind: "recipe" })).items).toHaveLength(4);
  });

  it("refuses a recompute it does not understand, and reports ids the journal does not have", async () => {
    const { call } = await memory();
    expect((await call("sync_recipes", { recompute: "all" })).error).toMatch(/must be "partial" or an array/);
    expect((await call("sync_recipes", { recompute: [1] })).error).toMatch(/must be strings/);
    expect((await call("sync_recipes", { recompute: ["rcp_nope"] })).unknown_ids).toEqual(["rcp_nope"]);
  });

  it("one recipe that fails is reported and skipped, and the rest still compute", async () => {
    const world = fakeWorld();
    const calls = world.factory;
    // nutrition-facts refuses the carbonara's call (it is the first estimate).
    let n = 0;
    const failing = () => {
      const c = calls();
      return {
        ...c,
        callTool: async (name: string, args: Record<string, unknown>) =>
          name.endsWith("estimate_components") && n++ === 0
            ? { content: [{ type: "text", text: "`components.0.name`: String must contain at most 200 character(s)" }], isError: true }
            : c.callTool(name, args),
      };
    };
    const c2 = await connect({ version: "t", env: ENV, store: new MemoryStore(), reach: failing, now: clock });
    const s = await c2("sync_recipes");
    expect(s.failed).toEqual([{ id: expect.any(String), name: "Farro Carbonara", error: expect.stringMatching(/^The food database said: .*200 character/) }]);
    expect(s.computed.map((r: any) => r.name)).toEqual(["Chicken Tikka Masala", "Lemon Lentil Soup"]);
    expect(s.remaining).toBe(0);
    // The next sync tries it again.
    const again = await c2("sync_recipes");
    expect(again.computed.map((r: any) => r.name)).toEqual(["Farro Carbonara"]);
  });

  it("a servings change in the journal updates an unconfirmed recipe with no lookup", async () => {
    const { call, world } = await memory();
    await call("sync_recipes");
    world.journal.text = FIXTURE.replace("Serves 6", "Serves 8");
    world.calls.length = 0;
    const s = await call("sync_recipes");
    expect(s.computed).toEqual([]);
    expect(s.servings_updated).toEqual([{ id: expect.any(String), name: "Chicken Tikka Masala", servings: 8 }]);
    expect(world.calls.map((c) => c.name)).toEqual(["notion-t3s-marketing__notion-fetch"]);
    const r = await call("get_recipe", { id: s.servings_updated[0].id });
    expect(r.recipe).toMatchObject({ servings: 8, servings_confirmed: false, status: "partial" });
  });

  it("says what is missing when the journal is not configured, and which grant failed", async () => {
    const world = fakeWorld();
    const unconfigured = await connect({ version: "t", env: { DIET_TRACKER_STORE: "memory" }, store: new MemoryStore(), reach: world.factory });
    expect((await unconfigured("sync_recipes")).error).toMatch(/DIET_TRACKER_JOURNAL_PAGE_ID is not set/);
    const wrongPage = await connect({ version: "t", env: { ...ENV, DIET_TRACKER_JOURNAL_PAGE_ID: "00000000000000000000000000000001" }, store: new MemoryStore(), reach: world.factory });
    expect((await wrongPage("sync_recipes")).error).toMatch(/^The Cooking Journal could not be reached \(notion-t3s-marketing__notion-fetch\).*pinned/s);
  });
});

describe("save_recipe overrides", () => {
  async function synced() {
    const m = await memory();
    const s = await m.call("sync_recipes");
    return { ...m, s, soup: byName(s, "Lemon Lentil Soup"), tikka: byName(s, "Chicken Tikka Masala") };
  }

  it("macros for an unresolved line resolve it: the recipe is no longer partial", async () => {
    const { call, soup } = await synced();
    const r = await call("save_recipe", { id: soup.id, overrides: [{ line: "1 tbsp unobtainium powder", macros: { protein_g: 2, carbs_g: 3, fat_g: 0 } }] });
    expect(r.recipe).toMatchObject({ unresolved: 0, status: "needs_review" });
    expect(r.ingredients[3]).toMatchObject({ flags: ["overridden"], macros: { protein_g: 2, carbs_g: 3 } });
  });

  it("OVERRIDES SURVIVE A RECOMPUTE — and a journal change to another line", async () => {
    const { call, world, soup, tikka } = await synced();
    await call("save_recipe", { id: soup.id, overrides: [{ line: "2 tbsp olive oil", grams: 20 }, { line: "1 tbsp unobtainium powder", excluded: true }] });
    await call("save_recipe", { id: tikka.id, overrides: [{ line: "A handful of cilantro", grams: 10 }, { line: "1 cup plain yogurt", matched_id: "usda:170894" }] });

    world.journal.text = FIXTURE.replace("4 cups vegetable broth", "5 cups vegetable broth");
    await call("sync_recipes", { recompute: [tikka.id] });

    const s2 = await call("get_recipe", { id: soup.id });
    expect(s2.ingredients.find((i: any) => i.line === "2 tbsp olive oil")).toMatchObject({ grams: 20, override: { grams: 20 }, flags: ["overridden"] });
    expect(s2.ingredients.find((i: any) => i.line === "1 tbsp unobtainium powder")).toMatchObject({ excluded: true, flags: ["excluded"] });
    expect(s2.recipe.unresolved).toBe(0);
    const t2 = await call("get_recipe", { id: tikka.id });
    expect(t2.ingredients.find((i: any) => i.line === "A handful of cilantro")).toMatchObject({ grams: 10, override: { grams: 10 } });
    expect(t2.ingredients.find((i: any) => i.line === "1 cup plain yogurt")).toMatchObject({ matched_id: "usda:170894" });
    // The recompute sent the overrides to nutrition-facts: grams in g, the pinned id as food_id.
    const last = world.calls.filter((c) => c.name.endsWith("estimate_components") && JSON.stringify(c.args).includes("plain yogurt")).at(-1)!;
    expect(last.args.components).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "handful of cilantro", quantity: 10, unit: "g" }),
        expect.objectContaining({ name: "plain yogurt", food_id: "usda:170894" }),
      ]),
    );
  });

  it("a recompute from the stored lines does not make the next sync redo the recipe", async () => {
    const { call, world, soup } = await synced();
    await call("save_recipe", { id: soup.id, overrides: [{ line: "2 tbsp olive oil", grams: 20 }] });
    world.calls.length = 0;
    const s = await call("sync_recipes");
    expect(s.computed).toEqual([]);
    expect(world.calls).toHaveLength(1);
  });

  it("a confirmed serving count survives a journal change", async () => {
    const { call, world, soup } = await synced();
    await call("save_recipe", { id: soup.id, servings: 3 });
    world.journal.text = FIXTURE.replace("1 cup red lentils", "2 cups red lentils");
    const s = await call("sync_recipes");
    expect(byName(s, "Lemon Lentil Soup")).toMatchObject({ servings: 3, servings_confirmed: true });
  });

  it("a new fix replaces the kind it competes with, and brings an excluded line back", async () => {
    const { call, soup } = await synced();
    const line = "2 tbsp olive oil";
    const at = (r: any) => r.ingredients.find((i: any) => i.line === line);
    let r = await call("save_recipe", { id: soup.id, overrides: [{ line, macros: { protein_g: 0, carbs_g: 0, fat_g: 28 } }] });
    expect(at(r)).toMatchObject({ override: { macros: { fat_g: 28 } }, macros: { fat_g: 28 } });
    // Grams after macros: the macros go, so the grams take effect.
    r = await call("save_recipe", { id: soup.id, overrides: [{ line, grams: 20 }] });
    expect(at(r).override).toEqual({ grams: 20 });
    expect(at(r).grams).toBe(20);
    // Excluded, then a grams fix: back in.
    await call("save_recipe", { id: soup.id, overrides: [{ line, excluded: true }] });
    r = await call("save_recipe", { id: soup.id, overrides: [{ line, grams: 30 }] });
    expect(at(r)).toMatchObject({ excluded: false, grams: 30 });
  });

  it("clear drops an override; a line that is not in the recipe, and a FatSecret match, are refused", async () => {
    const { call, soup } = await synced();
    await call("save_recipe", { id: soup.id, overrides: [{ line: "2 tbsp olive oil", grams: 20 }] });
    const r = await call("save_recipe", { id: soup.id, overrides: [{ line: "2 tbsp olive oil", clear: true }] });
    expect(r.ingredients.find((i: any) => i.line === "2 tbsp olive oil").override).toBeNull();
    expect((await call("save_recipe", { id: soup.id, overrides: [{ line: "1 cup sand", grams: 1 }] })).error).toMatch(/matches no ingredient line/);
    expect((await call("save_recipe", { id: soup.id, overrides: [{ line: "2 tbsp olive oil", matched_id: "fatsecret:1" }] })).error).toMatch(/24 hours/);
  });

  it("servings alone make no reach call; a recipe portion logs from the library with none either", async () => {
    const { call, world, soup } = await synced();
    world.calls.length = 0;
    await call("save_recipe", { id: soup.id, servings: 4 });
    const logged = await call("log_entries", { slot: "dinner", items: [{ recipe_id: soup.id, amount: 1.5 }] });
    expect(logged.logged[0]).toMatchObject({ kind: "recipe", amount: 1.5, ref_id: soup.id });
    expect(world.calls).toEqual([]);
  });

  it("a recipe by hand: computed the same way, and the journal sync leaves it alone", async () => {
    const { call, world } = await synced();
    const r = await call("save_recipe", { name: "Overnight oats", ingredients: ["80 g oats", "200 ml milk", "1 tbsp chia seeds"], servings: 2 });
    expect(r).toMatchObject({ created: true, recipe: { origin: "manual", servings: 2, servings_confirmed: true, status: "ok", ingredient_count: 3 }, journal_url: null });
    expect((await call("save_recipe", { name: "Overnight oats", ingredients: ["1 g x"] })).error).toMatch(/exists/);
    expect((await call("save_recipe", { id: r.recipe.id, ingredients: [] })).error).toMatch(/at least one line/);
    world.calls.length = 0;
    const s = await call("sync_recipes");
    expect(s.not_in_journal).toBeUndefined();
    expect(s.computed).toEqual([]);
    expect((await call("save_recipe", { id: r.recipe.id, archived: true })).recipe.archived).toBe(true);
  });
});

describe("recipes on the sheet", () => {
  it("are stored in Recipes and RecipeIngredients, survive a cold read, and a no-change sync writes nothing", async () => {
    const world = fakeWorld();
    const fake = fakeReach({ extra: world.handle });
    const env = { DIET_TRACKER_SPREADSHEET_ID: SPREADSHEET_ID, STRAD_CORE_URL: "http://core", STRAD_INTERNAL_TOKEN: "t", DIET_TRACKER_JOURNAL_PAGE_ID: PAGE };
    const call = await connect({ version: "t", env, reach: fake.factory, now: clock });
    const s = await call("sync_recipes");
    const soup = byName(s, "Lemon Lentil Soup");
    await call("save_recipe", { id: soup.id, overrides: [{ line: "2 tbsp olive oil", grams: 20 }] });

    expect(fake.state.tabs.Recipes.length).toBe(1 + 3 + 1);
    expect(fake.state.tabs.RecipeIngredients.length).toBe(1 + 5 + 8 + 4 + 4);

    // A cold container: a new server over the same sheet.
    const cold = await connect({ version: "t", env, reach: fake.factory, now: clock });
    const r = await cold("get_recipe", { id: soup.id });
    expect(r.ingredients).toHaveLength(4);
    expect(r.ingredients.find((i: any) => i.line === "2 tbsp olive oil").override).toEqual({ grams: 20 });

    const appendsBefore = fake.state.calls.filter((c) => c.name.endsWith("append_sheet_rows")).length;
    world.calls.length = 0;
    const again = await cold("sync_recipes");
    expect(again.computed).toEqual([]);
    expect(world.calls.map((c) => c.name)).toEqual(["notion-t3s-marketing__notion-fetch"]);
    expect(fake.state.calls.filter((c) => c.name.endsWith("append_sheet_rows")).length).toBe(appendsBefore);
  });
});
