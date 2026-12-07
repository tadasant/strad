/**
 * The Notes tools, and the two groups they fall in.
 *
 * - `readonly`  is it signed in, the folders, the notes newest-modified first,
 *               a search, one note's text
 * - `admin`     + sign in (start, answer the SMS code), sign out — the SAME
 *               three tools as the Photos mount (`tool-kit.ts`), over the same
 *               sealed session
 *
 * There is NO write tool: nothing here creates, edits, moves or deletes a
 * note, and nothing in `notes.ts` can.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { ArgError } from "./errors.js";
import type { ICloudNotesService, NoteKey, NoteView } from "./notes-service.js";
import {
  ALL_GROUPS,
  boundedInt,
  guard,
  logoutTool,
  ok,
  optionalBool,
  optionalString,
  parseSince,
  registerToolList,
  startLoginTool,
  statusTool,
  submitCodeTool,
  unofficial,
  type Product,
  type ToolDefinition,
  type ToolGroup,
} from "./tool-kit.js";

export type NotesServiceFactory = () => ICloudNotesService;

const NOTES: Product = { label: "iCloud Notes", reads: "list_notes or get_note", what: "a personal notes account" };
const UNOFFICIAL = unofficial(NOTES);
const NOT_READ =
  "Never read: locked (password-protected) notes' text, Recently Deleted, and notes other people shared with this " +
  "account. ";

const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

function presentNote(n: NoteView): Record<string, unknown> {
  return {
    note_id: n.id,
    title: n.title ?? "(untitled)",
    ...(n.folderName !== undefined ? { folder: n.folderName } : {}),
    ...(n.folderId !== undefined ? { folder_id: n.folderId } : {}),
    ...(n.modifiedAt !== undefined ? { modified_at: iso(n.modifiedAt) } : {}),
    ...(n.createdAt !== undefined ? { created_at: iso(n.createdAt) } : {}),
    ...(n.snippet !== undefined ? { snippet: n.snippet } : {}),
    ...(n.pinned ? { pinned: true } : {}),
    ...(n.locked ? { locked: true } : {}),
  };
}

const INCOMPLETE =
  "The account has more notes than one refresh reads (40,000 records); the oldest may be missing. Retry in a minute to read further.";

/** `next_cursor`: the last note of a page, as `{modifiedAt}~{id}`. Opaque to a caller. */
/** The first `max` UTF-16 units, never ending on half a surrogate pair. */
function cut(text: string, max: number): string {
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

export function encodeCursor(key: NoteKey): string {
  return `${key.modifiedAt}~${key.id}`;
}

export function parseCursor(raw: string | undefined): NoteKey | undefined {
  if (raw === undefined) return undefined;
  const m = /^(-?\d+)~(.+)$/s.exec(raw);
  if (!m) throw new ArgError("`cursor` must be the next_cursor an earlier list_notes call returned.");
  return { modifiedAt: Number(m[1]), id: m[2]! };
}

function listFoldersTool(service: NotesServiceFactory): ToolDefinition {
  return {
    name: "list_folders",
    group: "readonly",
    description:
      "List the account's Notes folders (not Recently Deleted). Each has `folder_id` (pass it to list_notes or " +
      "search_notes), `name`, `note_count`, and `parent_id` when it sits inside another folder. The folder called " +
      '"Notes" is the default one.\n\n' +
      'Example: {"folders":[{"folder_id":"DefaultFolder-CloudKit","name":"Notes","note_count":212},' +
      '{"folder_id":"8E1F…","name":"Recipes","note_count":31}]}\n\n' +
      UNOFFICIAL,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: () =>
      guard(async () => {
        const res = await service().listFolders();
        return ok({
          folders: res.folders.map((f) => ({
            folder_id: f.id,
            name: f.name ?? "(unnamed)",
            note_count: f.noteCount,
            ...(f.parentId ? { parent_id: f.parentId } : {}),
          })),
          ...(res.incomplete ? { note: INCOMPLETE } : {}),
        });
      }),
  };
}

function listNotesTool(service: NotesServiceFactory, now: () => number): ToolDefinition {
  return {
    name: "list_notes",
    group: "readonly",
    description:
      "List notes NEWEST-MODIFIED FIRST, with timestamps: what was written or edited most recently is on top. Each " +
      "item has `note_id` (pass it to get_note), `title`, `folder` and `folder_id`, `modified_at` and `created_at` " +
      "(UTC), `snippet` (Apple's preview of the first lines), `pinned` when pinned, and `locked: true` for a " +
      "password-protected note — listed so you know it exists, but its text is never read.\n\n" +
      'Example: {"total":243,"notes":[{"note_id":"5A0C…","title":"Groceries","folder":"Notes",' +
      '"folder_id":"DefaultFolder-CloudKit","modified_at":"2026-12-06T08:12:40.000Z","created_at":"2026-11-02T19:00:01.000Z",' +
      '"snippet":"eggs, oat milk, …"}],"next_cursor":"1765008760000~5A0C…"}\n\n' +
      "Narrow with `folder_id` (from list_folders) or `modified_since` (\"2h\", \"3d\", an ISO time). Page with " +
      "`next_cursor`; a note edited while you page moves to the top rather than shifting the pages. To find a note by what it says, use search_notes. " +
      NOT_READ +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200, description: "How many notes. Default 20, at most 200." },
        folder_id: { type: "string", description: "Only this folder's notes. Ids come from list_folders. Default: every folder." },
        modified_since: {
          type: "string",
          description: 'Only notes modified at or after this: an ISO 8601 time or a duration back from now ("30m", "2h", "3d").',
        },
        cursor: { type: "string", description: "The `next_cursor` of an earlier call with the same filters, for the next (older) page." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const since = optionalString(args, "modified_since");
        const folderId = optionalString(args, "folder_id");
        const cursor = parseCursor(optionalString(args, "cursor"));
        const res = await service().listNotes({
          limit: boundedInt(args, "limit", 20, 200),
          ...(cursor ? { after: cursor } : {}),
          ...(folderId ? { folderId } : {}),
          ...(since ? { modifiedSince: parseSince(since, now()) } : {}),
        });
        return ok({
          total: res.total,
          notes: res.notes.map(presentNote),
          ...(res.next !== undefined ? { next_cursor: encodeCursor(res.next) } : {}),
          ...(res.incomplete ? { note: INCOMPLETE } : {}),
        });
      }),
  };
}

