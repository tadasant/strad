/**
 * The Notes reads, on the shared iCloud session (`session.ts`).
 *
 * AN INDEX IN MEMORY, KEPT CURRENT BY SYNC TOKEN. Lists and searches read a
 * per-process index of every note's and folder's METADATA (title, snippet,
 * folder, dates), built by walking the zone's changes once and then asking
 * only for what changed since the last token — at most every
 * `REFRESH_EVERY_MS`, so a burst of calls costs one request. Nothing in it is
 * written anywhere: a new instance builds its own.
 *
 * Bodies are read per note, on demand. A full-text search reads the bodies of
 * the newest notes, in batches, and keeps each decoded text keyed on the
 * note's modification time, within a fixed memory budget.
 *
 * NEVER READ: a locked note's body (listed with `locked: true`, its body
 * skipped), anything in Recently Deleted, notes shared WITH the account by
 * someone else (they live in CloudKit's shared database, not this zone).
 *
 * THE WRITES (create, append, replace, move, delete to Recently Deleted,
 * permanent delete) each read the note fresh, compute the write from that
 * version, and send it with that version's change tag. A note edited in
 * between answers `CONFLICT`, and the write is computed again ONCE from the
 * newer version — a body edit is an append or a replace at the end of
 * Apple's CRDT (`note-crdt.ts`), so replaying it on a newer version is the
 * same edit. Every write is then READ BACK and checked before it is reported.
 *
 * NEVER WRITTEN: a locked note (not edited, moved, deleted or purged), a note
 * shared with other people, a body `note-crdt.ts` cannot account for, and —
 * by a replace — a note with attachments, whose records a replace would
 * orphan.
 */
import { NOTES_CONTAINER, CloudKitError } from "./cloudkit.js";
import { AppleUnreachableError } from "./http.js";
import { ArgError, NotFoundError, WriteRefusedError } from "./errors.js";
import { logWarning } from "./logging.js";
import { decodeNoteBody, NoteBodyError, parseMessage, renderNote, type AttachmentDetail, type RenderedAttachment } from "./note-body.js";
import { clean, compose, KIND, parseParagraphs, snippetOf, titleOf } from "./note-compose.js";
import { editBody, newBody, newRecordName, parseBody, replicaUuid, runParagraphStyle, type Composed } from "./note-crdt.js";
import {
  DEFAULT_FOLDER,
  MAX_CHANGE_PAGES,
  NotesClient,
  TRASH_FOLDER,
  encryptedText,
  folderRef,
  type FieldValue,
  type FolderMeta,
  type NoteMeta,
  type WritableNote,
} from "./notes.js";
import type { ICloudSession } from "./session.js";

/** How stale the index may be before a call asks CloudKit what changed. */
export const REFRESH_EVERY_MS = 15_000;
/** Notes per body lookup, and how many a full-text search reads at most. */
export const BODY_BATCH = 50;
export const MAX_FULL_TEXT_NOTES = 1000;
/** Decoded bodies kept for search, in UTF-16 code units (~2 bytes each). */
export const BODY_CACHE_CHARS = 20_000_000;
/** Attachments whose own record a get_note reads (for a title or a hashtag's text). */
export const MAX_ATTACHMENT_LOOKUPS = 100;

/** Where a page of `list_notes` ended: the last note's modification time and id. */
export interface NoteKey {
  modifiedAt: number;
  id: string;
}

