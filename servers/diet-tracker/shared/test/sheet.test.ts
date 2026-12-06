import { describe, expect, it } from "vitest";
import { COLUMNS, SheetStore, TTL_MS, columnLetter } from "../src/index.js";
import { fakeReach, SHEETS } from "./fake-reach.js";
import { entry, food, goal } from "./helpers.js";

const H = COLUMNS.Entries as readonly string[];
function entryRow(p: Record<string, unknown>, headers: readonly string[] = H): unknown[] {
  return headers.map((h) => (p[h] === undefined ? "" : p[h]));
}

function setup(tabs?: Parameters<typeof fakeReach>[0]["tabs"]) {
  const fake = fakeReach({ tabs });
  let clock = 1_000_000;
  const store = new SheetStore({ targets: fake.targets, reach: fake.factory, now: () => clock });
  return {
    fake,
    store,
    advance: (ms: number) => {
      clock += ms;
    },
    async load(fresh = false) {
      const s = store.session();
      try {
        return await s.load({ fresh });
      } finally {
        await s.close();
      }
    },
  };
}

const reads = (calls: { name: string; args: Record<string, unknown> }[]) =>
  calls.filter((c) => c.name === `${SHEETS}__get_sheet_values`).map((c) => c.args.range);

describe("schema ensure", () => {
  it("creates every tab with its header on an empty spreadsheet, and stamps the schema version", async () => {
    const t = setup({});
    const ledger = await t.load();
    expect(ledger.live()).toEqual([]);
    expect(Object.keys(t.fake.state.tabs).sort()).toEqual(
      ["Entries", "Foods", "Goals", "Measurements", "Meta", "Photos", "RecipeIngredients", "Recipes"].sort(),
    );
    expect(t.fake.state.tabs.Entries[0]).toEqual([...COLUMNS.Entries]);
    expect(t.fake.state.tabs.Goals[0]).toEqual([...COLUMNS.Goals]);
    expect(t.fake.state.tabs.Meta).toEqual([["key", "value"], ["schema_version", "1"]]);
    // One connection for the whole cold load, closed at the end.
    expect(t.fake.state.connections).toBe(1);
    expect(t.fake.state.closed).toBe(1);
  });

  it("adds a missing column at the right-hand end and leaves the rest where a person put it", async () => {
    const t = setup({
      Entries: [["note", "slot", "date", "id", "rev"], ["hi", "lunch", "2026-11-30", "a", 1]],
      Foods: [[...COLUMNS.Foods]],
      Recipes: [[...COLUMNS.Recipes]],
      RecipeIngredients: [[...COLUMNS.RecipeIngredients]],
      Goals: [[...COLUMNS.Goals]],
      Measurements: [[...COLUMNS.Measurements]],
      Photos: [[...COLUMNS.Photos]],
      Meta: [["key", "value"], ["schema_version", "1"]],
    });
    const ledger = await t.load();
    const header = t.fake.state.tabs.Entries[0];
    expect(header.slice(0, 5)).toEqual(["note", "slot", "date", "id", "rev"]);
    expect([...header].sort()).toEqual([...COLUMNS.Entries].sort());
    expect(ledger.entries.get("a")).toMatchObject({ note: "hi", slot: "lunch", date: "2026-11-30" });
    const update = t.fake.state.calls.find((c) => c.name === `${SHEETS}__update_sheet_values`);
    expect(update?.args.range).toBe(`'Entries'!F1:${columnLetter(COLUMNS.Entries.length - 1)}1`);
    // A tab that was already complete is not written to.
    expect(t.fake.state.calls.filter((c) => c.name === `${SHEETS}__add_sheet`)).toEqual([]);
    expect(t.fake.state.tabs.Meta).toHaveLength(2);
  });
});

describe("reads", () => {
  it("folds the sheet by header name, wherever the columns are", async () => {
    const headers = [...H].reverse();
    const t = setup({
      Entries: [
        headers,
        entryRow({ id: "a", rev: 1, date: "2026-11-30", slot: "lunch", protein_g: 10 }, headers),
        entryRow({ id: "a", rev: 2, date: "2026-11-30", slot: "lunch", protein_g: 20 }, headers),
        entryRow({ id: "b", rev: 1, date: "2026-11-30", slot: "lunch" }, headers),
        entryRow({ id: "b", rev: 2, date: "2026-11-30", slot: "lunch", deleted: true }, headers),
      ],
    });
    const ledger = await t.load();
    expect(ledger.live().map((e) => [e.id, e.protein_g])).toEqual([["a", 20]]);
  });

  it("a warm call reads only the three logs' tails; the whole sheet waits for the TTL", async () => {
    const t = setup({ Entries: [[...H], entryRow({ id: "a", rev: 1, date: "2026-11-30", slot: "lunch" })] });
    await t.load();
    t.fake.state.calls.length = 0;

    // A row appended by someone else lands below what was read.
    t.fake.state.tabs.Entries.push(entryRow({ id: "b", rev: 1, date: "2026-11-30", slot: "dinner" }) as never);
    let ledger = await t.load();
    const tails = (entriesFrom: number) => [
      `'Entries'!A${entriesFrom}:${columnLetter(H.length - 1)}`,
      `'Measurements'!A2:${columnLetter(COLUMNS.Measurements.length - 1)}`,
      `'Photos'!A2:${columnLetter(COLUMNS.Photos.length - 1)}`,
    ];
    expect(reads(t.fake.state.calls).sort()).toEqual(tails(3).sort());
    expect(ledger.live().map((e) => e.id).sort()).toEqual(["a", "b"]);

    // Nothing new: the next tail starts below it, and comes back empty.
    t.fake.state.calls.length = 0;
    await t.load();
    expect(reads(t.fake.state.calls).sort()).toEqual(tails(4).sort());

    // A hand edit to a row already read is invisible to the tail…
    t.fake.state.tabs.Entries[1][H.indexOf("protein_g")] = 99 as never;
    ledger = await t.load();
    expect(ledger.entries.get("a")?.protein_g).toBe(0);
    // …until the TTL passes, when the whole sheet is read again.
    t.advance(TTL_MS);
    t.fake.state.calls.length = 0;
    ledger = await t.load();
    expect(reads(t.fake.state.calls)).toContain("'Entries'");
    expect(reads(t.fake.state.calls)).toHaveLength(8);
    expect(ledger.entries.get("a")?.protein_g).toBe(99);
  });

  it("fresh forces the full read early", async () => {
    const t = setup({ Entries: [[...H]] });
    await t.load();
    t.fake.state.calls.length = 0;
    await t.load(true);
    expect(reads(t.fake.state.calls)).toHaveLength(8);
  });

  it("asks for JSON and unformatted values, and only ever the pinned spreadsheet", async () => {
    const t = setup({});
    await t.load();
    for (const c of t.fake.state.calls) expect(c.args.spreadsheet_id).toBe("SHEET_ID");
    for (const c of t.fake.state.calls.filter((c) => c.name.endsWith("get_sheet_values"))) {
      expect(c.args).toMatchObject({ format: "json", value_render_option: "UNFORMATTED_VALUE" });
    }
  });
});

