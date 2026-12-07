/**
 * iCloud Notes over CloudKit Web Services: the `com.apple.notes` container's
 * private database, zone `Notes` — the one iCloud.com's Notes app reads.
 *
 * TWO RECORD TYPES MATTER. A `Note` carries its title and snippet as
 * `TitleEncrypted` / `SnippetEncrypted`, its body as `TextDataEncrypted`, a
 * `Folder` reference, and `CreationDate` / `ModificationDate`. A `Folder`
 * carries its name as `TitleEncrypted`. The `…Encrypted` names are CloudKit's
 * encrypted-field TYPE, which CloudKit decrypts for the signed-in account: on
 * the wire they are base64 of the plain bytes, the way Photos' `filenameEnc`
 * is. Under Advanced Data Protection they are not (`CloudKitError.isAdp`).
 *
 * THE LIST IS A ZONE WALK. `Folder` is not a queryable record type, and the
 * web app's own query indexes are not documented, so the index is built from
 * `changes/zone` — CloudKit's documented "what changed since this token" —
 * asking only for the metadata fields. The first walk reads every record in
 * the zone; every later one sends the sync token and reads only what changed.
 *
 * Two folders have fixed record names on every account: `DefaultFolder-CloudKit`
 * (the one called "Notes") and `TrashFolder-CloudKit` ("Recently Deleted").
 * A note in Recently Deleted is filed in the trash folder, which is how it is
 * told apart; the `Deleted` field is not a reliable signal.
 *
 * THE READS send `changes/zone` and `records/lookup`. THE WRITES are
 * `records/modify`, and only three shapes of it (`writeNote`, `refileNote`,
 * `purgeNote`): every update names the `recordChangeTag` it was computed
 * from, so a note edited in between is refused with `CONFLICT` rather than
 * overwritten. The body of a write is `note-crdt.ts`'s; this file only
 * carries it.
 */
import { CloudKitDatabase, CloudKitError, fieldValue, num, asRecord, type CkRecord, type Fields } from "./cloudkit.js";
import { decodeText } from "./photos.js";

export const NOTES_ZONE = { zoneName: "Notes", zoneType: "REGULAR_CUSTOM_ZONE" } as const;

export const DEFAULT_FOLDER = "DefaultFolder-CloudKit";
export const TRASH_FOLDER = "TrashFolder-CloudKit";

/** What the index reads of every note and folder. The body is not among them. */
export const INDEX_KEYS = [
  "TitleEncrypted",
  "SnippetEncrypted",
  "Folder",
  "Folders",
  "ParentFolder",
  "CreationDate",
  "ModificationDate",
  "IsPinned",
  "PasswordProtected",
  "CryptoInitializationVector",
  "CryptoWrappedKey",
  "CryptoSalt",
];

/** What `get_note` reads on top: the body. */
export const BODY_KEYS = [...INDEX_KEYS, "TextDataEncrypted"];

/**
 * What a write reads first. `ReplicaIDToNotesVersionDataEncrypted` is passed
 * back untouched on a body edit: a client that drops it has the Mac duplicate
 * the body (observed by an independent client; see `note-crdt.ts`).
 */
export const WRITE_KEYS = [...BODY_KEYS, "ReplicaIDToNotesVersionDataEncrypted", "FoldersModificationDate"];

/** What a full-text search reads: the body, and the lock fields, so a note locked since the index was built is dropped. */
export const SEARCH_KEYS = ["TextDataEncrypted", "PasswordProtected", "CryptoInitializationVector", "CryptoWrappedKey", "CryptoSalt"];

/** What an attachment lookup reads. Any of them may be absent; none is required. */
export const ATTACHMENT_KEYS = ["UTI", "UTIEncrypted", "TitleEncrypted", "AltTextEncrypted", "URLStringEncrypted", "SummaryEncrypted"];

/** `changes/zone` page size, and how many pages one refresh may walk (40,000 records). */
export const CHANGES_PAGE = 200;
export const MAX_CHANGE_PAGES = 200;

/**
 * CloudKit's stand-in for a date nobody set: .NET's minimum, `0001-01-01`. A
 * note created without a `ModificationDate` carries it, and it is not a time.
 */
const UNSET_DATE = -62_000_000_000_000;

export interface NoteMeta {
  id: string;
  title?: string;
  snippet?: string;
  folderId?: string;
  createdAt?: number;
  modifiedAt?: number;
  pinned: boolean;
  /** Password-protected: its title may show, its body is never read. */
  locked: boolean;
}

