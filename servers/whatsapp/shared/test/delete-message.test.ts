/**
 * Deleting the account's own message for everyone. What is under test is that a
 * caller can tell a delete WhatsApp accepted from one it refused, one it never
 * answered, and one it would have ignored.
 */
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import assert from "node:assert/strict";

import { refusalCode } from "../src/groups.js";
import { RevokeRefused, revokeOwnMessage } from "../src/socket.js";
import { toolNames } from "../src/tools.js";
import { GROUP, groupText } from "./fake-socket.js";
import { call, config, connect, NOW, open, pairAndConnect } from "./harness.js";

const DAY = 86_400;

/** `messages.upsert` is ingested behind a queue. */
const settle = () => new Promise((r) => setTimeout(r, 30));

/** The group switch is off here, as it is by default: a delete does not need it. */
async function world() {
  const w = await connect();
  await pairAndConnect(w.mcp, w.fake);
  const socket = w.fake.latest();
  const mine = (id: string, timestamp: number, message: Record<string, unknown> = { conversation: "ours" }) => ({
    key: { remoteJid: GROUP, fromMe: true, id },
    message,
    messageTimestamp: timestamp,
  });
  socket.emit("messages.upsert", {
    type: "notify",
    messages: [groupText("THEIRS", NOW - 60, "theirs"), mine("OURS", NOW - 2 * DAY), mine("OLD", NOW - 2 * DAY - 1)],
  });
  await settle();
  const remove = (message_id: string) =>
    call(w.mcp, "whatsapp_delete_message", { chat_id: GROUP, message_id });
  const ids = async () =>
    (await call(w.mcp, "whatsapp_get_messages", { chat_id: GROUP })).json.messages.map((m: any) => m.id);
  return { ...w, socket, mine, remove, ids };
}

test("deletes a message it sent: WhatsApp is told which, and the buffer forgets it", async () => {
  const w = await world();
  const { id } = (await call(w.mcp, "whatsapp_send_message", { chat_id: GROUP, text: "superseded" })).json;
  const res = await w.remove(id);
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(res.json, { chat_id: GROUP, message_id: id, status: "accepted" });
  const [revoke] = w.socket.revokes;
  assert.equal(revoke!.jid, GROUP);
  assert.equal(revoke!.targetId, id);
  assert.ok(!(await w.ids()).includes(id));

  // A device that could not decrypt the delete asks for it again.
  assert.deepEqual(await w.socket.options.getMessage({ id: revoke!.messageId }), {
    protocolMessage: { key: { remoteJid: GROUP, fromMe: true, id }, type: 0 },
  });

  // And one that could not decrypt the original must not be sent it now.
  assert.equal(await w.socket.options.getMessage({ id }), undefined);

  const again = await w.remove(id);
  assert.equal(again.isError, true);
  assert.match(again.text, /already deleted/);
  assert.equal(w.socket.revokes.length, 1);
});

test("a message sent before a restart can still be deleted", async () => {
  const cfg = config();
  const first = await connect({ cfg });
  await pairAndConnect(first.mcp, first.fake);
  first.fake.latest().emit("messages.upsert", {
    type: "notify",
    messages: [groupText("Q", NOW - 60, "hello")],
  });
  const { id } = (await call(first.mcp, "whatsapp_send_message", { chat_id: GROUP, text: "before" })).json;
  await first.close();
  open.length = 0;

  const second = await connect({ cfg, blobs: first.blobs });
  await call(second.mcp, "whatsapp_status");
  second.fake.latest().open();
  const res = await call(second.mcp, "whatsapp_delete_message", { chat_id: GROUP, message_id: id });
  assert.equal(res.isError, false, res.text);
  assert.equal(second.fake.latest().revokes[0]!.targetId, id);
});

