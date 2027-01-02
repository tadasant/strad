/**
 * Cell notes: written through format_cells, read back with include_notes, over a
 * real MCP client into the decorated client the bundle builds.
 *
 * Google is a fake GRID rather than a canned reply. It applies a `repeatCell`
 * the way the API documents one — only the paths in `fields` are written, and a
 * path named there but missing from `cell` is cleared — so "a note leaves the
 * value and the format alone" is asserted on cells before and after, not on the
 * shape of a request. It is still a fake: these tests have not met Google.
 */
import { test, beforeEach, afterEach, vi } from "vitest";
import assert from "node:assert/strict";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { OAuth2Client } from "google-auth-library";

import { createRegisterTools } from "../src/tools.js";
import { createDefaultClient } from "../src/server.js";
import { collectNotes } from "../src/google-sheets-client/lib/notes.js";
import { renderNotes } from "../src/utils/format-notes.js";
import { cellAddress, parseA1Range } from "../src/utils/a1.js";
import { XLSX_MIME, xlsxFixture } from "./fixtures/workbook.js";

const ID = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";
const TABS = { Summary: 0, "Offer A": 777 };
const ROWS = 12;
const COLUMNS = 6;

/** tab title -> row -> column -> CellData */
let grid;
let calls;
const realFetch = globalThis.fetch;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const get = (object, path) => path.split(".").reduce((at, key) => at?.[key], object);
function put(object, path, value) {
  const keys = path.split(".");
  const last = keys.pop();
  let at = object;
  for (const key of keys) at = at[key] ??= {};
  if (value === undefined) delete at[last];
  else at[last] = structuredClone(value);
}

function applyRepeatCell({ range, cell, fields }) {
  const [title] = Object.entries(TABS).find(([, id]) => id === range.sheetId);
  for (let r = range.startRowIndex ?? 0; r < Math.min(range.endRowIndex ?? ROWS, ROWS); r++) {
    for (let c = range.startColumnIndex ?? 0; c < (range.endColumnIndex ?? COLUMNS); c++) {
      for (const path of fields.split(",")) put(grid[title][r][c], path, get(cell, path));
    }
  }
}

/** The block a range names, and its bounded A1 spelling, as Google echoes it. */
function block(a1) {
  const { title = "Summary", start, end } = parseA1Range(a1, (name) => name in TABS);
  const lastRow = Math.min(end.row ?? ROWS - 1, ROWS - 1);
  const lastColumn = Math.min(end.column ?? COLUMNS - 1, COLUMNS - 1);
  const rows = grid[title]
    .slice(start.row, lastRow + 1)
    .map((row) => row.slice(start.column, lastColumn + 1));
  const echoed = `'${title}'!${cellAddress(start.row, start.column)}:${cellAddress(lastRow, lastColumn)}`;
  return { title, start, rows, echoed };
}

const valueRange = (a1) => {
  const { rows, echoed } = block(a1);
  return {
    range: echoed,
    majorDimension: "ROWS",
    values: rows.map((row) => row.map((cell) => cell.userEnteredValue ?? "")),
  };
};

/** `spreadsheets.get` masked to notes: 0 offsets omitted, empty cells `{}`. */
function notesReply(ranges) {
  const byTitle = new Map();
  for (const a1 of ranges) {
    const { title, start, rows } = block(a1);
    const data = {
      ...(start.row ? { startRow: start.row } : {}),
      ...(start.column ? { startColumn: start.column } : {}),
      rowData: rows.map((row) =>
        row.some((cell) => cell.note)
          ? { values: row.map((cell) => (cell.note ? { note: cell.note } : {})) }
          : {},
      ),
    };
    byTitle.set(title, [...(byTitle.get(title) ?? []), data]);
  }
  return { sheets: [...byTitle].map(([title, data]) => ({ properties: { title }, data })) };
}

async function fakeGoogle(input, init = {}) {
  const url = new URL(String(input));
  const method = init.method ?? "GET";
  calls.push({ url, method, body: init.body && JSON.parse(init.body) });
  if (url.pathname.endsWith(":batchUpdate")) {
    for (const request of JSON.parse(init.body).requests) {
      if (request.repeatCell) applyRepeatCell(request.repeatCell);
    }
    return json({});
  }
  if (url.pathname.endsWith("/values:batchGet")) {
    return json({ valueRanges: url.searchParams.getAll("ranges").map(valueRange) });
  }
  if (url.pathname.includes("/values/")) {
    return json(valueRange(decodeURIComponent(url.pathname.split("/values/")[1])));
  }
  if (url.searchParams.has("ranges")) return json(notesReply(url.searchParams.getAll("ranges")));
  return json({
    sheets: Object.entries(TABS).map(([title, sheetId]) => ({ properties: { title, sheetId } })),
  });
}