export interface FolderMeta {
  id: string;
  name?: string;
  parentId?: string;
  /** The folder record carries a CloudKit `share`: other people see it and every note in it. */
  shared?: boolean;
}

export interface ChangesPage {
  notes: NoteMeta[];
  folders: FolderMeta[];
  /** Records CloudKit reports gone since the token. */
  deleted: string[];
  syncToken?: string;
  moreComing: boolean;
}

const refName = (v: unknown): string | undefined => {
  const r = asRecord(v);
  return typeof r?.recordName === "string" && r.recordName ? r.recordName : undefined;
};

const flag = (v: unknown): boolean => v === true || v === 1;

const date = (v: unknown): number | undefined => {
  const n = num(v);
  return n !== undefined && n > UNSET_DATE ? n : undefined;
};

/** A title or snippet: base64 of UTF-8, trimmed; an empty one is absent. */
function text(fields: Fields | undefined, name: string): string | undefined {
  const t = decodeText(fieldValue(fields, name))?.trim();
  return t ? t : undefined;
}

export function isLocked(fields: Fields | undefined): boolean {
  return (
    flag(fieldValue(fields, "PasswordProtected")) ||
    fieldValue(fields, "CryptoInitializationVector") !== undefined ||
    fieldValue(fields, "CryptoWrappedKey") !== undefined ||
    fieldValue(fields, "CryptoSalt") !== undefined
  );
}

