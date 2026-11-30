/**
 * The food database: search_food_database and estimate_food over a fake
 * nutrition-facts, and the rule that NO FATSECRET VALUE IS EVER WRITTEN —
 * checked by driving every write path the app has with FatSecret's
 * distinctive numbers in play, then searching everything the diary stored.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { afterEach, describe, expect, it } from "vitest";

import { MemoryStore, assertNoFatSecret, createMCPServer, type Entry, type Food } from "../src/index.js";
import { FS_PROTEIN, fakeNutrition, nutritionHandler, type NutritionCall } from "./fake-nutrition.js";
import { fakeReach, SPREADSHEET_ID } from "./fake-reach.js";

const open: Client[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

const NOW = new Date("2026-11-30T20:00:00Z");

async function connect(opts: Parameters<typeof createMCPServer>[0]) {
  const created = createMCPServer(opts);
  const server = new Server({ name: "t", version: "0" }, { capabilities: { tools: {}, resources: {} } });
  await created.registerHandlers(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  open.push(client);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    if (r.isError) return { error: r.content[0].text } as Record<string, any>;
    return JSON.parse(r.content[0].text) as Record<string, any>;
  };
  return { call };
}

function memory() {
  const fake = fakeNutrition();
  const store = new MemoryStore();
  let n = 0;
  return connect({ version: "t", env: { DIET_TRACKER_STORE: "memory" }, store, reach: fake.factory, now: () => NOW, newId: () => `gen${++n}` }).then(
    (c) => ({ ...c, fake, store }),
  );
}

describe("search_food_database", () => {
  it("returns USDA and MenuStat hits in the diary's macros, and asks nutrition-facts for those two only by default", async () => {
    const { call, fake } = await memory();
    const r = await call("search_food_database", { query: "white rice" });
    expect(r.results.map((h: any) => h.id)).toEqual(["usda:169756", "usda:2512381"]);
    expect(r.results[0]).toMatchObject({ source: "usda", per: "100 g", macros: { protein_g: 2.7, carbs_g: 28.2, fat_g: 0.3, alcohol_g: 0, kcal: 126 } });
    expect(r.fatsecret).toBeNull();
    expect(fake.state.calls).toEqual([
      { name: "nutrition-facts__search_foods", args: { query: "white rice", sources: ["usda", "menustat"], limit: 8 } },
    ]);
    expect(fake.state.closed).toBe(fake.state.connections);
  });

  it("with include_fatsecret, FatSecret comes back apart: unloggable, attributed, never among the results", async () => {
    const { call } = await memory();
    const r = await call("search_food_database", { query: "white rice", include_fatsecret: true });
    expect(r.results.every((h: any) => h.source !== "fatsecret")).toBe(true);
    expect(r.fatsecret).toMatchObject({
      loggable: false,
      status: "answered",
      attribution: { text: "Powered by fatsecret Platform API", url: "https://platform.fatsecret.com" },
    });
    expect(r.fatsecret.results[0]).toMatchObject({ id: "fatsecret:4501", macros: { protein_g: FS_PROTEIN } });
  });

  it("works on the memory store (staging), and says which grant failed when the database is not reachable", async () => {
    const { call } = await connect({
      version: "t",
      env: { DIET_TRACKER_STORE: "memory" },
      store: new MemoryStore(),
      reach: () => ({ callTool: async (name) => ({ content: [{ type: "text", text: `tool ${name} is not granted` }], isError: true }), close: async () => {} }),
    });
    const r = await call("search_food_database", { query: "rice" });
    expect(r.error).toMatch(/^The food database could not be reached \(nutrition-facts__search_foods\).*not granted/s);
  });

  it("outside strad, names the two variables core injects", async () => {
    const { call } = await connect({ version: "t", env: { DIET_TRACKER_STORE: "memory" }, store: new MemoryStore() });
    expect((await call("search_food_database", { query: "rice" })).error).toMatch(/STRAD_CORE_URL and STRAD_INTERNAL_TOKEN are not set/);
  });

  it("reaches the slug DIET_TRACKER_NUTRITION_SLUG names", async () => {
    const calls: string[] = [];
    const { call } = await connect({
      version: "t",
      env: { DIET_TRACKER_STORE: "memory", DIET_TRACKER_NUTRITION_SLUG: "nutrition-facts-2" },
      store: new MemoryStore(),
      reach: () => ({ callTool: async (name) => (calls.push(name), { content: [{ type: "text", text: "{}" }] }), close: async () => {} }),
    });
    await call("search_food_database", { query: "rice" });
    expect(calls).toEqual(["nutrition-facts-2__search_foods"]);
  });
});

describe("estimate_food", () => {
  it("by food_id: the food's portions in grams and macros, with 100 g first, and a scaled amount", async () => {
    const { call } = await memory();
    const r = await call("estimate_food", { food_id: "usda:169756", quantity: 1.5, unit: "1 cup" });
    expect(r.loggable).toBe(true);
    expect(r.food).toMatchObject({ id: "usda:169756", source: "usda", default_portion: "1 cup" });
    expect(r.food.portions).toEqual([
      { label: "100 g", grams: 100, macros: { protein_g: 2.7, carbs_g: 28.2, fat_g: 0.3, alcohol_g: 0, kcal: 126 } },
      { label: "1 cup", grams: 158, macros: { protein_g: 4.3, carbs_g: 44.6, fat_g: 0.5, alcohol_g: 0, kcal: 200 } },
    ]);
    expect(r.scaled).toMatchObject({ quantity: 1.5, unit: "1 cup", grams: 237, macros: { protein_g: 6.5, carbs_g: 66.9 } });
    const g = await call("estimate_food", { food_id: "usda:169756", quantity: 200, unit: "g" });
    expect(g.scaled).toMatchObject({ grams: 200, macros: { carbs_g: 56.4 } });
  });

  it("by food_id, a MenuStat item with no weight is its own portion", async () => {
    const { call } = await memory();
    const r = await call("estimate_food", { food_id: "menustat:73418" });
    expect(r.food).toMatchObject({ per_100g: null, default_portion: "1 item", portions: [{ label: "1 item", grams: null, macros: { protein_g: 58 } }] });
    expect((await call("estimate_food", { food_id: "menustat:73418", quantity: 100, unit: "g" })).error).toMatch(/cannot be measured in "g"/);
  });

  it("refuses a FatSecret id before calling anything", async () => {
    const { call, fake } = await memory();
    const r = await call("estimate_food", { food_id: "fatsecret:4501" });
    expect(r.error).toMatch(/24 hours/);
    expect(fake.state.calls).toHaveLength(0);
  });

  it("by name: expected from USDA, never nutrition-facts' own range or its FatSecret best", async () => {
    const { call, fake } = await memory();
    const r = await call("estimate_food", { name: "white rice", quantity: 1, unit: "cup" });
    expect(r.estimate.expected).toEqual({ protein_g: 4.3, carbs_g: 44.6, fat_g: 0.4, alcohol_g: 0, kcal: 199 });
    expect(r.estimate.expected_from.id).toBe("usda:169756");
    expect(r.estimate.range.protein_g).toEqual({ low: 4.3, high: 4.3 });
    expect(r.estimate.candidates.every((c: any) => c.source !== "fatsecret")).toBe(true);
    expect(r.fatsecret).toMatchObject({ loggable: false, attribution: { url: "https://platform.fatsecret.com" } });
    expect(r.fatsecret.results[0].macros.protein_g).toBe(FS_PROTEIN);
    expect(fake.state.calls[0]).toEqual({
      name: "nutrition-facts__estimate_components",
      args: { components: [{ name: "white rice", quantity: 1, unit: "cup" }], alternatives: 3 },
    });
  });

  it("by name with only a FatSecret match: nothing to log", async () => {
    const { call } = await memory();
    const r = await call("estimate_food", { name: "mystery bar" });
    expect(r).toMatchObject({ loggable: false, estimate: null });
    expect(r.note).toMatch(/Quick add/);
    expect(r.fatsecret.results).toHaveLength(1);
  });

  it("a restaurant item: the chain's menu first, the kitchen buffer on fat's high", async () => {
    const { call, fake } = await memory();
    const r = await call("estimate_food", { restaurant: "Chipotle", item: "chicken burrito" });
    expect(r.mode).toBe("restaurant");
    expect(r.estimate.expected_from).toMatchObject({ id: "menustat:73418", source: "menustat" });
    expect(r.estimate.expected).toMatchObject({ protein_g: 58, carbs_g: 113, fat_g: 40 });
    // Only the menu item is in range; 15% on fat's high.
    expect(r.estimate.range.fat_g).toEqual({ low: 40, high: 46 });
    expect(r.estimate.range.kcal.high).toBe(r.estimate.expected.kcal + 54);
    expect(fake.state.calls[0].args).toEqual({ restaurant: "Chipotle", item: "chicken burrito", quantity: 1 });
  });

  it("when only FatSecret matched the chain, the generic dish beats a weak menu item, and says so", async () => {
    const { call } = await memory();
    const r = await call("estimate_food", { restaurant: "Chipotle", item: "secret burrito" });
    expect(r.estimate.expected_from.id).toBe("usda:2709");
    expect(r.estimate.flags).toEqual(expect.arrayContaining(["low_confidence_match", "independent_restaurant_estimate"]));
    expect(r.fatsecret.results).toHaveLength(1);
  });

  it("the database's own error reads as the database's, not as a missing grant", async () => {
    const { call } = await memory();
    const r = await call("estimate_food", { food_id: "usda:999" });
    expect(r.error).toBe("The food database said: No food usda:999.");
  });

  it("refuses ambiguous or half-given modes", async () => {
    const { call } = await memory();
    expect((await call("estimate_food", {})).error).toMatch(/exactly one/);
    expect((await call("estimate_food", { food_id: "usda:1", name: "x" })).error).toMatch(/exactly one/);
    expect((await call("estimate_food", { restaurant: "Chipotle" })).error).toMatch(/both restaurant and item/);
    expect((await call("estimate_food", { food_id: "https://x" })).error).toMatch(/USDA or MenuStat id/);
    expect((await call("estimate_food", { food_id: "usda:169756", quantity: 2 })).error).toMatch(/together/);
    expect((await call("estimate_food", { restaurant: "x", item: "y", quantity: 500 })).error).toMatch(/at most 100/);
  });
});

describe("a picked USDA food", () => {
  it("is saved to the library and, the next day, is a one-tap usual at its amount", async () => {
    const fake = fakeNutrition();
    const store = new MemoryStore();
    const today = await connect({ version: "t", env: { DIET_TRACKER_STORE: "memory" }, store, reach: fake.factory, now: () => NOW });
    const food = (await today.call("estimate_food", { food_id: "usda:169756" })).food;
    const cup = food.portions.find((p: any) => p.label === "1 cup");
    // What the app's Add sends (ui/pure.js dbPlan), then one log.
    await today.call("save_food", { id: food.id, name: food.name, serving_label: "1 cup (158 g)", serving_grams: 158, ...cup.macros, source: food.id });
    await today.call("log_entries", { slot: "dinner", items: [{ id: "a1", food_id: food.id, amount: 1.5 }] });

    const tomorrow = await connect({ version: "t", env: { DIET_TRACKER_STORE: "memory" }, store, reach: fake.factory, now: () => new Date("2026-12-01T20:00:00Z") });
    const day = await tomorrow.call("get_day");
    expect(day.slots.dinner.suggestions.usuals[0]).toMatchObject({ ref_id: "usda:169756", amount: 1.5, unit: "serving" });
    // The one tap: log_entries with the usual's ref_id, no amount — and no database call.
    const before = fake.state.calls.length;
    const r = await tomorrow.call("log_entries", { slot: "dinner", items: [{ food_id: "usda:169756" }] });
    expect(r.logged[0]).toMatchObject({ amount: 1.5, grams: 237, carbs_g: 66.9, source: "usda:169756" });
    expect(fake.state.calls.length).toBe(before);
  });
});

/**
 * NO CODE PATH WRITES A FATSECRET VALUE. The app's every write from the
 * database is save_food + log_entries; these drive both, with FatSecret's
 * numbers fetched in the same session, on the memory store and on the sheet,
 * then search every stored cell for anything FatSecret.
 */
