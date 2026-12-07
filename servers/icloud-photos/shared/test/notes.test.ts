/**
 * The Notes mount, through a REAL MCP client, against the fake Apple's
 * `com.apple.notes` database (`changes/zone` with paging and sync tokens,
 * `records/lookup`) and the same in-memory GCS the Photos tests use. Note
 * bodies are built by an independent protobuf ENCODER (note-proto.ts).
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  createMCPServer,
  MemoryBlobStore,
  newSessionGroup,
  notesToolNames,
  type ICloudApp,
  type ICloudPhotosConfig,
  type SessionGroup,
  type ToolGroup,
} from "../src/index.js";
import { decodeNoteBody, MAX_BODY_BYTES, renderNote } from "../src/note-body.js";
import { CHANGES_PAGE } from "../src/notes.js";
import { ENDPOINTS, FakeApple, photo } from "./fake-apple.js";
import { encodeRuns, plainBody } from "./note-proto.js";

const NOW0 = Date.parse("2026-12-06T12:00:00Z");
const H = 3_600_000;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

interface Harness {
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string; json: any }>;
  list: () => Promise<string[]>;
}

interface Setup {
  apple: FakeApple;
  blobs: MemoryBlobStore;
  cfg: ICloudPhotosConfig;
  clock: { now: number };
}

function setup(): Setup {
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
  return { apple, blobs: new MemoryBlobStore(), cfg, clock: { now: NOW0 } };
}

async function connect(s: Setup, app: ICloudApp = "notes", groups?: ToolGroup[], group?: SessionGroup): Promise<Harness> {
  const created = createMCPServer({
    ...(group ? { group } : {}),
    version: "test",
    app,
    config: s.cfg,
    blobs: s.blobs,
    endpoints: ENDPOINTS,
    fetch: s.apple.fetch,
    now: () => s.clock.now,
    ...(groups ? { toolGroups: groups } : {}),
  });
  await created.registerHandlers(created.server);
  const mcp = new Client({ name: "test", version: "1" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(a), created.server.connect(b)]);
  cleanups.push(() => mcp.close());
  return {
    call: async (name, args = {}) => {
      const res = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      const text = res.content.find((c) => c.type === "text")?.text ?? "";
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { isError: res.isError === true, text, json };
    },
    list: async () => (await mcp.listTools()).tools.map((t) => t.name),
  };
}

async function signIn(h: Harness, apple: FakeApple) {
  const started = await h.call("start_login");
  expect(started.isError, started.text).toBe(false);
  const done = await h.call("submit_login_code", { code: apple.texts.at(-1)! });
  expect(done.isError, done.text).toBe(false);
}

/** Three folders, five notes — one locked, one in Recently Deleted. */
function seed(apple: FakeApple) {
  apple.addFolder({ id: "DefaultFolder-CloudKit" });
  apple.addFolder({ id: "TrashFolder-CloudKit" });
  apple.addFolder({ id: "F-RECIPES", name: "Recipes" });
  apple.addFolder({ id: "F-SOUPS", name: "Soups", parentId: "F-RECIPES" });
  apple.addNote({
    id: "N-GROCERIES",
    title: "Groceries",
    snippet: "eggs, oat milk",
    folder: "DefaultFolder-CloudKit",
    createdAt: NOW0 - 48 * H,
    modifiedAt: NOW0 - 1 * H,
    body: encodeRuns([
      { text: "Groceries\n", kind: 0 },
      { text: "eggs\n", kind: 103, checked: false },
      { text: "oat milk\n", kind: 103, checked: true },
      { text: "￼", attachment: { id: "ATT-IMG", uti: "public.jpeg" } },
      { text: "\nask about " },
      { text: "￼", attachment: { id: "ATT-TAG", uti: "com.apple.notes.inlinetextattachment.hashtag" } },
    ]),
    attachments: ["ATT-IMG", "ATT-TAG"],
  });
  apple.addAttachment({ id: "ATT-IMG", uti: "public.jpeg", title: "Receipt" });
  apple.addAttachment({ id: "ATT-TAG", uti: "com.apple.notes.inlinetextattachment.hashtag", altText: "#weekend" });
  apple.addNote({
    id: "N-SOUP",
    title: "Lentil soup",
    snippet: "Serves four",
    folder: "F-SOUPS",
    createdAt: NOW0 - 200 * H,
    modifiedAt: NOW0 - 30 * H,
    body: plainBody("Lentil soup\nServes four\nAdd cumin at the end, not the start."),
  });
  apple.addNote({
    id: "N-WIFI",
    title: "House",
    snippet: "Alarm code is with the neighbour",
    folder: "DefaultFolder-CloudKit",
    createdAt: NOW0 - 400 * H,
    modifiedAt: NOW0 - 100 * H,
    pinned: true,
    body: plainBody("House\nAlarm code is with the neighbour\nThe guest network password is on the fridge."),
  });
  apple.addNote({
    id: "N-LOCKED",
    title: "Passport numbers",
    snippet: "secret snippet",
    folder: "DefaultFolder-CloudKit",
    createdAt: NOW0 - 10 * H,
    modifiedAt: NOW0 - 2 * H,
    locked: true,
  });
  apple.addNote({
    id: "N-TRASH",
    title: "Old list",
    folder: "TrashFolder-CloudKit",
    createdAt: NOW0 - 10 * H,
    modifiedAt: NOW0 - 0.5 * H,
    body: plainBody("Old list\ncumin"),
  });
}

