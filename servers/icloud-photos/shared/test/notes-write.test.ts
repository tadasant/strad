/**
 * The Notes WRITE tools, through a REAL MCP client, against the fake Apple's
 * `records/modify` (change tags, optimistic-lock conflicts, deletes). Bodies
 * another device wrote are built by the independent codec in `topotext.ts`,
 * and every body this server stores is checked by its model of the Mac's
 * replica — the merge the real Mac does.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createMCPServer, MemoryBlobStore, type ICloudPhotosConfig, type ToolGroup } from "../src/index.js";
import { replicaUuid } from "../src/note-crdt.js";
import { ENDPOINTS, FakeApple, photo } from "./fake-apple.js";
import { plainBody } from "./note-proto.js";
import { MacReplica, macNote, mergedNote, readDoc, uuidOf } from "./topotext.js";

const NOW0 = Date.parse("2026-12-07T09:00:00Z");
const H = 3_600_000;
const DEFAULT = "DefaultFolder-CloudKit";
const TRASH = "TrashFolder-CloudKit";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

interface Call {
  isError: boolean;
  text: string;
  json: any;
}

interface World {
  apple: FakeApple;
  clock: { now: number };
  call: (name: string, args?: Record<string, unknown>) => Promise<Call>;
  list: () => Promise<string[]>;
  /** The grocery list's characters, as the Mac knows them. */
  mac: MacReplica;
}

function groceryBody() {
  return macNote({
    replicas: ["mac"],
    chunks: [
      { text: "Groceries\n", slot: 1, clock: 0 },
      { text: "milk\n", slot: 1, clock: 10, tombstone: true, tsClock: 20 },
      { text: "eggs\nbread", slot: 1, clock: 15 },
    ],
    paragraphs: [
      { text: "Groceries\n", kind: 0 },
      { text: "eggs\n", kind: 103, done: false },
      { text: "bread", kind: 103, done: true },
    ],
  });
}

async function world(groups?: ToolGroup[]): Promise<World> {
  const apple = new FakeApple();
  apple.photos.push(photo(1, NOW0 - H));
  const cfg: ICloudPhotosConfig = {
    appleId: apple.appleId,
    password: apple.password,
    encryptionKey: randomBytes(32),
    bucket: "test-bucket",
    clientEmail: "state@example.iam.gserviceaccount.com",
    privateKey: "unused",
    prefix: "icloud-photos/test",
  };
  apple.addFolder({ id: DEFAULT });
  apple.addFolder({ id: TRASH });
  apple.addFolder({ id: "F-RECIPES", name: "Recipes" });
  const grocery = groceryBody();
  apple.addNote({
    id: "N-GROCERIES",
    title: "Groceries",
    snippet: "eggs bread",
    folder: DEFAULT,
    createdAt: NOW0 - 48 * H,
    modifiedAt: NOW0 - H,
    body: grocery.body,
    extraFields: { ReplicaIDToNotesVersionDataEncrypted: { value: "cmVwbGljYXM=", type: "ENCRYPTED_BYTES" } },
  });
  apple.addNote({
    id: "N-PHOTO",
    title: "Receipt",
    folder: DEFAULT,
    createdAt: NOW0 - 50 * H,
    modifiedAt: NOW0 - 3 * H,
    body: macNote({
      replicas: ["mac"],
      chunks: [{ text: "Receipt\n￼", slot: 1, clock: 0 }],
      paragraphs: [{ text: "Receipt\n", kind: 0 }, { text: "￼", attachment: "IMG-1" }],
    }).body,
  });
  apple.addNote({ id: "N-SIMPLE", title: "Simple", folder: DEFAULT, createdAt: NOW0 - 60 * H, modifiedAt: NOW0 - 4 * H, body: plainBody("Simple\nno CRDT") });
  apple.addNote({ id: "N-LOCKED", title: "Passports", folder: DEFAULT, createdAt: NOW0 - 9 * H, modifiedAt: NOW0 - 2 * H, locked: true });
  apple.addNote({ id: "N-SHARED", title: "Trip", folder: DEFAULT, createdAt: NOW0 - 9 * H, modifiedAt: NOW0 - 5 * H, body: grocery.body, shared: true });

  const clock = { now: NOW0 };
  const created = createMCPServer({
    version: "test",
    app: "notes",
    config: cfg,
    blobs: new MemoryBlobStore(),
    endpoints: ENDPOINTS,
    fetch: apple.fetch,
    now: () => clock.now,
    ...(groups ? { toolGroups: groups } : {}),
  });
  await created.registerHandlers(created.server);
  const mcp = new Client({ name: "test", version: "1" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(a), created.server.connect(b)]);
  cleanups.push(() => mcp.close());
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Call> => {
    const res = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    const text = res.content.find((c) => c.type === "text")?.text ?? "";
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { isError: res.isError === true, text, json };
  };
  if (!groups || groups.includes("admin")) {
    const started = await call("start_login");
    expect(started.isError, started.text).toBe(false);
    expect((await call("submit_login_code", { code: apple.texts.at(-1)! })).isError).toBe(false);
  }
  return { apple, clock, call, list: async () => (await mcp.listTools()).tools.map((t) => t.name), mac: new MacReplica(["mac"], grocery.known) };
}

