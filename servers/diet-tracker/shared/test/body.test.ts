/**
 * The body log: the fold, the read view (daily weight, weekly averages, tape
 * measurements, photo sets), and the four tools end to end through a real MCP
 * client, on the memory store and on the sheet store over the fake reach client.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { afterEach, describe, expect, it } from "vitest";

import {
  COLUMNS,
  Ledger,
  MemoryStore,
  SheetStore,
  bodyView,
  convertWeight,
  createMCPServer,
  measurementFromRecord,
  photoFromRecord,
  timeCell,
  weekStartOf,
  type Measurement,
  type Photo,
} from "../src/index.js";
import { fakeReach, SHEETS, SPREADSHEET_ID } from "./fake-reach.js";

let seq = 0;
function m(p: Partial<Measurement> & { date: string; value: number }): Measurement {
  seq += 1;
  return {
    id: p.id ?? `m${seq}`,
    rev: p.rev ?? 1,
    date: p.date,
    time: p.time ?? "",
    metric: p.metric ?? "weight",
    value: p.value,
    unit: p.unit ?? "kg",
    source: p.source ?? "manual",
    note: p.note ?? "",
    deleted: p.deleted ?? false,
    written_at: p.written_at ?? `2026-01-01T00:00:00.${String(seq).padStart(3, "0")}Z`,
    written_by: p.written_by ?? "mcp",
  };
}
function photo(p: Partial<Photo> & { date: string; pose: Photo["pose"] }): Photo {
  seq += 1;
  return {
    id: p.id ?? `p${seq}`,
    rev: p.rev ?? 1,
    date: p.date,
    pose: p.pose,
    link: p.link ?? "https://example.com/x.jpg",
    note: "",
    deleted: p.deleted ?? false,
    written_at: p.written_at ?? `2026-01-01T00:00:00.${String(seq).padStart(3, "0")}Z`,
    written_by: "mcp",
  };
}
function ledgerOf(ms: Measurement[], ps: Photo[] = []): Ledger {
  const l = new Ledger();
  for (const x of ms) l.applyMeasurement(x);
  for (const x of ps) l.applyPhoto(x);
  return l;
}

describe("the fold and the records", () => {
  it("an id's highest rev wins, and a tombstone hides it", () => {
    const l = ledgerOf([m({ id: "a", date: "2026-11-30", value: 80 }), m({ id: "a", rev: 2, date: "2026-11-30", value: 81 }), m({ id: "b", date: "2026-11-30", value: 90 }), m({ id: "b", rev: 2, date: "2026-11-30", value: 90, deleted: true })]);
    expect(l.liveMeasurements().map((x) => [x.id, x.value])).toEqual([["a", 81]]);
  });

  it("reads a hand-edited row leniently, and refuses one it cannot trust", () => {
    expect(measurementFromRecord({ id: "a", date: 46356, metric: "Weight", value: "180.2", unit: "LB", time: 0.3 })).toMatchObject({
      date: "2026-11-30", metric: "weight", value: 180.2, unit: "lb", time: "07:12",
    });
    // body fat is percent whatever the cell says
    expect(measurementFromRecord({ id: "a", date: "2026-11-30", metric: "body_fat", value: 18 })?.unit).toBe("%");
    // a weight with no unit, a tape measurement in kg, a zero, an unknown metric
    expect(measurementFromRecord({ id: "a", date: "2026-11-30", metric: "weight", value: 80 })).toBeNull();
    expect(measurementFromRecord({ id: "a", date: "2026-11-30", metric: "waist", value: 80, unit: "kg" })).toBeNull();
    expect(measurementFromRecord({ id: "a", date: "2026-11-30", metric: "weight", value: 0, unit: "kg" })).toBeNull();
    expect(measurementFromRecord({ id: "a", date: "2026-11-30", metric: "bmi", value: 22, unit: "kg" })).toBeNull();
    expect(photoFromRecord({ id: "p", date: "2026-11-30", pose: "Front", link: "https://x" })?.pose).toBe("front");
    expect(photoFromRecord({ id: "p", date: "2026-11-30", pose: "front", link: "" })).toBeNull();
    expect(timeCell("7:05")).toBe("07:05");
    expect(timeCell("25:00")).toBe("");
  });
});

describe("bodyView", () => {
  it("a day's weight is the mean of its weigh-ins; a week's is the mean of its days", () => {
    const l = ledgerOf([
      // Monday 2026-11-23: weighed twice
      m({ date: "2026-11-23", value: 80, time: "07:00" }),
      m({ date: "2026-11-23", value: 82, time: "21:00" }),
      m({ date: "2026-11-25", value: 80 }),
      // the next week
      m({ date: "2026-11-30", value: 79 }),
      m({ date: "2026-12-02", value: 79.4 }),
    ]);
    const v = bodyView(l, "2026-11-23", "2026-12-06");
    expect(v.days.map((d) => [d.date, d.weight, d.weigh_ins])).toEqual([
      ["2026-11-23", 81, 2], ["2026-11-25", 80, 1], ["2026-11-30", 79, 1], ["2026-12-02", 79.4, 1],
    ]);
    // readings listed in time order
    expect(v.days[0].records.map((r) => r.time)).toEqual(["07:00", "21:00"]);
    expect(v.weeks.map((w) => [w.week_start, w.days_weighed, w.average_weight, w.change_vs_previous_week])).toEqual([
      ["2026-11-23", 2, 80.5, null],
      ["2026-11-30", 2, 79.2, -1.3],
    ]);
    expect(v.summary).toMatchObject({
      days_weighed: 4,
      first_weight: { date: "2026-11-23", weight: 81 },
      last_weight: { date: "2026-12-02", weight: 79.4 },
      change: -1.6,
      weekly_average_change: -1.3,
    });
  });

  it("invents nothing: an empty week is listed with null, and a change skips it", () => {
    const l = ledgerOf([m({ date: "2026-11-16", value: 80 }), m({ date: "2026-11-30", value: 79 })]);
    const v = bodyView(l, "2026-11-16", "2026-12-06");
    expect(v.weeks.map((w) => [w.week_start, w.average_weight, w.change_vs_previous_week])).toEqual([
      ["2026-11-16", 80, null],
      ["2026-11-23", null, null],
      ["2026-11-30", 79, -1],
    ]);
    expect(v.days).toHaveLength(2);
    expect(bodyView(new Ledger(), "2026-11-16", "2026-11-22").summary).toMatchObject({ days_weighed: 0, change: null, average_weight: null, first_weight: null });
  });

  it("marks a week the range cuts as partial, and honours week_start", () => {
    const v = bodyView(new Ledger(), "2026-11-25", "2026-12-01");
    expect(v.weeks.map((w) => [w.week_start, w.partial ?? false])).toEqual([["2026-11-23", true], ["2026-11-30", true]]);
    expect(weekStartOf("2026-12-02", "monday")).toBe("2026-11-30");
    expect(weekStartOf("2026-12-02", "sunday")).toBe("2026-11-29");
    expect(weekStartOf("2026-11-29", "sunday")).toBe("2026-11-29");
    expect(bodyView(new Ledger(), "2026-11-29", "2026-12-05", { weekStart: "sunday" }).weeks).toHaveLength(1);
  });

  it("stores the unit given and converts on the way out, defaulting to the latest weigh-in's unit", () => {
    const l = ledgerOf([m({ date: "2026-11-23", value: 80, unit: "kg" }), m({ date: "2026-11-24", value: 176, unit: "lb" })]);
    const v = bodyView(l, "2026-11-23", "2026-11-24");
    expect(v.units.weight).toBe("lb");
    expect(v.days[0].weight).toBe(176.4);
    expect(v.days[0].records[0].recorded).toEqual({ value: 80, unit: "kg" });
    expect(v.days[1].records[0].recorded).toBeUndefined();
    const kg = bodyView(l, "2026-11-23", "2026-11-24", { units: { weight: "kg" } });
    expect(kg.days[1].weight).toBe(79.8);
    expect(convertWeight(1, "lb", "kg")).toBeCloseTo(0.45359237);
  });

  it("tape measurements: latest in the week, converted; body fat averaged", () => {
    const l = ledgerOf([
      m({ date: "2026-11-23", metric: "waist", value: 90, unit: "cm" }),
      m({ date: "2026-11-26", metric: "waist", value: 35, unit: "in" }),
      m({ date: "2026-11-23", metric: "body_fat", value: 20, unit: "%" }),
      m({ date: "2026-11-24", metric: "body_fat", value: 19, unit: "%" }),
    ]);
    const v = bodyView(l, "2026-11-23", "2026-11-29");
    expect(v.units.length).toBe("in");
    expect(v.weeks[0].measurements).toEqual({ waist: { value: 35, date: "2026-11-26" } });
    expect(v.weeks[0].average_body_fat_pct).toBe(19.5);
    expect(v.days[0].measurements).toEqual({ waist: 35.4 });
    expect(v.summary.latest_measurements).toEqual({ waist: { value: 35, date: "2026-11-26" } });
    expect(v.weeks[0].average_weight).toBeNull();
  });

  it("a week's photo set is complete with all three poses; deleted photos do not count", () => {
    const l = ledgerOf([], [
      photo({ date: "2026-11-29", pose: "front" }),
      photo({ date: "2026-11-29", pose: "side" }),
      photo({ id: "b1", date: "2026-11-29", pose: "back" }),
      photo({ date: "2026-12-06", pose: "front" }),
      photo({ date: "2026-12-06", pose: "side" }),
      photo({ id: "b2", date: "2026-12-06", pose: "back" }),
      photo({ id: "b2", rev: 2, date: "2026-12-06", pose: "back", deleted: true }),
    ]);
    const v = bodyView(l, "2026-11-23", "2026-12-06");
    expect(v.weeks.map((w) => w.photos)).toEqual([
      { front: true, side: true, back: true, complete: true, count: 3 },
      { front: true, side: true, back: false, complete: false, count: 2 },
    ]);
    expect(v.summary.weeks_with_complete_photos).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The tools

const open: Client[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

// 2026-11-30 12:00 in Los Angeles: a Monday.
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
    const text = r.content[0].text;
    if (r.isError) return { error: text } as Record<string, any>;
    return JSON.parse(text) as Record<string, any>;
  };
  return { client, call };
}

function memory() {
  let n = 0;
  return connect({ version: "t", env: { DIET_TRACKER_STORE: "memory" }, store: new MemoryStore(), now: () => NOW, newId: () => `gen${++n}` });
}

describe("log_measurements", () => {
  it("records weigh-ins and body fat, defaults the date to today, and is idempotent on id", async () => {
    const { call } = await memory();
    const r = await call("log_measurements", {
      readings: [{ id: "w1", metric: "weight", value: 82.4, unit: "kg", time: "07:10" }, { id: "f1", metric: "body_fat", value: 18.2 }],
      source: "scale",
    });
    expect(r).toMatchObject({ date: "2026-11-30", durable: false, day: { weight: 82.4, weigh_ins: 1, body_fat_pct: 18.2 } });
    expect(r.logged.map((x: any) => [x.id, x.metric, x.value, x.unit, x.time, x.source])).toEqual([
      ["w1", "weight", 82.4, "kg", "07:10", "scale"],
      ["f1", "body_fat", 18.2, "%", null, "scale"],
    ]);
    const again = await call("log_measurements", { readings: [{ id: "w1", metric: "weight", value: 82.4, unit: "kg" }] });
    expect(again.logged).toEqual([]);
    expect(again.already_logged.map((x: any) => x.id)).toEqual(["w1"]);
    const second = await call("log_measurements", { readings: [{ metric: "weight", value: 83, unit: "kg", time: "21:00" }] });
    expect(second.day).toMatchObject({ weight: 82.7, weigh_ins: 2 });
  });

  it("refuses what it would have to guess, and writes nothing from a bad batch", async () => {
    const { call } = await memory();
    expect((await call("log_measurements", { readings: [{ metric: "weight", value: 82 }] })).error).toMatch(/unit is required for weight: one of kg, lb/);
    expect((await call("log_measurements", { readings: [{ metric: "waist", value: 90, unit: "kg" }] })).error).toMatch(/unit for waist must be one of cm, in/);
    expect((await call("log_measurements", { readings: [{ metric: "body_fat", value: 120 }] })).error).toMatch(/under 100/);
    expect((await call("log_measurements", { readings: [{ metric: "weight", value: 80, unit: "kg", time: "7am" }] })).error).toMatch(/HH:MM/);
    expect(
      (await call("log_measurements", { readings: [{ metric: "weight", value: 80, unit: "kg" }, { metric: "weight", value: -1, unit: "kg" }] })).error,
    ).toBeTruthy();
    const body = await call("get_body", { from: "2026-11-30", to: "2026-11-30" });
    expect(body.days).toEqual([]);
  });
});

describe("log_photos, update_body_entry and get_body", () => {
  it("records a weekly set by link, reports it per week, and edits through revisions", async () => {
    const { call } = await memory();
    const link = (n: string) => `https://drive.google.com/file/d/${n}/view`;
    const r = await call("log_photos", {
      date: "2026-11-29",
      photos: [{ id: "pf", pose: "front", link: link("a") }, { id: "ps", pose: "side", link: link("b") }, { id: "pb", pose: "back", link: link("c") }],
    });
    expect(r.day_photos).toEqual({ front: true, side: true, back: true, complete: true, count: 3 });
    expect((await call("log_photos", { photos: [{ pose: "front", link: "data:image/jpeg;base64,AAAA" }] })).error).toMatch(/https URL/);
    expect((await call("log_photos", { photos: [{ pose: "selfie", link: link("d") }] })).error).toMatch(/pose must be one of front, side, back/);

    await call("log_measurements", { date: "2026-11-24", readings: [{ id: "w", metric: "weight", value: 180, unit: "lb" }, { id: "t", metric: "waist", value: 34, unit: "in" }] });
    await call("log_measurements", { date: "2026-12-01", readings: [{ metric: "weight", value: 178.6, unit: "lb" }] });

    // A photo moved to the next week, and a weigh-in corrected.
    const moved = await call("update_body_entry", { id: "pb", date: "2026-11-30" });
    expect(moved.photo).toMatchObject({ id: "pb", rev: 2, date: "2026-11-30" });
    const fixed = await call("update_body_entry", { id: "w", value: 179.2 });
    expect(fixed.measurement).toMatchObject({ id: "w", rev: 2, value: 179.2, unit: "lb" });
    expect((await call("update_body_entry", { id: "w", link: link("x") })).error).toMatch(/is a measurement/);
    expect((await call("update_body_entry", { id: "pf", value: 3 })).error).toMatch(/is a photo/);
    expect((await call("update_body_entry", { id: "nope", deleted: true })).error).toMatch(/No measurement or photo/);

    const body = await call("get_body", { from: "2026-11-23", to: "2026-12-06" });
    expect(body.units).toEqual({ weight: "lb", length: "in", body_fat: "%" });
    expect(body.weeks.map((w: any) => [w.week_start, w.average_weight, w.change_vs_previous_week, w.photos.complete])).toEqual([
      ["2026-11-23", 179.2, null, false],
      ["2026-11-30", 178.6, -0.6, false],
    ]);
    expect(body.weeks[0].measurements).toEqual({ waist: { value: 34, date: "2026-11-24" } });
    // Undo the move: the set is whole again.
    await call("update_body_entry", { id: "pb", date: "2026-11-29" });
    const again = await call("get_body", { from: "2026-11-23", to: "2026-11-29", weight_unit: "kg", length_unit: "cm" });
    expect(again.weeks[0].photos.complete).toBe(true);
    expect(again.weeks[0].average_weight).toBe(81.3);
    expect(again.weeks[0].measurements.waist.value).toBe(86.4);
    // Delete, then undo.
    await call("update_body_entry", { id: "w", deleted: true });
    expect((await call("get_body", { from: "2026-11-24", to: "2026-11-24" })).days[0].weight).toBeNull();
    await call("update_body_entry", { id: "w", deleted: false });
    expect((await call("get_body", { from: "2026-11-24", to: "2026-11-24" })).days[0].weight).toBe(179.2);
  });

  it("bounds the range like get_log", async () => {
    const { call } = await memory();
    expect((await call("get_body", { from: "2025-01-01", to: "2026-11-30" })).error).toMatch(/at most 366/);
    expect((await call("get_body", { from: "2026-11-30", to: "2026-11-01" })).error).toMatch(/before/);
  });
});

describe("the body log on the sheet store", () => {
  it("creates its two tabs, appends RAW rows, and folds them back after a full re-read", async () => {
    const fake = fakeReach({});
    const env = { DIET_TRACKER_SPREADSHEET_ID: SPREADSHEET_ID, STRAD_CORE_URL: "http://core", STRAD_INTERNAL_TOKEN: "t" };
    const { call } = await connect({ version: "t", env, reach: fake.factory, now: () => NOW });
    await call("log_measurements", { readings: [{ id: "w1", metric: "weight", value: 82.4, unit: "kg", time: "07:10" }] });
    await call("log_photos", { photos: [{ id: "p1", pose: "front", link: "https://drive.google.com/file/d/a/view" }] });
    await call("update_body_entry", { id: "w1", value: 82.1 });

    expect(fake.state.tabs.Measurements[0]).toEqual([...COLUMNS.Measurements]);
    expect(fake.state.tabs.Photos[0]).toEqual([...COLUMNS.Photos]);
    const col = (h: string) => COLUMNS.Measurements.indexOf(h as never);
    expect(fake.state.tabs.Measurements.slice(1).map((r) => [r[col("id")], r[col("rev")], r[col("value")], r[col("time")]])).toEqual([
      ["w1", 1, 82.4, "07:10"],
      ["w1", 2, 82.1, "07:10"],
    ]);
    const appends = fake.state.calls.filter((c) => c.name === `${SHEETS}__append_sheet_rows`);
    for (const a of appends) expect(a.args.value_input_option).toBe("RAW");

    // A cold store reads the tabs back.
    const store = new SheetStore({ targets: { spreadsheetId: SPREADSHEET_ID, sheetsSlug: SHEETS }, reach: fake.factory });
    const s = store.session();
    const ledger = await s.load();
    await s.close();
    expect(ledger.liveMeasurements().map((x) => [x.id, x.value])).toEqual([["w1", 82.1]]);
    expect(ledger.livePhotos().map((x) => [x.id, x.pose])).toEqual([["p1", "front"]]);
  });
});

describe("review fixes", () => {
  it("refuses an implausible reading, and an id that belongs to the other kind of record", async () => {
    const { call } = await memory();
    expect((await call("log_measurements", { readings: [{ metric: "weight", value: 824, unit: "kg" }] })).error).toMatch(/not a plausible weight; it must be under 700 kg/);
    expect((await call("log_measurements", { readings: [{ metric: "waist", value: 330, unit: "cm" }] })).error).toMatch(/under 300 cm/);
    expect((await call("log_measurements", { readings: [{ metric: "weight", value: 181.6, unit: "lb" }] })).error).toBeUndefined();
    await call("log_photos", { photos: [{ id: "x1", pose: "front", link: "https://example.com/a.jpg" }] });
    expect((await call("log_measurements", { readings: [{ id: "x1", metric: "weight", value: 80, unit: "kg" }] })).error).toMatch(/already a photo's id/);
    await call("log_measurements", { readings: [{ id: "m1", metric: "weight", value: 80, unit: "kg", time: "07:00" }] });
    expect((await call("log_photos", { photos: [{ id: "m1", pose: "side", link: "https://example.com/b.jpg" }] })).error).toMatch(/already a measurement's id/);
    // An empty time clears it, like null.
    expect((await call("update_body_entry", { id: "m1", time: "" })).measurement.time).toBeNull();
  });

  it("a warm call picks up a body row another writer appended, without a full re-read", async () => {
    const fake = fakeReach({});
    let clock = 1_000_000;
    const store = new SheetStore({ targets: fake.targets, reach: fake.factory, now: () => clock });
    const load = async () => {
      const s = store.session();
      try { return await s.load(); } finally { await s.close(); }
    };
    await load();
    const row = (r: Record<string, unknown>) => COLUMNS.Measurements.map((h) => (r[h] === undefined ? "" : r[h]));
    fake.state.tabs.Measurements.push(row({ id: "w", rev: 1, date: "2026-11-30", metric: "weight", value: 80, unit: "kg" }) as never);
    fake.state.tabs.Photos.push(COLUMNS.Photos.map((h) => ({ id: "p", rev: 1, date: "2026-11-30", pose: "back", link: "https://example.com/p.jpg" } as Record<string, unknown>)[h] ?? "") as never);
    clock += 1000;
    fake.state.calls.length = 0;
    const ledger = await load();
    expect(fake.state.calls.map((c) => c.args.range)).not.toContain("'Measurements'");
    expect(ledger.measurements.get("w")?.value).toBe(80);
    expect(ledger.photos.get("p")?.pose).toBe("back");
  });

  it("adds only the two body tabs to a sheet that predates them, and its diary folds unchanged", async () => {
    const E = COLUMNS.Entries as readonly string[];
    const fake = fakeReach({
      tabs: {
        Entries: [[...E], E.map((h) => ({ id: "a", rev: 1, date: "2026-11-30", slot: "lunch", protein_g: 30 } as Record<string, unknown>)[h] ?? "")],
        Foods: [[...COLUMNS.Foods]],
        Recipes: [[...COLUMNS.Recipes]],
        RecipeIngredients: [[...COLUMNS.RecipeIngredients]],
        Goals: [[...COLUMNS.Goals]],
        Meta: [["key", "value"], ["schema_version", "1"]],
      } as never,
    });
    const store = new SheetStore({ targets: fake.targets, reach: fake.factory });
    const s = store.session();
    const ledger = await s.load();
    await s.close();
    expect(fake.state.calls.filter((c) => c.name === `${SHEETS}__add_sheet`).map((c) => c.args.title).sort()).toEqual(["Measurements", "Photos"]);
    expect(fake.state.tabs.Measurements[0]).toEqual([...COLUMNS.Measurements]);
    expect(ledger.live().map((e) => [e.id, e.protein_g])).toEqual([["a", 30]]);
    // Only the two new tabs got a header; the existing ones were complete, and Meta keeps its one row.
    const headerWrites = fake.state.calls.filter((c) => c.name === `${SHEETS}__update_sheet_values`).map((c) => String(c.args.range).split("!")[0]);
    expect(headerWrites.sort()).toEqual(["'Measurements'", "'Photos'"]);
    expect(fake.state.tabs.Meta).toHaveLength(2);
  });
});

describe("import_scale_readings", () => {
  // Three mornings of a Yunmai scale, as an iOS Shortcut formats Apple Health samples.
  const week = [
    { taken_at: "2026-11-28T07:05:11-08:00", metric: "weight", value: 181.4, unit: "lb" },
    { taken_at: "2026-11-28T07:05:11-08:00", metric: "body_fat", value: 21.3, unit: "%" },
    { taken_at: "2026-11-29T07:12:40-08:00", metric: "weight", value: 180.6, unit: "lb" },
    { taken_at: "2026-11-30T06:58:02-08:00", metric: "weight", value: 180.2, unit: "lb" },
  ];

  it("files each reading under its own clock, keyed on source, metric and instant, and is idempotent", async () => {
    const { call } = await memory();
    const r = await call("import_scale_readings", { source: "yunmai", readings: week });
    expect(r.rejected).toEqual([]);
    expect(r.imported.map((x: any) => [x.id, x.date, x.time, x.metric, x.value, x.unit, x.source])).toEqual([
      ["yunmai:weight:20261128T150511Z", "2026-11-28", "07:05", "weight", 181.4, "lb", "yunmai"],
      ["yunmai:body_fat:20261128T150511Z", "2026-11-28", "07:05", "body_fat", 21.3, "%", "yunmai"],
      ["yunmai:weight:20261129T151240Z", "2026-11-29", "07:12", "weight", 180.6, "lb", "yunmai"],
      ["yunmai:weight:20261130T145802Z", "2026-11-30", "06:58", "weight", 180.2, "lb", "yunmai"],
    ]);
    expect(r.days).toEqual([
      { date: "2026-11-28", weight: 181.4, weigh_ins: 1, body_fat_pct: 21.3 },
      { date: "2026-11-29", weight: 180.6, weigh_ins: 1, body_fat_pct: null },
      { date: "2026-11-30", weight: 180.2, weigh_ins: 1, body_fat_pct: null },
    ]);

    // The next morning's Shortcut re-sends the whole fortnight: nothing doubles.
    const again = await call("import_scale_readings", { source: "yunmai", readings: [...week, week[0]] });
    expect(again.imported).toEqual([]);
    expect(again.already_imported).toHaveLength(4);
    expect(again.days).toEqual([]);

    // get_body's weekly average is the scale's, untouched.
    const body = await call("get_body", { from: "2026-11-23", to: "2026-11-30" });
    expect(body.weeks.map((w: any) => [w.week_start, w.days_weighed, w.average_weight])).toEqual([
      ["2026-11-23", 2, 181],
      ["2026-11-30", 1, 180.2],
    ]);
    expect(body.days[0].records.map((x: any) => x.source)).toEqual(["yunmai", "yunmai"]);
  });

  it("never resurrects a reading deleted by hand", async () => {
    const { call } = await memory();
    await call("import_scale_readings", { source: "yunmai", readings: [week[2]] });
    await call("update_body_entry", { id: "yunmai:weight:20261129T151240Z", deleted: true });
    const again = await call("import_scale_readings", { source: "yunmai", readings: [week[2]] });
    expect(again.imported).toEqual([]);
    expect(again.already_imported.map((x: any) => [x.id, x.deleted])).toEqual([["yunmai:weight:20261129T151240Z", true]]);
    expect((await call("get_body", { from: "2026-11-29", to: "2026-11-29" })).days).toEqual([]);
  });

  it("rejects what it cannot file honestly, one reading at a time, and still lands the rest", async () => {
    const { call } = await memory();
    const r = await call("import_scale_readings", {
      source: "yunmai",
      readings: [
        { taken_at: "2026-11-30T07:00:00", metric: "weight", value: 80, unit: "kg" }, // no offset
        { taken_at: "2026-11-30T07:00:00-08:00", metric: "body_fat", value: 0.213, unit: "%" }, // a fraction
        { taken_at: "2026-12-01T07:00:00-08:00", metric: "weight", value: 80, unit: "kg" }, // tomorrow
        { taken_at: "2026-11-30T07:00:00-08:00", metric: "weight", value: 80 }, // no unit
        { taken_at: "2026-11-30T07:00:00-08:00", metric: "waist", value: 80, unit: "cm" }, // not a scale's
        { taken_at: "2026-02-30T07:00:00-08:00", metric: "weight", value: 80, unit: "kg" }, // no such day
        "not an object",
        { taken_at: "2026-11-30T07:00:00Z", metric: "weight", value: 80.1, unit: "kg" }, // fine: Z is an offset
      ],
    });
    expect(r.rejected.map((x: any) => [x.index, x.reason])).toEqual([
      [0, expect.stringMatching(/with its UTC offset/)],
      [1, expect.stringMatching(/looks like a fraction; send the percentage \(21.3\)/)],
      [2, expect.stringMatching(/in the future/)],
      [3, expect.stringMatching(/unit is required for weight/)],
      [4, expect.stringMatching(/metric must be one of weight, body_fat/)],
      [5, expect.stringMatching(/not a real date/)],
      [6, expect.stringMatching(/metric is required/)],
    ]);
    expect(r.imported.map((x: any) => [x.id, x.date, x.time])).toEqual([["yunmai:weight:20261130T070000Z", "2026-11-30", "07:00"]]);
  });

  it("refuses a call with no honest source, or no readings", async () => {
    const { call } = await memory();
    expect((await call("import_scale_readings", { readings: week })).error).toMatch(/source is required/);
    expect((await call("import_scale_readings", { source: "Yunmai App", readings: week })).error).toMatch(/source is required/);
    expect((await call("import_scale_readings", { source: "yunmai", readings: [] })).error).toMatch(/non-empty array/);
    // A source a typed reading carries would make an import pass for typed.
    for (const source of ["manual", "app", "mcp", "scale"]) {
      expect((await call("import_scale_readings", { source, readings: week })).error).toMatch(/what a typed reading carries/);
    }
    const many = Array.from({ length: 201 }, (_, i) => ({ ...week[0], taken_at: `2026-11-28T07:${String(i % 60).padStart(2, "0")}:00-08:00` }));
    expect((await call("import_scale_readings", { source: "yunmai", readings: many })).error).toMatch(/At most 200/);
  });

  it("reads a phone's spellings: a unit in any case or with an s, a number sent as text, an offset without a colon", async () => {
    const { call } = await memory();
    const r = await call("import_scale_readings", {
      source: "yunmai",
      readings: [
        { taken_at: "2026-11-28T07:05:11.900-0800", metric: "weight", value: "181.4", unit: "LBS" },
        { taken_at: "2026-11-29T07:05:11-08:00", metric: "weight", value: "82,3", unit: "Kg" },
        { taken_at: "2026-11-29T07:05:11-08:00", metric: "body_fat", value: "21.3" },
        { taken_at: "2026-11-30T07:05:11-08:00", metric: "weight", value: "about 80", unit: "kg" },
      ],
    });
    // What was recorded, not the converted output (results report in the latest weigh-in's unit).
    expect(r.imported.map((x: any) => [x.id, x.recorded?.value ?? x.value, x.recorded?.unit ?? x.unit])).toEqual([
      // fractional seconds are dropped: the key is to the second
      ["yunmai:weight:20261128T150511Z", 181.4, "lb"],
      ["yunmai:weight:20261129T150511Z", 82.3, "kg"],
      ["yunmai:body_fat:20261129T150511Z", 21.3, "%"],
    ]);
    expect(r.rejected.map((x: any) => [x.index, x.reason])).toEqual([[3, expect.stringMatching(/value must be a number/)]]);
  });

  it("keeps the first of two readings at one instant in a call and reports the other, and never collides with a photo", async () => {
    const { call } = await memory();
    await call("log_photos", { photos: [{ id: "yunmai:weight:20261130T150000Z", pose: "front", link: "https://example.com/a.jpg" }] });
    const r = await call("import_scale_readings", {
      source: "yunmai",
      readings: [
        { taken_at: "2026-11-29T07:00:00-08:00", metric: "weight", value: 80, unit: "kg" },
        { taken_at: "2026-11-29T07:00:00-08:00", metric: "weight", value: 81, unit: "kg" },
        { taken_at: "2026-11-30T07:00:00-08:00", metric: "weight", value: 80, unit: "kg" },
      ],
    });
    expect(r.imported.map((x: any) => [x.id, x.value])).toEqual([["yunmai:weight:20261129T150000Z", 80]]);
    expect(r.rejected.map((x: any) => [x.index, x.reason])).toEqual([
      [1, expect.stringMatching(/same source, metric and instant .* as readings\[0\], which was kept/)],
      [2, expect.stringMatching(/already a photo's id/)],
    ]);
  });

  it("leaves a hand-corrected import alone when the feed re-sends it", async () => {
    const { call } = await memory();
    await call("import_scale_readings", { source: "yunmai", readings: [week[2]] });
    await call("update_body_entry", { id: "yunmai:weight:20261129T151240Z", value: 180.1, date: "2026-11-28" });
    const again = await call("import_scale_readings", { source: "yunmai", readings: [week[2]] });
    expect(again.imported).toEqual([]);
    expect(again.already_imported.map((x: any) => [x.id, x.rev, x.value, x.date])).toEqual([["yunmai:weight:20261129T151240Z", 2, 180.1, "2026-11-28"]]);
  });

  it("appends raw rows to the Measurements tab on the sheet store", async () => {
    const fake = fakeReach({});
    const env = { DIET_TRACKER_SPREADSHEET_ID: SPREADSHEET_ID, STRAD_CORE_URL: "http://core", STRAD_INTERNAL_TOKEN: "t" };
    const { call } = await connect({ version: "t", env, reach: fake.factory, now: () => NOW });
    await call("import_scale_readings", { source: "yunmai", readings: week.slice(0, 2) });
    await call("import_scale_readings", { source: "yunmai", readings: week.slice(0, 2) });
    const col = (h: string) => COLUMNS.Measurements.indexOf(h as never);
    expect(fake.state.tabs.Measurements.slice(1).map((r) => [r[col("id")], r[col("date")], r[col("time")], r[col("source")]])).toEqual([
      ["yunmai:weight:20261128T150511Z", "2026-11-28", "07:05", "yunmai"],
      ["yunmai:body_fat:20261128T150511Z", "2026-11-28", "07:05", "yunmai"],
    ]);
  });
});