function searchNotesTool(service: NotesServiceFactory): ToolDefinition {
  return {
    name: "search_notes",
    group: "readonly",
    description:
      "Find notes by the words in them. Every word of `query` must appear (case-insensitive) in the note's title, " +
      "snippet, folder name or — by default — its full text. Results are newest-modified first, each with " +
      "`matched_in` (`title_or_snippet`, or `body` with an `excerpt` around the first word).\n\n" +
      "The full-text pass reads the bodies of up to the 1,000 newest notes that the title did not already match; " +
      "`scanned` and `not_scanned` say how many. The first full-text search on a large account takes a while; " +
      "repeats are cached. `full_text: false` searches titles and snippets only, instantly.\n\n" +
      'Example: {"notes":[{"note_id":"5A0C…","title":"Wifi","modified_at":"2026-10-01T10:00:00.000Z",' +
      '"matched_in":"body","excerpt":"…guest network password is on the fridge…"}],"scanned":243,"not_scanned":0}\n\n' +
      NOT_READ +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The words to find. Every one must appear." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "How many notes. Default 20, at most 100." },
        folder_id: { type: "string", description: "Only this folder. Ids come from list_folders." },
        full_text: { type: "boolean", description: "Also search note bodies. Default true." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const query = optionalString(args, "query");
        if (!query) throw new ArgError("`query` is required.");
        const folderId = optionalString(args, "folder_id");
        const fullText = args.full_text === undefined || args.full_text === null ? true : optionalBool(args, "full_text");
        const res = await service().searchNotes({
          query,
          limit: boundedInt(args, "limit", 20, 100),
          fullText,
          ...(folderId ? { folderId } : {}),
        });
        return ok({
          notes: res.notes.map((n) => ({
            ...presentNote(n),
            matched_in: n.matchedIn,
            ...(n.excerpt !== undefined ? { excerpt: n.excerpt } : {}),
          })),
          ...(fullText ? { scanned: res.scanned, not_scanned: res.notScanned } : {}),
          ...(res.incomplete ? { note: INCOMPLETE } : {}),
        });
      }),
  };
}