const ok = (r: Call) => {
  expect(r.isError, r.text).toBe(false);
  return r.json;
};
const stored = (w: World, id: string) => w.apple.noteRecord(id)!;
const storedBody = (w: World, id: string) => readDoc(stored(w, id).fields.TextDataEncrypted.value);
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

describe("create_note", () => {
  it("creates a note that reads back, lists first, and carries Apple's fields", async () => {
    const w = await world();
    const res = ok(await w.call("create_note", { title: "Packing", body: "## Clothes\n- [ ] socks\n- [x] **coat**\n\nsee [list](https://example.com)" }));
    expect(res).toMatchObject({ title: "Packing", folder_id: DEFAULT, text_chars: 36 });
    const id = res.note_id as string;
    expect(id).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-/);

    const read = ok(await w.call("get_note", { note_id: id }));
    expect(read.text).toBe("# Packing\n## Clothes\n- [ ] socks\n- [x] **coat**\n\nsee [list](https://example.com)");
    expect(ok(await w.call("list_notes", { limit: 1 })).notes[0]).toMatchObject({ note_id: id, title: "Packing" });

    const op = w.apple.noteWrites.at(-1)!;
    expect(op.operationType).toBe("create");
    const f = op.record.fields;
    expect(f.TitleEncrypted).toEqual({ type: "ENCRYPTED_BYTES", value: b64("Packing") });
    expect(Buffer.from(f.SnippetEncrypted.value, "base64").toString()).toBe("Clothes socks coat see list");
    // The folder reference copies an existing note's shape.
    expect(f.Folder).toEqual({ type: "REFERENCE", value: { recordName: DEFAULT, action: "NONE" } });
    expect(f.CreationDate).toEqual({ type: "TIMESTAMP", value: NOW0 });
    expect(f.ModificationDate).toEqual({ type: "TIMESTAMP", value: NOW0 });
    const doc = storedBody(w, id);
    expect(doc.clocks.map((c) => c.uuid)).toEqual([replicaUuid(w.apple.appleId).toString("hex")]);
  });

  it("files it in a named folder, and refuses an unknown folder, Recently Deleted, and a two-line title", async () => {
    const w = await world();
    expect(ok(await w.call("create_note", { title: "Dal", folder_id: "F-RECIPES" }))).toMatchObject({ folder: "Recipes", folder_id: "F-RECIPES" });
    expect((await w.call("create_note", { title: "x", folder_id: "F-NOPE" })).text).toMatch(/No folder with id "F-NOPE"/);
    expect((await w.call("create_note", { title: "x", folder_id: TRASH })).text).toMatch(/use delete_note/);
    expect((await w.call("create_note", { title: "a\nb" })).text).toMatch(/one line/);
    expect(w.apple.noteWrites).toHaveLength(1);
  });
});

