/**
 * The test side of a note body: ENCODES the protobuf `note-body.ts` decodes,
 * with an encoder written here rather than borrowed from the decoder, so a
 * field-number mistake in one is not silently mirrored by the other.
 *
 *   document.2 (version) . 3 (string) . { 2 text, 5 attribute run* }
 *   run: 1 length, 2 paragraph { 1 kind, 4 indent, 5 checklist { 1 uuid, 2 done } },
 *        5 weight, 7 strikethrough, 9 link, 12 attachment { 1 id, 2 uti }
 */
import { gzipSync, deflateSync } from "node:zlib";

function varint(n: number): Buffer {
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
const int = (no: number, v: number) => Buffer.concat([tag(no, 0), varint(v)]);
const bytes = (no: number, b: Buffer) => Buffer.concat([tag(no, 2), varint(b.length), b]);
const str = (no: number, s: string) => bytes(no, Buffer.from(s, "utf8"));

export interface RunSpec {
  /** The run's text; its length is counted in UTF-16 units, as Apple counts. */
  text: string;
  kind?: number;
  indent?: number;
  checked?: boolean;
  weight?: number;
  strike?: boolean;
  link?: string;
  attachment?: { id: string; uti: string };
}

export function encodeRuns(runs: RunSpec[], options: { compression?: "gzip" | "zlib"; noise?: boolean } = {}): string {
  const text = runs.map((r) => r.text).join("");
  const encoded = runs.map((r) => {
    const para: Buffer[] = [];
    if (r.kind !== undefined) para.push(int(1, r.kind));
    if (r.indent) para.push(int(4, r.indent));
    if (r.checked !== undefined) para.push(bytes(5, Buffer.concat([bytes(1, Buffer.alloc(16, 7)), int(2, r.checked ? 1 : 0)])));
    const parts: Buffer[] = [int(1, r.text.length)];
    if (para.length > 0) parts.push(bytes(2, Buffer.concat(para)));
    if (r.weight) parts.push(int(5, r.weight));
    if (r.strike) parts.push(int(7, 1));
    if (r.link) parts.push(str(9, r.link));
    if (r.attachment) parts.push(bytes(12, Buffer.concat([str(1, r.attachment.id), str(2, r.attachment.uti)])));
    // A field this server does not read, of every wire type: it must be skipped.
    if (options.noise) parts.push(int(13, 5), Buffer.concat([tag(14, 1), Buffer.alloc(8)]), Buffer.concat([tag(15, 5), Buffer.alloc(4)]));
    return bytes(5, Buffer.concat(parts));
  });
  // Substrings (3) and a timestamp (4) sit beside the text in Apple's string; carried here as noise.
  const s = Buffer.concat([str(2, text), bytes(3, Buffer.from([0x08, 0x01])), ...encoded, bytes(4, Buffer.from([0x08, 0x02]))]);
  const version = Buffer.concat([int(1, 1), int(2, 0), bytes(3, s)]);
  const doc = Buffer.concat([int(1, 0), bytes(2, version)]);
  const packed = options.compression === "zlib" ? deflateSync(doc) : gzipSync(doc);
  return packed.toString("base64");
}

export const plainBody = (text: string) => encodeRuns([{ text }]);