/** The list's one order: newest-modified first, ties by id. Negative when `a` comes first. */
export function byNewest(a: { modifiedAt?: number; id: string }, b: { modifiedAt?: number; id: string }): number {
  return (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The longest note body a write sends, in characters: Apple's own editor slows long before this. */
export const MAX_WRITE_CHARS = 200_000;

/** What a write reports: the note as it now reads back. */
export interface WriteResult {
  note: NoteView;
  /** The note's whole text after the write, plain. */
  text?: string;
  /** What happened, in a sentence, when it is not obvious from the call. */
  detail?: string;
}

export type AppendAs = "auto" | "checklist" | "text";

const isConflict = (err: unknown) =>
  err instanceof CloudKitError && (err.code === "CONFLICT" || /oplock/i.test(err.message));

export interface NotesServiceOptions {
  now?: () => number;
}

export interface NoteView extends NoteMeta {
  folderName?: string;
}

export interface FolderView extends FolderMeta {
  noteCount: number;
}

export interface NoteRead {
  note: NoteView;
  /** Absent when the note is locked. */
  text?: string;
  attachments: RenderedAttachment[];
  /** The body was undecodable; the reason. */
  unreadable?: string;
}

interface Index {
  notes: Map<string, NoteMeta>;
  folders: Map<string, FolderMeta>;
  syncToken?: string;
  refreshedAt: number;
  /** The last walk hit `MAX_CHANGE_PAGES` with more to come. */
  incomplete: boolean;
}

export class ICloudNotesService {
  private readonly now: () => number;
  private index: Index | undefined;
  private refreshing: Promise<Index> | undefined;
  private readonly bodyCache = new Map<string, { modifiedAt: number | undefined; text: string }>();
  private bodyCacheChars = 0;

  constructor(
    readonly session: ICloudSession,
    options: NotesServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  private withNotes<T>(run: (notes: NotesClient) => Promise<T>): Promise<T> {
    return this.session.withDatabase(NOTES_CONTAINER, (db) => run(new NotesClient(db)));
  }

  // ---- the index ------------------------------------------------------------

  private async current(): Promise<Index> {
    const idx = this.index;
    if (idx && this.now() - idx.refreshedAt < REFRESH_EVERY_MS) return idx;
    if (!this.refreshing) {
      this.refreshing = this.refresh(idx).finally(() => {
        this.refreshing = undefined;
      });
    }
    return this.refreshing;
  }

  private async refresh(previous: Index | undefined): Promise<Index> {
    try {
      return await this.withNotes(async (client) => {
        try {
          return await this.walk(client, previous);
        } catch (err) {
          // A token CloudKit no longer honours: start over from nothing.
          if (previous?.syncToken && err instanceof CloudKitError && err.code === "CHANGE_TOKEN_EXPIRED") {
            logWarning("notes sync token expired; reading the whole zone again");
            return this.walk(client, undefined);
          }
          throw err;
        }
      });
    } catch (err) {
      // A transient failure keeps the index this process already has: a list a
      // few seconds stale beats no list. Anything else (signed out, ADP, a
      // refusal) is the caller's answer.
      const transient = err instanceof AppleUnreachableError || (err instanceof CloudKitError && err.status >= 500);
      if (previous && transient) {
        logWarning(`notes refresh failed, serving the last index: ${err instanceof Error ? err.message : String(err)}`);
        return previous;
      }
      throw err;
    }
  }

  private async walk(client: NotesClient, previous: Index | undefined): Promise<Index> {
    const next: Index = {
      notes: new Map(previous?.notes),
      folders: new Map(previous?.folders),
      ...(previous?.syncToken ? { syncToken: previous.syncToken } : {}),
      refreshedAt: this.now(),
      incomplete: false,
    };
    for (let pages = 0; ; pages++) {
      if (pages >= MAX_CHANGE_PAGES) {
        next.incomplete = true;
        break;
      }
      const page = await client.changes(next.syncToken);
      for (const id of page.deleted) {
        next.notes.delete(id);
        next.folders.delete(id);
      }
      for (const n of page.notes) next.notes.set(n.id, n);
      for (const f of page.folders) next.folders.set(f.id, f);
      if (page.syncToken) next.syncToken = page.syncToken;
      if (!page.moreComing || !page.syncToken) break;
    }
    this.index = next;
    return next;
  }

  private view(idx: Index, n: NoteMeta): NoteView {
    const name = n.folderId ? idx.folders.get(n.folderId)?.name : undefined;
    return { ...n, ...(name !== undefined ? { folderName: name } : {}) };
  }

  /** Every note outside Recently Deleted, newest-modified first (pinned notes are not floated). */
  private live(idx: Index): NoteMeta[] {
    return [...idx.notes.values()].filter((n) => n.folderId !== TRASH_FOLDER).sort(byNewest);
  }

  // ---- reads ----------------------------------------------------------------

  async listFolders(): Promise<{ folders: FolderView[]; incomplete: boolean }> {
    const idx = await this.current();
    const counts = new Map<string, number>();
    for (const n of this.live(idx)) if (n.folderId) counts.set(n.folderId, (counts.get(n.folderId) ?? 0) + 1);
    const folders = [...idx.folders.values()]
      .filter((f) => f.id !== TRASH_FOLDER)
      .map((f) => ({ ...f, noteCount: counts.get(f.id) ?? 0 }))
      .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
    return { folders, incomplete: idx.incomplete };
  }

  private checkFolder(idx: Index, folderId: string | undefined): void {
    if (folderId === TRASH_FOLDER) throw new ArgError("Recently Deleted is not read by this server.");
    if (folderId && !idx.folders.has(folderId)) {
      throw new NotFoundError(`No folder with id "${folderId}". Ids come from list_folders.`);
    }
  }

  /**
   * A page of notes, newest-modified first. `after` is a KEYSET cursor — the
   * last item of the previous page — not an offset: a note edited or deleted
   * between pages moves or leaves the list without shifting the next page.
   */
  async listNotes(input: { limit: number; after?: NoteKey; folderId?: string; modifiedSince?: number }): Promise<{
    notes: NoteView[];
    total: number;
    next?: NoteKey;
    incomplete: boolean;
  }> {
    const idx = await this.current();
    this.checkFolder(idx, input.folderId);
    let all = this.live(idx);
    if (input.folderId) all = all.filter((n) => n.folderId === input.folderId);
    if (input.modifiedSince !== undefined) all = all.filter((n) => (n.modifiedAt ?? 0) >= input.modifiedSince!);
    const total = all.length;
    const after = input.after;
    const rest = after ? all.filter((n) => byNewest(n, { modifiedAt: after.modifiedAt, id: after.id }) > 0) : all;
    const page = rest.slice(0, input.limit);
    const last = page[page.length - 1];
    return {
      notes: page.map((n) => this.view(idx, n)),
      total,
      ...(last && rest.length > page.length ? { next: { modifiedAt: last.modifiedAt ?? 0, id: last.id } } : {}),
      incomplete: idx.incomplete,
    };
  }

  /**
   * Every term (case-insensitive) must appear in the note's title, snippet,
   * folder name or — with `fullText` — its body. Newest-modified first.
   */
  async searchNotes(input: { query: string; limit: number; folderId?: string; fullText: boolean }): Promise<{
    notes: Array<NoteView & { matchedIn: "title_or_snippet" | "body"; excerpt?: string }>;
    scanned: number;
    notScanned: number;
    incomplete: boolean;
  }> {
    const terms = input.query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t !== "");
    if (terms.length === 0) throw new ArgError("`query` must have at least one word.");
    const idx = await this.current();
    this.checkFolder(idx, input.folderId);
    let pool = this.live(idx);
    if (input.folderId) pool = pool.filter((n) => n.folderId === input.folderId);
    const meta = (n: NoteMeta) =>
      [n.title, n.snippet, n.folderId ? idx.folders.get(n.folderId)?.name : undefined].filter(Boolean).join("\n").toLowerCase();

    const hits: Array<NoteView & { matchedIn: "title_or_snippet" | "body"; excerpt?: string }> = [];
    let scanned = 0;
    let notScanned = 0;
    const bodyCandidates: NoteMeta[] = [];
    for (const n of pool) {
      const m = meta(n);
      if (terms.every((t) => m.includes(t))) {
        hits.push({ ...this.view(idx, n), matchedIn: "title_or_snippet" });
        continue;
      }
      if (!input.fullText || n.locked) continue;
      if (bodyCandidates.length < MAX_FULL_TEXT_NOTES) bodyCandidates.push(n);
      else notScanned++;
    }
    if (input.fullText) {
      const texts = await this.bodiesFor(bodyCandidates);
      for (const n of bodyCandidates) {
        const text = texts.get(n.id);
        // A body that did not decode was not searched: counted as such.
        if (text === undefined) {
          notScanned++;
          continue;
        }
        scanned++;
        const lower = `${meta(n)}\n${text.toLowerCase()}`;
        if (terms.every((t) => lower.includes(t))) {
          hits.push({ ...this.view(idx, n), matchedIn: "body", excerpt: excerpt(text, terms[0]!) });
        }
      }
      hits.sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0));
    }
    return { notes: hits.slice(0, input.limit), scanned, notScanned, incomplete: idx.incomplete };
  }

  /** Plain text of each note, from the cache when its modification time still matches. */
  private async bodiesFor(notes: NoteMeta[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const missing: NoteMeta[] = [];
    for (const n of notes) {
      const hit = this.bodyCache.get(n.id);
      if (hit && hit.modifiedAt === n.modifiedAt) out.set(n.id, hit.text);
      else missing.push(n);
    }
    for (let i = 0; i < missing.length; i += BODY_BATCH) {
      const batch = missing.slice(i, i + BODY_BATCH);
      const raw = await this.withNotes((client) => client.bodies(batch.map((n) => n.id)));
      for (const n of batch) {
        const b64 = raw.get(n.id);
        let text = "";
        if (b64) {
          try {
            text = renderNote(decodeNoteBody(b64), "plain").text;
          } catch (err) {
            if (!(err instanceof NoteBodyError)) throw err;
            continue;
          }
        }
        out.set(n.id, text);
        this.remember(n, text);
      }
    }
    return out;
  }

  private remember(n: NoteMeta, text: string): void {
    const old = this.bodyCache.get(n.id);
    if (old) {
      this.bodyCacheChars -= old.text.length;
      this.bodyCache.delete(n.id);
    }
    if (text.length > BODY_CACHE_CHARS / 10) return;
    this.bodyCache.set(n.id, { modifiedAt: n.modifiedAt, text });
    this.bodyCacheChars += text.length;
    // Oldest insertion first: a Map iterates in insertion order.
    for (const [id, entry] of this.bodyCache) {
      if (this.bodyCacheChars <= BODY_CACHE_CHARS) break;
      this.bodyCache.delete(id);
      this.bodyCacheChars -= entry.text.length;
    }
  }

  /** From the index when it is built; otherwise one lookup, so a cold get_note does not walk the zone. */
  private async folderName(folderId: string | undefined): Promise<string | undefined> {
    if (!folderId) return undefined;
    const known = this.index?.folders.get(folderId);
    if (known) return known.name;
    try {
      return (await this.withNotes((client) => client.folder(folderId)))?.name;
    } catch (err) {
      logWarning(`folder lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  async getNote(id: string, format: "markdown" | "plain"): Promise<NoteRead> {
    const record = await this.withNotes((client) => client.note(id));
    if (!record) throw new NotFoundError(`No note with id "${id}". Ids come from list_notes or search_notes.`);
    if (record.meta.folderId === TRASH_FOLDER) throw new NotFoundError("That note is in Recently Deleted; this server does not read it.");
    const name = await this.folderName(record.meta.folderId);
    const note: NoteView = { ...record.meta, ...(name !== undefined ? { folderName: name } : {}) };
    if (record.meta.locked) return { note, attachments: [] };
    if (!record.body) return { note, text: "", attachments: [] };
    let doc;
    try {
      doc = decodeNoteBody(record.body);
    } catch (err) {
      if (!(err instanceof NoteBodyError)) throw err;
      return { note, attachments: [], unreadable: err.message };
    }
    const attachmentIds = [...new Set(doc.runs.map((r) => r.attachment?.id).filter((x): x is string => x !== undefined))];
    const details = new Map<string, AttachmentDetail>();
    if (attachmentIds.length > 0) {
      try {
        const records = await this.withNotes((client) => client.attachments(attachmentIds.slice(0, MAX_ATTACHMENT_LOOKUPS)));
        for (const a of records) {
          details.set(a.id, {
            ...(a.uti ? { uti: a.uti } : {}),
            ...(a.title ?? a.summary ? { title: (a.title ?? a.summary)! } : {}),
            ...(a.altText ? { altText: a.altText } : {}),
            ...(a.url ? { url: a.url } : {}),
          });
        }
      } catch (err) {
        // The details are garnish: the body reads without them.
        logWarning(`attachment lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const rendered = renderNote(doc, format, details);
    this.remember(record.meta, format === "plain" ? rendered.text : renderNote(doc, "plain").text);
    return { note, text: rendered.text, attachments: rendered.attachments };
  }

  // ---- writes ---------------------------------------------------------------

  /** This server's replica in every note it edits: fixed per Apple ID (`note-crdt.ts`). */
  private replica(): Buffer {
    return replicaUuid(this.session.appleId);
  }

  /** A write lands: the next list re-reads what changed, and the body cache forgets the note. */
  private written(id: string): void {
    if (this.index) this.index.refreshedAt = Number.NEGATIVE_INFINITY;
    const old = this.bodyCache.get(id);
    if (old) {
      this.bodyCacheChars -= old.text.length;
      this.bodyCache.delete(id);
    }
  }

  /**
   * The folders from `folderId` up to the top, read fresh. A note in a shared
   * folder has no `share` of its own — CloudKit sets it only on the root of a
   * share — so whether a note is shared is a question about its folders too.
   */
  private async chain(client: NotesClient, folderId: string | undefined): Promise<{ shared: boolean; trashed: boolean }> {
    let shared = false;
    let trashed = false;
    const seen = new Set<string>();
    for (let id = folderId; id && !seen.has(id) && seen.size < 20; ) {
      seen.add(id);
      if (id === TRASH_FOLDER) trashed = true;
      if (id === DEFAULT_FOLDER || id === TRASH_FOLDER) break;
      const f = await client.folder(id);
      if (!f) break;
      if (f.shared) shared = true;
      id = f.parentId;
    }
    return { shared, trashed };
  }

  /** The note, refused when it is not one this server writes. */
  private async writable(client: NotesClient, id: string, purpose: string): Promise<WritableNote> {
    const note = await client.forWrite(id);
    if (!note) throw new NotFoundError(`No note with id "${id}". Ids come from list_notes or search_notes.`);
    if (note.meta.locked) {
      throw new WriteRefusedError(`That note is locked with a password. This server never ${purpose} a locked note; unlock it in Notes first.`);
    }
    if (note.shared || (await this.chain(client, note.meta.folderId)).shared) {
      throw new WriteRefusedError(`That note is shared with other people, or is in a shared folder. This server does not ${purpose} shared notes.`);
    }
    return note;
  }

  private async nameOf(client: NotesClient, folderId: string | undefined): Promise<string | undefined> {
    if (!folderId) return undefined;
    const known = this.index?.folders.get(folderId);
    if (known) return known.name;
    return (await client.folder(folderId))?.name;
  }

  /** A folder a note may be filed in: it exists, it is not in Recently Deleted, and nobody else shares it. */
  private async target(client: NotesClient, folderId: string): Promise<void> {
    if (folderId === TRASH_FOLDER) throw new ArgError("To move a note to Recently Deleted, use delete_note.");
    if (folderId === DEFAULT_FOLDER) return;
    if (!(await client.folder(folderId))) throw new NotFoundError(`No folder with id "${folderId}". Ids come from list_folders.`);
    const { shared, trashed } = await this.chain(client, folderId);
    if (trashed) throw new WriteRefusedError("That folder is in Recently Deleted. Pick a folder from list_folders.");
    if (shared) throw new WriteRefusedError("That folder is shared with other people. This server does not write into shared folders.");
  }

  /**
   * Run the read-compute-send step with one replay on `CONFLICT`: `attempt`
   * reads the note fresh each time, so the second run computes the write from
   * the newer version. The step ENDS at the send — the read-back is separate
   * (`readBack`) — so a session revived after a write landed never sends it again.
   */
  private async withReplay<T>(attempt: (client: NotesClient) => Promise<T>): Promise<T> {
    try {
      return await this.withNotes(attempt);
    } catch (err) {
      if (!isConflict(err)) throw err;
      logWarning("notes write met a newer version; computing it again from that one");
      return this.withNotes(attempt);
    }
  }

  /** Send a write. A network failure here is AMBIGUOUS — it may have landed — and is said so, so nobody blindly retries. */
  private async send<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof AppleUnreachableError) {
        throw new WriteRefusedError(
          "Apple did not answer the write, so it may or may not have been made. Check with get_note (or list_notes) before trying again.",
        );
      }
      throw err;
    }
  }

  /**
   * After a write was ACCEPTED: read the note back and check its text, or its
   * folder. Its own CloudKit call, so a revive re-reads and never re-writes. A
   * read-back that fails says the write was made, so it is not retried.
   */
  private async readBack(id: string, expected: { text?: string; folderId?: string; gone?: boolean }): Promise<WriteResult | null> {
    try {
      return await this.withNotes(async (client) => {
        const back = await this.verify(client, id, expected);
        return back ? this.result(client, back, expected.text) : null;
      });
    } catch (err) {
      if (err instanceof WriteRefusedError) throw err;
      throw new WriteRefusedError(
        `iCloud Notes accepted the write, but reading it back failed (${err instanceof Error ? err.message : String(err)}). ` +
          "Do not repeat the write; check the note with get_note.",
      );
    }
  }

  /** Read a note back after a write and check it is what was written. */
  private async verify(client: NotesClient, id: string, expected: { text?: string; folderId?: string; gone?: boolean }): Promise<WritableNote | null> {
    const back = await client.forWrite(id);
    if (expected.gone) {
      if (back) throw new WriteRefusedError("iCloud Notes accepted the permanent delete, but the note still reads back. Check it in Notes.");
      return null;
    }
    if (!back) throw new WriteRefusedError("iCloud Notes accepted the write, but the note does not read back. Check it in Notes.");
    if (expected.folderId !== undefined && back.meta.folderId !== expected.folderId) {
      throw new WriteRefusedError(`iCloud Notes accepted the move, but the note reads back in folder "${back.meta.folderId}". Check it in Notes.`);
    }
    if (expected.text !== undefined) {
      let text = "";
      try {
        text = back.body ? decodeNoteBody(back.body).text : "";
      } catch (err) {
        if (!(err instanceof NoteBodyError)) throw err;
        throw new WriteRefusedError(`iCloud Notes accepted the write, but the note's body no longer decodes (${err.message}). Check it in Notes.`);
      }
      if (text !== expected.text) {
        throw new WriteRefusedError("iCloud Notes accepted the write, but the note's text reads back different from what was written. Check it in Notes.");
      }
    }
    return back;
  }

  private async result(client: NotesClient, note: WritableNote, text?: string, detail?: string): Promise<WriteResult> {
    const name = await this.nameOf(client, note.meta.folderId).catch(() => undefined);
    return {
      note: { ...note.meta, ...(name !== undefined ? { folderName: name } : {}) },
      ...(text !== undefined ? { text } : {}),
      ...(detail ? { detail } : {}),
    };
  }

  private static checkSize(text: string): void {
    if (text.length > MAX_WRITE_CHARS) throw new ArgError(`A note this server writes is at most ${MAX_WRITE_CHARS} characters; this one would be ${text.length}.`);
  }

  /** The fields a body edit sends: the body, the title and snippet Apple derives from it, the time, and the replica map passed back. */
  private bodyFields(note: WritableNote | undefined, body: string, text: string, now: number): Record<string, FieldValue> {
    const f = note?.fields ?? {};
    const fields: Record<string, FieldValue> = {
      TextDataEncrypted: { type: f.TextDataEncrypted?.type ?? "ENCRYPTED_BYTES", value: body },
      TitleEncrypted: encryptedText(titleOf(text), f.TitleEncrypted),
      SnippetEncrypted: encryptedText(snippetOf(text), f.SnippetEncrypted ?? f.TitleEncrypted),
      ModificationDate: { type: "TIMESTAMP", value: now },
    };
    const replicas = f.ReplicaIDToNotesVersionDataEncrypted;
    if (replicas && replicas.value !== undefined) fields.ReplicaIDToNotesVersionDataEncrypted = { type: replicas.type ?? "ENCRYPTED_BYTES", value: replicas.value };
    return fields;
  }

  /** The note as it reads back, with a detail line. */
  private static withDetail(res: WriteResult | null, detail: string | undefined): WriteResult {
    if (!res) throw new Error("a read-back for a write returned nothing");
    return detail ? { ...res, detail } : res;
  }

  async createNote(input: { title: string; body?: string; folderId?: string }): Promise<WriteResult> {
    const title = clean(input.title).trim();
    if (title === "") throw new ArgError("`title` must not be empty.");
    if (title.includes("\n")) throw new ArgError("`title` is one line: put the rest in `body`.");
    const body = input.body === undefined ? "" : clean(input.body).replace(/\n+$/, "");
    const folderId = input.folderId ?? DEFAULT_FOLDER;
    const content = compose(parseParagraphs(body === "" ? title : `${title}\n${body}`, { title: true }));
    ICloudNotesService.checkSize(content.text);
    const id = newRecordName();
    // The index names existing notes whose fields' SHAPE a new one copies: one in the target folder, else any.
    const idx = await this.current();
    await this.withNotes(async (client) => {
      await this.target(client, folderId);
      const live = this.live(idx);
      const sample = [...live.filter((n) => n.folderId === folderId), ...live].slice(0, 5).map((n) => n.id);
      const template = await client.template(sample);
      const now = this.now();
      await this.send(() =>
        client.writeNote({
          id,
          fields: {
            TextDataEncrypted: { type: "ENCRYPTED_BYTES", value: newBody(content, this.replica()) },
            TitleEncrypted: encryptedText(titleOf(content.text), template?.TitleEncrypted),
            SnippetEncrypted: encryptedText(snippetOf(content.text), template?.SnippetEncrypted ?? template?.TitleEncrypted),
            Folder: folderRef(folderId, template?.Folder),
            CreationDate: { type: "TIMESTAMP", value: now },
            ModificationDate: { type: "TIMESTAMP", value: now },
          },
        }),
      );
    });
    this.written(id);
    return ICloudNotesService.withDetail(await this.readBack(id, { text: content.text, folderId }), undefined);
  }

  /**
   * Add text at the end. `as`: `checklist` makes plain lines unchecked
   * checklist items; `auto` does that when the note's last paragraph is a
   * checklist item; `text` never does. Lines with their own Markdown list
   * marker keep it.
   */
  async appendToNote(input: { id: string; text: string; as: AppendAs }): Promise<WriteResult> {
    const added = clean(input.text).replace(/\n+$/, "");
    if (added.trim() === "") throw new ArgError("`text` must not be empty.");
    const sent = await this.withReplay(async (client) => {
      const note = await this.writable(client, input.id, "edits");
      if (note.meta.folderId === TRASH_FOLDER) throw new WriteRefusedError("That note is in Recently Deleted. Move it out with move_note first.");
      let before = "";
      let lastStyle: Buffer | undefined;
      if (note.body) {
        const parsed = parseBody(note.body);
        before = parsed.doc.text;
        const lastRun = parsed.doc.runs[parsed.doc.runs.length - 1];
        lastStyle = lastRun ? runParagraphStyle(lastRun) : undefined;
      }
      const lastIsChecklist = lastStyle !== undefined && parseMessage(lastStyle).find((f) => f.no === 1)?.int === KIND.checklist;
      const checklist = input.as === "checklist" || (input.as === "auto" && lastIsChecklist);
      const paragraphs = parseParagraphs(added, { title: before === "", checklist });
      const lead = before !== "" && !before.endsWith("\n") ? { style: lastStyle } : undefined;
      const insert: Composed = compose(paragraphs, lead);
      ICloudNotesService.checkSize(before + insert.text);
      const { body, text } = note.body
        ? editBody(note.body, { clear: false, insert }, this.replica())
        : { body: newBody(insert, this.replica()), text: insert.text };
      await this.send(() => client.writeNote({ id: input.id, changeTag: note.changeTag, fields: this.bodyFields(note, body, text, this.now()) }));
      return { text, checklist };
    });
    this.written(input.id);
    return ICloudNotesService.withDetail(
      await this.readBack(input.id, { text: sent.text }),
      sent.checklist ? "Plain lines were added as unchecked checklist items." : undefined,
    );
  }

  /** Replace the whole note: the first line of `text` is its title. Refused on a note with attachments. */
  async replaceNoteBody(input: { id: string; text: string }): Promise<WriteResult> {
    const full = clean(input.text).replace(/\n+$/, "");
    if (full.trim() === "") throw new ArgError("`text` must not be empty: its first line is the note's title. To remove a note, use delete_note.");
    const insert = compose(parseParagraphs(full, { title: true }));
    ICloudNotesService.checkSize(insert.text);
    const sent = await this.withReplay(async (client) => {
      const note = await this.writable(client, input.id, "edits");
      if (note.meta.folderId === TRASH_FOLDER) throw new WriteRefusedError("That note is in Recently Deleted. Move it out with move_note first.");
      if (note.body && parseBody(note.body).doc.text.includes("\ufffc")) {
        throw new WriteRefusedError(
          "That note has attachments (images, scans, tables, drawings or links), and a replace would orphan them. " +
            "Use append_to_note, or edit it in Notes.",
        );
      }
      const { body, text } = note.body
        ? editBody(note.body, { clear: true, insert }, this.replica())
        : { body: newBody(insert, this.replica()), text: insert.text };
      await this.send(() => client.writeNote({ id: input.id, changeTag: note.changeTag, fields: this.bodyFields(note, body, text, this.now()) }));
      return { text };
    });
    this.written(input.id);
    return ICloudNotesService.withDetail(await this.readBack(input.id, { text: sent.text }), undefined);
  }

  /** Move a note to `folderId` (Recently Deleted included, for delete_note). */
  private async refile(id: string, folderId: string, purpose: string): Promise<{ moved: boolean; from?: string; note: WritableNote }> {
    return this.withReplay(async (client) => {
      if (folderId !== TRASH_FOLDER) await this.target(client, folderId);
      const note = await this.writable(client, id, purpose);
      if (note.meta.folderId === folderId) return { moved: false, note };
      await this.send(() => client.refileNote(note, folderId, this.now()));
      return { moved: true, ...(note.meta.folderId !== undefined ? { from: note.meta.folderId } : {}), note };
    });
  }

  /** File a note in another folder. A note in Recently Deleted is recovered this way. */
  async moveNote(input: { id: string; folderId: string }): Promise<WriteResult> {
    if (input.folderId === TRASH_FOLDER) throw new ArgError("To move a note to Recently Deleted, use delete_note.");
    const r = await this.refile(input.id, input.folderId, "moves");
    if (!r.moved) return this.withNotes((client) => this.result(client, r.note, undefined, "The note was already in that folder; nothing changed."));
    this.written(input.id);
    return ICloudNotesService.withDetail(
      await this.readBack(input.id, { folderId: input.folderId }),
      r.from === TRASH_FOLDER ? "Recovered from Recently Deleted." : undefined,
    );
  }

  /** Move a note to Recently Deleted, as Notes does: recoverable there until Apple empties it. */
  async deleteNote(input: { id: string }): Promise<WriteResult> {
    const r = await this.refile(input.id, TRASH_FOLDER, "deletes");
    if (!r.moved) return this.withNotes((client) => this.result(client, r.note, undefined, "The note was already in Recently Deleted; nothing changed."));
    this.written(input.id);
    return ICloudNotesService.withDetail(
      await this.readBack(input.id, { folderId: TRASH_FOLDER }),
      "Moved to Recently Deleted. move_note with a folder_id recovers it.",
    );
  }

  /** Delete the record for good. Only a note already in Recently Deleted. */
  async purgeNote(input: { id: string }): Promise<{ note_id: string; title?: string }> {
    const note = await this.withReplay(async (client) => {
      const n = await this.writable(client, input.id, "deletes");
      if (n.meta.folderId !== TRASH_FOLDER) {
        throw new WriteRefusedError("Only a note in Recently Deleted can be deleted permanently. Use delete_note first.");
      }
      await this.send(() => client.purgeNote(n));
      return n;
    });
    this.written(input.id);
    this.index?.notes.delete(input.id);
    await this.readBack(input.id, { gone: true });
    return { note_id: input.id, ...(note.meta.title !== undefined ? { title: note.meta.title } : {}) };
  }
}

/** ~160 characters around the first term, on one line. */
export function excerpt(text: string, term: string): string {
  const at = text.toLowerCase().indexOf(term);
  const start = Math.max(0, (at < 0 ? 0 : at) - 60);
  const slice = text.slice(start, start + 160).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${slice}${start + 160 < text.length ? "…" : ""}`;
}
