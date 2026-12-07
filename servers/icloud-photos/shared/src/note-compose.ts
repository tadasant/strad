/**
 * Markdown in, a note's text and ATTRIBUTE RUNS out — the reverse of
 * `renderNote` in `note-body.ts`, over the same subset, so a body read with
 * `get_note` can be edited and written back:
 *
 *   # / ## / ###     the title (first line only), a heading, a subheading
 *   - [ ] / - [x]    a checklist item, unchecked or checked
 *   - / * / +        a bulleted item;  1.  a numbered item
 *   ```              fenced lines are monospaced
 *   two spaces of indent per level on a list item
 *   **bold**, *italic* / _italic_, ***both***, ~~strikethrough~~,
 *   [text](https://…) — http, https and mailto only; anything else stays text
 *
 * Apple's text has no Markdown in it: each paragraph's kind sits on the run
 * that covers its characters AND its newline, and inline formatting on the
 * runs inside it (`note-body.ts` has the field numbers). A checklist item
 * carries its own 16-byte id, minted here.
 */
import { randomBytes } from "node:crypto";

import { encBytes, encInt, type Composed, type RunBytes } from "./note-crdt.js";

export const KIND = { title: 0, heading: 1, subheading: 2, body: 3, monospaced: 4, bullet: 100, dash: 101, numbered: 102, checklist: 103 } as const;
export type Kind = keyof typeof KIND;

export interface Paragraph {
  kind: Kind;
  indent: number;
  checked?: boolean;
  /** The line's text, Markdown inline syntax still in it (none for monospaced). */
  text: string;
}

interface Span {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  link?: string;
}

/** Characters Apple's text never carries from a caller: the attachment placeholder, and controls other than tab and newline. */
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f￼]/g;

/** Half of a surrogate pair with no other half: JSON can carry one, and UTF-8 cannot. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

export function clean(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(FORBIDDEN, "").replace(LONE_SURROGATE, "");
}

const LIST = /^( *)(?:([-*+])\s+\[([ xX])\]\s+|([-*+])\s+|(\d+)[.)]\s+)(.*)$/;

/**
 * Lines to paragraphs. `title` makes the first line the note's title (a
 * leading `# ` is dropped from it). `checklist` makes every plain non-empty
 * line an unchecked checklist item; lines with their own list or heading
 * marker keep it.
 */