describe("appends", () => {
  it("writes RAW rows in the sheet's own header order, and its own rows fold once when read back", async () => {
    const headers = ["rev", "id", ...H.filter((h) => h !== "id" && h !== "rev")];
    const t = setup({ Entries: [headers] });
    const s = t.store.session();
    await s.load();
    await s.appendEntries([entry({ id: "x", rev: 1, date: "2026-11-30", slot: "lunch", protein_g: 12.5 })]);
    await s.appendFoods([food({ id: "f", name: "Rice" })]);
    await s.appendGoals([goal("2026-11-30", 160, 220, 75, 14)]);
    await s.close();

    const append = t.fake.state.calls.find((c) => c.name === `${SHEETS}__append_sheet_rows` && String(c.args.range).startsWith("'Entries'"));
    expect(append?.args).toMatchObject({ value_input_option: "RAW", range: `'Entries'!A1:${columnLetter(headers.length - 1)}1` });
    const row = t.fake.state.tabs.Entries[1];
    expect(row[0]).toBe(1);
    expect(row[1]).toBe("x");
    expect(t.fake.state.tabs.Foods[1][COLUMNS.Foods.indexOf("name")]).toBe("Rice");
    expect(t.fake.state.tabs.Goals[1].slice(0, 2)).toEqual(["2026-11-30", 160]);

    // The next call's tail re-reads the appended row; it is still one entry.
    const ledger = await t.load();
    expect(ledger.live()).toHaveLength(1);
    expect(ledger.foods.get("f")?.name).toBe("Rice");
    expect(ledger.goals()).toHaveLength(1);
  });

  it("an append is never an in-place write", async () => {
    const t = setup({});
    const s = t.store.session();
    await s.load();
    await s.appendEntries([entry({ id: "x", date: "2026-11-30", slot: "lunch" })]);
    await s.appendEntries([entry({ id: "x", rev: 2, date: "2026-11-30", slot: "lunch", deleted: true })]);
    await s.close();
    const updates = t.fake.state.calls.filter((c) => c.name === `${SHEETS}__update_sheet_values`);
    // Only the header rows of the tabs it created.
    for (const u of updates) expect(String(u.args.range)).toMatch(/!A1:[A-Z]+1$/);
    expect(t.fake.state.tabs.Entries).toHaveLength(3);
  });
});

describe("a sheet a person has edited", () => {
  it("a cleared row makes appends land ABOVE older rows, and the fold still keeps the latest edit", async () => {
    const t = setup({});
    const s = t.store.session();
    await s.load();
    await s.appendFoods([food({ id: "f", name: "Old", updated_at: "2026-11-01T00:00:00Z" })]);
    await s.appendFoods([food({ id: "g", name: "Other", updated_at: "2026-11-01T00:00:01Z" })]);
    // A person clears a row's contents: here, a blank row right under the header.
    const foods = t.fake.state.tabs.Foods;
    foods.splice(1, 0, foods[0].map(() => "") as never);
    await s.appendFoods([food({ id: "f", name: "New", updated_at: "2026-11-02T00:00:00Z" })]);
    await s.close();
    // The edit was inserted at the gap, above the original row…
    const names = foods.slice(1).map((r) => r[COLUMNS.Foods.indexOf("name")]);
    expect(names.indexOf("New")).toBeLessThan(names.indexOf("Old"));
    // …and a full re-read still folds to it.
    const ledger = await t.load(true);
    expect(ledger.foods.get("f")?.name).toBe("New");
  });

  it("an append after a person reorders the columns follows the NEW order, not the cached one", async () => {
    const t = setup({});
    await t.load();
    // Swap two Entries columns by hand, after the full read.
    const tab = t.fake.state.tabs.Entries;
    const [i, j] = [H.indexOf("protein_g"), H.indexOf("fat_g")];
    [tab[0][i], tab[0][j]] = [tab[0][j], tab[0][i]];
    const s = t.store.session();
    await s.appendEntries([entry({ id: "x", date: "2026-11-30", slot: "lunch", protein_g: 30, fat_g: 5 })]);
    await s.close();
    expect(tab[1][i]).toBe(5); // under the header now reading fat_g
    expect(tab[1][j]).toBe(30);
    const ledger = await t.load(true);
    expect(ledger.entries.get("x")).toMatchObject({ protein_g: 30, fat_g: 5 });
  });
});

