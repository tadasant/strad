/**
 * WRITING a note's body: Apple's `topotext` CRDT, encoded by hand.
 *
 * `note-body.ts` READS a body by its visible text and attribute runs and
 * ignores everything else. A write cannot: the body is a CRDT (a replicated
 * string every device merges), and a write that does not speak it is merged
 * by the Mac as a stranger's edit — the body duplicated, or the note quietly
 * moved to Recently Deleted. So this module parses the WHOLE string and
 * re-encodes it, keeping every field it does not model byte for byte:
 *
 *   document.2 (version, exactly one) .3 (data) → topotext.String
 *   String     2 visible text, 3 substring*, 4 vector timestamp, 5 attribute run*
 *   Substring  1 charID {1 replica, 2 clock}, 2 length (UTF-16 units),
 *              3 style timestamp {1 replica, 2 clock}, 4 tombstone, 5 child*
 *   VectorTimestamp  1 clock* { 1 replica UUID (16 bytes), 2 replicaClock* {1 clock, 2 subclock} }
 *
 * A substring's replica is a 1-BASED SLOT in the vector timestamp's clock
 * list, not a UUID; slot 0 belongs to the two fixed nodes, doc-start (0,0)
 * and the end sentinel (0, 0xFFFFFFFF). `child` names a substring's SUCCESSORS,
 * so the substrings form a partial order, not a tree: a directed graph with no
 * loops, from doc-start to the sentinel. Text typed on one device is a chain,
 * one successor each. Two devices that insert at the same place before seeing
 * each other leave a FORK (one substring, two successors) that JOINS again (two
 * substrings, one successor), often at the sentinel itself. The visible text is
 * the live substrings, each after everything that leads to it.
 *
 * THE RULES BELOW ARE OBSERVED, NOT PUBLISHED. They are what iCloud.com
 * itself does, as recorded by an independent iCloud Notes client that
 * captured its traffic (Notes-Of-Fruit's protocol notes; no code is taken
 * from it). Every edit:
 *
 *   - PROMOTES this server's replica to slot 1, shifting the others down and
 *     renumbering every substring through the same map. iCloud.com always
 *     writes from slot 1, and the Mac treats the rotation as the signal to
 *     re-read the note rather than merge onto a stale copy.
 *   - allocates new characters from past the highest clock in the document,
 *     and stamps each new substring and each NEW tombstone with a fresh style
 *     timestamp from this replica: a tombstone carrying its old timestamp is
 *     not an event, and the Mac ignores it.
 *   - inserts at the END only, in the sentinel's array slot (the sentinel moves
 *     up one and stays last), so no existing node is moved or renumbered and
 *     no parent's `child` changes. However many substrings led to the sentinel,
 *     all of them lead to the new one, so it follows every branch of a fork. A
 *     replace tombstones every live substring and inserts the new text there; an
 *     append inserts and tombstones nothing.
 *
 * Its own replica UUID is FIXED per Apple ID (`replicaUuid`): a client that
 * mints a fresh one per write grows every note's clock list without bound.
 * It is an RFC 4122 v4 UUID because the Mac trashes notes whose replica is not.
 *
 * Anything this module cannot account for is REFUSED, never guessed at: more
 * than one version, no sentinel or not last, links that loop or repeat, a
 * substring nothing links to or that does not lead to the sentinel, live lengths
 * that do not add up to the text, a slot with no clock. A refusal costs one
 * write; a guess can cost a note.
 */
import { createHash, randomBytes } from "node:crypto";
import { deflateSync, gunzipSync, gzipSync, inflateSync } from "node:zlib";

import { UserFacingError } from "./errors.js";
import { MAX_BODY_BYTES } from "./note-body.js";

/** The body is in a shape this server will not write. Nothing was sent. */
export class NoteShapeError extends UserFacingError {
  constructor(reason: string) {
    super(`This note's body is in a shape this server will not write: ${reason.replace(/\.$/, "")}. Nothing was sent; edit it in Notes.`);
  }
}

// ---- protobuf wire, keeping every field's raw bytes ---------------------------

interface Wire {
  no: number;
  wire: number;
  int?: number;
  bytes?: Buffer;
  /** The whole field as it was read, tag included: re-emitted untouched when not modelled. */
  raw: Buffer;
}