export function parseParagraphs(markdown: string, options: { title: boolean; checklist?: boolean }): Paragraph[] {
  const lines = clean(markdown).split("\n");
  const out: Paragraph[] = [];
  let fenced = false;
  lines.forEach((line) => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      return;
    }
    // The title is the first line that is not a fence marker, even inside a fence.
    if (options.title && out.length === 0) {
      out.push({ kind: "title", indent: 0, text: line.replace(/^#{1,6}\s+/, "") });
      return;
    }
    if (fenced) {
      out.push({ kind: "monospaced", indent: 0, text: line });
      return;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      out.push({ kind: h[1]!.length <= 2 ? "heading" : "subheading", indent: 0, text: h[2]! });
      return;
    }
    const m = LIST.exec(line);
    if (m) {
      const indent = Math.min(Math.floor(m[1]!.length / 2), 10);
      if (m[3] !== undefined) out.push({ kind: "checklist", indent, checked: m[3] !== " ", text: m[6]! });
      else if (m[4] !== undefined) out.push({ kind: "bullet", indent, text: m[6]! });
      else out.push({ kind: "numbered", indent, text: m[6]! });
      return;
    }
    if (options.checklist && line.trim() !== "") {
      out.push({ kind: "checklist", indent: 0, checked: false, text: line.trim() });
      return;
    }
    out.push({ kind: "body", indent: 0, text: line });
  });
  return out;
}

const INLINE =
  /\\([\\`*_~[\]()#>+.-])|\*\*\*(?=\S)(.+?)\*\*\*|\*\*(?=\S)(.+?)\*\*|__(?=\S)(.+?)__|~~(?=\S)(.+?)~~|\*(?=\S)([^*]+?)\*|(?<![\p{L}\p{N}])_(?=\S)([^_]+?)_(?![\p{L}\p{N}])|\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/gu;

export function parseInline(text: string): Span[] {
  const out: Span[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index! > last) out.push({ text: text.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ text: m[1] });
    else if (m[2] !== undefined) out.push({ text: m[2], bold: true, italic: true });
    else if (m[3] !== undefined || m[4] !== undefined) out.push({ text: (m[3] ?? m[4])!, bold: true });
    else if (m[5] !== undefined) out.push({ text: m[5], strike: true });
    else if (m[6] !== undefined || m[7] !== undefined) out.push({ text: (m[6] ?? m[7])!, italic: true });
    else out.push({ text: m[8]!, link: m[9]! });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out.filter((s) => s.text !== "");
}

/** A paragraph style (run field 2) — `undefined` for plain body text, which Apple leaves unstyled. */
export function paragraphStyle(p: Paragraph): Buffer | undefined {
  if (p.kind === "body" && p.indent === 0) return undefined;
  const parts = [encInt(1, KIND[p.kind])];
  if (p.indent > 0) parts.push(encInt(4, p.indent));
  if (p.kind === "checklist") parts.push(encBytes(5, Buffer.concat([encBytes(1, randomBytes(16)), encInt(2, p.checked ? 1 : 0)])));
  return Buffer.concat(parts);
}

export function encodeRun(length: number, style: Buffer | undefined, span: Omit<Span, "text"> = {}): RunBytes {
  const parts = [encInt(1, length)];
  if (style) parts.push(encBytes(2, style));
  const weight = span.bold && span.italic ? 3 : span.bold ? 1 : span.italic ? 2 : 0;
  if (weight) parts.push(encInt(5, weight));
  if (span.strike) parts.push(encInt(7, 1));
  if (span.link) parts.push(encBytes(9, Buffer.from(span.link, "utf8")));
  return Buffer.concat(parts);
}

/**
 * Paragraphs to text and runs. Each paragraph but the last ends in a newline
 * covered by its own style. `lead`, when given, is a newline put FIRST with
 * that style: it ends the paragraph an append continues from, so it carries
 * that paragraph's style, not the new one's.
 */
export function compose(paragraphs: Paragraph[], lead?: { style: Buffer | undefined }): Composed {
  let text = "";
  const runs: RunBytes[] = [];
  if (lead) {
    text += "\n";
    runs.push(encodeRun(1, lead.style));
  }
  paragraphs.forEach((p, i) => {
    const style = paragraphStyle(p);
    const spans: Span[] = p.kind === "monospaced" || p.kind === "title" ? [{ text: p.text }] : parseInline(p.text);
    const newline = i < paragraphs.length - 1 ? "\n" : "";
    const pieces = spans.map((s) => ({ ...s }));
    if (newline) pieces.push({ text: newline });
    for (const piece of pieces) {
      if (piece.text === "") continue;
      text += piece.text;
      runs.push(encodeRun(piece.text.length, style, piece));
    }
  });
  return { text, runs: mergeRuns(runs) };
}

/** Adjacent runs with identical attributes, one run. */
function mergeRuns(runs: RunBytes[]): RunBytes[] {
  const out: { length: number; rest: Buffer }[] = [];
  for (const r of runs) {
    // A run is the length (tag byte, varint) followed by its attributes; split there.
    let pos = 1;
    while (r[pos]! & 0x80) pos++;
    const length = decodeLeadingLength(r);
    const rest = r.subarray(pos + 1);
    const prev = out[out.length - 1];
    if (prev && prev.rest.equals(rest)) prev.length += length;
    else out.push({ length, rest });
  }
  return out.map((r) => Buffer.concat([encInt(1, r.length), r.rest]));
}

function decodeLeadingLength(r: RunBytes): number {
  let result = 0;
  let mult = 1;
  for (let pos = 1; pos < r.length; pos++) {
    const b = r[pos]!;
    result += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) return result;
    mult *= 128;
  }
  return result;
}

/** Apple's title for a text: its first line, attachment placeholders out. */
export function titleOf(text: string): string {
  return (text.split("\n")[0] ?? "").replace(/￼/g, "").trim();
}

/** Apple's snippet: what follows the title, on one line, about a hundred characters. */
export function snippetOf(text: string): string {
  const rest = text.split("\n").slice(1).join(" ").replace(/￼/g, "").replace(/\s+/g, " ").trim();
  const chars = Array.from(rest);
  return chars.length > 100 ? chars.slice(0, 100).join("") : rest;
}