test("refused here, with nothing sent: somebody else's, unknown, a reaction, past two days", async () => {
  const w = await world();
  w.socket.emit("messages.upsert", {
    type: "notify",
    messages: [w.mine("REACTION", NOW - 5, { reactionMessage: { key: { id: "THEIRS" }, text: "👍" } })],
  });
  await settle();
  for (const [id, why] of [
    ["THEIRS", /sent by somebody else/],
    ["NOPE", /not in this bridge's buffer/],
    ["REACTION", /is a reaction/],
    ["OLD", /more than two days old.*still in the chat/],
  ] as const) {
    const res = await w.remove(id);
    assert.equal(res.isError, true, id);
    assert.match(res.text, why);
  }
  assert.equal(w.socket.revokes.length, 0);
  // Exactly two days is inside the window.
  assert.equal((await w.remove("OURS")).isError, false);
});

test("a refusal and a missing answer are errors that differ, and the message stays", async () => {
  const w = await world();
  w.socket.failNextRevoke = new RevokeRefused("479");
  const refused = await w.remove("OURS");
  assert.equal(refused.isError, true);
  assert.match(refused.text, /refused this delete.*code 479.*still in the chat, unless an earlier/);

  w.socket.failNextRevoke = new Error("no answer from WhatsApp in time");
  const silent = await w.remove("OURS");
  assert.equal(silent.isError, true);
  assert.match(silent.text, /did not confirm.*may or may not be gone.*Repeating the call is safe/);
  assert.ok((await w.ids()).includes("OURS"));

  assert.equal((await w.remove("OURS")).json.status, "accepted");
  // Three a minute in this suite's pacing: deletes count as sends do.
  const burst = await call(w.mcp, "whatsapp_send_message", { chat_id: GROUP, text: "more" });
  assert.match(burst.text, /human pace/);
});

test("a limit on the account says to stop; a code from before the send counts as a refusal", async () => {
  const w = await world();
  for (const err of [
    new RevokeRefused("463"),
    // How Baileys reports a query WhatsApp answered with an error.
    Object.assign(new Error("rate-overlimit"), { data: 429 }),
  ]) {
    w.socket.failNextRevoke = err;
    const res = await w.remove("OURS");
    assert.match(res.text, /refused this delete.*do not repeat this now/);
  }
});

test("a one-to-one chat works the same way", async () => {
  const w = await world();
  const chat = "15550001111@s.whatsapp.net";
  w.socket.emit("messages.upsert", {
    type: "notify",
    messages: [{ ...w.mine("DM", NOW - 5), key: { remoteJid: chat, fromMe: true, id: "DM" } }],
  });
  await settle();
  const res = await call(w.mcp, "whatsapp_delete_message", { chat_id: chat, message_id: "DM" });
  assert.equal(res.isError, false, res.text);
  assert.equal(w.socket.revokes[0]!.jid, chat);
});

test("Baileys' retry cache forgets a message by id, which is what a delete relies on", async () => {
  const { MessageRetryManager } = await import("baileys");
  const cache = new MessageRetryManager({ debug() {} } as never, 5);
  cache.addRecentMessage(GROUP, "TARGET", { conversation: "superseded" });
  assert.ok(cache.getRecentMessage(GROUP, "TARGET"));
  cache.markRetryFailed("TARGET");
  assert.equal(cache.getRecentMessage(GROUP, "TARGET"), undefined);
});

test("it is a write, not a read", () => {
  assert.ok(!toolNames(["readonly"]).includes("whatsapp_delete_message"));
  assert.ok(toolNames(["readwrite"]).includes("whatsapp_delete_message"));
});

// --- the wire -------------------------------------------------------------------------------

function wire(relay: (ws: EventEmitter) => Promise<unknown> = async () => {}) {
  const ws = new EventEmitter();
  const ev = new EventEmitter();
  const forgotten: string[] = [];
  const relayed: unknown[][] = [];
  const done = revokeOwnMessage(
    {
      ws,
      ev,
      forget: (id) => void forgotten.push(id),
      relay: (...sent) => {
        relayed.push(sent);
        return relay(ws);
      },
    },
    GROUP,
    "TARGET",
    "REVOKE1",
    50,
  );
  done.catch(() => {});
  return { ws, ev, forgotten, relayed, done };
}
const ack = (attrs: Record<string, string> = {}) => ({
  tag: "ack",
  attrs: { id: "REVOKE1", class: "message", from: GROUP, ...attrs },
});

test("the revoke is the author's own (edit 7), and resolves on the server's ack", async () => {
  const { ws, ev, forgotten, relayed, done } = wire();
  assert.deepEqual(relayed, [
    [
      GROUP,
      { protocolMessage: { key: { remoteJid: GROUP, fromMe: true, id: "TARGET" }, type: 0 } },
      { messageId: "REVOKE1", additionalAttributes: { edit: "7" } },
    ],
  ]);
  ws.emit("CB:ack,id:REVOKE1", ack());
  await done;
  assert.deepEqual([...ws.eventNames(), ...ev.eventNames()], [], "every listener is taken off");
  assert.deepEqual(forgotten, ["TARGET"], "Baileys' copy of the original goes too");
});

test("an ack that beats the relay's return still counts", async () => {
  await wire(async (ws) => void ws.emit("CB:ack,id:REVOKE1", ack())).done;
});

test("an error ack, silence, a closed socket and a failed relay all reject", async () => {
  const refused = wire();
  refused.ws.emit("CB:ack,id:REVOKE1", ack({ error: "479" }));
  await assert.rejects(refused.done, (e: unknown) => refusalCode(e) === 479);
  assert.deepEqual(refused.forgotten, []);

  const silent = wire();
  // A delivery receipt has the same id and is not the server's answer.
  silent.ws.emit("TAG:REVOKE1", { tag: "receipt", attrs: { id: "REVOKE1" } });
  await assert.rejects(silent.done, /no answer/);

  const closed = wire();
  closed.ev.emit("connection.update", { connection: "connecting" });
  closed.ev.emit("connection.update", { connection: "close" });
  await assert.rejects(closed.done, /connection closed/);
  assert.deepEqual([...closed.ws.eventNames(), ...closed.ev.eventNames()], []);

  await assert.rejects(wire(() => Promise.reject(new Error("Connection Closed"))).done, /Connection Closed/);
});

test("the pinned Baileys still emits acks by id, and marks an author's delete 7", () => {
  const source = (file: string) =>
    readFileSync(new URL(`../../node_modules/baileys/lib/${file}`, import.meta.url), "utf8").replace(/\s+/g, "");
  assert.ok(
    source("Socket/socket.js").includes("ws.emit(`${DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]}`,frame)"),
  );
  assert.ok(source("Defaults/index.js").includes("DEF_CALLBACK_PREFIX='CB:'"));
  const send = source("Socket/messages-send.js");
  assert.ok(send.includes("else{additionalAttributes.edit='7';}"));
  assert.ok(send.includes("...(additionalAttributes||{})"), "relayMessage puts it on the stanza");
});
