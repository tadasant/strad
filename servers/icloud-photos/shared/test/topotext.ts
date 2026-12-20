/**
 * The test side of a WRITTEN note body: an independent topotext builder and
 * reader (no import from `src/`), and a model of the Mac's replica.
 *
 * `macNote` builds a body the way another device leaves one — doc-start, the
 * device's substrings (some tombstoned, optionally forking), the sentinel,
 * its clock — and records which characters each node holds. `MacReplica`
 * then checks a body this server WROTE against that knowledge: every node it
 * knew is still there under the same (replica UUID, clock), every live one
 * still shows the characters it held, and the new nodes are where an RGA
 * merge would put them. That is the merge the real Mac does, minus the
 * parts this server never exercises.
 */
import { createHash } from "node:crypto";
import { gunzipSync, inflateSync, deflateSync, gzipSync } from "node:zlib";

// ---- wire ----------------------------------------------------------------------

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
const key = (no: number, wire: number) => varint(no * 8 + wire);
const vint = (no: number, v: number) => Buffer.concat([key(no, 0), varint(v)]);
const blob = (no: number, b: Buffer) => Buffer.concat([key(no, 2), varint(b.length), b]);

interface F {
  no: number;
  v?: number;
  b?: Buffer;
}

function fields(buf: Buffer): F[] {
  const out: F[] = [];
  let i = 0;
  const rv = () => {
    let r = 0;
    let m = 1;
    for (;;) {
      const x = buf[i++]!;
      r += (x & 0x7f) * m;
      if (!(x & 0x80)) return r;
      m *= 128;
    }
  };
  while (i < buf.length) {
    const k = rv();
    const w = k % 8;
    const no = Math.floor(k / 8);
    if (w === 0) out.push({ no, v: rv() });
    else if (w === 2) {
      const len = rv();
      out.push({ no, b: buf.subarray(i, i + len) });
      i += len;
    } else if (w === 1) i += 8;
    else if (w === 5) i += 4;
    else throw new Error(`wire ${w}`);
  }
  return out;
}
const one = (fs: F[], no: number) => fs.find((f) => f.no === no);

// ---- reading -------------------------------------------------------------------

export interface TNode {
  replica: number;
  clock: number;
  length: number;
  tsReplica?: number;
  tsClock?: number;
  tombstone: boolean;
  children: number[];
}

export interface TDoc {
  text: string;
  nodes: TNode[];
  /** Slot n (1-based) is `clocks[n - 1]`. */
  clocks: Array<{ uuid: string; counters: number[] }>;
  runs: Array<{ length: number; kind?: number; indent?: number; done?: number; checkId?: string; weight?: number; link?: string }>;
  compression: "gzip" | "zlib";
  /** Fields of the String this reader does not model, by number. */
  otherFields: number[];
}

export function readDoc(base64: string): TDoc {
  const raw = Buffer.from(base64, "base64");
  const compression = raw[0] === 0x1f ? "gzip" : "zlib";
  const bytes = compression === "gzip" ? gunzipSync(raw) : inflateSync(raw);
  const version = fields(one(fields(bytes), 2)!.b!);
  const str = fields(one(version, 3)!.b!);
  const node = (b: Buffer): TNode => {
    const f = fields(b);
    const id = fields(one(f, 1)!.b!);
    const ts = one(f, 3) ? fields(one(f, 3)!.b!) : undefined;
    return {
      replica: one(id, 1)?.v ?? 0,
      clock: one(id, 2)?.v ?? 0,
      length: one(f, 2)?.v ?? 0,
      ...(ts ? { tsReplica: one(ts, 1)?.v ?? 0, tsClock: one(ts, 2)?.v ?? 0 } : {}),
      tombstone: (one(f, 4)?.v ?? 0) !== 0,
      children: f.filter((x) => x.no === 5).map((x) => x.v!),
    };
  };
  const vt = fields(one(str, 4)!.b!);
  return {
    text: one(str, 2)?.b?.toString("utf8") ?? "",
    nodes: str.filter((f) => f.no === 3).map((f) => node(f.b!)),
    clocks: vt
      .filter((f) => f.no === 1)
      .map((f) => {
        const c = fields(f.b!);
        return { uuid: one(c, 1)!.b!.toString("hex"), counters: c.filter((x) => x.no === 2).map((x) => one(fields(x.b!), 1)?.v ?? 0) };
      }),
    runs: str
      .filter((f) => f.no === 5)
      .map((f) => {
        const r = fields(f.b!);
        const p = one(r, 2) ? fields(one(r, 2)!.b!) : [];
        const cl = one(p, 5) ? fields(one(p, 5)!.b!) : undefined;
        return {
          length: one(r, 1)?.v ?? 0,
          ...(one(p, 1) ? { kind: one(p, 1)!.v! } : {}),
          ...(one(p, 4) ? { indent: one(p, 4)!.v! } : {}),
          ...(cl ? { done: one(cl, 2)?.v ?? 0, checkId: one(cl, 1)!.b!.toString("hex") } : {}),
          ...(one(r, 5) ? { weight: one(r, 5)!.v! } : {}),
          ...(one(r, 9) ? { link: one(r, 9)!.b!.toString("utf8") } : {}),
        };
      }),
    compression,
    otherFields: str.filter((f) => ![2, 3, 4, 5].includes(f.no)).map((f) => f.no),
  };
}