export function toNote(r: CkRecord): NoteMeta {
  const f = r.fields;
  const folders = fieldValue(f, "Folders");
  const folderId = refName(fieldValue(f, "Folder")) ?? (Array.isArray(folders) ? refName(folders[0]) : undefined);
  const locked = isLocked(f);
  const title = text(f, "TitleEncrypted");
  const snippet = locked ? undefined : text(f, "SnippetEncrypted");
  const createdAt = date(fieldValue(f, "CreationDate")) ?? date(r.created?.timestamp);
  const modifiedAt = date(fieldValue(f, "ModificationDate")) ?? date(r.modified?.timestamp);
  return {
    id: r.recordName ?? "",
    ...(title !== undefined ? { title } : {}),
    ...(snippet !== undefined ? { snippet } : {}),
    ...(folderId !== undefined ? { folderId } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(modifiedAt !== undefined ? { modifiedAt } : {}),
    pinned: flag(fieldValue(f, "IsPinned")),
    locked,
  };
}

export function toFolder(r: CkRecord): FolderMeta {
  const name = text(r.fields, "TitleEncrypted") ?? (r.recordName === DEFAULT_FOLDER ? "Notes" : r.recordName === TRASH_FOLDER ? "Recently Deleted" : undefined);
  const parentId = refName(fieldValue(r.fields, "ParentFolder"));
  return {
    id: r.recordName ?? "",
    ...(name !== undefined ? { name } : {}),
    ...(parentId !== undefined ? { parentId } : {}),
    ...(r.share !== undefined && r.share !== null ? { shared: true } : {}),
  };
}

export interface NoteBodyRecord {
  meta: NoteMeta;
  /** `TextDataEncrypted`, still base64. Absent on a locked note and on an empty one. */
  body?: string;
}

export interface AttachmentRecord {
  id: string;
  uti?: string;
  title?: string;
  altText?: string;
  url?: string;
  summary?: string;
}

/** A note as a write needs it: its version, raw fields and still-encoded body. */
export interface WritableNote {
  meta: NoteMeta;
  changeTag: string;
  /** `TextDataEncrypted`, base64; absent on an empty note (and never read on a locked one). */
  body?: string;
  fields: Fields;
  /** Shared with other people: this server does not write it. */
  shared: boolean;
}

/** One field as `records/modify` takes it. */
export interface FieldValue {
  value: unknown;
  type?: string;
}

/** A Folder reference: the shape a note already carries, when there is one to copy. */
export function folderRef(folderId: string, template?: unknown): FieldValue {
  const t = asRecord(template);
  const value = asRecord(t?.value);
  return { type: typeof t?.type === "string" ? t.type : "REFERENCE", value: { ...(value ?? { action: "NONE" }), recordName: folderId } };
}

/** An `ENCRYPTED_*` field's value: base64 of UTF-8, typed as the record already types it. */
export function encryptedText(text: string, existing?: { type?: string }, fallback = "ENCRYPTED_STRING"): FieldValue {
  return { type: existing?.type ?? fallback, value: Buffer.from(text, "utf8").toString("base64") };
}

export class NotesClient {
  constructor(private readonly db: CloudKitDatabase) {}

  /**
   * One page of the zone's changes since `syncToken` (everything, without
   * one). A token CloudKit no longer honours is `CloudKitError` with code
   * `CHANGE_TOKEN_EXPIRED`; the caller walks again from scratch.
   */
  async changes(syncToken: string | undefined): Promise<ChangesPage> {
    const json = await this.db.post(
      "changes/zone",
      {
        zones: [{ zoneID: NOTES_ZONE, desiredKeys: INDEX_KEYS, ...(syncToken ? { syncToken } : {}) }],
        resultsLimit: CHANGES_PAGE,
      },
      "the notes list",
    );
    const zones = Array.isArray(json.zones) ? (json.zones as Record<string, unknown>[]) : [];
    const zone = zones[0];
    // A refusal of the whole database (Advanced Data Protection) comes back as a record-level error.
    if (!zone) this.db.recordsOf(json);
    if (!zone) throw new CloudKitError(200, undefined, "iCloud Notes answered the notes list without a zone.");
    if (typeof zone.serverErrorCode === "string") {
      throw new CloudKitError(
        200,
        zone.serverErrorCode,
        `iCloud Notes answered ${zone.serverErrorCode}: ${typeof zone.reason === "string" ? zone.reason : ""}`,
      );
    }
    const page: ChangesPage = { notes: [], folders: [], deleted: [], moreComing: zone.moreComing === true };
    if (typeof zone.syncToken === "string") page.syncToken = zone.syncToken;
    const records = Array.isArray(zone.records) ? (zone.records as CkRecord[]) : [];
    for (const r of records) {
      if (!r.recordName) continue;
      if (r.deleted === true) page.deleted.push(r.recordName);
      else if (r.recordType === "Note") page.notes.push(toNote(r));
      else if (r.recordType === "Folder") page.folders.push(toFolder(r));
    }
    return page;
  }

  /** One note with its body, or null when CloudKit does not know it (or it is not a note). */
  async note(id: string): Promise<NoteBodyRecord | null> {
    const json = await this.db.post(
      "records/lookup",
      { records: [{ recordName: id }], zoneID: NOTES_ZONE, desiredKeys: BODY_KEYS },
      "the note",
    );
    const r = this.db.lookedUp(json).find((x) => x.recordName === id);
    if (!r || r.recordType !== "Note") return null;
    const meta = toNote(r);
    // A locked note's body is ciphertext; it is never handed on, not even undecoded.
    const body = meta.locked ? undefined : fieldValue(r.fields, "TextDataEncrypted");
    return { meta, ...(typeof body === "string" && body !== "" ? { body } : {}) };
  }

  /** A note, its change tag and raw fields, for a write; null when CloudKit does not know it. */
  async forWrite(id: string): Promise<WritableNote | null> {
    const json = await this.db.post(
      "records/lookup",
      { records: [{ recordName: id }], zoneID: NOTES_ZONE, desiredKeys: WRITE_KEYS },
      "the note",
    );
    const r = this.db.lookedUp(json).find((x) => x.recordName === id);
    if (!r || r.recordType !== "Note") return null;
    if (typeof r.recordChangeTag !== "string" || r.recordChangeTag === "") {
      throw new CloudKitError(200, undefined, "iCloud Notes answered the note without a change tag, so it cannot be edited safely.");
    }
    const meta = toNote(r);
    const body = meta.locked ? undefined : fieldValue(r.fields, "TextDataEncrypted");
    return {
      meta,
      changeTag: r.recordChangeTag,
      ...(typeof body === "string" && body !== "" ? { body } : {}),
      fields: r.fields ?? {},
      shared: r.share !== undefined && r.share !== null,
    };
  }

  /**
   * One `records/modify` operation. A record-level refusal (`CONFLICT` when the
   * tag is stale, `NOT_FOUND`, a validation error) is a `CloudKitError` with
   * CloudKit's code.
   */
  private async modify(operation: Record<string, unknown>, what: string): Promise<CkRecord> {
    const json = await this.db.post("records/modify", { operations: [operation], zoneID: NOTES_ZONE }, what);
    const records = Array.isArray(json.records) ? (json.records as CkRecord[]) : [];
    const r = records[0];
    if (!r) throw new CloudKitError(200, undefined, `iCloud Notes answered ${what} without a record.`);
    if (r.serverErrorCode) {
      throw new CloudKitError(200, r.serverErrorCode, `iCloud Notes refused ${what}: ${r.serverErrorCode}${r.reason ? ` (${r.reason})` : ""}`);
    }
    return r;
  }

  /** Create a note (no tag) or update one (its tag), with exactly these fields. */
  writeNote(input: { id: string; changeTag?: string; fields: Record<string, FieldValue> }): Promise<CkRecord> {
    return this.modify(
      {
        operationType: input.changeTag ? "update" : "create",
        record: {
          recordName: input.id,
          recordType: "Note",
          ...(input.changeTag ? { recordChangeTag: input.changeTag } : {}),
          fields: input.fields,
        },
      },
      input.changeTag ? "the note edit" : "the new note",
    );
  }

  /** Move a note to a folder (Recently Deleted included): its folder fields, nothing else. */
  refileNote(note: WritableNote, folderId: string, now: number): Promise<CkRecord> {
    const fields: Record<string, FieldValue> = { Folder: folderRef(folderId, note.fields.Folder) };
    const list = note.fields.Folders;
    if (list && Array.isArray(list.value)) {
      fields.Folders = { type: list.type ?? "REFERENCE_LIST", value: [folderRef(folderId, { value: list.value[0] }).value] };
    }
    if (note.fields.FoldersModificationDate) fields.FoldersModificationDate = { type: "TIMESTAMP", value: now };
    return this.writeNote({ id: note.meta.id, changeTag: note.changeTag, fields });
  }

  /** Delete the record itself. Only ever called on a note already in Recently Deleted. */
  purgeNote(note: WritableNote): Promise<CkRecord> {
    return this.modify(
      { operationType: "delete", record: { recordName: note.meta.id, recordType: "Note", recordChangeTag: note.changeTag } },
      "the permanent delete",
    );
  }

  /**
   * The fields of an existing note, so a new one copies their SHAPE: the
   * folder reference's form and the title and snippet's field types. Apple
   * documents neither; an existing note is the one authority at hand.
   */
  async template(noteIds: string[]): Promise<Fields | undefined> {
    if (noteIds.length === 0) return undefined;
    const json = await this.db.post(
      "records/lookup",
      {
        records: noteIds.slice(0, 5).map((recordName) => ({ recordName })),
        zoneID: NOTES_ZONE,
        desiredKeys: ["Folder", "TitleEncrypted", "SnippetEncrypted"],
      },
      "an existing note's shape",
    );
    return this.db.lookedUp(json).find((r) => r.recordType === "Note" && r.fields?.Folder)?.fields;
  }

  /** One folder, for a note read before the index was built. */
  async folder(id: string): Promise<FolderMeta | null> {
    const json = await this.db.post(
      "records/lookup",
      { records: [{ recordName: id }], zoneID: NOTES_ZONE, desiredKeys: INDEX_KEYS },
      "the note's folder",
    );
    const r = this.db.lookedUp(json).find((x) => x.recordName === id && x.recordType === "Folder");
    return r ? toFolder(r) : null;
  }

  /** Many notes' bodies, for a full-text search: one lookup per call. */
  async bodies(ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (ids.length === 0) return out;
    const json = await this.db.post(
      "records/lookup",
      { records: ids.map((recordName) => ({ recordName })), zoneID: NOTES_ZONE, desiredKeys: SEARCH_KEYS },
      "the note bodies",
    );
    for (const r of this.db.lookedUp(json)) {
      if (r.recordType !== "Note" || isLocked(r.fields)) continue;
      const body = fieldValue(r.fields, "TextDataEncrypted");
      if (r.recordName && typeof body === "string" && body !== "") out.set(r.recordName, body);
    }
    return out;
  }

  /** What CloudKit says about a note's attachments. Best effort: a name it does not know is left out. */
  async attachments(ids: string[]): Promise<AttachmentRecord[]> {
    if (ids.length === 0) return [];
    const json = await this.db.post(
      "records/lookup",
      { records: ids.map((recordName) => ({ recordName })), zoneID: NOTES_ZONE, desiredKeys: ATTACHMENT_KEYS },
      "the note's attachments",
    );
    const out: AttachmentRecord[] = [];
    for (const r of this.db.lookedUp(json)) {
      if (!r.recordName) continue;
      const f = r.fields;
      const uti = text(f, "UTIEncrypted") ?? (typeof fieldValue(f, "UTI") === "string" ? (fieldValue(f, "UTI") as string) : undefined);
      const title = text(f, "TitleEncrypted");
      const altText = text(f, "AltTextEncrypted");
      const url = text(f, "URLStringEncrypted");
      const summary = text(f, "SummaryEncrypted");
      out.push({
        id: r.recordName,
        ...(uti !== undefined ? { uti } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(altText !== undefined ? { altText } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(summary !== undefined ? { summary } : {}),
      });
    }
    return out;
  }
}
