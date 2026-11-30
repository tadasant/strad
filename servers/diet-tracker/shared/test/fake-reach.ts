/**
 * An in-memory stand-in for strad core's reach endpoint in front of a
 * google-sheets slug: a spreadsheet held as tabs of 2-D arrays. Records every
 * call so a test can assert on exactly what the server sent.
 *
 * It implements only the A1 shapes this server emits — a whole tab, an
 * open-ended tail (`A5:T`), and a one-row slice (`A1:T1`) — and throws on
 * anything else, so a new shape is a loud test failure rather than a silently
 * wrong read. Like core, it refuses an argument the target tool does not
 * declare, and a spreadsheet id other than the pinned one.
 */

export const SHEETS = "google-sheets-tadas-tadasant-rw";
export const SPREADSHEET_ID = "SHEET_ID";

/** The `inputSchema.properties` each target tool declares, from images/bundle-google/vendor/google-sheets-shared/src/tools/. */
export const DECLARED: Record<string, string[]> = {
  [`${SHEETS}__get_sheet_values`]: ["spreadsheet_id", "range", "sheet_gid", "value_render_option", "format"],
  [`${SHEETS}__append_sheet_rows`]: ["spreadsheet_id", "range", "sheet_gid", "values", "value_input_option"],
  [`${SHEETS}__update_sheet_values`]: ["spreadsheet_id", "range", "sheet_gid", "values", "value_input_option"],
  [`${SHEETS}__add_sheet`]: ["spreadsheet_id", "title", "index", "row_count", "column_count"],
};

type Cell = string | number | boolean;

function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

type A1 =
  | { tab: string; kind: "tab" }
  | { tab: string; kind: "tail"; row: number; from: number; to: number }
  | { tab: string; kind: "row"; row: number; from: number; to: number };

export function parseA1(range: string): A1 {
  const m = /^'((?:[^']|'')+)'(?:!(.+))?$/.exec(range);
  if (!m) throw new Error(`fake reach: unquoted or malformed range ${range}`);
  const tab = m[1].replace(/''/g, "'");
  const ref = m[2];
  if (!ref) return { tab, kind: "tab" };
  let r;
  if ((r = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(ref)) && r[2] === r[4])
    return { tab, kind: "row", row: +r[2], from: colIndex(r[1]), to: colIndex(r[3]) };
  if ((r = /^([A-Z]+)(\d+):([A-Z]+)$/.exec(ref)))
    return { tab, kind: "tail", row: +r[2], from: colIndex(r[1]), to: colIndex(r[3]) };
  throw new Error(`fake reach: unsupported range ${range}`);
}

/** Sheets omits trailing empty cells and trailing empty rows. */
function trimRow(row: Cell[]): Cell[] {
  const out = [...row];
  while (out.length && (out[out.length - 1] === "" || out[out.length - 1] === undefined)) out.pop();
  return out;
}
function trimRows(rows: Cell[][]): Cell[][] {
  const out = rows.map(trimRow);
  while (out.length && out[out.length - 1].length === 0) out.pop();
  return out;
}

export interface Call {
  name: string;
  args: Record<string, unknown>;
}

type Extra = (name: string, args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; isError?: boolean } | null>;