function readVarint(buf: Buffer, pos: number): [number, number] {
  let result = 0;
  let mult = 1;
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) throw new NoteShapeError("The note body ended inside a number.");
    const b = buf[pos++]!;
    result += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) {
      if (!Number.isSafeInteger(result)) throw new NoteShapeError("The note body has a number too large to edit safely.");
      return [result, pos];
    }
    mult *= 128;
  }
  throw new NoteShapeError("The note body has a malformed number.");
}

function readWire(buf: Buffer): Wire[] {
  const out: Wire[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    let key: number;
    [key, pos] = readVarint(buf, pos);
    const no = Math.floor(key / 8);
    const wire = key % 8;
    const field: Wire = { no, wire, raw: Buffer.alloc(0) };
    if (wire === 0) {
      [field.int, pos] = readVarint(buf, pos);
    } else if (wire === 2) {
      let len: number;
      [len, pos] = readVarint(buf, pos);
      if (pos + len > buf.length) throw new NoteShapeError("The note body ended inside a field.");
      field.bytes = buf.subarray(pos, pos + len);
      pos += len;
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      throw new NoteShapeError(`The note body uses protobuf wire type ${wire}, which this server does not write.`);
    }
    if (pos > buf.length) throw new NoteShapeError("The note body ended inside a field.");
    field.raw = buf.subarray(start, pos);
    out.push(field);
  }
  return out;
}

export function varint(n: number): Buffer {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`not a varint: ${n}`);
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
  return Buffer.from(out);
}

const tag = (no: number, wire: number) => varint(no * 8 + wire);
export const encInt = (no: number, v: number) => Buffer.concat([tag(no, 0), varint(v)]);
export const encBytes = (no: number, b: Buffer) => Buffer.concat([tag(no, 2), varint(b.length), b]);

const only = (fields: Wire[], no: number, what: string): Wire | undefined => {
  const all = fields.filter((f) => f.no === no);
  if (all.length > 1) throw new NoteShapeError(`The note body has ${all.length} ${what}; this server writes only bodies with one.`);
  return all[0];
};
const message = (f: Wire | undefined, what: string): Buffer => {
  if (!f || f.wire !== 2 || !f.bytes) throw new NoteShapeError(`The note body has no ${what}.`);
  return f.bytes;
};
/**
 * A modelled number field: at most one, and a varint. Anything else would be
 * dropped by the re-encode, so it is refused instead.
 */
const intOf = (fields: Wire[], no: number): number | undefined => {
  const all = fields.filter((f) => f.no === no);
  if (all.length > 1) throw new NoteShapeError(`The note body repeats field ${no} where one is expected`);
  if (all[0] && all[0].wire !== 0) throw new NoteShapeError(`The note body has field ${no} in an unexpected encoding`);
  return all[0]?.int;
};

// ---- the model --------------------------------------------------------------------

export const SENTINEL_CLOCK = 0xffffffff;

export interface CharId {
  replica: number;
  clock: number;
  /** Fields of the CharID this module does not model, re-emitted as read. */
  extra: Buffer[];
}

export interface Substring {
  id: CharId;
  length: number;
  ts?: CharId;
  tombstone: boolean;
  children: number[];
  /** The children were one packed field on the way in; they go out the same way. */
  packedChildren: boolean;
  extra: Buffer[];
}

export interface ReplicaClock {
  clock: number;
  /** Everything but field 1 (the subclock and anything newer), re-emitted as read. */
  rest: Buffer[];
}

export interface Clock {
  uuid: Buffer;
  counters: ReplicaClock[];
  extra: Buffer[];
}

/** One run's encoded payload (the message inside String field 5). */
export type RunBytes = Buffer;

export interface TopoString {
  text: string;
  subs: Substring[];
  clocks: Clock[];
  /** VectorTimestamp fields other than its clocks. */
  vtExtra: Buffer[];
  runs: RunBytes[];
}

interface Envelope {
  outer: Wire[];
  version: Wire[];
  string: Wire[];
  compression: "gzip" | "zlib" | "none";
}

export interface ParsedBody {
  doc: TopoString;
  envelope: Envelope;
}