describe("FatSecret is never written", () => {
  const fsCell = (v: unknown) => /fat\s*secret|FS ONLY/i.test(String(v)) || v === FS_PROTEIN || v === 999;

  async function everyWritePath(call: (n: string, a?: Record<string, unknown>) => Promise<Record<string, any>>) {
    // Fetch FatSecret evidence, as the app does when "more results" is on.
    const search = await call("search_food_database", { query: "white rice", include_fatsecret: true });
    const fs = search.fatsecret.results[0];
    const name = await call("estimate_food", { name: "white rice", quantity: 1, unit: "cup" });
    const rest = await call("estimate_food", { restaurant: "Chipotle", item: "chicken burrito" });

    // Every way a FatSecret value could be pushed at a write is refused…
    const refusals = [
      await call("estimate_food", { food_id: fs.id }),
      await call("save_food", { id: fs.id, name: fs.name, protein_g: fs.macros.protein_g, carbs_g: 1, fat_g: 1 }),
      await call("save_food", { name: "x", protein_g: 1, carbs_g: 1, fat_g: 1, source: fs.id }),
      await call("save_food", { name: "x", protein_g: 1, carbs_g: 1, fat_g: 1, source: "FatSecret" }),
      await call("log_entries", { slot: "lunch", items: [{ food_id: fs.id }] }),
    ];
    for (const r of refusals) expect(r.error).toBeTruthy();

    // …and what the app does log, from the same session's results, is USDA's and MenuStat's.
    const food = (await call("estimate_food", { food_id: search.results[0].id })).food;
    const cup = food.portions.find((p: any) => p.label === food.default_portion);
    await call("save_food", { id: food.id, name: food.name, serving_label: `${cup.label} (${cup.grams} g)`, serving_grams: cup.grams, ...cup.macros, source: food.id });
    await call("log_entries", { slot: "lunch", items: [{ id: "c1", food_id: food.id, amount: 1 }] });
    await call("save_food", { id: "r1", name: "Chipotle — chicken burrito", kind: "restaurant", ...rest.estimate.expected, source: rest.estimate.expected_from.id });
    await call("log_entries", { slot: "dinner", items: [{ id: "c2", food_id: "r1" }] });
    await call("log_entries", { slot: "snack", items: [{ id: "c3", quick: { ...name.estimate.expected, name: "Rice" } }] });
  }

  it("on the memory store", async () => {
    const { call, store } = await memory();
    await everyWritePath(call);
    const ledger = await store.load();
    const rows = [...ledger.entries.values(), ...ledger.foods.values()];
    expect(rows.length).toBe(5);
    for (const row of rows) for (const v of Object.values(row)) expect(fsCell(v), `${JSON.stringify(row)}`).toBe(false);
  });

  it("on the sheet, cell by cell", async () => {
    const calls: NutritionCall[] = [];
    const fake = fakeReach({ extra: nutritionHandler(calls) });
    const env = { DIET_TRACKER_SPREADSHEET_ID: SPREADSHEET_ID, STRAD_CORE_URL: "http://core", STRAD_INTERNAL_TOKEN: "t" };
    const { call } = await connect({ version: "t", env, reach: fake.factory, now: () => NOW });
    await everyWritePath(call);
    expect(calls.some((c) => c.name.endsWith("search_foods"))).toBe(true);
    const cells = Object.values(fake.state.tabs).flat(2);
    expect(cells.length).toBeGreaterThan(50);
    expect(cells.filter(fsCell)).toEqual([]);
  });

  it("the store guard refuses a row naming FatSecret, whatever built it", () => {
    expect(() => assertNoFatSecret([{ id: "x", source: "fatsecret:1" } as Partial<Food> as Food])).toThrow(/24 hours/);
    expect(() => assertNoFatSecret([{ id: "x", ref_id: "fatsecret:1", source: "" } as Partial<Entry> as Entry])).toThrow(/24 hours/);
    expect(() => assertNoFatSecret([{ id: "usda:1", source: "usda:1" }])).not.toThrow();
  });
});