describe("tool surface", () => {
  it("lists fourteen tools: five readonly, five write, one destructive, three admin", async () => {
    const h = await connect(setup());
    expect((await h.list()).sort()).toEqual(
      [
        "get_note",
        "get_status",
        "list_folders",
        "list_notes",
        "logout",
        "search_notes",
        "start_login",
        "submit_login_code",
        "create_note",
        "append_to_note",
        "replace_note_body",
        "move_note",
        "delete_note",
        "delete_note_permanently",
      ].sort(),
    );
    expect(notesToolNames(["readonly"])).toEqual(["get_status", "list_folders", "list_notes", "search_notes", "get_note"]);
    expect(notesToolNames(["write"])).toEqual(["create_note", "append_to_note", "replace_note_body", "move_note", "delete_note"]);
    expect(notesToolNames(["destructive"])).toEqual(["delete_note_permanently"]);
    const ro = await connect(setup(), "notes", ["readonly"]);
    expect(await ro.list()).toEqual(["get_status", "list_folders", "list_notes", "search_notes", "get_note"]);
  });
});

describe("one sign-in for Photos and Notes", () => {
  it("reads notes on a session the Photos mount signed in, and photos on one the Notes mount signed in", async () => {
    const s = setup();
    seed(s.apple);
    const notes = await connect(s, "notes");
    expect((await notes.call("list_notes")).text).toMatch(/not signed in.*start_login/i);

    const photos = await connect(s, "photos");
    await signIn(photos, s.apple);
    const listed = await notes.call("list_notes");
    expect(listed.isError, listed.text).toBe(false);
    expect(s.apple.texts).toHaveLength(1);

    // Sign out from the Notes mount: Photos stops too (one session object).
    await notes.call("logout");
    expect((await photos.call("list_photos")).text).toMatch(/not signed in/);
    await signIn(notes, s.apple);
    expect((await photos.call("list_photos", { limit: 1 })).isError).toBe(false);
    expect(s.apple.texts).toHaveLength(2);
  });

  it("is one session in memory for the two mounts of one process: a logout stops the other at once", async () => {
    const s = setup();
    seed(s.apple);
    const group = newSessionGroup();
    const photos = await connect(s, "photos", undefined, group);
    const notes = await connect(s, "notes", undefined, group);
    await signIn(photos, s.apple);
    // Both mounts have read, so both would hold a warm session if they had their own.
    expect((await photos.call("list_photos", { limit: 1 })).isError).toBe(false);
    expect((await notes.call("list_notes")).isError).toBe(false);
    await notes.call("logout");
    expect((await photos.call("list_photos", { limit: 1 })).text).toMatch(/not signed in/);
    expect((await notes.call("get_note", { note_id: "N-SOUP" })).text).toMatch(/not signed in/);
  });
});