function parseCharId(buf: Buffer): CharId {
  const fields = readWire(buf);
  return {
    replica: intOf(fields, 1) ?? 0,
    clock: intOf(fields, 2) ?? 0,
    extra: fields.filter((f) => f.no !== 1 && f.no !== 2).map((f) => f.raw),
  };
}

function encodeCharId(c: CharId): Buffer {
  return Buffer.concat([encInt(1, c.replica), encInt(2, c.clock), ...c.extra]);
}

function parseSubstring(buf: Buffer): Substring {
  const fields = readWire(buf);
  const idField = only(fields, 1, "substring ids in one substring");
  const tsField = only(fields, 3, "style timestamps in one substring");
  const children: number[] = [];
  let packed = false;
  for (const f of fields) {
    if (f.no !== 5) continue;
    if (f.wire === 0) children.push(f.int!);
    else if (f.wire !== 2) throw new NoteShapeError("The note body has a link in an unexpected encoding");
    else {
      packed = true;
      let pos = 0;
      while (pos < f.bytes!.length) {
        let v: number;
        [v, pos] = readVarint(f.bytes!, pos);
        children.push(v);
      }
    }
  }
  return {
    id: parseCharId(message(idField, "substring id")),
    length: intOf(fields, 2) ?? 0,
    ...(tsField ? { ts: parseCharId(message(tsField, "style timestamp")) } : {}),
    tombstone: (intOf(fields, 4) ?? 0) !== 0,
    children,
    packedChildren: packed,
    extra: fields.filter((f) => ![1, 2, 3, 4, 5].includes(f.no)).map((f) => f.raw),
  };
}

function encodeSubstring(s: Substring): Buffer {
  const parts: Buffer[] = [encBytes(1, encodeCharId(s.id)), encInt(2, s.length)];
  if (s.ts) parts.push(encBytes(3, encodeCharId(s.ts)));
  if (s.tombstone) parts.push(encInt(4, 1));
  if (s.packedChildren && s.children.length > 0) parts.push(encBytes(5, Buffer.concat(s.children.map(varint))));
  else for (const c of s.children) parts.push(encInt(5, c));
  parts.push(...s.extra);
  return Buffer.concat(parts);
}

function parseClock(buf: Buffer): Clock {
  const fields = readWire(buf);
  const uuid = message(only(fields, 1, "replica ids in one clock"), "replica id");
  if (uuid.length !== 16) throw new NoteShapeError("The note body has a replica id that is not 16 bytes.");
  return {
    uuid: Buffer.from(uuid),
    counters: fields
      .filter((f) => f.no === 2)
      .map((f) => {
        const rc = readWire(message(f, "replica clock"));
        return { clock: intOf(rc, 1) ?? 0, rest: rc.filter((x) => x.no !== 1).map((x) => x.raw) };
      }),
    extra: fields.filter((f) => f.no !== 1 && f.no !== 2).map((f) => f.raw),
  };
}

function encodeClock(c: Clock): Buffer {
  return Buffer.concat([
    encBytes(1, c.uuid),
    ...c.counters.map((rc) => encBytes(2, Buffer.concat([encInt(1, rc.clock), ...rc.rest]))),
    ...c.extra,
  ]);
}

const isDocStart = (s: Substring) => s.id.replica === 0 && s.id.clock === 0;
const isSentinel = (s: Substring) => s.id.replica === 0 && s.id.clock === SENTINEL_CLOCK;

/** A run's length (field 1). */
export function runLength(run: RunBytes): number {
  return intOf(readWire(run), 1) ?? 0;
}

/** A run's paragraph style (field 2), as encoded, if it has one. */
export function runParagraphStyle(run: RunBytes): Buffer | undefined {
  return readWire(run).find((f) => f.no === 2 && f.wire === 2)?.bytes;
}

function unpack(base64: string): { bytes: Buffer; compression: Envelope["compression"] } {
  const raw = Buffer.from(base64, "base64");
  const limit = { maxOutputLength: MAX_BODY_BYTES };
  try {
    if (raw[0] === 0x1f && raw[1] === 0x8b) return { bytes: gunzipSync(raw, limit), compression: "gzip" };
    if (raw[0] === 0x78) return { bytes: inflateSync(raw, limit), compression: "zlib" };
  } catch {
    throw new NoteShapeError("The note body did not decompress, or is too large to edit.");
  }
  return { bytes: raw, compression: "none" };
}