describe("append_to_note", () => {
  it("adds checklist items to a checklist, keeps every character the Mac knows, and passes the replica map back", async () => {
    const w = await world();
    const res = ok(await w.call("append_to_note", { note_id: "N-GROCERIES", text: "butter\njam" }));
    expect(res.detail).toMatch(/checklist/);
    expect(ok(await w.call("get_note", { note_id: "N-GROCERIES" })).text).toBe("# Groceries\n- [ ] eggs\n- [x] bread\n- [ ] butter\n- [ ] jam");

    const op = w.apple.noteWrites.at(-1)!;
    expect(op.operationType).toBe("update");
    expect(op.record.recordChangeTag).toMatch(/^t\d+$/);
    expect(op.record.fields.ReplicaIDToNotesVersionDataEncrypted).toEqual({ type: "ENCRYPTED_BYTES", value: "cmVwbGljYXM=" });
    expect(op.record.fields.ModificationDate).toEqual({ type: "TIMESTAMP", value: NOW0 });
    expect(op.record.fields.Folder).toBeUndefined();
    const doc = storedBody(w, "N-GROCERIES");
    expect(w.mac.check(doc)).toEqual([]);
    expect(doc.clocks.map((c) => c.uuid)).toEqual([replicaUuid(w.apple.appleId), uuidOf("mac")].map((u) => u.toString("hex")));
  });

  it("as text: plain lines stay plain; on a note that ends in text, auto does the same", async () => {
    const w = await world();
    ok(await w.call("append_to_note", { note_id: "N-GROCERIES", text: "from the market", as: "text" }));
    ok(await w.call("append_to_note", { note_id: "N-GROCERIES", text: "and more" }));
    expect(ok(await w.call("get_note", { note_id: "N-GROCERIES" })).text).toBe("# Groceries\n- [ ] eggs\n- [x] bread\nfrom the market\nand more");
    expect(w.mac.check(storedBody(w, "N-GROCERIES"))).toEqual([]);
  });

  it("appends after an attachment without touching it", async () => {
    const w = await world();
    ok(await w.call("append_to_note", { note_id: "N-PHOTO", text: "from the hardware store" }));
    const read = ok(await w.call("get_note", { note_id: "N-PHOTO" }));
    expect(read.text).toBe("# Receipt\n[attachment 1: image]\nfrom the hardware store");
    expect(read.attachments).toEqual([{ attachment_id: "IMG-1", kind: "image", type: "public.jpeg" }]);
  });

  it("re-reads and appends again when the note changed in between (CONFLICT), losing neither edit", async () => {
    const w = await world();
    let once = true;
    w.apple.beforeNoteWrite = (name) => {
      if (!once || name !== "N-GROCERIES") return;
      once = false;
      // The Mac adds "rice" first: same nodes, one more from the Mac's replica.
      const newer = macNote({
        replicas: ["mac"],
        chunks: [
          { text: "Groceries\n", slot: 1, clock: 0 },
          { text: "milk\n", slot: 1, clock: 10, tombstone: true, tsClock: 20 },
          { text: "eggs\nbread", slot: 1, clock: 15 },
          { text: "\nrice", slot: 1, clock: 25 },
        ],
        paragraphs: [
          { text: "Groceries\n", kind: 0 },
          { text: "eggs\n", kind: 103, done: false },
          { text: "bread\n", kind: 103, done: true },
          { text: "rice", kind: 103, done: false },
        ],
      });
      w.apple.editNoteRecord(name, { TextDataEncrypted: { value: newer.body, type: "ENCRYPTED_BYTES" } });
    };
    ok(await w.call("append_to_note", { note_id: "N-GROCERIES", text: "butter" }));
    expect(w.apple.noteWrites.filter((o) => o.operationType === "update")).toHaveLength(2);
    expect(ok(await w.call("get_note", { note_id: "N-GROCERIES" })).text).toBe("# Groceries\n- [ ] eggs\n- [x] bread\n- [ ] rice\n- [ ] butter");
  });

  it("refuses a body it cannot account for, sending nothing", async () => {
    const w = await world();
    expect((await w.call("append_to_note", { note_id: "N-SIMPLE", text: "x" })).text).toMatch(/shape|vector timestamp/i);
    expect(w.apple.noteWrites).toHaveLength(0);
  });

  it("says so when the write does not read back as written", async () => {
    const w = await world();
    w.apple.mangleNoteWrite = (r) => ({ ...r, fields: { ...r.fields, TextDataEncrypted: { value: plainBody("Groceries\nsomething else"), type: "ENCRYPTED_BYTES" } } });
    expect((await w.call("append_to_note", { note_id: "N-GROCERIES", text: "x" })).text).toMatch(/reads back different/);
  });
});

describe("a write is sent once", () => {
  it("a session that lapses right after the write is revived for the read-back, and the append is not sent again", async () => {
    const w = await world();
    let once = true;
    w.apple.afterNoteWrite = () => {
      if (once) w.apple.expireCookies();
      once = false;
    };
    ok(await w.call("append_to_note", { note_id: "N-GROCERIES", text: "butter" }));
    expect(w.apple.noteWrites).toHaveLength(1);
    expect(ok(await w.call("get_note", { note_id: "N-GROCERIES" })).text).toBe("# Groceries\n- [ ] eggs\n- [x] bread\n- [ ] butter");
  });

  it("strips a lone surrogate rather than writing text that cannot read back", async () => {
    const w = await world();
    ok(await w.call("append_to_note", { note_id: "N-GROCERIES", text: "pears \ud800🍐", as: "text" }));
    expect(ok(await w.call("get_note", { note_id: "N-GROCERIES" })).text).toMatch(/\npears 🍐$/);
  });
});

