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
 */
import { NOTES_CONTAINER, CloudKitError } from "./cloudkit.js";
import { AppleUnreachableError } from "./http.js";
import { ArgError, NotFoundError } from "./errors.js";
import { logWarning } from "./logging.js";
import { decodeNoteBody, NoteBodyError, renderNote, type AttachmentDetail, type RenderedAttachment } from "./note-body.js";
import { MAX_CHANGE_PAGES, NotesClient, TRASH_FOLDER, type FolderMeta, type NoteMeta } from "./notes.js";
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
}

/** ~160 characters around the first term, on one line. */
export function excerpt(text: string, term: string): string {
  const at = text.toLowerCase().indexOf(term);
  const start = Math.max(0, (at < 0 ? 0 : at) - 60);
  const slice = text.slice(start, start + 160).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${slice}${start + 160 < text.length ? "…" : ""}`;
}