function pack(bytes: Buffer, compression: Envelope["compression"]): string {
  const out = compression === "gzip" ? gzipSync(bytes) : compression === "zlib" ? deflateSync(bytes) : bytes;
  return out.toString("base64");
}

/**
 * Parse and CHECK a body for editing. Throws `NoteShapeError` for anything a
 * write could not account for; see the file header.
 */
export function parseBody(base64: string): ParsedBody {
  const { bytes, compression } = unpack(base64);
  const outer = readWire(bytes);
  const version = readWire(message(only(outer, 2, "versions"), "version"));
  const string = readWire(message(only(version, 3, "data fields"), "text"));

  const textField = only(string, 2, "text fields");
  const text = textField?.bytes ? textField.bytes.toString("utf8") : "";
  if (Buffer.from(text, "utf8").length !== (textField?.bytes?.length ?? 0)) {
    throw new NoteShapeError("The note's text is not valid UTF-8.");
  }
  const subs = string.filter((f) => f.no === 3).map((f) => parseSubstring(message(f, "substring")));
  const vtField = only(string, 4, "vector timestamps");
  const vt = readWire(message(vtField, "vector timestamp (it may be the newer collaborative format)"));
  const clocks = vt.filter((f) => f.no === 1).map((f) => parseClock(message(f, "clock")));
  const vtExtra = vt.filter((f) => f.no !== 1).map((f) => f.raw);
  const runs = string.filter((f) => f.no === 5).map((f) => Buffer.from(message(f, "attribute run")));

  const doc: TopoString = { text, subs, clocks, vtExtra, runs };
  check(doc);
  return { doc, envelope: { outer, version, string, compression } };
}

/**
 * The links are a partial order from doc-start to the sentinel: no loops,
 * nothing unreachable, no dead ends. A substring with several predecessors is
 * a join and is fine (see the file header). Together these put every substring
 * BEFORE the sentinel however the branches of a fork are ordered, which is what
 * makes an insert in the sentinel's slot land after the whole text.
 */
function checkOrder(subs: Substring[]): void {
  const last = subs.length - 1;
  const waiting = subs.map(() => 0); // predecessors not yet placed
  subs.forEach((s, i) => {
    if (new Set(s.children).size !== s.children.length) throw new NoteShapeError("The note body has a node that links to the same node twice.");
    if (s.children.length === 0 && i !== last) throw new NoteShapeError("The note body has a node that does not lead to the end of its text.");
    for (const c of s.children) waiting[c]!++;
  });
  if (waiting.some((n, i) => n === 0 && i !== 0)) throw new NoteShapeError("The note body has nodes nothing links to.");
  // Place each node once all its predecessors are; a loop never gets placed.
  const ready = [0];
  let placed = 0;
  while (ready.length > 0) {
    placed++;
    for (const c of subs[ready.pop()!]!.children) if (--waiting[c]! === 0) ready.push(c);
  }
  if (placed !== subs.length) throw new NoteShapeError("The note body's nodes link in a loop.");
}

/** The invariants every edit relies on. */
export function check(doc: TopoString): void {
  const { subs, clocks } = doc;
  if (subs.length < 2 || !isDocStart(subs[0]!) || subs[0]!.length !== 0) {
    throw new NoteShapeError("The note body does not start with the document-start node.");
  }
  const last = subs[subs.length - 1]!;
  if (!isSentinel(last) || last.length !== 0 || last.children.length > 0) {
    throw new NoteShapeError("The note body does not end with the end sentinel.");
  }
  const uuids = new Set(clocks.map((c) => c.uuid.toString("hex")));
  if (uuids.size !== clocks.length) throw new NoteShapeError("The note body names one replica twice.");
  subs.forEach((s, i) => {
    if (i > 0 && i < subs.length - 1 && s.id.replica === 0) {
      throw new NoteShapeError("The note body has a second document-start or sentinel node.");
    }
    for (const r of [s.id.replica, s.ts?.replica ?? 0]) {
      if (r > clocks.length) throw new NoteShapeError(`The note body names replica slot ${r}, but has ${clocks.length} clocks.`);
    }
    for (const c of s.children) {
      if (c === 0) throw new NoteShapeError("The note body's nodes link in a loop, back to its start.");
      if (c >= subs.length) throw new NoteShapeError("The note body has a link to a node that is not there.");
    }
  });
  checkOrder(subs);
  const live = subs.reduce((n, s) => n + (s.tombstone ? 0 : s.length), 0);
  if (live !== doc.text.length) {
    throw new NoteShapeError(`The note body's nodes cover ${live} characters but its text has ${doc.text.length}.`);
  }
  const covered = doc.runs.reduce((n, r) => n + runLength(r), 0);
  if (doc.runs.length > 0 && covered !== doc.text.length) {
    throw new NoteShapeError(`The note body's formatting covers ${covered} characters but its text has ${doc.text.length}.`);
  }
}