/**
 * Node indices in text order: each node once, after every node that links to
 * it, the branches of a fork in child order. A node in a loop is never emitted.
 */
export function walk(doc: TDoc): number[] {
  const out: number[] = [];
  const parentsOf = doc.nodes.map((_, i) => doc.nodes.flatMap((p, j) => (p.children.includes(i) ? [j] : [])));
  const visit = (i: number) => {
    if (out.includes(i) || !parentsOf[i]!.every((p) => out.includes(p))) return;
    out.push(i);
    for (const c of doc.nodes[i]!.children) visit(c);
  };
  visit(0);
  return out;
}

// ---- building a note another device wrote ---------------------------------------

export const uuidOf = (label: string) => {
  const b = createHash("md5").update(label).digest();
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  return b;
};

export interface Chunk {
  text: string;
  /** 1-based slot of the replica that wrote it. */
  slot: number;
  clock: number;
  tombstone?: boolean;
  tsClock?: number;
}

export interface Paragraph {
  /** Text including its trailing newline, if any. */
  text: string;
  kind?: number;
  done?: boolean;
  attachment?: string;
}

/**
 * A body as another device leaves one. `chunks` are in visible order; a
 * tombstoned chunk's text is what WAS there. Nodes are numbered 0 doc-start,
 * 1..n the chunks, n+1 the sentinel, and are a chain unless `links` gives some
 * of them other children: `{ 1: [2, 3], 2: [4] }` forks after the first chunk
 * and joins at node 4, the shape two devices typing at one place leave.
 */
export function macNote(options: {
  replicas: string[];
  chunks: Chunk[];
  paragraphs: Paragraph[];
  links?: Record<number, number[]>;
  compression?: "gzip" | "zlib";
  /** A String field this server does not model (Apple's attachment table, 6), to check it survives. */
  extraField?: boolean;
  /** Write this as the visible text instead: a body whose nodes do not add up. */
  textOverride?: string;
}): { body: string; text: string; known: Map<string, string> } {
  const text = options.textOverride ?? options.chunks.filter((c) => !c.tombstone).map((c) => c.text).join("");
  const paraText = options.paragraphs.map((p) => p.text).join("");
  if (paraText !== text && options.textOverride === undefined) throw new Error(`paragraphs "${paraText}" != chunks "${text}"`);
  const n = options.chunks.length;
  const node = (replica: number, clock: number, length: number, tsR: number, tsC: number, tomb: boolean, children: number[]) =>
    blob(
      3,
      Buffer.concat([
        blob(1, Buffer.concat([vint(1, replica), vint(2, clock)])),
        vint(2, length),
        blob(3, Buffer.concat([vint(1, tsR), vint(2, tsC)])),
        ...(tomb ? [vint(4, 1)] : []),
        ...children.map((c) => vint(5, c)),
      ]),
    );
  const nodes: Buffer[] = [];
  const childrenOf = (i: number) => options.links?.[i] ?? (i <= n ? [i + 1] : []);
  nodes.push(node(0, 0, 0, 0, 0, false, childrenOf(0)));
  options.chunks.forEach((c, i) => nodes.push(node(c.slot, c.clock, c.text.length, c.slot, c.tsClock ?? c.clock, !!c.tombstone, childrenOf(i + 1))));
  nodes.push(node(0, 0xffffffff, 0, 0, 0xffffffff, false, childrenOf(n + 1)));
  const maxClock = Math.max(...options.chunks.map((c) => c.clock + c.text.length));
  const maxTs = Math.max(...options.chunks.map((c) => c.tsClock ?? c.clock));
  const vt = blob(
    4,
    Buffer.concat(
      options.replicas.map((r) => blob(1, Buffer.concat([blob(1, uuidOf(r)), blob(2, vint(1, maxClock)), blob(2, vint(1, maxTs + 1))]))),
    ),
  );
  const runs = options.paragraphs.map((p) => {
    const style: Buffer[] = [];
    if (p.kind !== undefined) style.push(vint(1, p.kind));
    if (p.done !== undefined) style.push(blob(5, Buffer.concat([blob(1, uuidOf(`check:${p.text}`)), vint(2, p.done ? 1 : 0)])));
    return blob(
      5,
      Buffer.concat([
        vint(1, p.text.length),
        ...(style.length ? [blob(2, Buffer.concat(style))] : []),
        ...(p.attachment ? [blob(12, Buffer.concat([blob(1, Buffer.from(p.attachment)), blob(2, Buffer.from("public.jpeg"))]))] : []),
      ]),
    );
  });
  const extra = options.extraField ? [blob(6, Buffer.from([0x0a, 0x02, 0x41, 0x42]))] : [];
  const str = Buffer.concat([blob(2, Buffer.from(text, "utf8")), ...nodes, vt, ...runs, ...extra]);
  const doc = Buffer.concat([vint(1, 0), blob(2, Buffer.concat([vint(1, 1), vint(2, 0), blob(3, str)]))]);
  const packed = options.compression === "zlib" ? deflateSync(doc) : gzipSync(doc);
  const known = new Map<string, string>();
  for (const c of options.chunks) {
    for (let k = 0; k < c.text.length; k++) known.set(`${options.replicas[c.slot - 1]}:${c.clock + k}`, c.text[k]!);
  }
  return { body: packed.toString("base64"), text, known };
}

