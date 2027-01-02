import type { CellNote } from '../google-sheets-client/lib/notes.js';
import { MAX_CHARS } from './format-values.js';

/** What a read says instead of notes when the file is an uploaded Office one. */
export const OFFICE_NOTES_UNREAD =
  'Notes were not read: strad parses the values of an Office file, not its notes or comments.';

/**
 * The notes section of a read. Each note is a JSON string, so one with line
 * breaks stays on its own line and cannot be mistaken for the next cell's.
 */
export function renderNotes(notes: CellNote[]): string {
  if (notes.length === 0) return '\n\n**Notes:** none on these cells.';

  const lines: string[] = [];
  let chars = 0;
  for (const { cell, note } of notes) {
    const line = `- ${cell} — ${JSON.stringify(note)}`;
    if (lines.length > 0 && chars + line.length > MAX_CHARS) break;
    lines.push(line);
    chars += line.length;
  }
  let text = `\n\n**Notes (${notes.length}):**\n${lines.join('\n')}`;
  if (lines.length < notes.length) {
    text +=
      `\n\n_Truncated: showing ${lines.length} of ${notes.length} notes (hit the ` +
      `${MAX_CHARS}-character cap). Ask for a narrower range._`;
  }
  return text;
}