describe("reads", () => {
  it("lists notes newest-modified first, with timestamps, skipping Recently Deleted and labelling locked notes", async () => {
    const s = setup();
    seed(s.apple);
    const h = await connect(s);
    await signIn(h, s.apple);
    const res = await h.call("list_notes");
    expect(res.isError, res.text).toBe(false);
    expect(res.json.total).toBe(4);
    expect(res.json.notes.map((n: any) => n.note_id)).toEqual(["N-GROCERIES", "N-LOCKED", "N-SOUP", "N-WIFI"]);
    expect(res.json.notes[0]).toEqual({
      note_id: "N-GROCERIES",
      title: "Groceries",
      folder: "Notes",
      folder_id: "DefaultFolder-CloudKit",
      modified_at: "2026-12-06T11:00:00.000Z",
      created_at: "2026-12-04T12:00:00.000Z",
      snippet: "eggs, oat milk",
    });
    expect(res.json.notes[1]).toMatchObject({ title: "Passport numbers", locked: true });
    expect(res.json.notes[1].snippet).toBeUndefined();
    expect(res.json.notes[3]).toMatchObject({ pinned: true });

    const page = await h.call("list_notes", { limit: 2 });
    expect(page.json.next_cursor).toBe(`${NOW0 - 2 * H}~N-LOCKED`);
    const rest = await h.call("list_notes", { limit: 2, cursor: page.json.next_cursor });
    expect(rest.json.notes.map((n: any) => n.note_id)).toEqual(["N-SOUP", "N-WIFI"]);
    expect(rest.json.next_cursor).toBeUndefined();

    const recent = await h.call("list_notes", { modified_since: "3h" });
    expect(recent.json.notes.map((n: any) => n.note_id)).toEqual(["N-GROCERIES", "N-LOCKED"]);
    const inFolder = await h.call("list_notes", { folder_id: "F-SOUPS" });
    expect(inFolder.json.notes.map((n: any) => n.note_id)).toEqual(["N-SOUP"]);
    expect((await h.call("list_notes", { folder_id: "TrashFolder-CloudKit" })).text).toMatch(/Recently Deleted/);
    expect((await h.call("list_notes", { folder_id: "NOPE" })).text).toMatch(/No folder/);
  });

  it("lists folders with counts and parents, without Recently Deleted", async () => {
    const s = setup();
    seed(s.apple);
    const h = await connect(s);
    await signIn(h, s.apple);
    const res = await h.call("list_folders");
    expect(res.json.folders).toEqual([
      { folder_id: "DefaultFolder-CloudKit", name: "Notes", note_count: 3 },
      { folder_id: "F-RECIPES", name: "Recipes", note_count: 0 },
      { folder_id: "F-SOUPS", name: "Soups", note_count: 1, parent_id: "F-RECIPES" },
    ]);
  });

  it("reads one note as Markdown or plain text, naming its attachments", async () => {
    const s = setup();
    seed(s.apple);
    const h = await connect(s);
    await signIn(h, s.apple);
    const md = await h.call("get_note", { note_id: "N-GROCERIES" });
    expect(md.isError, md.text).toBe(false);
    expect(md.json.text).toBe('# Groceries\n- [ ] eggs\n- [x] oat milk\n[attachment 1: image "Receipt"]\nask about #weekend');
    expect(md.json.attachments).toEqual([
      { attachment_id: "ATT-IMG", kind: "image", type: "public.jpeg", title: "Receipt" },
      { attachment_id: "ATT-TAG", kind: "hashtag", type: "com.apple.notes.inlinetextattachment.hashtag" },
    ]);
    expect(md.json).toMatchObject({ title: "Groceries", folder: "Notes", modified_at: "2026-12-06T11:00:00.000Z", format: "markdown" });

    const plain = await h.call("get_note", { note_id: "N-GROCERIES", format: "plain" });
    expect(plain.json.text).toBe('Groceries\n[ ] eggs\n[x] oat milk\n[attachment 1: image "Receipt"]\nask about #weekend');

    const cut = await h.call("get_note", { note_id: "N-SOUP", max_chars: 11 });
    expect(cut.json).toMatchObject({ text: "Lentil soup", truncated: true, total_chars: 60 });
  });

  it("skips a locked note's body and refuses Recently Deleted and unknown ids", async () => {
    const s = setup();
    seed(s.apple);
    const h = await connect(s);
    await signIn(h, s.apple);
    const locked = await h.call("get_note", { note_id: "N-LOCKED" });
    expect(locked.isError).toBe(false);
    expect(locked.json).toMatchObject({ title: "Passport numbers", locked: true });
    expect(locked.json.skipped).toMatch(/locked/);
    expect(locked.json.text).toBeUndefined();
    expect(locked.text).not.toContain("secret snippet");
    expect((await h.call("get_note", { note_id: "N-TRASH" })).text).toMatch(/Recently Deleted/);
    expect((await h.call("get_note", { note_id: "NOPE" })).text).toMatch(/No note/);
  });

  it("searches titles and snippets, then bodies, newest first", async () => {
    const s = setup();
    seed(s.apple);
    const h = await connect(s);
    await signIn(h, s.apple);
    const title = await h.call("search_notes", { query: "groceries", full_text: false });
    expect(title.json.notes.map((n: any) => [n.note_id, n.matched_in])).toEqual([["N-GROCERIES", "title_or_snippet"]]);

    const body = await h.call("search_notes", { query: "cumin" });
    // Not the trashed note, which also says cumin.
    expect(body.json.notes.map((n: any) => [n.note_id, n.matched_in])).toEqual([["N-SOUP", "body"]]);
    expect(body.json.notes[0].excerpt).toMatch(/Add cumin at the end/);
    expect(body.json).toMatchObject({ not_scanned: 0 });

    const both = await h.call("search_notes", { query: "guest FRIDGE" });
    expect(both.json.notes.map((n: any) => n.note_id)).toEqual(["N-WIFI"]);

    // A second search reads no bodies again: the cache is keyed on modification time.
    const lookups = s.apple.notesPaths.filter((p) => p === "/records/lookup").length;
    await h.call("search_notes", { query: "cumin" });
    expect(s.apple.notesPaths.filter((p) => p === "/records/lookup").length).toBe(lookups);
    expect((await h.call("search_notes", { query: "  " })).text).toMatch(/`query` is required/);
  });
});