describe("shared folders", () => {
  it("refuses a note in a shared folder, and a create or move into one", async () => {
    const w = await world();
    w.apple.addFolder({ id: "F-FAMILY", name: "Family", shared: true });
    w.apple.addFolder({ id: "F-TRIPS", name: "Trips", parentId: "F-FAMILY" });
    w.apple.addNote({ id: "N-IN-SHARED", title: "Beach", folder: "F-TRIPS", createdAt: NOW0 - H, modifiedAt: NOW0 - H, body: groceryBody().body });
    expect((await w.call("append_to_note", { note_id: "N-IN-SHARED", text: "x" })).text).toMatch(/shared folder/);
    expect((await w.call("delete_note", { note_id: "N-IN-SHARED" })).text).toMatch(/shared folder/);
    expect((await w.call("create_note", { title: "x", folder_id: "F-TRIPS" })).text).toMatch(/shared with other people/);
    expect((await w.call("move_note", { note_id: "N-GROCERIES", folder_id: "F-FAMILY" })).text).toMatch(/shared with other people/);
    expect(w.apple.noteWrites).toHaveLength(0);
  });

  it("refuses a folder that is itself in Recently Deleted", async () => {
    const w = await world();
    w.apple.addFolder({ id: "F-OLD", name: "Old", parentId: TRASH });
    expect((await w.call("move_note", { note_id: "N-GROCERIES", folder_id: "F-OLD" })).text).toMatch(/Recently Deleted/);
    expect(w.apple.noteWrites).toHaveLength(0);
  });
});

describe("replace_note_body", () => {
  it("replaces the whole text, title first, tombstoning the old with fresh stamps", async () => {
    const w = await world();
    ok(await w.call("replace_note_body", { note_id: "N-GROCERIES", text: "# Shopping\n- [ ] flour\n- [ ] sugar" }));
    expect(ok(await w.call("get_note", { note_id: "N-GROCERIES" })).text).toBe("# Shopping\n- [ ] flour\n- [ ] sugar");
    const doc = storedBody(w, "N-GROCERIES");
    expect(w.mac.check(doc)).toEqual([]);
    expect(Buffer.from(stored(w, "N-GROCERIES").fields.TitleEncrypted.value, "base64").toString()).toBe("Shopping");
    expect(ok(await w.call("list_notes", { limit: 1 })).notes[0].title).toBe("Shopping");
  });

  it("clears a note two devices edited at once, whose branches join again", async () => {
    const w = await world();
    const merged = mergedNote();
    w.apple.addNote({ id: "N-MERGED", title: "List", folder: DEFAULT, createdAt: NOW0 - 9 * H, modifiedAt: NOW0 - H, body: merged.body });
    expect(ok(await w.call("get_note", { note_id: "N-MERGED" })).text).toBe("# List\nkept\ntyped");
    ok(await w.call("replace_note_body", { note_id: "N-MERGED", text: "List\nkept" }));
    expect(ok(await w.call("get_note", { note_id: "N-MERGED" })).text).toBe("# List\nkept");
    expect(new MacReplica(["web", "phone"], merged.known).check(storedBody(w, "N-MERGED"))).toEqual([]);
    ok(await w.call("append_to_note", { note_id: "N-MERGED", text: "next" }));
    expect(ok(await w.call("get_note", { note_id: "N-MERGED" })).text).toBe("# List\nkept\nnext");
  });

  it("refuses a note with attachments, which a replace would orphan", async () => {
    const w = await world();
    expect((await w.call("replace_note_body", { note_id: "N-PHOTO", text: "Receipt" })).text).toMatch(/attachments/);
    expect(w.apple.noteWrites).toHaveLength(0);
  });
});

describe("locked and shared notes are never written", () => {
  it("refuses every write on a locked note and on a shared one", async () => {
    const w = await world();
    for (const id of ["N-LOCKED", "N-SHARED"]) {
      for (const [tool, args] of [
        ["append_to_note", { text: "x" }],
        ["replace_note_body", { text: "x" }],
        ["move_note", { folder_id: "F-RECIPES" }],
        ["delete_note", {}],
        ["delete_note_permanently", {}],
      ] as const) {
        const r = await w.call(tool, { note_id: id, ...args });
        expect(r.isError, `${tool} ${id}`).toBe(true);
        expect(r.text).toMatch(id === "N-LOCKED" ? /locked/ : /shared/);
      }
    }
    expect(w.apple.noteWrites).toHaveLength(0);
  });
});