beforeEach(() => {
  calls = [];
  grid = Object.fromEntries(
    Object.keys(TABS).map((title) => [
      title,
      Array.from({ length: ROWS }, (_, r) =>
        Array.from({ length: COLUMNS }, (_, c) => ({
          userEnteredValue: c === 1 ? `=SUM(A1:A${r + 1})` : `${title} ${r},${c}`,
          userEnteredFormat: { textFormat: { bold: r === 0 }, numberFormat: { type: "CURRENCY" } },
        })),
      ),
    ]),
  );
  globalThis.fetch = fakeGoogle;
  vi.spyOn(OAuth2Client.prototype, "getAccessToken").mockImplementation(async () => ({ token: "t" }));
});
afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = realFetch;
});

/** The client the bundle builds, Office decorator and all. Only the token is stubbed. */
const wireClient = () =>
  createDefaultClient({
    GOOGLE_SHEETS_OAUTH_CLIENT_ID: "id",
    GOOGLE_SHEETS_OAUTH_CLIENT_SECRET: "secret",
    GOOGLE_SHEETS_OAUTH_REFRESH_TOKEN: "refresh",
  });

async function connect(client = wireClient()) {
  const server = new Server({ name: "test", version: "0" }, { capabilities: { tools: {} } });
  createRegisterTools(() => client)(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test-client", version: "0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
  return mcp;
}

const textOf = (result) => result.content.map((part) => part.text).join("\n");
const call = async (name, args) => {
  const mcp = await connect();
  return mcp.callTool({ name, arguments: { spreadsheet_id: ID, ...args } });
};
const write = (...formats) => call("format_cells", { formats });
const posts = () => calls.filter((c) => c.method === "POST");

/** The whole workbook with its notes taken out: values and formats only. */
const withoutNotes = () =>
  JSON.parse(JSON.stringify(grid, (key, value) => (key === "note" ? undefined : value)));

// --- writing ----------------------------------------------------------------

test("a note write changes no value and no format, on any cell", async () => {
  const before = withoutNotes();
  const result = await write(
    { range: "'Offer A'!B2", note: "Sum of A1:A2" },
    { range: "'Offer A'!C3", note: "Typed in from the quote" },
    { range: "Summary!A1", note: "Renamed" },
  );
  assert.equal(result.isError, undefined, textOf(result));

  assert.equal(grid["Offer A"][1][1].note, "Sum of A1:A2");
  assert.equal(grid["Offer A"][2][2].note, "Typed in from the quote");
  assert.equal(grid.Summary[0][0].note, "Renamed");
  assert.deepEqual(withoutNotes(), before);

  const noted = Object.values(grid).flat(2).filter((cell) => cell.note);
  assert.equal(noted.length, 3);
});

test("different text per cell goes in one request, masked to `note` alone", async () => {
  const result = await write(
    { range: "'Offer A'!B2", note: "one" },
    { range: "'Offer A'!B3", note: "two" },
  );
  assert.equal(posts().length, 1);
  assert.deepEqual(posts()[0].body, {
    requests: [
      {
        repeatCell: {
          range: { sheetId: 777, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 1, endColumnIndex: 2 },
          cell: { note: "one" },
          fields: "note",
        },
      },
      {
        repeatCell: {
          range: { sheetId: 777, startRowIndex: 2, endRowIndex: 3, startColumnIndex: 1, endColumnIndex: 2 },
          cell: { note: "two" },
          fields: "note",
        },
      },
    ],
  });
  assert.match(textOf(result), /- 'Offer A'!B2 — note\n- 'Offer A'!B3 — note$/);
});

test("a note replaces the one there, and an empty one removes it", async () => {
  await write({ range: "Summary!A1", note: "first" });
  await write({ range: "Summary!A1", note: "second" });
  assert.equal(grid.Summary[0][0].note, "second");

  const before = withoutNotes();
  const result = await write({ range: "Summary!A1", note: "" });
  assert.equal("note" in grid.Summary[0][0], false);
  assert.deepEqual(withoutNotes(), before);
  assert.match(textOf(result), /- 'Summary'!A1 — note removed/);
});

test("one entry can style a cell and note it, and a format alone keeps the note", async () => {
  await write({ range: "Summary!A2", format: { bold: true }, note: "Checked" });
  const cell = grid.Summary[1][0];
  assert.equal(cell.note, "Checked");
  assert.equal(cell.userEnteredFormat.textFormat.bold, true);
  assert.deepEqual(cell.userEnteredFormat.numberFormat, { type: "CURRENCY" });
  assert.equal(cell.userEnteredValue, "Summary 1,0");

  await write({ range: "Summary!A2", format: { italic: true } });
  assert.equal(cell.note, "Checked");
});

test("a note on a range goes on every cell of it", async () => {
  await write({ range: "Summary!A2:B3", note: "Same source" });
  const noted = grid.Summary.flatMap((row, r) =>
    row.flatMap((cell, c) => (cell.note === "Same source" ? [cellAddress(r, c)] : [])),
  );
  assert.deepEqual(noted, ["A2", "B2", "A3", "B3"]);
});

test("a note on an open or oversized range is refused, and nothing is sent", async () => {
  for (const range of ["Summary!C:C", "Summary!3:3", "Summary", "Summary!B2:D", "Summary!B2:2"]) {
    const result = await write({ range: "Summary!A1", note: "fine" }, { range, note: "too wide" });
    assert.equal(result.isError, true, range);
    assert.match(textOf(result), /must have an end|not an A1 cell range/, range);
  }
  const wide = await write({ range: "Summary!A1:A1001", note: "too wide" });
  assert.match(textOf(wide), /this one has 1001\. The limit is 1000/);
  const square = await write({ range: "Summary!A1:B501", note: "too wide" });
  assert.match(textOf(square), /this one has 1002\. The limit is 1000/);
  assert.equal(posts().length, 0);

  const limit = await write({ range: "Summary!A1:A1000", format: {}, note: "just fits" });
  assert.equal(limit.isError, undefined, textOf(limit));
});

test("an entry with neither a format nor a note is refused", async () => {
  for (const entry of [{}, { format: {} }]) {
    const result = await write({ range: "Summary!A1", ...entry });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /sets no formatting and no note/);
  }
  assert.equal(posts().length, 0);
});

