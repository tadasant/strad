import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { ClientFactory } from '../server.js';
import { parseSpreadsheetId } from '../utils/parse-spreadsheet-id.js';
import { intendedSheetGid, resolveRange } from '../utils/resolve-range.js';
import { renderValueRange } from '../utils/format-values.js';
import { OFFICE_NOTES_UNREAD, renderNotes } from '../utils/format-notes.js';
import { officeNote } from '../office/to-sheets.js';
import { logError } from '../logging.js';

const PARAM_DESCRIPTIONS = {
  spreadsheet_id:
    'The spreadsheet ID, or the full Sheets URL. A URL carrying #gid= also selects that tab.',
  range:
    'A1 range to read, e.g. "\'Q1 2026\'!A1:D50" or "A1:D50". Omit to read the whole ' +
    'tab. A tab title containing a space or an apostrophe must be quoted, as above.',
  sheet_gid:
    'The tab to read, by gid (the number in a Sheets URL after #gid=). An alternative ' +
    'to naming the tab in `range`; combine it with a bare cell range like "A1:D50" to ' +
    'read part of that tab. Costs one extra metadata lookup.',
  value_render_option:
    'How cells are rendered. FORMATTED_VALUE (default) is what the sheet displays, ' +
    'e.g. "$1,234.00". UNFORMATTED_VALUE is the underlying number, best for arithmetic. ' +
    'FORMULA returns the formula text, e.g. "=SUM(B2:B9)".',
  format:
    'Output shape. "table" (default) renders a markdown table addressed with real A1 ' +
    'column letters and row numbers. "json" returns the raw API valueRange.',
  include_notes:
    'Also return the notes on these cells (the hover text, not comment threads), each with ' +
    'its A1 address. Default false. Costs one extra request.',
} as const;

export const GetSheetValuesSchema = z.object({
  spreadsheet_id: z.string().min(1).describe(PARAM_DESCRIPTIONS.spreadsheet_id),
  range: z.string().optional().describe(PARAM_DESCRIPTIONS.range),
  sheet_gid: z.number().int().optional().describe(PARAM_DESCRIPTIONS.sheet_gid),
  value_render_option: z
    .enum(['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA'])
    .optional()
    .describe(PARAM_DESCRIPTIONS.value_render_option),
  format: z.enum(['table', 'json']).optional().describe(PARAM_DESCRIPTIONS.format),
  include_notes: z.boolean().optional().describe(PARAM_DESCRIPTIONS.include_notes),
});

const TOOL_DESCRIPTION = `Read the cells of one range of a spreadsheet.

**Parameters:**
- spreadsheet_id: ID or full Sheets URL (required)
- range: A1 range, e.g. "'Q1 2026'!A1:D50". Omit for the whole tab
- sheet_gid: tab by gid, instead of naming it in range
- value_render_option: FORMATTED_VALUE (default) | UNFORMATTED_VALUE | FORMULA
- format: "table" (default) | "json"
- include_notes: true to also list the notes on these cells. format_cells sets them

**Returns:** the cells, addressed the way the spreadsheet is — column letters
across the top and real row numbers down the side, so a cell you want to change
later has an address you can pass straight to update_sheet_values.

Large ranges are truncated, and say so. Ask for a narrower range rather than a
whole 20,000-row tab.

**Tip:** run get_spreadsheet first if you do not know the tab names.

**Office files too.** An .xlsx or .csv uploaded to Drive is invisible to
the Sheets API; strad downloads and parses it instead, and says so in the
result. Those files are read-only here and their values are as last saved.`;

export function getSheetValuesTool(_server: Server, clientFactory: ClientFactory) {
  return {
    name: 'get_sheet_values',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object' as const,
      properties: {
        spreadsheet_id: { type: 'string', description: PARAM_DESCRIPTIONS.spreadsheet_id },
        range: { type: 'string', description: PARAM_DESCRIPTIONS.range },
        sheet_gid: { type: 'number', description: PARAM_DESCRIPTIONS.sheet_gid },
        value_render_option: {
          type: 'string',
          enum: ['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA'],
          description: PARAM_DESCRIPTIONS.value_render_option,
        },
        format: {
          type: 'string',
          enum: ['table', 'json'],
          description: PARAM_DESCRIPTIONS.format,
        },
        include_notes: { type: 'boolean', description: PARAM_DESCRIPTIONS.include_notes },
      },
      required: ['spreadsheet_id'],
    },
    handler: async (args: unknown) => {
      try {
        const parsed = GetSheetValuesSchema.parse(args ?? {});
        const spreadsheetId = parseSpreadsheetId(parsed.spreadsheet_id);
        const client = clientFactory();

        const sheetGid = intendedSheetGid({
          spreadsheetIdOrUrl: parsed.spreadsheet_id,
          range: parsed.range,
          sheetGid: parsed.sheet_gid,
        });
        const range = await resolveRange(client, spreadsheetId, { range: parsed.range, sheetGid });

        const valueRange = await client.getValues(spreadsheetId, range, {
          valueRenderOption: parsed.value_render_option,
        });

        // The range Google echoed is the one the values came from, so the notes
        // are read from exactly the same cells.
        const notes =
          parsed.include_notes && !valueRange.officeSource
            ? await client.getNotes(spreadsheetId, [valueRange.range ?? range])
            : undefined;
        const notesUnread = parsed.include_notes && !notes;

        if (parsed.format === 'json') {
          const payload = {
            ...valueRange,
            ...(notes ? { notes } : {}),
            ...(notesUnread ? { notesUnread: OFFICE_NOTES_UNREAD } : {}),
          };
          return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
        }

        const rendered = renderValueRange(valueRange);
        let output = `**Range:** ${valueRange.range ?? range}\n\n`;
        output += rendered.text;
        if (notes) output += renderNotes(notes);
        if (notesUnread) output += `\n\n_${OFFICE_NOTES_UNREAD}_`;
        output += officeNote(valueRange.officeSource);

        return { content: [{ type: 'text', text: output }] };
      } catch (error) {
        logError('get-sheet-values-tool', error);
        return {
          content: [
            {
              type: 'text',
              text: `Error reading values: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    },
  };
}