describe("move, delete, recover, purge", () => {
  it("moves between folders, deletes to Recently Deleted, recovers, and purges only from Recently Deleted", async () => {
    const w = await world();
    expect(ok(await w.call("move_note", { note_id: "N-GROCERIES", folder_id: "F-RECIPES" }))).toMatchObject({ folder: "Recipes" });
    expect(w.apple.noteWrites.at(-1)!.record.fields).toEqual({ Folder: { type: "REFERENCE", value: { recordName: "F-RECIPES", action: "NONE" } } });

    expect((await w.call("delete_note_permanently", { note_id: "N-GROCERIES" })).text).toMatch(/Use delete_note first/);

    const del = ok(await w.call("delete_note", { note_id: "N-GROCERIES" }));
    expect(del).toMatchObject({ folder_id: TRASH, folder: "Recently Deleted" });
    expect(ok(await w.call("list_notes")).notes.map((n: any) => n.note_id)).not.toContain("N-GROCERIES");
    expect((await w.call("get_note", { note_id: "N-GROCERIES" })).text).toMatch(/Recently Deleted/);
    expect((await w.call("append_to_note", { note_id: "N-GROCERIES", text: "x" })).text).toMatch(/Move it out with move_note/);
    expect(ok(await w.call("delete_note", { note_id: "N-GROCERIES" })).detail).toMatch(/already/);

    expect(ok(await w.call("move_note", { note_id: "N-GROCERIES", folder_id: DEFAULT })).detail).toMatch(/Recovered/);
    expect(ok(await w.call("list_notes")).notes.map((n: any) => n.note_id)).toContain("N-GROCERIES");

    ok(await w.call("delete_note", { note_id: "N-GROCERIES" }));
    expect(ok(await w.call("delete_note_permanently", { note_id: "N-GROCERIES" }))).toEqual({ deleted: true, note_id: "N-GROCERIES", title: "Groceries" });
    expect(w.apple.noteWrites.at(-1)).toMatchObject({ operationType: "delete", record: { recordName: "N-GROCERIES", recordChangeTag: expect.stringMatching(/^t/) } });
    expect(w.apple.noteRecord("N-GROCERIES")).toBeUndefined();
    expect((await w.call("get_note", { note_id: "N-GROCERIES" })).text).toMatch(/No note with id/);
  });

  it("updates Folders and FoldersModificationDate too, when the note carries them", async () => {
    const w = await world();
    w.apple.editNoteRecord("N-GROCERIES", {
      Folders: { type: "REFERENCE_LIST", value: [{ recordName: DEFAULT, action: "NONE" }] },
      FoldersModificationDate: { type: "TIMESTAMP", value: NOW0 - H },
    });
    w.clock.now = NOW0 + 60_000;
    ok(await w.call("delete_note", { note_id: "N-GROCERIES" }));
    expect(w.apple.noteWrites.at(-1)!.record.fields).toEqual({
      Folder: { type: "REFERENCE", value: { recordName: TRASH, action: "NONE" } },
      Folders: { type: "REFERENCE_LIST", value: [{ recordName: TRASH, action: "NONE" }] },
      FoldersModificationDate: { type: "TIMESTAMP", value: NOW0 + 60_000 },
    });
  });

  it("refuses to move to Recently Deleted or an unknown folder", async () => {
    const w = await world();
    expect((await w.call("move_note", { note_id: "N-GROCERIES", folder_id: TRASH })).text).toMatch(/use delete_note/);
    expect((await w.call("move_note", { note_id: "N-GROCERIES", folder_id: "F-NOPE" })).text).toMatch(/No folder/);
    expect((await w.call("delete_note", { note_id: "N-NOPE" })).text).toMatch(/No note with id/);
    expect(w.apple.noteWrites).toHaveLength(0);
  });
});

describe("tiers", () => {
  it("a readonly instance lists no write tool; write without destructive leaves out the permanent delete", async () => {
    expect(await (await world(["readonly"])).list()).toEqual(["get_status", "list_folders", "list_notes", "search_notes", "get_note"]);
    const w = await world(["readonly", "write", "admin"]);
    expect(await w.list()).not.toContain("delete_note_permanently");
    expect(await w.list()).toContain("delete_note");
  });
});