// --- reading back -----------------------------------------------------------

test("include_notes reads back what was written, at the cell's real address", async () => {
  await write(
    { range: "'Offer A'!C5", note: "Line one\nline two" },
    { range: "'Offer A'!A1", note: "Outside the range read below" },
  );
  const text = textOf(
    await call("get_sheet_values", { range: "'Offer A'!B4:D6", include_notes: true }),
  );
  assert.match(text, /\*\*Notes \(1\):\*\*\n- 'Offer A'!C5 — "Line one\\nline two"$/);
  assert.match(text, /\| 5 \| =SUM\(A1:A5\) \|/);
});

test("the notes request is masked to notes and asks for the cells Google read", async () => {
  await call("get_sheet_values", { range: "'Offer A'", include_notes: true });
  const { url } = calls.at(-1);
  assert.equal(url.pathname, `/v4/spreadsheets/${ID}`);
  assert.deepEqual(url.searchParams.getAll("ranges"), ["'Offer A'!A1:F12"]);
  assert.equal(
    url.searchParams.get("fields"),
    "sheets(properties(title),data(startRow,startColumn,rowData(values(note))))",
  );
});

test("without include_notes a read makes no second request and mentions no notes", async () => {
  await write({ range: "Summary!A1", note: "hidden" });
  calls = [];
  const one = textOf(await call("get_sheet_values", { range: "Summary!A1:B2" }));
  const many = textOf(await call("batch_get_sheet_values", { ranges: ["Summary!A1:B2"] }));
  assert.equal(calls.length, 2);
  assert.doesNotMatch(one + many, /note/i);
});

test("json carries the notes beside the raw valueRange", async () => {
  await write({ range: "Summary!B2", note: "why" });
  const read = async (args) =>
    JSON.parse(textOf(await call("get_sheet_values", { range: "Summary!A1:B2", format: "json", ...args })));
  const plain = await read({});
  assert.equal("notes" in plain, false);
  assert.deepEqual(await read({ include_notes: true }), {
    ...plain,
    notes: [{ cell: "'Summary'!B2", note: "why" }],
  });
});

