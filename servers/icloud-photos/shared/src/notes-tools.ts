/**
 * The Notes tools, and the four groups they fall in.
 *
 * - `readonly`     is it signed in, the folders, the notes newest-modified
 *                  first, a search, one note's text
 * - `write`        create a note, append to one, replace one's text, move one
 *                  between folders, delete one to Recently Deleted
 * - `destructive`  delete a note in Recently Deleted for good
 * - `admin`        sign in (start, answer the SMS code), sign out — the SAME
 *                  three tools as the Photos mount (`tool-kit.ts`), over the
 *                  same sealed session
 *
 * In strad the split is a slug's `tools:` allow-list: a reader slug lists the
 * five `readonly` names, a writer slug adds `write` and, if it should, the one
 * `destructive` name.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { ArgError } from "./errors.js";
import type { AppendAs, ICloudNotesService, NoteKey, NoteView, WriteResult } from "./notes-service.js";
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

const WRITTEN =
  "UNVERIFIED FORMAT: Apple publishes nothing about how a note is stored, so this server writes it the way " +
  "iCloud.com was observed to. Every write is read back and checked before it is reported; a write the server " +
  "cannot account for is refused before anything is sent. Never written: locked (password-protected) notes, " +
  "notes shared with other people. ";

const MARKDOWN =
  "Markdown, the same subset get_note returns: `## Heading`, `### Subheading`, `- [ ] item` / `- [x] item` " +
  "(checklist), `- item` (bulleted), `1. item` (numbered), two spaces of indent per list level, ``` fences " +
  "(monospaced), **bold**, *italic*, ~~strikethrough~~, [text](https://…). Images and tables cannot be written.";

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

function presentWrite(res: WriteResult): Record<string, unknown> {
  const out = presentNote(res.note);
  delete out.snippet;
  return {
    ...out,
    ...(res.text !== undefined ? { text_chars: res.text.length } : {}),
    ...(res.detail ? { detail: res.detail } : {}),
  };
}

const noteIdArg = {
  note_id: { type: "string", description: "A `note_id` from list_notes, search_notes or create_note." },
};

function createNoteTool(service: NotesServiceFactory): ToolDefinition {
  return {
    name: "create_note",
    group: "write",
    description:
      "Create a note. `title` becomes its first line (Apple's title); `body` is the rest, in " +
      MARKDOWN +
      " It goes in the \"Notes\" folder unless `folder_id` (from list_folders) says otherwise.\n\n" +
      'Example: {"note_id":"7D1E…","title":"Groceries","folder":"Notes","folder_id":"DefaultFolder-CloudKit",' +
      '"modified_at":"2026-12-07T09:00:00.000Z","created_at":"2026-12-07T09:00:00.000Z","text_chars":27}\n\n' +
      "Calling it twice makes two notes. To add to a note that exists, use append_to_note. " +
      WRITTEN +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: 'One line: the note\'s title, e.g. "Groceries".' },
        body: { type: "string", description: 'The rest of the note, in Markdown, e.g. "- [ ] eggs\\n- [ ] oat milk". Default empty.' },
        folder_id: { type: "string", description: "A `folder_id` from list_folders. Default: the \"Notes\" folder." },
      },
      required: ["title"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const title = optionalString(args, "title");
        if (!title) throw new ArgError("`title` is required.");
        const body = optionalString(args, "body");
        const folderId = optionalString(args, "folder_id");
        const res = await service().createNote({ title, ...(body !== undefined ? { body } : {}), ...(folderId ? { folderId } : {}) });
        return ok(presentWrite(res));
      }),
  };
}

function appendToNoteTool(service: NotesServiceFactory): ToolDefinition {
  return {
    name: "append_to_note",
    group: "write",
    description:
      "Add text to the END of a note, leaving everything already in it — text, formatting, attachments — as it is. " +
      "`text` is " +
      MARKDOWN +
      "\n\nCHECKLISTS: with `as: \"auto\"` (the default), when the note's last paragraph is a checklist item, " +
      "each plain line of `text` is added as an unchecked checklist item — so appending \"eggs\\noat milk\" to a " +
      "grocery list adds two boxes. `as: \"checklist\"` does that on any note; `as: \"text\"` never does. Lines with " +
      "their own list marker keep it.\n\n" +
      'Example: {"note_id":"5A0C…","title":"Groceries","folder":"Notes","modified_at":"2026-12-07T09:01:12.000Z",' +
      '"text_chars":58,"detail":"Plain lines were added as unchecked checklist items."}\n\n' +
      "Not idempotent: calling it twice adds the text twice. A note edited elsewhere at the same moment is re-read and " +
      "appended to once more, so nothing is overwritten. " +
      WRITTEN +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        ...noteIdArg,
        text: { type: "string", description: "What to add, in Markdown. Starts on a new line." },
        as: {
          type: "string",
          enum: ["auto", "checklist", "text"],
          description:
            "auto (default): plain lines become checklist items when the note ends in one. checklist: always. text: never.",
        },
      },
      required: ["note_id", "text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const id = optionalString(args, "note_id");
        if (!id) throw new ArgError("`note_id` is required.");
        const text = optionalString(args, "text");
        if (!text) throw new ArgError("`text` is required.");
        const as = optionalString(args, "as") ?? "auto";
        if (as !== "auto" && as !== "checklist" && as !== "text") throw new ArgError("`as` must be auto, checklist or text.");
        return ok(presentWrite(await service().appendToNote({ id, text, as: as as AppendAs })));
      }),
  };
}

function replaceNoteBodyTool(service: NotesServiceFactory): ToolDefinition {
  return {
    name: "replace_note_body",
    group: "write",
    description:
      "Replace a note's WHOLE text. The first line of `text` is the title (a leading `# ` is dropped); the rest is " +
      MARKDOWN +
      "\n\nTo edit a note, read it with get_note (markdown), change the text, and pass all of it back here. To only " +
      "add to the end, use append_to_note: it keeps the note's formatting exactly, which a replace rewrites from the " +
      "Markdown. REFUSED on a note with attachments (images, scans, tables, drawings, links), which a replace would " +
      "orphan. The old text is not kept anywhere this server can read.\n\n" +
      'Example: {"note_id":"5A0C…","title":"Groceries","folder":"Notes","modified_at":"2026-12-07T09:03:40.000Z","text_chars":41}\n\n' +
      WRITTEN +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        ...noteIdArg,
        text: { type: "string", description: 'The note\'s full new text, title first, e.g. "Groceries\\n- [ ] eggs".' },
      },
      required: ["note_id", "text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const id = optionalString(args, "note_id");
        if (!id) throw new ArgError("`note_id` is required.");
        const text = optionalString(args, "text");
        if (!text) throw new ArgError("`text` is required.");
        return ok(presentWrite(await service().replaceNoteBody({ id, text })));
      }),
  };
}

function moveNoteTool(service: NotesServiceFactory): ToolDefinition {
  return {
    name: "move_note",
    group: "write",
    description:
      "Move a note to another folder (`folder_id` from list_folders). A note delete_note put in Recently Deleted is " +
      "recovered the same way: move it to any folder. Its text is not touched.\n\n" +
      'Example: {"note_id":"5A0C…","title":"Groceries","folder":"Recipes","folder_id":"8E1F…","modified_at":"2026-12-06T08:12:40.000Z"}\n\n' +
      WRITTEN +
      UNOFFICIAL,
    inputSchema: {
      type: "object",
      properties: {
        ...noteIdArg,
        folder_id: { type: "string", description: "Where to: a `folder_id` from list_folders. Not Recently Deleted — use delete_note." },
      },
      required: ["note_id", "folder_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const id = optionalString(args, "note_id");
        const folderId = optionalString(args, "folder_id");
        if (!id || !folderId) throw new ArgError("`note_id` and `folder_id` are required.");
        return ok(presentWrite(await service().moveNote({ id, folderId })));
      }),
  };
}

function deleteNoteTool(service: NotesServiceFactory): ToolDefinition {
  return {
    name: "delete_note",
    group: "write",
    description:
      "Delete a note the way Notes does: it moves to Recently Deleted, where Apple keeps it for up to 30 days and " +
      "move_note (or the Notes app) recovers it. Keep the `note_id`: list_notes and search_notes do not show " +
      "Recently Deleted.\n\n" +
      'Example: {"note_id":"5A0C…","title":"Groceries","folder":"Recently Deleted","folder_id":"TrashFolder-CloudKit",' +
      '"detail":"Moved to Recently Deleted. move_note with a folder_id recovers it."}\n\n' +
      WRITTEN +
      UNOFFICIAL,
    inputSchema: { type: "object", properties: { ...noteIdArg }, required: ["note_id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const id = optionalString(args, "note_id");
        if (!id) throw new ArgError("`note_id` is required.");
        return ok(presentWrite(await service().deleteNote({ id })));
      }),
  };
}

function deleteNotePermanentlyTool(service: NotesServiceFactory): ToolDefinition {
  return {
    name: "delete_note_permanently",
    group: "destructive",
    description:
      "Delete a note FOR GOOD: it cannot be recovered, by this server or in Notes. Only a note already in Recently " +
      "Deleted (put there by delete_note) — anything else is refused, so a permanent delete is always two calls.\n\n" +
      'Example: {"deleted":true,"note_id":"5A0C…","title":"Groceries"}\n\n' +
      WRITTEN +
      UNOFFICIAL,
    inputSchema: { type: "object", properties: { ...noteIdArg }, required: ["note_id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    handler: (args) =>
      guard(async () => {
        const id = optionalString(args, "note_id");
        if (!id) throw new ArgError("`note_id` is required.");
        const res = await service().purgeNote({ id });
        return ok({ deleted: true, ...res });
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
    createNoteTool(service),
    appendToNoteTool(service),
    replaceNoteBodyTool(service),
    moveNoteTool(service),
    deleteNoteTool(service),
    deleteNotePermanentlyTool(service),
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