describe("paging and refusals", () => {
  it("pages by keyset: a note edited between pages moves to the top without shifting the next page", async () => {
    const s = setup();
    seed(s.apple);
    const h = await connect(s);
    await signIn(h, s.apple);
    const first = await h.call("list_notes", { limit: 2 });
    expect(first.json.notes.map((n: any) => n.note_id)).toEqual(["N-GROCERIES", "N-LOCKED"]);
    // N-WIFI (last) is edited: it is now the newest, and N-SOUP must still be next.
    s.apple.addNote({ id: "N-WIFI", title: "House", folder: "DefaultFolder-CloudKit", createdAt: NOW0 - 400 * H, modifiedAt: NOW0 });
    s.clock.now += 20_000;
    const second = await h.call("list_notes", { limit: 2, cursor: first.json.next_cursor });
    expect(second.json.notes.map((n: any) => n.note_id)).toEqual(["N-SOUP"]);
    expect(second.json.next_cursor).toBeUndefined();
    expect((await h.call("list_notes", { cursor: "12" })).text).toMatch(/next_cursor an earlier list_notes/);
  });

  it("refuses an unknown or trashed folder in search as list_notes does", async () => {
    const s = setup();
    seed(s.apple);
    const h = await connect(s);
    await signIn(h, s.apple);
    expect((await h.call("search_notes", { query: "cumin", folder_id: "NOPE" })).text).toMatch(/No folder/);
    expect((await h.call("search_notes", { query: "cumin", folder_id: "TrashFolder-CloudKit" })).text).toMatch(/Recently Deleted/);
  });

  it("answers an ADP refusal on get_note as ADP, asking for the Notes keys, not as a missing note", async () => {
    const s = setup();
    seed(s.apple);
    s.apple.adp = true;
    s.apple.notesAdp = true;
    s.apple.adpConsented = false;
    const h = await connect(s);
    await signIn(h, s.apple);
    const res = await h.call("get_note", { note_id: "N-SOUP" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/iCloud Notes is end-to-end encrypted/);
    expect(res.text).not.toMatch(/No note/);
    expect(s.apple.pcsApps).toEqual(["notes"]);
  });

  it("refuses to inflate a body past the limit, and says so without failing the call", async () => {
    const s = setup();
    s.apple.addFolder({ id: "DefaultFolder-CloudKit" });
    s.apple.addNote({
      id: "N-BIG",
      title: "Big",
      folder: "DefaultFolder-CloudKit",
      createdAt: NOW0 - H,
      modifiedAt: NOW0 - H,
      body: encodeRuns([{ text: "x".repeat(MAX_BODY_BYTES + 10) }]),
    });
    const h = await connect(s);
    await signIn(h, s.apple);
    const res = await h.call("get_note", { note_id: "N-BIG" });
    expect(res.isError, res.text).toBe(false);
    expect(res.json.skipped).toMatch(/over \d+ bytes uncompressed/);
  });
});

describe("the index", () => {
  it("walks the zone in pages, then reads only what changed since its sync token", async () => {
    const s = setup();
    s.apple.addFolder({ id: "DefaultFolder-CloudKit" });
    const many = CHANGES_PAGE * 2 + 5;
    for (let i = 0; i < many; i++) {
      s.apple.addNote({ id: `N-${i}`, title: `Note ${i}`, folder: "DefaultFolder-CloudKit", createdAt: NOW0 - H, modifiedAt: NOW0 - H + i });
    }
    const h = await connect(s);
    await signIn(h, s.apple);
    const first = await h.call("list_notes", { limit: 1 });
    expect(first.json.total).toBe(many);
    expect(first.json.notes[0].note_id).toBe(`N-${many - 1}`);
    expect(s.apple.notesPaths.filter((p) => p === "/changes/zone")).toHaveLength(3);

    // Inside the refresh window: no request at all.
    await h.call("list_notes");
    expect(s.apple.notesPaths.filter((p) => p === "/changes/zone")).toHaveLength(3);

    // An edit and a deletion arrive as one small page.
    s.apple.addNote({ id: "N-3", title: "Edited", folder: "DefaultFolder-CloudKit", createdAt: NOW0 - H, modifiedAt: NOW0 });
    s.apple.deleteNoteRecord("N-4");
    s.clock.now += 20_000;
    const after = await h.call("list_notes", { limit: 1 });
    expect(after.json.total).toBe(many - 1);
    expect(after.json.notes[0]).toMatchObject({ note_id: "N-3", title: "Edited" });
    expect(s.apple.notesPaths.filter((p) => p === "/changes/zone")).toHaveLength(4);
  });

  it("starts over when CloudKit refuses the sync token", async () => {
    const s = setup();
    seed(s.apple);
    const h = await connect(s);
    await signIn(h, s.apple);
    await h.call("list_notes");
    s.apple.expireNotesToken = true;
    s.clock.now += 20_000;
    const res = await h.call("list_notes");
    expect(res.isError, res.text).toBe(false);
    expect(res.json.total).toBe(4);
  });

  it("falls back to the record's own modification time when ModificationDate is missing", async () => {
    const s = setup();
    s.apple.addFolder({ id: "DefaultFolder-CloudKit" });
    s.apple.addNote({ id: "N-1", title: "No date field", folder: "DefaultFolder-CloudKit", createdAt: NOW0 - H, modifiedAt: NOW0 - H, noModificationDate: true });
    const h = await connect(s);
    await signIn(h, s.apple);
    const res = await h.call("list_notes");
    expect(res.json.notes[0].modified_at).toBe("2026-12-06T11:00:00.000Z");
  });

  it("sends CloudKit only change walks and lookups — nothing that writes", async () => {
    const s = setup();
    seed(s.apple);
    const h = await connect(s);
    await signIn(h, s.apple);
    await h.call("list_notes");
    await h.call("list_folders");
    await h.call("search_notes", { query: "cumin" });
    await h.call("get_note", { note_id: "N-GROCERIES" });
    expect([...new Set(s.apple.notesPaths)].sort()).toEqual(["/changes/zone", "/records/lookup"]);
    const sent = s.apple.log.filter((r) => r.path.includes("com.apple.notes"));
    expect(sent.every((r) => r.headers.origin === ENDPOINTS.home)).toBe(true);
  });
});

describe("Advanced Data Protection", () => {
  it("asks Apple for the Notes keys (not the Photos keys) and reads once granted", async () => {
    const s = setup();
    seed(s.apple);
    s.apple.adp = true;
    s.apple.notesAdp = true;
    s.apple.adpConsented = false;
    const h = await connect(s);
    await signIn(h, s.apple);
    const refused = await h.call("list_notes");
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/iCloud Notes is end-to-end encrypted.*Access iCloud Data on the Web/);
    expect(s.apple.pcsApps).toEqual(["notes"]);

    s.apple.adpConsented = true;
    s.clock.now += 61_000;
    const ok = await h.call("list_notes");
    expect(ok.isError, ok.text).toBe(false);
    expect(ok.json.total).toBe(4);
  });
});

