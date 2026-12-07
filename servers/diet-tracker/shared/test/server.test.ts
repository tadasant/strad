/**
 * The tools end to end, through a real MCP client over an in-memory
 * transport: once on the memory store, and once on the sheet store over the
 * fake reach client.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { afterEach, describe, expect, it } from "vitest";

import { MemoryStore, TOOL_NAMES, createMCPServer, missingConfig, type Store } from "../src/index.js";
import { fakeReach, SHEETS, SPREADSHEET_ID } from "./fake-reach.js";

const open: Client[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

// 2026-11-30 12:00 in Los Angeles: a Monday lunchtime.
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
  let n = 0;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content[0].text;
    if (r.isError) return { error: text } as Record<string, any>;
    return JSON.parse(text) as Record<string, any>;
  };
  return { client, call, created, nextId: () => `id${++n}` };
}

function memory(store: Store = new MemoryStore()) {
  let n = 0;
  return connect({
    version: "test",
    env: { DIET_TRACKER_STORE: "memory" },
    store,
    now: () => NOW,
    newId: () => `gen${++n}`,
  });
}

describe("tools/list", () => {
  it("lists exactly the eighteen tools, reads marked read-only, the database tools app-only", async () => {
    const { client } = await memory();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["estimate_food", "get_body", "get_day", "get_log", "get_recipe", "import_scale_readings", "log_entries", "log_measurements", "log_photos", "save_food", "save_recipe", "search_food_database", "search_library", "set_goal", "sync_recipes", "sync_scale", "update_body_entry", "update_entry"].sort(),
    );
    expect(TOOL_NAMES).toHaveLength(18);
    const ro = Object.fromEntries(tools.map((t) => [t.name, t.annotations?.readOnlyHint]));
    expect(ro).toEqual({
      get_day: true, get_log: true, search_library: true,
      log_entries: false, update_entry: false, save_food: false, set_goal: false,
      search_food_database: true, estimate_food: true,
      get_recipe: true, sync_recipes: false, save_recipe: false,
      get_body: true, log_measurements: false, log_photos: false, update_body_entry: false,
      import_scale_readings: false, sync_scale: false,
    });
    const visibility = Object.fromEntries(tools.map((t) => [t.name, (t._meta as any)?.ui?.visibility ?? null]));
    expect(visibility.search_food_database).toEqual(["app"]);
    expect(visibility.estimate_food).toEqual(["app"]);
    expect(visibility.get_day).toBeNull();
  });

  it("lists with no configuration at all, and every call names what is missing", async () => {
    const { client, call, created } = await connect({ version: "t", env: {} });
    expect((await client.listTools()).tools).toHaveLength(18);
    expect(created.missing).toEqual(["DIET_TRACKER_SPREADSHEET_ID", "STRAD_CORE_URL", "STRAD_INTERNAL_TOKEN"]);
    expect((await call("get_day")).error).toMatch(/DIET_TRACKER_SPREADSHEET_ID is not set/);
  });

  it("with a spreadsheet but outside strad, a call names the two variables core injects", async () => {
    const { call } = await connect({ version: "t", env: { DIET_TRACKER_SPREADSHEET_ID: "abc" } });
    expect((await call("get_day")).error).toMatch(/STRAD_CORE_URL and STRAD_INTERNAL_TOKEN are not set/);
    expect(missingConfig({ DIET_TRACKER_STORE: "memory" })).toEqual([]);
    // Present but unusable counts as missing, so the mount reports degraded.
    expect(missingConfig({ DIET_TRACKER_STORE: "memory", DIET_TRACKER_TZ: "Mars/Olympus" })).toEqual(["DIET_TRACKER_TZ"]);
    expect(
      missingConfig({ DIET_TRACKER_SPREADSHEET_ID: "https://docs.google.com/spreadsheets/d/x/edit", STRAD_CORE_URL: "u", STRAD_INTERNAL_TOKEN: "t" }),
    ).toEqual(["DIET_TRACKER_SPREADSHEET_ID"]);
  });
});

describe("the diary on the memory store", () => {
  it("says it is not durable", async () => {
    const { call } = await memory();
    const day = await call("get_day");
    expect(day).toMatchObject({ store: "memory", durable: false, date: "2026-11-30", today: "2026-11-30", current_slot: "lunch" });
    expect(day.warning).toMatch(/restart/);
  });

  it("save a food, set a goal, log it, and the day adds up", async () => {
    const { call } = await memory();
    const saved = await call("save_food", {
      name: "Greek yogurt", serving_label: "170 g", serving_grams: 170, protein_g: 17, carbs_g: 6, fat_g: 0,
    });
    expect(saved.created).toBe(true);
    const id = saved.food.id;
    await call("set_goal", { protein_g: 160, carbs_g: 220, fat_g: 75, alcohol_g: 14 });

    const logged = await call("log_entries", { slot: "breakfast", items: [{ id: "c1", food_id: id, amount: 340, unit: "g" }] });
    expect(logged.logged[0]).toMatchObject({ id: "c1", amount: 340, unit: "g", grams: 340, protein_g: 34, carbs_g: 12, kcal: 184 });

    const day = await call("get_day");
    expect(day.totals).toMatchObject({ protein_g: 34, carbs_g: 12, fat_g: 0, kcal: 184 });
    expect(day.remaining).toMatchObject({ protein_g: 126 });
    expect(day.goal).toMatchObject({ effective_from: "2026-11-30", protein_g: 160 });
  });

  it("log_entries is idempotent on an item id: a retry logs nothing twice", async () => {
    const { call } = await memory();
    const q = { protein_g: 30, carbs_g: 40, fat_g: 10 };
    await call("log_entries", { slot: "lunch", items: [{ id: "x1", quick: q }] });
    const retry = await call("log_entries", { slot: "lunch", items: [{ id: "x1", quick: q }, { id: "x2", quick: q }] });
    expect(retry.logged.map((e: any) => e.id)).toEqual(["x2"]);
    expect(retry.already_logged.map((e: any) => e.id)).toEqual(["x1"]);
    expect(retry.day_totals.protein_g).toBe(60);
  });

  it("logs at the last amount when none is given, and suggests yesterday's meal", async () => {
    const store = new MemoryStore();
    const yesterday = await connect({ version: "t", env: { DIET_TRACKER_STORE: "memory" }, store, now: () => new Date("2026-11-29T20:00:00Z") });
    const f = await yesterday.call("save_food", { id: "oats", name: "Oats", serving_grams: 40, protein_g: 5, carbs_g: 27, fat_g: 3 });
    expect(f.food.id).toBe("oats");
    await yesterday.call("log_entries", { slot: "breakfast", items: [{ food_id: "oats", amount: 60, unit: "g" }] });

    const { call } = await memory(store);
    const day = await call("get_day");
    expect(day.slots.breakfast.suggestions.repeat).toMatchObject({ date: "2026-11-29" });
    expect(day.slots.breakfast.suggestions.usuals[0]).toMatchObject({ ref_id: "oats", amount: 60, unit: "g" });
    const again = await call("log_entries", { slot: "breakfast", items: [{ food_id: "oats" }] });
    expect(again.logged[0]).toMatchObject({ amount: 60, unit: "g", protein_g: 7.5 });

    const copied = await call("log_entries", { slot: "snack", copy_from: { date: "2026-11-29", slot: "breakfast" } });
    expect(copied.logged).toHaveLength(1);
    expect(copied.logged[0]).toMatchObject({ date: "2026-11-30", slot: "snack", protein_g: 7.5 });
  });

  it("update_entry rescales, moves, deletes and undoes — each as a new revision", async () => {
    const { call } = await memory();
    await call("save_food", { id: "rice", name: "Rice", serving_grams: 150, protein_g: 4, carbs_g: 45, fat_g: 0.5 });
    await call("log_entries", { slot: "dinner", items: [{ id: "r", food_id: "rice", amount: 1 }] });

    let u = await call("update_entry", { id: "r", amount: 2 });
    expect(u.entry).toMatchObject({ rev: 2, amount: 2, carbs_g: 90, grams: 300 });
    u = await call("update_entry", { id: "r", unit: "g", amount: 75 });
    expect(u.entry).toMatchObject({ rev: 3, amount: 75, unit: "g", carbs_g: 22.5 });
    u = await call("update_entry", { id: "r", slot: "lunch", date: "2026-11-29" });
    expect(u.entry).toMatchObject({ slot: "lunch", date: "2026-11-29" });

    u = await call("update_entry", { id: "r", deleted: true });
    expect(u.entry.deleted).toBe(true);
    let log = await call("get_log", { from: "2026-11-29", to: "2026-11-30" });
    expect(log.summary.days_logged).toBe(0);
    await call("update_entry", { id: "r", deleted: false });
    log = await call("get_log", { from: "2026-11-29", to: "2026-11-30" });
    expect(log.days[0].totals.carbs_g).toBe(22.5);

    u = await call("update_entry", { id: "r", macros: { protein_g: 1, carbs_g: 2, fat_g: 3, alcohol_g: 0 } });
    expect(u.entry).toMatchObject({ protein_g: 1, carbs_g: 2, fat_g: 3, kcal: 39, rev: 7 });
  });

  it("an amount with no unit means servings, not the last-used unit; ml is for drinks", async () => {
    const { call } = await memory();
    await call("save_food", { id: "oats", name: "Oats", serving_grams: 40, protein_g: 5, carbs_g: 27, fat_g: 3 });
    await call("log_entries", { slot: "breakfast", items: [{ food_id: "oats", amount: 80, unit: "g" }] });
    const r = await call("log_entries", { slot: "breakfast", items: [{ food_id: "oats", amount: 2 }] });
    expect(r.logged[0]).toMatchObject({ amount: 2, unit: "serving", grams: 80, protein_g: 10 });
    expect((await call("log_entries", { slot: "breakfast", items: [{ food_id: "oats", amount: 100, unit: "ml" }] })).error).toMatch(/ml is for drinks/);
  });

  it("update_entry converts servings to grams through the food when the entry recorded no weight", async () => {
    const store = new MemoryStore();
    const { call } = await memory(store);
    await call("save_food", { id: "rice", name: "Rice", protein_g: 4, carbs_g: 45, fat_g: 0.5 });
    await call("log_entries", { slot: "dinner", items: [{ id: "r", food_id: "rice", amount: 2 }] });
    // The food learns its serving size after the entry was logged.
    await call("save_food", { id: "rice", serving_grams: 150 });
    const u = await call("update_entry", { id: "r", unit: "g", amount: 150 });
    expect(u.entry).toMatchObject({ amount: 150, unit: "g", grams: 150, carbs_g: 45 });
  });

  it("save_food clears a serving size with null", async () => {
    const { call } = await memory();
    await call("save_food", { id: "x", name: "X", serving_grams: 100, protein_g: 1, carbs_g: 1, fat_g: 1 });
    const r = await call("save_food", { id: "x", serving_grams: null });
    expect(r.food.serving_grams).toBeNull();
  });

  it("refuses to save a FatSecret value", async () => {
    const { call } = await memory();
    const r = await call("save_food", { name: "x", protein_g: 1, carbs_g: 1, fat_g: 1, source: "fatsecret:123" });
    expect(r.error).toMatch(/24 hours/);
    expect((await call("search_library")).total).toBe(0);
  });

  it("save_food edits in place by id, keeping what was not passed; archived hides it", async () => {
    const { call } = await memory();
    await call("save_food", { id: "b", name: "Beer", kind: "drink", serving_grams: 355, protein_g: 1.6, carbs_g: 13, fat_g: 0, alcohol_g: 14 });
    const edited = await call("save_food", { id: "b", carbs_g: 12 });
    expect(edited.created).toBe(false);
    expect(edited.food).toMatchObject({ name: "Beer", kind: "drink", per_serving: { carbs_g: 12, alcohol_g: 14 } });
    expect((await call("search_library", { query: "bee" })).items).toHaveLength(1);
    expect((await call("search_library", { kind: "food" })).items).toHaveLength(0);
    await call("save_food", { id: "b", archived: true });
    expect((await call("search_library")).items).toHaveLength(0);
    expect((await call("search_library", { include_archived: true })).items).toHaveLength(1);
  });

  it("refuses bad input with a message that says what to do", async () => {
    const { call } = await memory();
    expect((await call("log_entries", { slot: "brunch", items: [] })).error).toMatch(/slot must be one of/);
    expect((await call("log_entries", { slot: "lunch", items: [{ food_id: "nope" }] })).error).toMatch(/search_library/);
    expect((await call("get_log", { from: "2026-01-01", to: "2027-06-01" })).error).toMatch(/at most 366/);
    expect((await call("get_log", { from: "2026-02-30", to: "2026-03-01" })).error).toMatch(/YYYY-MM-DD/);
    expect((await call("update_entry", { id: "nope", amount: 1 })).error).toMatch(/No entry/);
  });
});

describe("the diary on the sheet store, through the fake reach client", () => {
  it("writes and reads the sheet, and only through the granted tools", async () => {
    const fake = fakeReach({});
    const env = { DIET_TRACKER_SPREADSHEET_ID: SPREADSHEET_ID, STRAD_CORE_URL: "http://core", STRAD_INTERNAL_TOKEN: "t" };
    const { call, created } = await connect({ version: "t", env, reach: fake.factory, now: () => NOW });
    expect(created.missing).toEqual([]);

    const day0 = await call("get_day");
    expect(day0).toMatchObject({ store: "sheet", durable: true });
    await call("set_goal", { protein_g: 160, carbs_g: 220, fat_g: 75, alcohol_g: 14 });
    await call("save_food", { id: "eggs", name: "Eggs", protein_g: 12, carbs_g: 1, fat_g: 10 });
    await call("log_entries", { slot: "breakfast", items: [{ id: "e1", food_id: "eggs", amount: 2 }] });
    await call("update_entry", { id: "e1", deleted: true });

    const ids = fake.state.tabs.Entries.slice(1).map((r) => r[0]);
    expect(ids).toEqual(["e1", "e1"]); // a log row and its tombstone
    const day = await call("get_day");
    expect(day.totals.protein_g).toBe(0);

    const tools = new Set(fake.state.calls.map((c) => c.name));
    expect([...tools].sort()).toEqual(
      ["add_sheet", "append_sheet_rows", "get_sheet_values", "update_sheet_values"].map((t) => `${SHEETS}__${t}`).sort(),
    );
    // Every call's connection was closed.
    expect(fake.state.closed).toBe(fake.state.connections);
  });

  it("a refused grant comes back saying so", async () => {
    const env = { DIET_TRACKER_SPREADSHEET_ID: "OTHER", STRAD_CORE_URL: "http://core", STRAD_INTERNAL_TOKEN: "t" };
    const fake = fakeReach({});
    const { call } = await connect({ version: "t", env, reach: fake.factory });
    const r = await call("get_day");
    expect(r.error).toMatch(/could not be reached.*pinned/s);
  });
});