/**
 * A list rewritten by one device while another, not yet synced, typed more
 * lines at the same place. The merge keeps both: the old text (1, tombstoned by
 * the rewrite) has two successors, the rewrite (2) and the typed lines (3), and
 * both lead to the sentinel (4), which is therefore linked to twice.
 */
export function mergedNote(links: Record<number, number[]> = { 1: [2, 3], 2: [4], 3: [4] }) {
  return macNote({
    replicas: ["web", "phone"],
    chunks: [
      { text: "List\nold line", slot: 2, clock: 0, tombstone: true, tsClock: 30 },
      { text: "List\nkept", slot: 1, clock: 13 },
      { text: "\ntyped", slot: 2, clock: 13 },
    ],
    paragraphs: [{ text: "List\n", kind: 0 }, { text: "kept\n" }, { text: "typed" }],
    links,
  });
}

/**
 * The other device, receiving a body this server wrote. `check` returns the
 * problems an RGA merge would hit; empty means it merges cleanly.
 */
export class MacReplica {
  constructor(
    private readonly replicas: string[],
    private readonly known: Map<string, string>,
  ) {}

  check(written: TDoc): string[] {
    const problems: string[] = [];
    const uuidName = new Map(this.replicas.map((r) => [uuidOf(r).toString("hex"), r]));
    const slotName = (slot: number) => (slot === 0 ? "" : (uuidName.get(written.clocks[slot - 1]?.uuid ?? "") ?? `new:${written.clocks[slot - 1]?.uuid}`));
    const order = walk(written);
    if (order.length !== written.nodes.length) problems.push("the walk misses nodes");
    // Every node leads on, once to each successor, until the sentinel.
    written.nodes.forEach((nd, i) => {
      if (new Set(nd.children).size !== nd.children.length) problems.push(`node ${i} links twice to one node`);
      if (nd.children.length === 0 && nd.clock !== 0xffffffff) problems.push(`node ${i} leads nowhere`);
    });
    const last = written.nodes[order[order.length - 1]!]!;
    if (last.clock !== 0xffffffff) problems.push("the walk does not end at the sentinel");
    if (written.nodes[written.nodes.length - 1]!.clock !== 0xffffffff) problems.push("the sentinel is not the last node");
    // Every character this replica knew is still a node under the same id.
    const present = new Set<string>();
    for (const nd of written.nodes) {
      for (let k = 0; k < nd.length; k++) present.add(`${slotName(nd.replica)}:${nd.clock + k}`);
    }
    for (const id of this.known.keys()) if (!present.has(id)) problems.push(`character ${id} vanished`);
    // Live nodes it knows show the characters it holds, at their place in the text.
    let pos = 0;
    for (const i of order) {
      const nd = written.nodes[i]!;
      if (nd.tombstone || nd.length === 0) continue;
      for (let k = 0; k < nd.length; k++) {
        const want = this.known.get(`${slotName(nd.replica)}:${nd.clock + k}`);
        if (want !== undefined && written.text[pos + k] !== want) problems.push(`character ${slotName(nd.replica)}:${nd.clock + k} moved`);
      }
      pos += nd.length;
    }
    if (pos !== written.text.length) problems.push(`live nodes cover ${pos} of ${written.text.length} characters`);
    const covered = written.runs.reduce((n, r) => n + r.length, 0);
    if (covered !== written.text.length) problems.push(`runs cover ${covered} of ${written.text.length} characters`);
    // New characters never reuse an id.
    const ids = new Set<string>();
    for (const nd of written.nodes) {
      for (let k = 0; k < nd.length; k++) {
        const id = `${slotName(nd.replica)}:${nd.clock + k}`;
        if (ids.has(id)) problems.push(`id ${id} used twice`);
        ids.add(id);
      }
    }
    return problems;
  }
}
