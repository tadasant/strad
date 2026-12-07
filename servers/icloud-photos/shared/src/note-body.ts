/**
 * A note's body: `TextDataEncrypted`, decoded to plain text or Markdown.
 *
 * THE FORMAT IS APPLE'S, UNDOCUMENTED, AND PROTOBUF. The bytes are gzip (or
 * zlib) of a protobuf document whose text sits at field 2 → field 3 → field 2,
 * and whose formatting is a list of ATTRIBUTE RUNS at field 2 → field 3 →
 * field 5: each run says how many characters it covers and how they look.
 * The field numbers here are the ones the Notes forensic write-ups and
 * open-source parsers agree on; no schema is published and nothing here links
 * one. The decoder below reads only the fields it names and skips every
 * other one, so a field Apple adds is ignored rather than fatal.
 *
 *   run.1         length, in UTF-16 code units (NSString's unit, and JS's)
 *   run.2         paragraph style: .1 kind (0 title, 1 heading, 2 subheading,
 *                 4 monospaced, 100 bullet, 101 dash, 102 numbered,
 *                 103 checklist), .4 indent, .5 checklist item (.2 done)
 *   run.5         weight: 1 bold, 2 italic, 3 bold italic
 *   run.7         strikethrough
 *   run.9         link URL
 *   run.12        attachment: .1 its id, .2 its type (a UTI)
 *
 * An attachment sits in the text as U+FFFC, the object replacement character,
 * covered by a run that names it. Nothing an attachment holds (an image, a
 * table's cells, a drawing) is in these bytes: the output says one is there,
 * of what type, and leaves it at that.
 */
import { gunzipSync, inflateSync } from "node:zlib";

/** A body that inflates past this is refused, not decoded: the bundle is one process with a fixed memory. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;

export class NoteBodyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoteBodyError";
  }
}

// ---- protobuf, the four wire types it uses -----------------------------------

interface Field {
  no: number;
  /** Varint value (wire type 0). */
  int?: number;
  /** Length-delimited payload (wire type 2). */
  bytes?: Buffer;
}

function readVarint(buf: Buffer, pos: number): [number, number] {
  let result = 0;
  let mult = 1;
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) throw new NoteBodyError("the note body ended inside a number");
    const b = buf[pos++]!;
    result += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) return [result, pos];
    mult *= 128;
  }
  throw new NoteBodyError("the note body has a malformed number");
}

