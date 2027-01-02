import { throwForGoogleApiError } from './api-errors.js';
import { SHEETS_BASE_URL } from './get-spreadsheet.js';
import { cellAddress, sheetRange } from '../../utils/a1.js';

/** One cell's note, addressed so it can go straight back into format_cells. */
export interface CellNote {
  /** A1, naming its tab: `'Offer A'!B2`. */
  cell: string;
  note: string;
}

/**
 * Only the notes, and what is needed to address them. Without a mask this
 * response carries every cell's value twice and its whole format.
 */
const NOTE_FIELDS =
  'sheets(properties(title),data(startRow,startColumn,rowData(values(note))))';

interface NotesResponse {
  sheets?: Array<{
    properties?: { title?: string };
    data?: Array<{
      startRow?: number;
      startColumn?: number;
      rowData?: Array<{ values?: Array<{ note?: string }> }>;
    }>;
  }>;
}

/**
 * The notes in some ranges, from `spreadsheets.get`. The values API that serves
 * every other read has no notes in it, so this is a second request, made only
 * when a caller asks. `spreadsheets.readonly` is enough for it.
 */
export async function getNotes(
  headers: Record<string, string>,
  spreadsheetId: string,
  ranges: string[]
): Promise<CellNote[]> {
  const query = new URLSearchParams({ fields: NOTE_FIELDS, prettyPrint: 'false' });
  for (const range of ranges) query.append('ranges', range);
  const response = await fetch(
    `${SHEETS_BASE_URL}/${encodeURIComponent(spreadsheetId)}?${query.toString()}`,
    { method: 'GET', headers }
  );

  if (!response.ok) {
    await throwForGoogleApiError(response, `Get notes in ${ranges.length} range(s)`);
  }

  return collectNotes((await response.json()) as NotesResponse);
}

/**
 * Each block's cells are positioned from ITS `startRow`/`startColumn`, which are
 * 0-based and absent when 0. Ranges may overlap, and each returns its own block,
 * so a cell already seen is not listed twice.
 */
export function collectNotes(response: NotesResponse): CellNote[] {
  const found = new Map<string, CellNote>();
  for (const sheet of response.sheets ?? []) {
    const title = sheet.properties?.title ?? '';
    for (const block of sheet.data ?? []) {
      block.rowData?.forEach((row, r) => {
        row.values?.forEach((value, c) => {
          if (!value.note) return;
          const address = cellAddress((block.startRow ?? 0) + r, (block.startColumn ?? 0) + c);
          const cell = sheetRange(title, address);
          found.set(cell, { cell, note: value.note });
        });
      });
    }
  }
  return [...found.values()];
}
