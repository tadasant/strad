/**
 * The tools, through a REAL MCP client, against the fake bridge process
 * (fake-bridge.mjs, the same loopback protocol as the Go program) and an
 * in-memory GCS with real generation preconditions. Nothing talks to Meta.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  createMCPServer,
  loadConfig,
  MemoryBlobStore,
  missingCredentials,
  SEAL_FORMAT,
  startSidecar,
  toolNames,
  type BridgeOptions,
  type MessengerConfig,
} from "../src/index.js";
import { open as unseal } from "../src/state-store.js";

const FAKE = fileURLToPath(new URL("./fake-bridge.mjs", import.meta.url));

function config(key = randomBytes(32)): MessengerConfig {
  return {
    encryptionKey: key,
    bucket: "test-bucket",
    clientEmail: "bridge@example.iam.gserviceaccount.com",
    privateKey: "unused",
    prefix: "messenger/test",
    bufferMaxAgeDays: 30,
  };
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function connect(
  options: {
    blobs?: MemoryBlobStore;
    cfg?: MessengerConfig;
    groups?: ("readonly" | "admin")[];
    bridge?: Partial<BridgeOptions>;
  } = {},
) {
  const blobs = options.blobs ?? new MemoryBlobStore();
  const created = createMCPServer({
    version: "test",
    config: options.cfg ?? config(),
    blobs,
    ...(options.groups ? { toolGroups: options.groups } : {}),
    bridgeOptions: {
      command: process.execPath,
      args: [FAKE],
      snapshotIntervalMs: 3_600_000,
      restartBaseMs: 10,
      handoffPollMs: 20,
      ...options.bridge,
    },
  });
  await created.registerHandlers(created.server);
  const mcp = new Client({ name: "test", version: "1" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(a), created.server.connect(b)]);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await created.close();
    await mcp.close();
  };
  cleanups.push(close);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await mcp.callTool({ name, arguments: args })) as {
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string; resource?: { blob: string } }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
    return res;
  };
  const inject = async (m: Record<string, unknown>) =>
    (await created.bridge()!.client()).request("POST", "/_test/message", m);
  return { mcp, call, blobs, created, close, inject };
}

async function logIn(call: Awaited<ReturnType<typeof connect>>["call"]) {
  await call("messenger_login_start", { flow: "android" });
  await call("messenger_login_submit", { input: { username: "owner@example.com", password: "correct horse" } });
  await call("messenger_login_submit", {});
  return call("messenger_login_submit", { input: { pin: "" } });
}

describe("tool surface", () => {
  it("lists five read tools for readonly and nine for admin, and no send tool", async () => {
    expect(toolNames(["readonly"])).toEqual([
      "messenger_status",
      "messenger_list_threads",
      "messenger_get_thread",
      "messenger_get_messages",
      "messenger_get_attachment",
    ]);
    expect(toolNames()).toHaveLength(9);
    expect(toolNames().some((n) => /send/.test(n))).toBe(false);
    const { mcp } = await connect({ groups: ["readonly"] });
    const listed = (await mcp.listTools()).tools.map((t) => t.name);
    expect(listed).toEqual(toolNames(["readonly"]));
  });
});

describe("login", () => {
  it("walks the steps, never echoes a value, and saves the login at once", async () => {
    const { call, blobs } = await connect();
    const first = await call("messenger_login_start", { flow: "android" });
    expect(first.structuredContent).toMatchObject({ type: "user_input", step_id: "fi.mau.meta.messengerlite.email_password" });
    expect((first.structuredContent!.fields as unknown[]).length).toBe(2);

    const approve = await call("messenger_login_submit", { input: { username: "owner@example.com", password: "correct horse" } });
    expect(approve.structuredContent).toMatchObject({ type: "display_and_wait" });
    expect(JSON.stringify(approve)).not.toContain("correct horse");
    expect(JSON.stringify(approve)).not.toContain("owner@example.com");

    const pin = await call("messenger_login_submit", {});
    expect(pin.structuredContent).toMatchObject({ step_id: "fi.mau.meta.history_pin" });
    expect(pin.content.some((c) => c.type === "image")).toBe(true);

    const done = await call("messenger_login_submit", { input: { pin: "" } });
    expect(done.structuredContent).toMatchObject({ type: "complete", saved: true, account: { id: "100001" } });
    expect(await blobs.read("messenger/test/bridge.db.sealed")).not.toBeNull();

    const status = await call("messenger_status");
    expect(status.structuredContent).toMatchObject({ logged_in: true, connected: true });
    expect(status.structuredContent!.last_saved_at).toEqual(expect.any(String));
    expect(status.structuredContent!.device_identity).toEqual([
      { flow: "android", origin: "live_login", machine_id: true, since: "2026-11-18T00:00:00Z" },
    ]);
  });

  it("ends the login on a wrong password and refuses a second login while connected", async () => {
    const { call } = await connect();
    await call("messenger_login_start", {});
    const wrong = await call("messenger_login_submit", { input: { username: "a", password: "nope" } });
    expect(wrong.isError).toBe(true);
    expect(wrong.content[0]!.text).toContain("Incorrect password");
    const orphan = await call("messenger_login_submit", { input: {} });
    expect(orphan.content[0]!.text).toContain("messenger_login_start");

    await logIn(call);
    const again = await call("messenger_login_start", { flow: "cookies" });
    expect(again.isError).toBe(true);
    expect(again.content[0]!.text).toContain("messenger_logout");
  });

  it("answers a long PIN step with working, refuses a resend, and hands over the result to a no-input poll", async () => {
    const { call, created } = await connect();
    await call("messenger_login_start", { flow: "android" });
    await call("messenger_login_submit", { input: { username: "owner@example.com", password: "correct horse" } });
    await call("messenger_login_submit", {});
    await (await created.bridge()!.client()).request("POST", "/_test/slow_pin");

    const working = await call("messenger_login_submit", { input: { pin: "123456" } });
    expect(working.isError).toBeFalsy();
    expect(working.structuredContent).toMatchObject({ type: "working", working: true, step_id: "fi.mau.meta.history_pin" });
    expect(working.structuredContent!.next).toContain("NO input");
    expect(JSON.stringify(working)).not.toContain("123456");

    const status = await call("messenger_status");
    expect(status.structuredContent).toMatchObject({ login_in_progress: { step_id: "fi.mau.meta.history_pin", working: true } });
    expect(status.structuredContent!.next_step).toContain("do not type the value again");

    const cancel = await call("messenger_login_cancel");
    expect(cancel.isError).toBe(true);
    expect(cancel.content[0]!.text).toContain("cannot be called back");

    const resent = await call("messenger_login_submit", { input: { pin: "123456" } });
    expect(resent.isError).toBe(true);
    expect(resent.content[0]!.text).toContain("NOT sent again");

    expect((await call("messenger_login_submit", {})).structuredContent).toMatchObject({ type: "working" });
    const done = await call("messenger_login_submit", {});
    expect(done.structuredContent).toMatchObject({ type: "complete", saved: true });
  });

  it("says plainly that a stopped account needs a new login, and lets one start", async () => {
    const { call, created } = await connect();
    await logIn(call);
    await (await created.bridge()!.client()).request("POST", "/_test/checkpoint");
    const status = await call("messenger_status");
    expect(status.structuredContent).toMatchObject({ logged_in: true, connected: false, login_in_progress: null });
    expect(status.structuredContent!.next_step).toContain("messenger_login_start");
    expect(status.structuredContent!.next_step).toContain("new password");

    const fresh = await call("messenger_login_start", { flow: "android" });
    expect(fresh.isError).toBeFalsy();
    expect(fresh.structuredContent).toMatchObject({ step_id: "fi.mau.meta.messengerlite.email_password" });
    await call("messenger_login_submit", { input: { username: "owner@example.com", password: "correct horse" } });
    await call("messenger_login_submit", {});
    // Still checkpointed at the PIN step: the PIN is refused before it is sent.
    const pin = await call("messenger_login_submit", { input: { pin: "123456" } });
    expect(pin.isError).toBe(true);
    expect(pin.content[0]!.text).toContain("NOT sent");
    expect((await call("messenger_status")).structuredContent!.login_in_progress).toBeNull();
  });

  it("rejects malformed input before it reaches the bridge", async () => {
    const { call } = await connect();
    expect((await call("messenger_login_submit", { input: { password: 5 } })).content[0]!.text).toContain("must be a string");
    expect((await call("messenger_login_start", { flow: "carrier-pigeon" })).isError).toBe(true);
  });
});

describe("reading", () => {
  it("pages every thread by cursor and filters by thread and time", async () => {
    const { call, inject } = await connect();
    await logIn(call);
    const t0 = Date.parse("2026-11-16T10:00:00Z");
    for (let i = 0; i < 5; i++) {
      await inject({ thread_id: i % 2 ? "7001" : "7002", text: `m${i}`, timestamp_ms: t0 + i * 60_000 });
    }
    const first = await call("messenger_get_messages", { limit: 3 });
    const page1 = first.structuredContent as { messages: Array<Record<string, unknown>>; next_cursor: number; has_more: boolean };
    expect(page1.messages.map((m) => m.text)).toEqual(["m0", "m1", "m2"]);
    expect(page1.has_more).toBe(true);
    expect(page1.messages[0]!.timestamp).toBe("2026-11-16T10:00:00.000Z");
    expect(page1.messages[0]).not.toHaveProperty("timestamp_ms");

    const page2 = (await call("messenger_get_messages", { cursor: page1.next_cursor })).structuredContent as typeof page1;
    expect(page2.messages.map((m) => m.text)).toEqual(["m3", "m4"]);
    expect(page2.has_more).toBe(false);

    const one = (await call("messenger_get_messages", { thread_id: "7001" })).structuredContent as typeof page1;
    expect(one.messages.map((m) => m.text)).toEqual(["m1", "m3"]);
    const since = (await call("messenger_get_messages", { since: "2026-11-16T10:03:00Z" })).structuredContent as typeof page1;
    expect(since.messages.map((m) => m.text)).toEqual(["m3", "m4"]);

    const threads = (await call("messenger_list_threads", { updated_after: "2026-11-16T10:04:00Z" })).structuredContent as {
      threads: Array<Record<string, unknown>>;
    };
    expect(threads.threads.map((t) => t.id)).toEqual(["7002"]);
    expect(threads.threads[0]!.last_message_at).toBe("2026-11-16T10:04:00.000Z");

    expect((await call("messenger_get_messages", { thread_id: "nope" })).isError).toBe(true);
    expect((await call("messenger_get_messages", { since: "yesterday-ish" })).content[0]!.text).toContain("ISO 8601");
    expect((await call("messenger_get_messages", { limit: 501 })).isError).toBe(true);
  });

  it("lists every member of a thread, including ones who never wrote, and finds threads by member", async () => {
    const { call, inject, created } = await connect();
    await logIn(call);
    const thread = (t: Record<string, unknown>) => (created.bridge()!.client()).then((c) => c.request("POST", "/_test/thread", t));
    // Synthetic people. Only one of them has ever written in the group.
    await thread({
      id: "7101", name: "Weekend Plans", type: "group", encrypted: false,
      members: [
        { id: "201", name: "Jordan Lee" },
        { id: "202", name: "Sam Rivera" },
        { id: "100001", name: "Test Owner", is_me: true },
      ],
    });
    await thread({ id: "7102", name: "", type: "dm", encrypted: true, members: [{ id: "202", name: "Sam Rivera" }, { id: "100001", name: "Test Owner", is_me: true }] });
    await inject({ thread_id: "7101", sender_id: "201", sender_name: "Jordan Lee", text: "hi all", timestamp_ms: 10 });

    const got = await call("messenger_get_thread", { thread_id: "7101" });
    expect(got.structuredContent).toMatchObject({
      thread: { id: "7101", name: "Weekend Plans", type: "group", member_count: 3, last_message_at: "1970-01-01T00:00:00.010Z" },
      members: [{ id: "201", name: "Jordan Lee" }, { id: "202", name: "Sam Rivera" }, { id: "100001", is_me: true }],
      members_known: true,
    });
    expect(got.structuredContent!.thread).not.toHaveProperty("last_message_at_ms");
    expect(got.structuredContent!.thread).not.toHaveProperty("last_cursor");

    // A thread whose member list the bridge has not seen says so — and so does
    // one where it knows only the account itself.
    expect((await call("messenger_get_thread", { thread_id: "7001" })).structuredContent).toMatchObject({ members: [], members_known: false });
    await thread({ id: "7103", name: "Only Me So Far", type: "group", encrypted: false, members: [{ id: "100001", name: "Test Owner", is_me: true }] });
    const selfOnly = await call("messenger_get_thread", { thread_id: "7103" });
    expect(selfOnly.structuredContent).toMatchObject({ members_known: false });
    expect(selfOnly.structuredContent!.thread).not.toHaveProperty("member_count");
    expect((await call("messenger_get_thread", { thread_id: "nope" })).isError).toBe(true);
    expect((await call("messenger_get_thread", {})).content[0]!.text).toContain("`thread_id` is required");

    const bySam = (await call("messenger_list_threads", { query: "  SAM rivera " })).structuredContent as { threads: Array<Record<string, unknown>> };
    expect(bySam.threads.map((t) => t.id).sort()).toEqual(["7101", "7102"]);
    expect(bySam.threads.find((t) => t.id === "7101")).toMatchObject({ member_count: 3 });
    expect(bySam.threads[0]).not.toHaveProperty("members");
    const byName = (await call("messenger_list_threads", { query: "weekend" })).structuredContent as typeof bySam;
    expect(byName.threads.map((t) => t.id)).toEqual(["7101"]);
    expect(((await call("messenger_list_threads", { query: "test owner" })).structuredContent as typeof bySam).threads).toEqual([]);
  });

  it("returns an image attachment as an image and a PDF as an embedded file", async () => {
    const { call, inject } = await connect();
    await logIn(call);
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    await inject({ thread_id: "7001", text: "", type: "image", timestamp_ms: 1, attachment: { name: "p.png", mime_type: "image/png", bytes: png.toString("base64") } });
    await inject({ thread_id: "7001", text: "", type: "file", timestamp_ms: 2, attachment: { name: "résumé.pdf", mime_type: "application/pdf", bytes: Buffer.from("%PDF").toString("base64") } });
    await inject({ thread_id: "7001", text: "plain", timestamp_ms: 3 });
    const img = await call("messenger_get_attachment", { message_id: "$e1" });
    expect(img.content[1]).toMatchObject({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    const pdf = await call("messenger_get_attachment", { message_id: "$e2" });
    expect(pdf.content[1]!.type).toBe("resource");
    expect(Buffer.from(pdf.content[1]!.resource!.blob, "base64").toString()).toBe("%PDF");
    expect(pdf.structuredContent).toMatchObject({ name: "résumé.pdf", size_bytes: 4 });
    const none = await call("messenger_get_attachment", { message_id: "$e3" });
    expect(none.isError).toBe(true);
  });
});

describe("state", () => {
  it("seals the snapshot under the key, restores it after a restart, and nothing is readable without the key", async () => {
    const blobs = new MemoryBlobStore();
    const cfg = config();
    const first = await connect({ blobs, cfg });
    await logIn(first.call);
    await first.inject({ thread_id: "7001", text: "remember me", timestamp_ms: 5 });
    await first.close(); // SIGTERM path: final snapshot

    const sealed = (await blobs.read("messenger/test/bridge.db.sealed"))!.data;
    expect(sealed.subarray(0, 4).toString()).toBe(SEAL_FORMAT.magic);
    expect(sealed.includes(Buffer.from("remember me"))).toBe(false);
    const plain = gunzipSync(unseal(cfg.encryptionKey, "messenger/test/bridge.db.sealed", sealed, SEAL_FORMAT)).toString();
    expect(plain).toContain("remember me");

    const second = await connect({ blobs, cfg });
    const msgs = (await second.call("messenger_get_messages")).structuredContent as { messages: Array<{ text: string }> };
    expect(msgs.messages.map((m) => m.text)).toEqual(["remember me"]);
    expect((await second.call("messenger_status")).structuredContent).toMatchObject({ logged_in: true });
    await second.close();

    const wrongKey = await connect({ blobs, cfg: config() });
    const refused = await wrongKey.call("messenger_status");
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("MESSENGER_STATE_ENCRYPTION_KEY");
  });

  it("logout deletes the saved state and leaves a fresh, logged-out bridge", async () => {
    const { call, blobs, inject } = await connect();
    await logIn(call);
    await inject({ thread_id: "7001", text: "gone soon", timestamp_ms: 5 });
    expect((await call("messenger_logout", {})).isError).toBe(true);
    const out = await call("messenger_logout", { confirm: true });
    expect(out.structuredContent).toMatchObject({ logged_out: 1, deleted: true });
    expect(await blobs.read("messenger/test/bridge.db.sealed")).toBeNull();
    const status = (await call("messenger_status")).structuredContent!;
    expect(status).toMatchObject({ logged_in: false });
    expect((await call("messenger_get_messages")).structuredContent).toMatchObject({ messages: [] });
  });

  it("a deploy hands over: the new process waits for the old one's final snapshot, then has everything", async () => {
    const blobs = new MemoryBlobStore();
    const cfg = config();
    const older = await connect({ blobs, cfg });
    await logIn(older.call);
    const newer = await connect({ blobs, cfg });
    let answered = false;
    const pending = newer.call("messenger_get_messages").then((r) => {
      answered = true;
      return r;
    });
    // Arrives at the old process while the new one is waiting for it.
    await older.inject({ thread_id: "7001", text: "during the overlap", timestamp_ms: 9 });
    await new Promise((r) => setTimeout(r, 200));
    expect(answered).toBe(false);
    await older.close(); // SIGTERM: final snapshot, then release
    const got = (await pending).structuredContent as { messages: Array<{ text: string }> };
    expect(got.messages.map((m) => m.text)).toEqual(["during the overlap"]);
  });

  it("a newer process that times out waiting takes the lease, the older one stops, and takes it back once the newer one is gone", async () => {
    const blobs = new MemoryBlobStore();
    const cfg = config();
    const older = await connect({ blobs, cfg });
    await logIn(older.call);
    const newer = await connect({ blobs, cfg, bridge: { handoffWaitMs: 50 } });
    expect((await newer.call("messenger_status")).structuredContent).toMatchObject({ logged_in: true });
    await older.created.bridge()!.snapshot();
    const stale = await older.call("messenger_status");
    expect(stale.isError).toBe(true);
    expect(stale.content[0]!.text).toContain("taken over");

    await newer.close(); // releases the lease
    await older.created.bridge()!.maintain();
    expect((await older.call("messenger_status")).structuredContent).toMatchObject({ logged_in: true });
  });

  it("a bridge that cannot start is not restarted in a loop, and the next call boots again", async () => {
    let spawns = 0;
    const { call } = await connect({
      bridge: {
        startSidecar: async (opts) => {
          spawns += 1;
          if (spawns === 1) {
            opts.onExit?.(1); // a child that died before listening
            throw new Error("simulated start failure");
          }
          return startSidecar(opts);
        },
      },
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(spawns).toBe(1);
    expect((await call("messenger_status")).structuredContent).toMatchObject({ logged_in: false });
    await new Promise((r) => setTimeout(r, 100));
    expect(spawns).toBe(2);
  });

  it("restarts the bridge process when it dies", async () => {
    const { call, created } = await connect();
    await logIn(call);
    await (await created.bridge()!.client()).request("POST", "/_test/crash");
    let status: Awaited<ReturnType<typeof call>> | undefined;
    for (let i = 0; i < 100; i++) {
      status = await call("messenger_status");
      if (!status.isError) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(status!.structuredContent).toMatchObject({ logged_in: true });
  });
});

describe("configuration", () => {
  it("names every missing variable and never starts", async () => {
    expect(missingCredentials({})).toEqual([
      "MESSENGER_STATE_ENCRYPTION_KEY",
      "STRAD_STATE_GCS_BUCKET",
      "STRAD_STATE_GCS_CLIENT_EMAIL",
      "STRAD_STATE_GCS_PRIVATE_KEY",
    ]);
    const created = createMCPServer({ version: "t", env: {} });
    await created.registerHandlers(created.server);
    const mcp = new Client({ name: "t", version: "1" }, { capabilities: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(a), created.server.connect(b)]);
    const res = (await mcp.callTool({ name: "messenger_status", arguments: {} })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("MESSENGER_STATE_ENCRYPTION_KEY");
    expect(created.bridge()).toBeUndefined();
    await mcp.close();
  });

  it("keeps the folder under messenger/ and refuses a malformed proxy without quoting it", () => {
    const base = {
      MESSENGER_STATE_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      STRAD_STATE_GCS_BUCKET: "b",
      STRAD_STATE_GCS_CLIENT_EMAIL: "e@example.com",
      STRAD_STATE_GCS_PRIVATE_KEY: "k",
    };
    expect(loadConfig(base).prefix).toBe("messenger");
    expect(loadConfig({ ...base, MESSENGER_STATE_PREFIX: "messenger/prod" }).prefix).toBe("messenger/prod");
    expect(() => loadConfig({ ...base, MESSENGER_STATE_PREFIX: "whatsapp" })).toThrow();
    expect(() => loadConfig({ ...base, MESSENGER_PROXY: "user:hunter2@host" })).toThrow(/^(?!.*hunter2)/);
    expect(loadConfig({ ...base, MESSENGER_PROXY: "socks5://u:p@h:1080" }).proxy).toBe("socks5://u:p@h:1080");
  });
});