/** Every field of one message, in order. Unknown wire types are an error; unknown field numbers are not. */
export function parseMessage(buf: Buffer): Field[] {
  const out: Field[] = [];
  let pos = 0;
  while (pos < buf.length) {
    let key: number;
    [key, pos] = readVarint(buf, pos);
    const no = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) {
      let v: number;
      [v, pos] = readVarint(buf, pos);
      out.push({ no, int: v });
    } else if (wire === 2) {
      let len: number;
      [len, pos] = readVarint(buf, pos);
      if (pos + len > buf.length) throw new NoteBodyError("the note body ended inside a field");
      out.push({ no, bytes: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      throw new NoteBodyError(`the note body uses protobuf wire type ${wire}, which this server does not read`);
    }
  }
  if (pos > buf.length) throw new NoteBodyError("the note body ended inside a field");
  return out;
}

const first = (fields: Field[], no: number): Field | undefined => fields.find((f) => f.no === no);
const sub = (fields: Field[], no: number): Field[] | undefined => {
  const f = first(fields, no);
  return f?.bytes ? parseMessage(f.bytes) : undefined;
};

// ---- the document --------------------------------------------------------------

export type ParagraphKind = "title" | "heading" | "subheading" | "body" | "monospaced" | "bullet" | "dash" | "numbered" | "checklist";

const PARAGRAPH: Record<number, ParagraphKind> = {
  0: "title",
  1: "heading",
  2: "subheading",
  3: "body",
  4: "monospaced",
  100: "bullet",
  101: "dash",
  102: "numbered",
  103: "checklist",
};

export interface Run {
  length: number;
  paragraph: ParagraphKind;
  indent: number;
  checked?: boolean;
  bold: boolean;
  italic: boolean;
  strikethrough: boolean;
  link?: string;
  attachment?: { id: string; uti?: string };
}

export interface NoteDocument {
  text: string;
  runs: Run[];
}

/** base64 → gunzip/inflate → protobuf → text and runs. */
export function decodeNoteBody(base64: string): NoteDocument {
  const raw = Buffer.from(base64, "base64");
  let bytes: Buffer = raw;
  const limit = { maxOutputLength: MAX_BODY_BYTES };
  try {
    if (raw[0] === 0x1f && raw[1] === 0x8b) bytes = gunzipSync(raw, limit);
    else if (raw[0] === 0x78) bytes = inflateSync(raw, limit);
  } catch (err) {
    if (err instanceof RangeError || (err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
      throw new NoteBodyError(`the note body is over ${MAX_BODY_BYTES} bytes uncompressed`);
    }
    // 0x78 is also a plausible first byte of an uncompressed document: try it raw.
    if (raw[0] !== 0x78) throw new NoteBodyError("the note body did not decompress");
  }
  const doc = sub(parseMessage(bytes), 2);
  const str = doc ? sub(doc, 3) : undefined;
  if (!str) throw new NoteBodyError("the note body is not in the shape this server reads (no text at 2.3)");
  const textField = first(str, 2);
  const text = textField?.bytes ? textField.bytes.toString("utf8") : "";
  const runs: Run[] = [];
  for (const f of str) {
    if (f.no !== 5 || !f.bytes) continue;
    const r = parseMessage(f.bytes);
    const style = sub(r, 2) ?? [];
    const kind = first(style, 1)?.int;
    const checklist = sub(style, 5);
    const weight = first(r, 5)?.int ?? 0;
    const link = first(r, 9)?.bytes?.toString("utf8");
    const att = sub(r, 12);
    const attId = att ? first(att, 1)?.bytes?.toString("utf8") : undefined;
    const attUti = att ? first(att, 2)?.bytes?.toString("utf8") : undefined;
    runs.push({
      length: first(r, 1)?.int ?? 0,
      paragraph: (kind !== undefined ? PARAGRAPH[kind] : undefined) ?? "body",
      indent: first(style, 4)?.int ?? 0,
      ...(checklist ? { checked: first(checklist, 2)?.int === 1 } : {}),
      bold: weight === 1 || weight === 3,
      italic: weight === 2 || weight === 3,
      strikethrough: (first(r, 7)?.int ?? 0) !== 0,
      ...(link ? { link } : {}),
      ...(attId ? { attachment: { id: attId, ...(attUti ? { uti: attUti } : {}) } } : {}),
    });
  }
  return { text, runs };
}

// ---- attachments ---------------------------------------------------------------

export type AttachmentKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "scan"
  | "drawing"
  | "table"
  | "link"
  | "hashtag"
  | "mention"
  | "file"
  | "other";

/** A UTI, as a word an agent can act on. */
export function attachmentKind(uti: string | undefined): AttachmentKind {
  const u = (uti ?? "").toLowerCase();
  if (u === "") return "other";
  if (u.includes("hashtag")) return "hashtag";
  if (u.includes("mention")) return "mention";
  if (u === "com.apple.notes.table") return "table";
  if (u.includes("gallery") || u.includes("scan")) return "scan";
  if (u.includes("drawing") || u.includes("paper") || u.includes("sketch")) return "drawing";
  if (u === "public.url" || u.includes("link")) return "link";
  if (u === "com.adobe.pdf" || u.endsWith(".pdf")) return "pdf";
  if (/(jpeg|jpg|png|heic|heif|gif|tiff|image|webp)/.test(u)) return "image";
  if (/(movie|video|mpeg-4|quicktime|mp4)/.test(u)) return "video";
  if (/(audio|m4a|mp3|wav|aiff)/.test(u)) return "audio";
  return "file";
}

/** What a renderer knows about an attachment beyond the body: from its own record, when that was read. */
export interface AttachmentDetail {
  /** The attachment record's own type, used when the body's run names none. */
  uti?: string;
  title?: string;
  altText?: string;
  url?: string;
}

export interface RenderedAttachment {
  attachment_id: string;
  kind: AttachmentKind;
  type?: string;
  title?: string;
  url?: string;
}

const OBJECT = "￼";

/** The text an inline attachment stands for, or a bracketed placeholder for one whose content is not text. */
function placeholder(a: RenderedAttachment, detail: AttachmentDetail | undefined, n: number): string {
  if ((a.kind === "hashtag" || a.kind === "mention") && detail?.altText) return detail.altText;
  if (a.kind === "link" && detail?.url) return detail.title ? `[${detail.title}](${detail.url})` : detail.url;
  return `[attachment ${n}: ${a.kind}${detail?.title ? ` "${detail.title}"` : ""}]`;
}

// ---- rendering -----------------------------------------------------------------

export interface Rendered {
  text: string;
  attachments: RenderedAttachment[];
}

interface Segment {
  text: string;
  run?: Run;
}

/** The text cut along its runs; text past the last run is plain body. */
function segments(doc: NoteDocument): Segment[] {
  const out: Segment[] = [];
  let pos = 0;
  for (const run of doc.runs) {
    if (pos >= doc.text.length) break;
    const len = Math.max(0, run.length);
    out.push({ text: doc.text.slice(pos, pos + len), run });
    pos += len;
  }
  if (pos < doc.text.length) out.push({ text: doc.text.slice(pos) });
  return out;
}

function inline(text: string, run: Run | undefined, markdown: boolean): string {
  if (!markdown || !run || text.trim() === "") return text;
  const lead = text.length - text.trimStart().length;
  const trail = text.length - text.trimEnd().length;
  let core = text.slice(lead, text.length - trail);
  if (run.paragraph !== "monospaced") {
    if (run.strikethrough) core = `~~${core}~~`;
    if (run.bold && run.italic) core = `***${core}***`;
    else if (run.bold) core = `**${core}**`;
    else if (run.italic) core = `*${core}*`;
    if (run.link) core = `[${core}](${run.link})`;
  }
  return text.slice(0, lead) + core + text.slice(text.length - trail);
}

interface Line {
  text: string;
  run?: Run;
}

/**
 * Plain text (attachments as placeholders, checklist items as `[ ]`/`[x]`) or
 * Markdown (headings, lists, checklists, code blocks, bold/italic/strike,
 * links). `details` adds what an attachment's own record says, when read.
 */
export function renderNote(doc: NoteDocument, format: "markdown" | "plain", details: Map<string, AttachmentDetail> = new Map()): Rendered {
  const markdown = format === "markdown";
  const attachments: RenderedAttachment[] = [];
  const lines: Line[] = [];
  let current: Line = { text: "" };
  for (const seg of segments(doc)) {
    const parts = seg.text.split("\n");
    parts.forEach((part, i) => {
      let piece = part;
      if (piece.includes(OBJECT)) {
        const att = seg.run?.attachment;
        piece = piece
          .split(OBJECT)
          .map((chunk, j, all) => {
            if (j === all.length - 1) return inline(chunk, seg.run, markdown);
            const detail = att ? details.get(att.id) : undefined;
            const uti = att?.uti ?? detail?.uti;
            const a: RenderedAttachment = {
              attachment_id: att?.id ?? `unknown-${attachments.length + 1}`,
              kind: attachmentKind(uti),
              ...(uti ? { type: uti } : {}),
            };
            if (detail?.title) a.title = detail.title;
            if (detail?.url) a.url = detail.url;
            attachments.push(a);
            return inline(chunk, seg.run, markdown) + placeholder(a, detail, attachments.length);
          })
          .join("");
      } else {
        piece = inline(piece, seg.run, markdown);
      }
      current.text += piece;
      // The paragraph's style is the run's that holds its newline; for the
      // last line, the run that held its text.
      if (seg.run && (part !== "" || i < parts.length - 1)) current.run = seg.run;
      if (i < parts.length - 1) {
        lines.push(current);
        current = { text: "" };
      }
    });
  }
  if (current.text !== "") lines.push(current);

  const out: string[] = [];
  let inCode = false;
  let number = 0;
  for (const line of lines) {
    const kind = line.run?.paragraph ?? "body";
    const pad = "  ".repeat(Math.min(line.run?.indent ?? 0, 10));
    if (!markdown) {
      out.push(kind === "checklist" ? `${line.run?.checked ? "[x]" : "[ ]"} ${line.text}` : line.text);
      continue;
    }
    if (kind === "monospaced" && !inCode) {
      out.push("```");
      inCode = true;
    } else if (kind !== "monospaced" && inCode) {
      out.push("```");
      inCode = false;
    }
    number = kind === "numbered" ? number + 1 : 0;
    if (kind === "monospaced") out.push(line.text);
    else if (line.text.trim() === "") out.push("");
    else if (kind === "title") out.push(`# ${line.text}`);
    else if (kind === "heading") out.push(`## ${line.text}`);
    else if (kind === "subheading") out.push(`### ${line.text}`);
    else if (kind === "bullet" || kind === "dash") out.push(`${pad}- ${line.text}`);
    else if (kind === "numbered") out.push(`${pad}${number}. ${line.text}`);
    else if (kind === "checklist") out.push(`${pad}- [${line.run?.checked ? "x" : " "}] ${line.text}`);
    else out.push(line.text);
  }
  if (inCode) out.push("```");
  return { text: out.join("\n"), attachments };
}