/** Re-encode, every unmodelled field where it was. */
export function encodeBody(doc: TopoString, envelope: Envelope): string {
  check(doc);
  const vt = Buffer.concat([...doc.clocks.map((c) => encBytes(1, encodeClock(c))), ...doc.vtExtra]);
  const out: Buffer[] = [];
  let wroteText = false;
  let wroteSubs = false;
  let wroteRuns = false;
  const text = () => {
    if (!wroteText) out.push(encBytes(2, Buffer.from(doc.text, "utf8")));
    wroteText = true;
  };
  const subs = () => {
    if (!wroteSubs) for (const s of doc.subs) out.push(encBytes(3, encodeSubstring(s)));
    wroteSubs = true;
  };
  const runs = () => {
    if (!wroteRuns) for (const r of doc.runs) out.push(encBytes(5, r));
    wroteRuns = true;
  };
  for (const f of envelope.string) {
    if (f.no === 2) text();
    else if (f.no === 3) subs();
    else if (f.no === 4) out.push(encBytes(4, vt));
    else if (f.no === 5) runs();
    else out.push(f.raw);
  }
  text();
  subs();
  runs();
  const version = envelope.version.map((f) => (f.no === 3 ? encBytes(3, Buffer.concat(out)) : f.raw));
  const outer = envelope.outer.map((f) => (f.no === 2 ? encBytes(2, Buffer.concat(version)) : f.raw));
  return pack(Buffer.concat(outer), envelope.compression);
}

// ---- writing ----------------------------------------------------------------------

/** This server's replica for one Apple ID: the same on every instance, an RFC 4122 v4 UUID. */
export function replicaUuid(appleId: string): Buffer {
  const b = createHash("sha256").update(`strad icloud-notes replica v1\0${appleId.trim().toLowerCase()}`).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  return Buffer.from(b);
}