/** `extra` answers tools of another target (the fake nutrition-facts) before the sheet's rules apply. */
export function fakeReach(opts: { tabs?: Record<string, Cell[][]>; extra?: Extra } = {}) {
  const state = {
    tabs: Object.fromEntries(Object.entries(opts.tabs ?? {}).map(([k, v]) => [k, v.map((r) => [...r])])) as Record<string, Cell[][]>,
    calls: [] as Call[],
    connections: 0,
    closed: 0,
  };
  const text = (payload: unknown) => ({
    content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }],
  });

  async function callTool(name: string, args: Record<string, unknown>) {
    const other = opts.extra ? await opts.extra(name, args) : null;
    if (other) return other;
    state.calls.push({ name, args: JSON.parse(JSON.stringify(args)) });
    const declared = DECLARED[name];
    if (!declared) return { ...text(`tool ${name} is not granted`), isError: true };
    const undeclared = Object.keys(args).filter((k) => !declared.includes(k));
    if (undeclared.length) return { ...text(`argument(s) ${undeclared.join(", ")} are not declared by ${name}`), isError: true };
    if (args.spreadsheet_id !== SPREADSHEET_ID) {
      return { ...text(`argument spreadsheet_id is pinned to ${SPREADSHEET_ID}`), isError: true };
    }

    if (name === `${SHEETS}__get_sheet_values`) {
      if (args.format !== "json") throw new Error("fake reach: reads must ask for format json");
      const a = parseA1(args.range as string);
      const v = state.tabs[a.tab];
      if (!v) return { ...text(`Error reading values: Bad request: Unable to parse range: ${args.range}`), isError: true };
      let out: Cell[][];
      if (a.kind === "tab") out = trimRows(v);
      else if (a.kind === "tail") out = trimRows(v.slice(a.row - 1).map((r) => r.slice(a.from, a.to + 1)));
      else out = trimRows([(v[a.row - 1] ?? []).slice(a.from, a.to + 1)]);
      return text({ range: args.range, majorDimension: "ROWS", ...(out.length ? { values: out } : {}) });
    }
    if (name === `${SHEETS}__update_sheet_values`) {
      const a = parseA1(args.range as string);
      const v = state.tabs[a.tab];
      if (!v) return { ...text(`Bad request: Unable to parse range: ${args.range}`), isError: true };
      if (a.kind !== "row" || a.row !== 1) throw new Error(`fake reach: only header rows are ever updated, not ${args.range}`);
      const cells = (args.values as Cell[][])[0];
      if (cells.length !== a.to - a.from + 1) throw new Error(`fake reach: ${cells.length} values for ${args.range}`);
      if (v.length === 0) v.push([]);
      cells.forEach((c, i) => {
        while (v[0].length <= a.from + i) v[0].push("");
        v[0][a.from + i] = c;
      });
      return text(`Updated ${args.range}.`);
    }
    if (name === `${SHEETS}__append_sheet_rows`) {
      const a = parseA1(args.range as string);
      const v = state.tabs[a.tab];
      if (!v) return { ...text(`Bad request: Unable to parse range: ${args.range}`), isError: true };
      if (a.kind !== "row") throw new Error(`fake reach: append must name the tab and its header row, not ${args.range}`);
      if (args.value_input_option !== "RAW") throw new Error("fake reach: appends must be RAW");
      // Sheets finds the TABLE at the named range — the header and the rows
      // below it down to the first fully blank row — and inserts after it. So a
      // blank row in the middle (a person clearing a row) makes later appends
      // land ABOVE the rows beneath the gap, as the real API does.
      const isBlank = (r: Cell[] | undefined) => !r || r.every((c) => c === "" || c === undefined || c === null);
      let at = 1;
      while (at < v.length && !isBlank(v[at])) at++;
      const rows = (args.values as Cell[][]).map((r) => [...r]);
      if (at >= trimRows(v).length) {
        v.length = Math.min(v.length, at);
        v.push(...rows);
      } else {
        v.splice(at, 0, ...rows);
      }
      return text(`Appended ${(args.values as Cell[][]).length} row(s).`);
    }
    if (name === `${SHEETS}__add_sheet`) {
      if (state.tabs[args.title as string]) {
        return { ...text(`A sheet with the name "${args.title}" already exists.`), isError: true };
      }
      state.tabs[args.title as string] = [];
      return text(`Added tab "${args.title}" (gid 123).`);
    }
    return { ...text(`Unknown tool: ${name}`), isError: true };
  }

  const factory = () => {
    state.connections += 1;
    return {
      callTool,
      async close() {
        state.closed += 1;
      },
    };
  };
  return { state, factory, targets: { spreadsheetId: SPREADSHEET_ID, sheetsSlug: SHEETS } };
}