test("a batch read lists notes across tabs once, in one extra request", async () => {
  await write(
    { range: "Summary!B2", note: "s" },
    { range: "'Offer A'!C3", note: "o" },
  );
  calls = [];
  const text = textOf(
    await call("batch_get_sheet_values", {
      // B2 is in both Summary ranges.
      ranges: ["Summary!A1:B2", "'Offer A'!C3:D4", "Summary!B2:C3"],
      include_notes: true,
    }),
  );
  assert.equal(calls.length, 2);
  // As Google echoed them, so values and notes are read from the same cells.
  assert.deepEqual(calls[1].url.searchParams.getAll("ranges"), [
    "'Summary'!A1:B2",
    "'Offer A'!C3:D4",
    "'Summary'!B2:C3",
  ]);
  assert.match(text, /\n\n\*\*Notes \(2\):\*\*\n- 'Summary'!B2 — "s"\n- 'Offer A'!C3 — "o"$/);
});

test("no notes is said, not left out", async () => {
  const text = textOf(await call("get_sheet_values", { range: "Summary!A1", include_notes: true }));
  assert.match(text, /\*\*Notes:\*\* none on these cells\./);
});

test("sparse replies are positioned from each block's own offset", () => {
  assert.deepEqual(
    collectNotes({
      sheets: [
        { properties: { title: "It's" }, data: [{ startColumn: 27, rowData: [{}, { values: [{}, { note: "x" }] }] }] },
        { properties: { title: "Empty" }, data: [{ startRow: 4 }] },
        { properties: { title: "None" } },
      ],
    }),
    [{ cell: "'It''s'!AC2", note: "x" }],
  );
  assert.deepEqual(collectNotes({}), []);
});

test("a long notes list is cut at the cap and says so", () => {
  const notes = Array.from({ length: 10 }, (_, i) => ({ cell: `'S'!A${i + 1}`, note: "n".repeat(20_000) }));
  assert.match(renderNotes(notes), /Truncated: showing 2 of 10 notes/);
});

test("Google refusing the notes read fails the call rather than reporting no notes", async () => {
  globalThis.fetch = async (input, init) =>
    String(input).includes("rowData")
      ? json({ error: { code: 403, status: "PERMISSION_DENIED", message: "no" } }, 403)
      : fakeGoogle(input, init);
  const result = await call("get_sheet_values", { range: "Summary!A1", include_notes: true });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /Permission denied \(Get notes in 1 range/);
});

test("an Office file's notes are reported as unread, never as absent", async () => {
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push({ url });
    if (url.includes("sheets.googleapis.com")) {
      return json(
        {
          error: {
            code: 400,
            status: "FAILED_PRECONDITION",
            message: "This operation is not supported for this document",
          },
        },
        400,
      );
    }
    if (url.includes("alt=media")) return new Response(xlsxFixture(), { status: 200 });
    return json({ id: ID, name: "book.xlsx", mimeType: XLSX_MIME });
  };
  const table = textOf(await call("get_sheet_values", { range: "A1:B2", include_notes: true }));
  const batch = textOf(await call("batch_get_sheet_values", { ranges: ["A1:B2"], include_notes: true }));
  for (const text of [table, batch]) {
    assert.match(text, /Notes were not read/);
    assert.doesNotMatch(text, /none on these cells/);
  }
  const raw = JSON.parse(
    textOf(await call("get_sheet_values", { range: "A1:B2", include_notes: true, format: "json" })),
  );
  assert.match(raw.notesUnread, /Notes were not read/);
  assert.equal("notes" in raw, false);
  assert.ok(!calls.some((c) => c.url.includes("rowData")));
});

test("the parameters are advertised on the tools that take them", async () => {
  const { tools } = await (await connect()).listTools();
  const schema = (name) => tools.find((tool) => tool.name === name).inputSchema.properties;
  const entry = schema("format_cells").formats.items;
  assert.equal(entry.properties.note.type, "string");
  assert.deepEqual(entry.required, ["range"]);
  assert.equal(schema("get_sheet_values").include_notes.type, "boolean");
  assert.equal(schema("batch_get_sheet_values").include_notes.type, "boolean");
});