/** A random v4 UUID as CloudKit record names are written: upper case, hyphenated. */
export function newRecordName(): string {
  const b = randomBytes(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex").toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Text with its formatting, ready to insert. `runs` cover `text` exactly. */
export interface Composed {
  text: string;
  runs: RunBytes[];
}

/** A brand-new note's body: doc-start, one substring from slot 1, the sentinel; zlib, as iCloud.com sends short notes. */
export function newBody(content: Composed, replica: Buffer): string {
  const n = content.text.length;
  const subs: Substring[] = [
    { id: { replica: 0, clock: 0, extra: [] }, length: 0, ts: { replica: 0, clock: 0, extra: [] }, tombstone: false, children: [1], packedChildren: false, extra: [] },
  ];
  if (n > 0) {
    subs.push({ id: { replica: 1, clock: 0, extra: [] }, length: n, ts: { replica: 1, clock: 0, extra: [] }, tombstone: false, children: [2], packedChildren: false, extra: [] });
  }
  subs.push({
    id: { replica: 0, clock: SENTINEL_CLOCK, extra: [] },
    length: 0,
    ts: { replica: 0, clock: SENTINEL_CLOCK, extra: [] },
    tombstone: false,
    children: [],
    packedChildren: false,
    extra: [],
  });
  const doc: TopoString = {
    text: content.text,
    subs,
    clocks: [{ uuid: replica, counters: [{ clock: n, rest: [] }, { clock: n > 0 ? 1 : 0, rest: [] }], extra: [] }],
    vtExtra: [],
    runs: content.runs,
  };
  // The envelope iCloud.com writes: document.2 = { 2: 0 (minimum version), 3: data }.
  const envelope: Envelope = {
    outer: [{ no: 2, wire: 2, raw: Buffer.alloc(0) }],
    version: [
      { no: 2, wire: 0, int: 0, raw: encInt(2, 0) },
      { no: 3, wire: 2, raw: Buffer.alloc(0) },
    ],
    string: [2, 3, 4, 5].map((no) => ({ no, wire: 2, raw: Buffer.alloc(0) })),
    compression: "zlib",
  };
  return encodeBody(doc, envelope);
}

export interface Edit {
  /** Tombstone every live character first: a replace. */
  clear: boolean;
  /** Inserted at the end. */
  insert: Composed;
}

/**
 * Apply one edit to a parsed body, in place, as replica `replica`. Returns the
 * document's new visible text.
 */
export function applyEdit(parsed: ParsedBody, edit: Edit, replica: Buffer): string {
  const doc = parsed.doc;
  const N = doc.clocks.length;
  const oldSlot = doc.clocks.findIndex((c) => c.uuid.equals(replica)) + 1 || undefined;
  const ours = oldSlot ? doc.clocks[oldSlot - 1]! : undefined;
  if (ours && ours.counters.length < 2) throw new NoteShapeError("This server's own clock in the note has an unexpected shape.");

  // Slot promotion: ours to 1, everyone before it down one.
  const remap = (slot: number): number => {
    if (slot === 0) return 0;
    if (oldSlot === undefined) return slot + 1;
    if (slot === oldSlot) return 1;
    return slot < oldSlot ? slot + 1 : slot;
  };
  for (const s of doc.subs) {
    s.id.replica = remap(s.id.replica);
    if (s.ts) s.ts.replica = remap(s.ts.replica);
  }
  const others = doc.clocks.filter((_, i) => i + 1 !== oldSlot);
  const clock: Clock = ours ?? { uuid: replica, counters: [{ clock: 0, rest: [] }, { clock: 0, rest: [] }], extra: [] };
  doc.clocks = [clock, ...others];
  if (doc.clocks.length !== (oldSlot ? N : N + 1)) throw new Error("slot promotion lost a clock");

  // Fresh clocks: characters past the highest in the document, timestamps past the highest.
  let maxChar = -1;
  let maxTs = -1;
  for (const s of doc.subs) {
    if (s.id.replica === 0) continue;
    if (s.length > 0) maxChar = Math.max(maxChar, s.id.clock + s.length - 1);
    if (s.ts) maxTs = Math.max(maxTs, s.ts.clock);
  }
  const charStart = Math.max(clock.counters[0]!.clock, maxChar + 1);
  let nextTs = Math.max(clock.counters[1]!.clock, maxTs + 1);

  // A body with text and no runs: give the old text one plain run, so the runs still cover it.
  if (!edit.clear && doc.runs.length === 0 && doc.text.length > 0) doc.runs.push(Buffer.concat([encInt(1, doc.text.length)]));

  if (edit.clear) {
    for (const s of doc.subs) {
      if (s.id.replica === 0 || s.tombstone || s.length === 0) continue;
      s.tombstone = true;
      s.ts = { replica: 1, clock: nextTs++, extra: s.ts?.extra ?? [] };
    }
    doc.text = "";
    doc.runs = [];
  }

  const n = edit.insert.text.length;
  if (n > 0) {
    const at = doc.subs.length - 1; // the sentinel's slot; it moves to at + 1
    doc.subs.splice(at, 0, {
      id: { replica: 1, clock: charStart, extra: [] },
      length: n,
      ts: { replica: 1, clock: nextTs++, extra: [] },
      tombstone: false,
      children: [at + 1],
      packedChildren: false,
      extra: [],
    });
    doc.text += edit.insert.text;
    doc.runs.push(...edit.insert.runs);
  }

  clock.counters[0]!.clock = Math.max(clock.counters[0]!.clock, charStart + n);
  clock.counters[1]!.clock = Math.max(clock.counters[1]!.clock, nextTs);
  check(doc);
  return doc.text;
}

/** Parse, edit, re-encode: the whole write, as one call. */
export function editBody(base64: string, edit: Edit, replica: Buffer): { body: string; text: string } {
  const parsed = parseBody(base64);
  const text = applyEdit(parsed, edit, replica);
  return { body: encodeBody(parsed.doc, parsed.envelope), text };
}
