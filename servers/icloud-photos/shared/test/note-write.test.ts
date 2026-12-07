/**
 * The write half of a note body, below the tools: `note-crdt.ts` and
 * `note-compose.ts`, against bodies built and read by an INDEPENDENT
 * topotext codec (`topotext.ts`), and checked by a model of the Mac's replica.
 */
import { describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";

import { decodeNoteBody, renderNote } from "../src/note-body.js";
import { compose, parseInline, parseParagraphs, snippetOf, titleOf } from "../src/note-compose.js";
import { editBody, newBody, newRecordName, NoteShapeError, parseBody, replicaUuid, runParagraphStyle } from "../src/note-crdt.js";
import { plainBody } from "./note-proto.js";
import { MacReplica, macNote, readDoc, uuidOf, walk } from "./topotext.js";

const ME = replicaUuid("someone@example.com");
const md = (body: string) => renderNote(decodeNoteBody(body), "markdown").text;
/** What an append sends: the lead newline styled as the note's last paragraph, then the new lines. */
const appendOf = (body: string, text: string, checklist = false) =>
  compose(parseParagraphs(text, { title: false, checklist }), { style: runParagraphStyle(parseBody(body).doc.runs.at(-1)!) });

function grocery(options: { branch?: boolean; extraField?: boolean; compression?: "gzip" | "zlib" } = {}) {
  return macNote({
    replicas: ["mac", "phone"],
    chunks: [
      { text: "Groceries\n", slot: 1, clock: 0 },
      { text: "milk", slot: 2, clock: 0, tombstone: true, tsClock: 3 },
      { text: "eggs\n", slot: 1, clock: 12 },
      { text: "bread", slot: 2, clock: 4 },
    ],
    paragraphs: [
      { text: "Groceries\n", kind: 0 },
      { text: "eggs\n", kind: 103, done: false },
      { text: "bread", kind: 103, done: true },
    ],
    ...options,
  });
}

describe("replica and record ids", () => {
  it("one fixed v4 replica per Apple ID, case-insensitive", () => {
    expect(replicaUuid(" Someone@Example.com ")).toEqual(ME);
    expect(replicaUuid("other@example.com")).not.toEqual(ME);
    expect(ME[6]! >> 4).toBe(4);
    expect(ME[8]! >> 6).toBe(2);
  });

  it("record names are upper-case v4 UUIDs", () => {
    expect(newRecordName()).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
  });
});

describe("composing Markdown into Apple's runs", () => {
  it("paragraph kinds, indents and checklist state", () => {
    const p = parseParagraphs("# Trip\n## Packing\n- [ ] socks\n  - [x] passport\n* towel\n1. book\n```\nlet x\n```\nplain", { title: true });
    expect(p.map((x) => [x.kind, x.indent, x.checked ?? null, x.text])).toEqual([
      ["title", 0, null, "Trip"],
      ["heading", 0, null, "Packing"],
      ["checklist", 0, false, "socks"],
      ["checklist", 1, true, "passport"],
      ["bullet", 0, null, "towel"],
      ["numbered", 0, null, "book"],
      ["monospaced", 0, null, "let x"],
      ["body", 0, null, "plain"],
    ]);
  });

  it("checklist mode turns plain lines into boxes and leaves marked lines alone", () => {
    const p = parseParagraphs("eggs\n\n- bread\n## Later", { title: false, checklist: true });
    expect(p.map((x) => x.kind)).toEqual(["checklist", "body", "bullet", "heading"]);
  });

  it("inline: bold, italic, both, strike, safe links only, escapes, snake_case untouched", () => {
    const spans = parseInline("**b** *i* ***bi*** ~~s~~ [x](https://e.com) [y](javascript:alert(1)) \\*lit\\* snake_case_name");
    expect(spans.filter((s) => s.bold || s.italic || s.strike || s.link)).toEqual([
      { text: "b", bold: true },
      { text: "i", italic: true },
      { text: "bi", bold: true, italic: true },
      { text: "s", strike: true },
      { text: "x", link: "https://e.com" },
    ]);
    expect(spans.map((s) => s.text).join("")).toContain("[y](javascript:alert(1)) *lit* snake_case_name");
  });

  it("each checklist item gets its own id; a paragraph's runs share one", () => {
    const c = compose(parseParagraphs("T\n- [ ] **a** b\n- [ ] c", { title: true }));
    const doc = readDoc(newBody(c, ME));
    const checks = doc.runs.filter((r) => r.kind === 103);
    expect(new Set(checks.map((r) => r.checkId)).size).toBe(2);
    expect(checks.filter((r) => r.weight === 1)).toHaveLength(1);
  });

  it("title and snippet as Apple derives them", () => {
    expect(titleOf("  Groceries \neggs")).toBe("Groceries");
    expect(snippetOf("T\n\n- eggs\n- milk")).toBe("- eggs - milk");
    expect(Array.from(snippetOf(`T\n${"😀".repeat(150)}`))).toHaveLength(100);
  });

  it("drops the attachment placeholder and control characters a caller sends", () => {
    const p = parseParagraphs("a\ufffcb\u0007c\r\nd\ud800e", { title: false });
    expect(p.map((x) => x.text)).toEqual(["abc", "de"]);
  });

  it("the title is the first line that is not a fence marker", () => {
    expect(parseParagraphs("```\ncode\n```\nafter", { title: true }).map((x) => x.kind)).toEqual(["title", "body"]);
  });
});

describe("a new note's body", () => {
  it("doc-start, one node from slot 1, the sentinel; our clock; zlib; reads back as written", () => {
    const content = compose(parseParagraphs("Groceries\n- [ ] eggs\n- [x] milk\n**bold** line", { title: true }));
    const body = newBody(content, ME);
    const doc = readDoc(body);
    expect(doc.compression).toBe("zlib");
    expect(doc.nodes.map((n) => [n.replica, n.clock, n.length, n.children])).toEqual([
      [0, 0, 0, [1]],
      [1, 0, content.text.length, [2]],
      [0, 0xffffffff, 0, []],
    ]);
    expect(doc.clocks).toEqual([{ uuid: ME.toString("hex"), counters: [content.text.length, 1] }]);
    expect(md(body)).toBe("# Groceries\n- [ ] eggs\n- [x] milk\n**bold** line");
    expect(parseBody(body).doc.text).toBe(content.text);
  });

  it("an empty one is doc-start to sentinel", () => {
    const doc = readDoc(newBody({ text: "", runs: [] }, ME));
    expect(doc.nodes.map((n) => n.children)).toEqual([[1], []]);
  });
});

describe("editing a note another device wrote", () => {
  for (const shape of [{}, { branch: true }, { extraField: true, compression: "zlib" as const }]) {
    it(`append ${JSON.stringify(shape)}: ours promoted to slot 1, every known character kept, text at the end`, () => {
      const note = grocery(shape);
      const { body, text } = editBody(note.body, { clear: false, insert: appendOf(note.body, "butter", true) }, ME);
      const doc = readDoc(body);
      expect(text).toBe("Groceries\neggs\nbread\nbutter");
      expect(doc.text).toBe(text);
      expect(doc.clocks.map((c) => c.uuid)).toEqual([ME, uuidOf("mac"), uuidOf("phone")].map((u) => u.toString("hex")));
      expect(new MacReplica(["mac", "phone"], note.known).check(doc)).toEqual([]);
      const added = doc.nodes[doc.nodes.length - 2]!;
      expect(added).toMatchObject({ replica: 1, tombstone: false, length: "\nbutter".length });
      expect(md(body)).toBe("# Groceries\n- [ ] eggs\n- [x] bread\n- [ ] butter");
      // Allocated past the highest character clock in the document (mac's 12..16).
      expect(added.clock).toBe(17);
      expect(doc.clocks[0]!.counters).toEqual([17 + added.length, added.tsClock! + 1]);
      expect(doc.compression).toBe(shape.compression ?? "gzip");
      if (shape.extraField) expect(doc.otherFields).toEqual([6]);
      expect(walk(doc).at(-1)).toBe(doc.nodes.length - 1);
    });
  }

  it("replace tombstones every live node with a fresh stamp from us, and inserts once", () => {
    const note = grocery();
    const before = readDoc(note.body);
    const maxTs = Math.max(...before.nodes.filter((n) => n.replica !== 0).map((n) => n.tsClock!));
    const insert = compose(parseParagraphs("Shopping\n- [ ] flour", { title: true }));
    const { body, text } = editBody(note.body, { clear: true, insert }, ME);
    const doc = readDoc(body);
    expect(text).toBe("Shopping\nflour");
    expect(new MacReplica(["mac", "phone"], note.known).check(doc)).toEqual([]);
    const old = doc.nodes.slice(1, -2);
    expect(old.every((n) => n.tombstone)).toBe(true);
    // The node already tombstoned keeps its stamp; the three newly tombstoned get ours, past every other.
    const fresh = old.filter((n) => n.tsReplica === 1);
    expect(fresh).toHaveLength(3);
    expect(Math.min(...fresh.map((n) => n.tsClock!))).toBe(maxTs + 1);
    expect(md(body)).toBe("# Shopping\n- [ ] flour");
  });

  it("a second edit reuses our slot and moves it back to 1", () => {
    const note = grocery();
    const first = editBody(note.body, { clear: false, insert: appendOf(note.body, "x") }, ME).body;
    // Another device edits next and takes slot 1 itself.
    const other = editBody(first, { clear: false, insert: appendOf(first, "y") }, uuidOf("ipad")).body;
    const otherDoc = readDoc(other);
    expect(otherDoc.clocks.map((c) => c.uuid)).toEqual([uuidOf("ipad"), ME, uuidOf("mac"), uuidOf("phone")].map((u) => u.toString("hex")));
    const third = readDoc(editBody(other, { clear: false, insert: appendOf(other, "z") }, ME).body);
    expect(third.clocks.map((c) => c.uuid)).toEqual([ME, uuidOf("ipad"), uuidOf("mac"), uuidOf("phone")].map((u) => u.toString("hex")));
    expect(third.text).toBe("Groceries\neggs\nbread\nx\ny\nz");
    // Our two nodes both resolve to us after the renumbering.
    const ours = third.nodes.filter((n) => n.replica === 1);
    expect(ours.map((n) => n.length)).toEqual([2, 2]);
  });

  it("the lead newline carries the last paragraph's style: the checklist item it ends stays one", () => {
    const note = grocery();
    const { body } = editBody(note.body, { clear: false, insert: appendOf(note.body, "some text") }, ME);
    const runs = readDoc(body).runs;
    // bread's own run, then the newline with bread's checklist id and state, then plain text.
    expect(runs.slice(-3).map((r) => [r.length, r.kind, r.done, r.checkId === runs.at(-3)!.checkId])).toEqual([
      [5, 103, 1, true],
      [1, 103, 1, true],
      [9, undefined, undefined, false],
    ]);
    expect(md(body)).toBe("# Groceries\n- [ ] eggs\n- [x] bread\nsome text");
  });

  it("emoji and other astral text: lengths in UTF-16 units, as Apple counts", () => {
    const note = macNote({ replicas: ["mac"], chunks: [{ text: "Trip 🏖️\n", slot: 1, clock: 0 }], paragraphs: [{ text: "Trip 🏖️\n", kind: 0 }] });
    const { body, text } = editBody(note.body, { clear: false, insert: compose(parseParagraphs("🍐 and 𝔸", { title: false })) }, ME);
    expect(text).toBe("Trip 🏖️\n🍐 and 𝔸");
    const doc = readDoc(body);
    expect(new MacReplica(["mac"], note.known).check(doc)).toEqual([]);
    expect(doc.nodes.at(-2)!.length).toBe("🍐 and 𝔸".length);
  });

  it("a body with text and no runs gets one plain run for the old text", () => {
    const note = macNote({ replicas: ["mac"], chunks: [{ text: "abc", slot: 1, clock: 0 }], paragraphs: [], textOverride: "abc" });
    const { body } = editBody(note.body, { clear: false, insert: compose(parseParagraphs("d", { title: false }), { style: undefined }) }, ME);
    expect(readDoc(body).runs.map((r) => r.length)).toEqual([3, 2]);
  });

  it("an attachment survives an append untouched", () => {
    const note = macNote({
      replicas: ["mac"],
      chunks: [{ text: "Photo\n\ufffc", slot: 1, clock: 0 }],
      paragraphs: [{ text: "Photo\n", kind: 0 }, { text: "\ufffc", attachment: "IMG-1" }],
    });
    const { body } = editBody(note.body, { clear: false, insert: appendOf(note.body, "caption") }, ME);
    const doc = decodeNoteBody(body);
    expect(doc.runs.find((r) => r.attachment)?.attachment).toEqual({ id: "IMG-1", uti: "public.jpeg" });
    expect(doc.text).toBe("Photo\n\ufffc\ncaption");
    // The newline after the attachment is its own run, not part of the attachment's.
    expect(doc.runs.filter((r) => r.attachment).map((r) => r.length)).toEqual([1]);
  });
});

describe("refusals: shapes a write cannot account for", () => {
  const refuse = (body: string, why: RegExp) => expect(() => editBody(body, { clear: false, insert: { text: "", runs: [] } }, ME)).toThrow(why);

  it("the reader's simplified bodies (no CRDT) are refused, not guessed at", () => {
    expect(() => parseBody(plainBody("hello"))).toThrow(NoteShapeError);
  });

  it("no vector timestamp", () => {
    const str = Buffer.concat([Buffer.from([0x12, 0x01, 0x61])]);
    const version = Buffer.concat([Buffer.from([0x1a, str.length]), str]);
    const doc = Buffer.concat([Buffer.from([0x12, version.length]), version]);
    refuse(gzipSync(doc).toString("base64"), /vector timestamp/);
  });

  it("live nodes that do not add up to the text", () => {
    const note = macNote({ replicas: ["mac"], chunks: [{ text: "abc", slot: 1, clock: 0 }], paragraphs: [{ text: "abcd" }], textOverride: "abcd" });
    refuse(note.body, /cover 3 characters but its text has 4/);
  });

  it("a slot with no clock", () => {
    const note = macNote({ replicas: ["mac"], chunks: [{ text: "abc", slot: 2, clock: 0 }], paragraphs: [{ text: "abc" }] });
    refuse(note.body, /replica slot 2/);
  });
});