describe("the body decoder", () => {
  it("renders headings, lists, numbered items, code, inline styles and links", () => {
    const body = encodeRuns(
      [
        { text: "Plan\n", kind: 0 },
        { text: "Steps\n", kind: 1 },
        { text: "Detail\n", kind: 2 },
        { text: "one\n", kind: 102 },
        { text: "two\n", kind: 102 },
        { text: "nested\n", kind: 100, indent: 1 },
        { text: "code line\n", kind: 4 },
        { text: "more code\n", kind: 4 },
        { text: "bold", weight: 1 },
        { text: " and " },
        { text: "italic", weight: 2 },
        { text: " and " },
        { text: "gone", strike: true },
        { text: " and " },
        { text: "a link", link: "https://example.com" },
        { text: " ünïcødé 🙂 ok" },
      ],
      { compression: "zlib", noise: true },
    );
    const md = renderNote(decodeNoteBody(body), "markdown").text;
    expect(md).toBe(
      [
        "# Plan",
        "## Steps",
        "### Detail",
        "1. one",
        "2. two",
        "  - nested",
        "```",
        "code line",
        "more code",
        "```",
        "**bold** and *italic* and ~~gone~~ and [a link](https://example.com) ünïcødé 🙂 ok",
      ].join("\n"),
    );
    const plain = renderNote(decodeNoteBody(body), "plain").text;
    expect(plain).toBe("Plan\nSteps\nDetail\none\ntwo\nnested\ncode line\nmore code\nbold and italic and gone and a link ünïcødé 🙂 ok");
  });

  it("refuses bytes that are not a note body, with a reason", () => {
    expect(() => decodeNoteBody(Buffer.from("not a note").toString("base64"))).toThrow(/note body/);
  });
});