function getNoteTool(service: NotesServiceFactory): ToolDefinition {
  return {
    name: "get_note",
    group: "readonly",
    description:
      "Read one note's full text. `format: \"markdown\"` (default) keeps its structure — title and headings as `#`, " +
      "bulleted, numbered and checklist items (`- [ ]` / `- [x]`), monospaced blocks as code, bold, italic, " +
      'strikethrough and links; `"plain"` is the bare text, checklist items as `[ ]` / `[x]`.\n\n' +
      "ATTACHMENTS ARE NAMED, NOT READ. Each one stands in the text as `[attachment N: kind]` (a hashtag or mention " +
      "as its text when Apple says it) and is listed in `attachments` with `attachment_id`, `kind` (`image`, `scan`, " +
      "`pdf`, `drawing`, `table`, `link`, `audio`, `video`, `file`, …), its `type` (a UTI) and a `title` or `url` when " +
      "Apple has one. An image's pixels and a table's cells are not returned.\n\n" +
      "A locked note returns its title with `locked: true` and `skipped` — never its text. Long notes are cut at " +
      "`max_chars` (`truncated: true`).\n\n" +
      'Example: {"note_id":"5A0C…","title":"Groceries","folder":"Notes","modified_at":"2026-12-06T08:12:40.000Z",' +
      '"format":"markdown","text":"# Groceries\\n- [ ] eggs\\n- [x] oat milk\\n[attachment 1: image]",' +
      '"attachments":[{"attachment_id":"9C2D…","kind":"image","type":"public.jpeg"}]}\n\n' +
      "Get `note_id` from list_notes or search_notes. " +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        note_id: { type: "string", description: "A `note_id` from list_notes or search_notes." },
        format: { type: "string", enum: ["markdown", "plain"], description: "Default markdown." },
        max_chars: {
          type: "integer",
          minimum: 1,
          maximum: 200000,
          description: "Cut the text after this many characters. Default 50,000.",
        },
      },
      required: ["note_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const id = optionalString(args, "note_id");
        if (!id) throw new ArgError("`note_id` is required.");
        const format = optionalString(args, "format") ?? "markdown";
        if (format !== "markdown" && format !== "plain") throw new ArgError("`format` must be markdown or plain.");
        const max = boundedInt(args, "max_chars", 50_000, 200_000);
        const read = await service().getNote(id, format);
        const base = presentNote(read.note);
        delete base.snippet;
        if (read.note.locked) {
          return ok({
            ...base,
            skipped: "This note is locked with a password. Its text is never read by this server.",
          });
        }
        if (read.unreadable !== undefined) {
          return ok({
            ...base,
            skipped: `The note's text could not be decoded (${read.unreadable}). Its title and snippet are in list_notes.`,
          });
        }
        const text = read.text ?? "";
        return ok({
          ...base,
          format,
          text: text.length > max ? cut(text, max) : text,
          ...(text.length > max ? { truncated: true, total_chars: text.length } : {}),
          attachments: read.attachments.map((a) => ({
            attachment_id: a.attachment_id,
            kind: a.kind,
            ...(a.type ? { type: a.type } : {}),
            ...(a.title ? { title: a.title } : {}),
            ...(a.url ? { url: a.url } : {}),
          })),
        });
      }),
  };
}

export function notesToolDefinitions(
  service: NotesServiceFactory,
  groups: ToolGroup[] = ALL_GROUPS,
  now: () => number = Date.now,
): ToolDefinition[] {
  return [
    statusTool(() => service().session, NOTES),
    listFoldersTool(service),
    listNotesTool(service, now),
    searchNotesTool(service),
    getNoteTool(service),
    startLoginTool(() => service().session),
    submitCodeTool(() => service().session),
    logoutTool(() => service().session),
  ].filter((t) => groups.includes(t.group));
}

export const notesToolNames = (groups: ToolGroup[] = ALL_GROUPS): string[] =>
  notesToolDefinitions(() => {
    throw new Error("names only");
  }, groups).map((t) => t.name);

export function registerNotesTools(
  server: Server,
  service: NotesServiceFactory,
  groups: ToolGroup[] = ALL_GROUPS,
  now: () => number = Date.now,
): void {
  registerToolList(server, notesToolDefinitions(service, groups, now));
}
