/**
 * Running a group, end to end: a real MCP client, the real bridge and store,
 * and a fake WhatsApp that refuses and times out the way Baileys surfaces it
 * (`FakeGroupServer` in fake-socket.ts). Every person here is invented.
 */
import { readFileSync } from "node:fs";
import { assert, test } from "vitest";
import { MemoryBlobStore, type WhatsAppConfig } from "../src/index.js";
import { DEFAULT_GROUP_LIMITS, GroupAdmin, refusalCode } from "../src/groups.js";
import { ENV, loadConfig } from "../src/config.js";
import { descriptionNode, listGroupsStrict, listJoinRequestsStrict, loadBaileys, type WaSocket } from "../src/socket.js";
import { toolNames } from "../src/tools.js";
import { FakeGroupServer, fakeWhatsApp, SELF_LID, SELF_PN, waitFor, type FakeWhatsApp } from "./fake-socket.js";
import { call, config, connect, FAST_PACING, NOW, pairAndConnect } from "./harness.js";

const ANN = "+15550000011";
const BOB = "+15550000012";
const CAT = "+15550000013";
const DAN = "+15550000014";
const EVE = "+15550000015";
const FAY = "+15550000016";
const jid = (phone: string) => `${phone.slice(1)}@s.whatsapp.net`;

/** A paired bridge with the group tools on, on a clock that only `sleep` and the test move. */
async function world(
  options: { cfg?: WhatsAppConfig; blobs?: MemoryBlobStore; fake?: FakeWhatsApp; enabled?: boolean } = {},
) {
  const time = { ms: NOW * 1000, slept: [] as number[] };
  const cfg = options.cfg ?? { ...config(), groupAdminEnabled: options.enabled ?? true };
  const restarted = options.fake !== undefined;
  const fake = options.fake ?? fakeWhatsApp(() => time.ms);
  const w = await connect({
    fake,
    cfg,
    blobs: options.blobs,
    clock: () => time.ms,
    bridgeOptions: {
      pacing: { ...FAST_PACING, perMinute: 6 },
      sleep: async (ms) => {
        time.slept.push(ms);
        time.ms += ms;
      },
    },
  });
  if (restarted) {
    await waitFor(async () => (await call(w.mcp, "whatsapp_status")).json?.connected === true);
  } else {
    await pairAndConnect(w.mcp, fake);
  }
  const server = fake.server;
  return {
    ...w,
    cfg,
    time,
    server,
    sent: (name: string) => server.calls.filter((c) => c === name || c.startsWith(`${name}:`)),
  };
}

const statuses = (json: { results: { status: string }[] }) => json.results.map((r) => r.status);

// --- the whole job -----------------------------------------------------------------------------

test("the plan end to end: create, set up, add, promote, welcome, pin, link, approve, revoke", async () => {
  const w = await world();
  const made = await call(w.mcp, "whatsapp_create_group", {
    name: "Garden party",
    description: "News about the garden party.",
    who_can_send: "admins",
    who_can_edit_info: "admins",
    who_can_add_members: "admins",
    approve_new_members: true,
  });
  assert.equal(made.isError, false, made.text);
  assert.equal(made.json.created, true);
  assert.deepEqual(made.structured, made.json);
  assert.deepEqual(
    made.json.settings.map((s: any) => [s.setting, s.status]),
    [
      ["description", "changed"],
      ["who_can_send", "changed"],
      ["who_can_edit_info", "changed"],
      ["who_can_add_members", "changed"],
      ["approve_new_members", "changed"],
    ],
  );
  const chat_id = made.json.group.chat_id;
  assert.deepEqual(made.json.group.settings, {
    who_can_send: "admins",
    who_can_edit_info: "admins",
    who_can_add_members: "admins",
    approve_new_members: true,
  });
  assert.equal(made.json.group.self_role, "creator");

  const added = await call(w.mcp, "whatsapp_add_group_members", {
    chat_id,
    phone_numbers: [ANN, "+1 (555) 000-0012", BOB],
  });
  assert.deepEqual(added.json.results, [
    { phone_number: ANN, status: "added" },
    { phone_number: BOB, status: "added" },
  ]);
  assert.equal(added.json.adds_left_today, 18);

  const promoted = await call(w.mcp, "whatsapp_set_group_admin", { chat_id, member: ANN });
  assert.equal(promoted.json.changed, true);
  assert.equal(promoted.json.member.role, "admin");

  // The new group is a chat the send tool knows at once.
  const welcome = await call(w.mcp, "whatsapp_send_message", { chat_id, text: "Welcome!" });
  assert.equal(welcome.isError, false, welcome.text);
  const pin = await call(w.mcp, "whatsapp_pin_message", { chat_id, message_id: welcome.json.id });
  assert.equal(pin.isError, false, pin.text);
  assert.equal(pin.json.pinned_until, Math.floor(w.time.ms / 1000) + 2_592_000);
  const [sentPin] = w.fake.latest().pins;
  assert.equal(sentPin!.content.type, 1);
  assert.equal(sentPin!.content.time, 2_592_000);
  assert.equal(sentPin!.content.pin.id, welcome.json.id);
  assert.equal(sentPin!.content.pin.fromMe, true);
  // The pin is not a message anyone said.
  const read = await call(w.mcp, "whatsapp_get_messages", { chat_id });
  assert.deepEqual(read.json.messages.map((m: any) => m.text), ["Welcome!"]);

  const invite = await call(w.mcp, "whatsapp_get_group_invite", { chat_id });
  assert.match(invite.json.invite_link, /^https:\/\/chat\.whatsapp\.com\/CODE1/);
  assert.equal(invite.json.approve_new_members, true);

  w.server.group(chat_id).requests.push(
    { jid: "900000000000013@lid", phone_number: jid(CAT), request_time: String(NOW) },
    { jid: "900000000000014@lid", phone_number: jid(DAN) },
  );
  const group = await call(w.mcp, "whatsapp_get_group", { chat_id });
  assert.equal(group.json.member_count, 3);
  assert.deepEqual(group.json.pending_requests[0], {
    jid: "900000000000013@lid",
    phone_number: CAT,
    name: null,
    requested_at: NOW,
  });
  const approved = await call(w.mcp, "whatsapp_review_join_requests", {
    chat_id,
    requesters: [CAT, ANN, EVE],
    decision: "approve",
  });
  assert.deepEqual(
    Object.fromEntries(approved.json.results.map((r: any) => [r.requester, r.status])),
    { [CAT]: "approved", [ANN]: "already_member", [EVE]: "no_pending_request" },
  );
  assert.equal(approved.json.still_pending, 1);
  const rejected = await call(w.mcp, "whatsapp_review_join_requests", {
    chat_id,
    requesters: ["900000000000014@lid"],
    decision: "reject",
  });
  assert.deepEqual(statuses(rejected.json), ["rejected"]);
  assert.equal(w.server.group(chat_id).participants.length, 4);

  const revoked = await call(w.mcp, "whatsapp_revoke_group_invite", {
    chat_id,
    invite_link: invite.json.invite_link,
  });
  assert.equal(revoked.json.revoked, true);
  assert.notEqual(revoked.json.invite_link, invite.json.invite_link);
});

// --- the switch ------------------------------------------------------------------------------------

test("with the switch off every write refuses and nothing reaches WhatsApp; the read works", async () => {
  const w = await world({ enabled: false });
  const chat_id = w.server.make("Existing");
  const writes: [string, Record<string, unknown>][] = [
    ["whatsapp_create_group", { name: "New" }],
    ["whatsapp_update_group", { chat_id, name: "New" }],
    ["whatsapp_add_group_members", { chat_id, phone_numbers: [ANN] }],
    ["whatsapp_set_group_admin", { chat_id, member: ANN }],
    ["whatsapp_review_join_requests", { chat_id, requesters: [ANN], decision: "approve" }],
    ["whatsapp_get_group_invite", { chat_id }],
    ["whatsapp_revoke_group_invite", { chat_id, invite_link: "https://chat.whatsapp.com/CODE1aaaaaaaa" }],
    ["whatsapp_pin_message", { chat_id, message_id: "X" }],
  ];
  // Every group tool that is not a read is in that list. These two are not group tools.
  const posts = ["whatsapp_send_message", "whatsapp_delete_message"];
  const readonly = new Set(toolNames(["readonly"]));
  assert.deepEqual(
    toolNames(["readwrite"]).filter((n) => !readonly.has(n) && !posts.includes(n)).sort(),
    writes.map(([n]) => n).sort(),
  );
  for (const [name, args] of writes) {
    const res = await call(w.mcp, name, args);
    assert.equal(res.isError, true, name);
    assert.match(res.text, /WHATSAPP_GROUP_ADMIN_ENABLED/, name);
  }
  assert.deepEqual(w.server.calls, []);
  const read = await call(w.mcp, "whatsapp_get_group", { chat_id });
  assert.equal(read.json.name, "Existing");
  assert.equal(read.json.group_admin_enabled, false);
});

test("only the literal true turns the switch on", () => {
  const env = (value?: string) => ({
    WHATSAPP_STATE_ENCRYPTION_KEY: "a".repeat(64),
    STRAD_STATE_GCS_BUCKET: "b",
    STRAD_STATE_GCS_CLIENT_EMAIL: "e",
    STRAD_STATE_GCS_PRIVATE_KEY: "k",
    ...(value === undefined ? {} : { [ENV.groupAdmin]: value }),
  });
  assert.equal(loadConfig(env("true")).groupAdminEnabled, true);
  for (const v of [undefined, "", "1", "TRUE", "yes", "false"]) {
    assert.equal(loadConfig(env(v)).groupAdminEnabled, false, String(v));
  }
});

// --- creating once -----------------------------------------------------------------------------------

test("creating the same name twice, or twice at once, makes one group", async () => {
  const w = await world();
  const args = { name: "Garden party", who_can_send: "admins" };
  const [a, b] = await Promise.all([
    call(w.mcp, "whatsapp_create_group", args),
    call(w.mcp, "whatsapp_create_group", args),
  ]);
  assert.deepEqual([a.json.created, b.json.created].sort(), [false, true]);
  assert.equal(a.json.group.chat_id, b.json.group.chat_id);
  assert.equal(w.server.groups.size, 1);
  assert.equal(w.sent("create").length, 1);
});

test("a create whose answer was lost is found again, not repeated", async () => {
  const w = await world();
  w.server.lose.set("create", "after");
  const res = await call(w.mcp, "whatsapp_create_group", { name: "Garden party", description: "Hi" });
  assert.equal(res.json.created, true);
  assert.equal(res.json.group.description, "Hi");
  assert.equal(w.server.groups.size, 1);
});

test("a create nobody can confirm blocks a second one, across a restart, until it is safe", async () => {
  const blobs = new MemoryBlobStore();
  const w = await world({ blobs });
  w.server.lose.set("create", "before");
  const lost = await call(w.mcp, "whatsapp_create_group", { name: "Garden party" });
  assert.equal(lost.isError, true);
  assert.match(lost.text, /may or may not exist/);
  await w.close();

  w.fake.autoOpen = true;
  const again = await world({ blobs, cfg: w.cfg, fake: w.fake });
  const early = await call(again.mcp, "whatsapp_create_group", { name: "Garden party" });
  assert.match(early.text, /making it now could leave two/);
  assert.equal(w.server.groups.size, 0);
  assert.match(early.text, /Call again in 1800s/);
  // Past `pendingCreateMs` and inside the gap, it still says what became of the create.
  again.time.ms += 6 * 60_000;
  const later = await call(again.mcp, "whatsapp_create_group", { name: "Garden party" });
  assert.match(later.text, /making it now could leave two/);
  assert.match(later.text, /Call again in 1440s/);
  again.time.ms += 1_440_000;
  const late = await call(again.mcp, "whatsapp_create_group", { name: "Garden party" });
  assert.equal(late.json.created, true);
  assert.equal(w.server.groups.size, 1);
});

test("a retry finishes the setup of a group this bridge made", async () => {
  const w = await world();
  w.server.refuse.set("setting", 500);
  const args = { name: "Garden party", who_can_send: "admins", approve_new_members: true };
  const first = await call(w.mcp, "whatsapp_create_group", args);
  assert.deepEqual(first.json.settings.map((s: any) => s.status), ["failed", "changed"]);
  const second = await call(w.mcp, "whatsapp_create_group", args);
  assert.equal(second.json.created, false);
  assert.deepEqual(second.json.settings.map((s: any) => s.status), ["changed", "unchanged"]);
  assert.equal(second.json.group.settings.who_can_send, "admins");
});

test("a group of that name somebody else made is returned and not touched", async () => {
  const w = await world();
  const id = w.server.make("Garden party", jid(BOB));
  w.server.join(id, SELF_PN, "admin");
  const res = await call(w.mcp, "whatsapp_create_group", { name: "Garden party", who_can_send: "admins" });
  assert.equal(res.json.created, false);
  assert.equal(res.json.group.chat_id, id);
  assert.match(res.json.note, /no record of creating it/);
  assert.equal(w.server.group(id).announce, false);
});

test("no group list, no create: an unanswered list is not an empty one", async () => {
  const w = await world();
  w.server.listTimeouts = 1;
  const res = await call(w.mcp, "whatsapp_create_group", { name: "Garden party" });
  assert.equal(res.isError, true);
  assert.match(res.text, /Nothing was created/);
  assert.equal(w.sent("create").length, 0);
});

test("a refused create leaves nothing pending, and creates are capped per day", async () => {
  const w = await world();
  w.server.refuse.set("create", 406);
  const refused = await call(w.mcp, "whatsapp_create_group", { name: "G0" });
  assert.match(refused.text, /406/);
  // The refused one counts: it reached WhatsApp.
  for (let i = 0; i < 4; i++) {
    w.time.ms += DEFAULT_GROUP_LIMITS.createGapMs;
    assert.equal((await call(w.mcp, "whatsapp_create_group", { name: `G${i}` })).json.created, true);
  }
  w.time.ms += DEFAULT_GROUP_LIMITS.createGapMs;
  const sixth = await call(w.mcp, "whatsapp_create_group", { name: "G5" });
  assert.match(sixth.text, /5 groups were already created or tried/);
  // The first of the five was 2.5 hours ago.
  assert.match(sixth.text, /Call again in 77400s/);
  assert.equal(w.sent("create").length, 5);
  const long = await call(w.mcp, "whatsapp_create_group", { name: "x".repeat(101) });
  assert.match(long.text, /1 to 100 characters/);
});

test("a create that never left this process does not hold back the retry", async () => {
  const blobs = new MemoryBlobStore();
  const w = await world({ blobs });
  await new Promise((r) => setTimeout(r, 30)); // the flushes pairing started
  // The socket drops while the attempt is being saved, just before the send.
  const write = blobs.write.bind(blobs);
  let dropped = false;
  blobs.write = async (...args) => {
    const generation = await write(...args);
    if (!dropped && args[0].endsWith("index.bin")) {
      dropped = true;
      w.fake.autoOpen = true;
      w.fake.latest().close(428);
    }
    return generation;
  };
  const unsent = await call(w.mcp, "whatsapp_create_group", { name: "Garden party" });
  assert.equal(dropped, true);
  assert.match(unsent.text, /The group was not created/);
  assert.equal(w.sent("create").length, 0);
  await waitFor(async () => (await call(w.mcp, "whatsapp_status")).json?.connected === true);
  const retry = await call(w.mcp, "whatsapp_create_group", { name: "Garden party" });
  assert.equal(retry.json?.created, true, retry.text);
});

test("four creates in 86 seconds: only the first reaches WhatsApp, across a restart", async () => {
  // The pace at which a real account was logged out on 2026-12-24.
  const blobs = new MemoryBlobStore();
  const w = await world({ blobs });
  const start = w.time.ms;
  const at = async (seconds: number, name: string) => {
    w.time.ms = start + seconds * 1000;
    return call(w.mcp, "whatsapp_create_group", { name });
  };
  const first = await at(0, "One");
  assert.equal(first.json.created, true);
  for (const [seconds, name] of [[27, "Two"], [56, "Three"], [86, "Four"]] as const) {
    const res = await at(seconds, name);
    assert.equal(res.isError, true, `${name} was created ${seconds}s after the first`);
    assert.match(res.text, /30 minutes between new groups.*Call again in 17\d\ds/);
  }
  assert.equal(w.sent("create").length, 1);
  // The group that exists is still found and set up at once.
  const retry = await at(90, "One");
  assert.equal(retry.json.created, false);
  assert.equal(retry.json.chat_id, first.json.chat_id);
  await w.close();

  w.fake.autoOpen = true;
  const r = await world({ blobs, cfg: w.cfg, fake: w.fake });
  r.time.ms = start + 100_000;
  assert.equal((await call(r.mcp, "whatsapp_create_group", { name: "Two" })).isError, true);
  r.time.ms = start + DEFAULT_GROUP_LIMITS.createGapMs;
  assert.equal((await call(r.mcp, "whatsapp_create_group", { name: "Two" })).json.created, true);
});

// --- changing a group ----------------------------------------------------------------------------------

test("update sends only what differs, and does not call a silent timeout a success", async () => {
  const w = await world();
  const chat_id = w.server.make("Old");
  w.server.lose.set("approval", "before");
  const res = await call(w.mcp, "whatsapp_update_group", {
    chat_id,
    name: "New",
    who_can_send: "everyone",
    who_can_add_members: "admins",
    approve_new_members: true,
  });
  assert.deepEqual(
    Object.fromEntries(res.json.settings.map((s: any) => [s.setting, s.status])),
    {
      name: "changed",
      who_can_send: "unchanged",
      who_can_add_members: "changed",
      approve_new_members: "unconfirmed",
    },
  );
  assert.equal(w.sent("setting").length, 0);
  assert.equal(res.json.group.name, "New");
  const cleared = await call(w.mcp, "whatsapp_update_group", { chat_id, description: "" });
  assert.deepEqual(cleared.json.settings, [{ setting: "description", status: "unchanged" }]);
  assert.match((await call(w.mcp, "whatsapp_update_group", { chat_id })).text, /Nothing to change/);
  assert.match(
    (await call(w.mcp, "whatsapp_update_group", { chat_id, who_can_send: "nobody" })).text,
    /must be "admins" or "everyone"/,
  );
});

test("a write to a group this account does not run is refused before it is sent", async () => {
  const w = await world();
  const chat_id = w.server.make("Theirs", jid(BOB));
  w.server.join(chat_id, SELF_PN);
  for (const [name, args] of [
    ["whatsapp_update_group", { chat_id, name: "Mine" }],
    ["whatsapp_add_group_members", { chat_id, phone_numbers: [ANN] }],
    ["whatsapp_get_group_invite", { chat_id }],
  ] as const) {
    assert.match((await call(w.mcp, name, args)).text, /a member, not an admin/, name);
  }
  assert.deepEqual(w.server.calls, []);
  const read = await call(w.mcp, "whatsapp_get_group", { chat_id });
  assert.equal(read.json.pending_requests, null);
  assert.match(
    (await call(w.mcp, "whatsapp_get_group", { chat_id: jid(ANN) })).text,
    /is not a group/,
  );
});

// --- adding people ----------------------------------------------------------------------------------------

test("each person gets their own answer, and a refusal is not repeated", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  w.server.join(chat_id, jid(ANN));
  w.server.addAnswers.set(jid(BOB), "403");
  w.server.addAnswers.set(jid(CAT), "408");
  w.server.notOnWhatsApp.add(jid(DAN));
  const args = { chat_id, phone_numbers: [ANN, BOB, CAT, DAN, EVE] };
  const res = await call(w.mcp, "whatsapp_add_group_members", args);
  assert.deepEqual(statuses(res.json), [
    "already_member",
    "invite_needed",
    "recently_left",
    "not_on_whatsapp",
    "added",
  ]);
  assert.match(res.json.results[1].detail, /whatsapp_get_group_invite/);
  assert.equal(res.json.adds_left_today, 16);
  const adds = w.sent("add").length;
  const again = await call(w.mcp, "whatsapp_add_group_members", args);
  assert.deepEqual(statuses(again.json), [
    "already_member",
    "invite_needed",
    "recently_left",
    // Not settled (the number may have been registered since), so it asks again.
    "not_on_whatsapp",
    "already_member",
  ]);
  assert.equal(w.sent("add").length, adds);
});

test("somebody who left after being added is not added back", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [ANN] });
  const g = w.server.group(chat_id);
  g.participants = g.participants.filter((p) => p.id !== jid(ANN));
  const res = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [ANN] });
  assert.deepEqual(statuses(res.json), ["left_after_add"]);
  assert.equal(w.sent("add").length, 1);
});

test("an unanswered add is settled by looking at the group", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  w.server.lose.set("add", "after");
  const landed = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [ANN] });
  assert.deepEqual(statuses(landed.json), ["added"]);
  w.server.lose.set("add", "before");
  const lost = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [BOB] });
  assert.deepEqual(statuses(lost.json), ["unknown"]);
  const retry = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [BOB] });
  assert.deepEqual(statuses(retry.json), ["added"]);
  assert.equal(w.server.group(chat_id).participants.length, 3);
});

test("a group that addresses people by LID: members are recognised by phone number", async () => {
  const w = await world();
  w.server.lids.set(jid(ANN), "900000000000011@lid");
  const chat_id = w.server.make("G", SELF_LID);
  const first = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [ANN] });
  assert.deepEqual(statuses(first.json), ["added"]);
  // WhatsApp stops disclosing the number: the bridge still knows who it is.
  delete w.server.group(chat_id).participants[1]!.phoneNumber;
  const again = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [ANN] });
  assert.deepEqual(statuses(again.json), ["already_member"]);
  const promoted = await call(w.mcp, "whatsapp_set_group_admin", { chat_id, member: ANN });
  assert.equal(promoted.json.member.jid, "900000000000011@lid");
});

test("adds are spaced, and capped per ten minutes, hour and day, across a restart", async () => {
  const blobs = new MemoryBlobStore();
  const w = await world({ blobs });
  const chat_id = w.server.make("G");
  const people = (from: number, n: number) =>
    Array.from({ length: n }, (_, i) => `+155511100${String(from + i).padStart(2, "0")}`);
  const first = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: people(0, 5) });
  assert.deepEqual(new Set(statuses(first.json)), new Set(["added"]));
  assert.equal(w.time.slept.filter((ms) => ms >= DEFAULT_GROUP_LIMITS.addGapMs - 1_500).length, 4);

  const capped = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: people(5, 2) });
  assert.equal(capped.isError, false);
  assert.deepEqual(statuses(capped.json), ["not_attempted", "not_attempted"]);
  assert.match(capped.json.stopped_reason, /5 people in ten minutes, 10 an hour and 20 a day/);
  assert.ok(capped.json.retry_after_seconds > 0 && capped.json.retry_after_seconds <= 600);
  await w.close();

  // A redeploy does not hand out a fresh allowance.
  w.fake.autoOpen = true;
  const r = await world({ blobs, cfg: w.cfg, fake: w.fake });
  r.time.ms = w.time.ms;
  const add = (from: number, n: number) =>
    call(r.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: people(from, n) });
  assert.deepEqual(statuses((await add(5, 1)).json), ["not_attempted"]);
  r.time.ms += 601_000;
  assert.equal((await add(5, 5)).json.adds_left_today, 10);
  r.time.ms += 601_000;
  assert.deepEqual(statuses((await add(10, 1)).json), ["not_attempted"]); // the hour
  r.time.ms += 3_600_000;
  await add(10, 5);
  r.time.ms += 601_000;
  assert.equal((await add(15, 5)).json.adds_left_today, 0);
  r.time.ms += 3_600_000;
  const day = await add(20, 1);
  assert.deepEqual(statuses(day.json), ["not_attempted"]); // the day
  assert.ok(day.json.retry_after_seconds > 3_600);
  assert.equal(w.sent("add").length, 20);
});

test("WhatsApp's own rate limit stops the call and every later write, but not a revoke", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  w.server.addAnswers.set(jid(BOB), "429");
  const res = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [ANN, BOB, CAT] });
  assert.deepEqual(statuses(res.json), ["added", "failed", "not_attempted"]);
  assert.match(res.json.stopped_reason, /rate-limited/);
  assert.equal(res.json.retry_after_seconds, DEFAULT_GROUP_LIMITS.cooldownMs / 1000);
  for (const [name, args] of [
    ["whatsapp_add_group_members", { chat_id, phone_numbers: [DAN] }],
    ["whatsapp_create_group", { name: "Another" }],
    ["whatsapp_update_group", { chat_id, name: "X" }],
  ] as const) {
    assert.match((await call(w.mcp, name, args)).text, /rate-limited this account/, name);
  }
  const link = await call(w.mcp, "whatsapp_get_group_invite", { chat_id });
  const revoked = await call(w.mcp, "whatsapp_revoke_group_invite", {
    chat_id,
    invite_link: link.json.invite_link,
  });
  assert.equal(revoked.json.revoked, true);
  w.time.ms += DEFAULT_GROUP_LIMITS.cooldownMs + 1;
  const after = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [DAN] });
  assert.deepEqual(statuses(after.json), ["added"]);
});

test("a 429 on a setting stops the rest of that call", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  w.server.refuse.set("setting", 429);
  const res = await call(w.mcp, "whatsapp_update_group", {
    chat_id,
    who_can_send: "admins",
    approve_new_members: true,
  });
  assert.deepEqual(res.json.settings.map((s: any) => s.status), ["failed", "not_attempted"]);
  assert.equal(w.sent("approval").length, 0);
});

test("a number without a country code, a sixth person, and a non-number are refused unsent", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  const add = (phone_numbers: unknown) =>
    call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers });
  for (const bad of ["5550000011", "+0555000001", "00155500000", "Ann", "+1555"]) {
    assert.match((await add([ANN, bad])).text, /is not a full phone number/, bad);
  }
  assert.match((await add([ANN, BOB, CAT, DAN, EVE, FAY])).text, /1 to 5 phone numbers/);
  assert.match((await add([])).text, /non-empty array/);
  assert.match((await add(ANN)).text, /non-empty array/);
  assert.deepEqual(w.server.calls, []);
});

test("no record, no add: a store that is down stops the call before WhatsApp hears of anyone", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  await call(w.mcp, "whatsapp_get_group", { chat_id });
  const bridge = w.created.bridge()!;
  const flush = bridge.flush.bind(bridge);
  bridge.flush = () => Promise.reject(new Error("bucket is down"));
  const res = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [ANN, BOB] });
  assert.deepEqual(statuses(res.json), ["not_attempted", "not_attempted"]);
  assert.match(res.json.stopped_reason, /bucket is down/);
  assert.deepEqual(w.server.calls, []);
  bridge.flush = flush;
});

test("logout forgets the group record with everything else", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [ANN] });
  const admin = await w.created.bridge()!.groups();
  assert.equal(admin.snapshot().adds.length, 1);
  await call(w.mcp, "whatsapp_logout");
  assert.deepEqual(admin.snapshot(), {
    adds: [],
    cooldown_until: 0,
    create_attempts: [],
    creates: [],
    people: [],
  });
  const res = await call(w.mcp, "whatsapp_get_group", { chat_id });
  assert.match(res.text, /No WhatsApp account is paired/);
});

// --- admins, requests, links, pins ----------------------------------------------------------------------------

test("admin: idempotent, refuses self and creator, and believes the group over the answer", async () => {
  const w = await world();
  const chat_id = w.server.make("G", jid(BOB));
  w.server.join(chat_id, SELF_PN, "admin");
  w.server.join(chat_id, jid(ANN));
  const set = (member: string, admin?: boolean) =>
    call(w.mcp, "whatsapp_set_group_admin", { chat_id, member, ...(admin === undefined ? {} : { admin }) });
  w.server.lose.set("promote", "after");
  assert.equal((await set(ANN)).json.changed, true);
  assert.equal((await set(ANN, true)).json.changed, false);
  w.server.lose.set("demote", "before");
  assert.match((await set(ANN, false)).text, /still shows .* as an admin/);
  assert.equal((await set(jid(ANN), false)).json.member.role, "member");
  assert.match((await set("+15550000001", false)).text, /own admin rights/);
  assert.match((await set(BOB, false)).text, /creator/);
  assert.match((await set(EVE)).text, /is not a member/);
});

test("an unanswered approval is settled by who is still waiting", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  w.server.group(chat_id).requests.push({ jid: jid(ANN) }, { jid: jid(BOB) });
  const review = (requesters: string[]) =>
    call(w.mcp, "whatsapp_review_join_requests", { chat_id, requesters, decision: "approve" });
  w.server.lose.set("approve", "after");
  assert.deepEqual(statuses((await review([ANN])).json), ["approved"]);
  w.server.lose.set("approve", "before");
  assert.deepEqual(statuses((await review([BOB])).json), ["unknown"]);
  w.server.refuse.set("approve", 403);
  assert.deepEqual(statuses((await review([BOB])).json), ["failed"]);
  assert.deepEqual(statuses((await review([BOB])).json), ["approved"]);
  const bad = await call(w.mcp, "whatsapp_review_join_requests", {
    chat_id,
    requesters: [BOB],
    decision: "maybe",
  });
  assert.match(bad.text, /"approve" or "reject"/);
});

test("revoking twice does not kill the replacement link", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  const invite_link = (await call(w.mcp, "whatsapp_get_group_invite", { chat_id })).json.invite_link;
  const revoke = () => call(w.mcp, "whatsapp_revoke_group_invite", { chat_id, invite_link });
  w.server.lose.set("revoke", "before");
  assert.match((await revoke()).text, /NOT revoked/);
  w.server.lose.set("revoke", "after");
  const first = await revoke();
  assert.equal(first.json.revoked, true);
  const second = await revoke();
  assert.equal(second.json.revoked, false);
  assert.equal(second.json.invite_link, first.json.invite_link);
  assert.equal(w.sent("revoke").length, 2);
});

test("pin: unpin, durations, and a message the bridge does not have", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  // Reading the group is what introduces it to the chat list.
  await call(w.mcp, "whatsapp_get_group", { chat_id });
  const { id } = (await call(w.mcp, "whatsapp_send_message", { chat_id, text: "Hi" })).json;
  const pin = (args: Record<string, unknown>) =>
    call(w.mcp, "whatsapp_pin_message", { chat_id, message_id: id, ...args });
  await pin({ duration: "24h" });
  const off = await pin({ pinned: false });
  assert.equal(off.json.pinned_until, null);
  assert.deepEqual(w.fake.latest().pins.map((p) => [p.content.type, p.content.time]), [[1, 86_400], [2, undefined]]);
  assert.match((await pin({ message_id: "NOPE" })).text, /not a message this bridge has buffered/);
  assert.match((await pin({ duration: "forever" })).text, /"24h" or "7d" or "30d"/);
});

// --- against real Baileys ------------------------------------------------------------------------------------------

test("refusalCode reads the error real Baileys throws for a refused query", async () => {
  const { assertNodeErrorFree } = await loadBaileys();
  const refused = (code: string, text: string) => {
    try {
      assertNodeErrorFree({
        tag: "iq",
        attrs: { type: "error" },
        content: [{ tag: "error", attrs: { code, text } }],
      });
    } catch (err) {
      return err;
    }
    throw new Error("did not throw");
  };
  assert.equal(refusalCode(refused("403", "forbidden")), 403);
  assert.equal(refusalCode(refused("429", "rate-overlimit")), 429);
  // Not refusals: the write may have been applied.
  assert.equal(refusalCode(new Error("Connection Closed")), undefined);
  assert.equal(
    refusalCode(Object.assign(new Error("Timed Out"), { output: { statusCode: 408 } })),
    undefined,
  );
});

test("the strict group list: an unanswered query rejects, an empty answer is empty", async () => {
  const answer = (content: unknown) => async () => ({ tag: "iq", attrs: { type: "result" }, content });
  assert.deepEqual(
    await listGroupsStrict(
      answer([{ tag: "groups", attrs: {}, content: [{ tag: "group", attrs: { id: "1203", subject: "G" } }] }]),
    ),
    [{ id: "1203@g.us", subject: "G" }],
  );
  assert.deepEqual(await listGroupsStrict(answer([{ tag: "groups", attrs: {} }])), []);
  const rejects = async (work: Promise<unknown>) => {
    let message = "";
    await work.catch((err: Error) => (message = err.message));
    assert.match(message, /did not answer/);
  };
  await rejects(listGroupsStrict(async () => undefined));
  await rejects(listGroupsStrict(answer([])));
  const waiting = answer([
    {
      tag: "membership_approval_requests",
      attrs: {},
      content: [{ tag: "membership_approval_request", attrs: { jid: "9@lid" } }],
    },
  ]);
  assert.deepEqual(await listJoinRequestsStrict(waiting, "1203@g.us"), [{ jid: "9@lid" }]);
  await rejects(listJoinRequestsStrict(async () => undefined, "1203@g.us"));
  await rejects(listJoinRequestsStrict(answer([]), "1203@g.us"));
});

test("the strict queries send the nodes the pinned Baileys sends", async () => {
  const flat = (text: string) => text.replace(/["']/g, "").replace(/\s+/g, "");
  const source = flat(
    readFileSync(new URL("../../node_modules/baileys/lib/Socket/groups.js", import.meta.url), "utf8"),
  );
  let sent: any;
  const capture = async (node: unknown) => void (sent = node);
  await listGroupsStrict(capture).catch(() => {});
  const inner = sent.content[0];
  assert.deepEqual(sent.attrs, { to: "@g.us", xmlns: "w:g2", type: "get" });
  assert.include(source, "attrs:{to:@g.us,xmlns:w:g2,type:get}");
  assert.include(source, `content:[${flat(JSON.stringify(inner))}]`);
  await listJoinRequestsStrict(capture, "1203@g.us").catch(() => {});
  assert.include(source, `groupQuery(jid,get,[${flat(JSON.stringify(sent.content[0]))}])`);
});

// --- what the review found ------------------------------------------------------------------------------------------

test("an approval WhatsApp never answered is not called approved, and no answer is not nobody", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  w.server.group(chat_id).requests.push({ jid: jid(ANN) });
  const review = () =>
    call(w.mcp, "whatsapp_review_join_requests", { chat_id, requesters: [ANN], decision: "approve" });
  w.server.lose.set("approve", "before");
  w.server.failReads.set("requests", { how: "lost", skip: 1 });
  const lost = await review();
  assert.deepEqual(statuses(lost.json), ["unknown"]);
  assert.equal(lost.json.still_pending, null);
  w.server.failReads.set("requests", { how: "lost" });
  assert.equal((await call(w.mcp, "whatsapp_get_group", { chat_id })).json.pending_requests, null);
  w.server.failReads.set("requests", { how: "lost" });
  assert.match((await review()).text, /Could not list the join requests/);
  // Withdrawn while the approve was in flight: gone from the list, not in the group.
  w.server.lose.set("approve", "before");
  const socket = w.fake.latest();
  const update = socket.groupRequestParticipantsUpdate.bind(socket);
  socket.groupRequestParticipantsUpdate = async (...args) => {
    const answer = await update(...args);
    w.server.group(chat_id).requests = [];
    return answer;
  };
  assert.deepEqual(statuses((await review()).json), ["unknown"]);
});

test("creating a name that a group had before does not touch that group", async () => {
  const w = await world();
  const first = await call(w.mcp, "whatsapp_create_group", { name: "Party" });
  const chat_id = first.json.chat_id;
  // Renamed on a phone: the bridge's record still has the old name.
  w.server.group(chat_id).subject = "Party 2026";
  const args = { name: "Party", description: "New", who_can_send: "admins" };
  const again = await call(w.mcp, "whatsapp_create_group", args);
  assert.equal(again.json.created, false);
  assert.match(again.json.note, /is called "Party 2026" today/);
  assert.equal(w.server.group(chat_id).announce, false);
  assert.equal(w.server.group(chat_id).desc, undefined);
  // Renamed through the tool: the old name is free again.
  await call(w.mcp, "whatsapp_update_group", { chat_id, name: "Party 2027" });
  w.time.ms += DEFAULT_GROUP_LIMITS.createGapMs;
  const fresh = await call(w.mcp, "whatsapp_create_group", args);
  assert.equal(fresh.json.created, true);
  assert.notEqual(fresh.json.chat_id, chat_id);
  assert.equal(w.server.group(chat_id).announce, false);
});

test("an unconfirmed create does not claim somebody else's group of that name", async () => {
  const w = await world();
  w.server.lose.set("create", "before");
  await call(w.mcp, "whatsapp_create_group", { name: "Family" });
  const theirs = w.server.make("Family", jid(BOB));
  w.server.join(theirs, SELF_PN, "admin");
  const res = await call(w.mcp, "whatsapp_create_group", { name: "Family", description: "Ours" });
  assert.equal(res.json.created, false);
  assert.match(res.json.note, /no record of creating it/);
  assert.equal(w.server.group(theirs).desc, undefined);
});

test("a number WhatsApp files under another form is the same person throughout", async () => {
  const w = await world();
  const chat_id = w.server.make("G", SELF_LID);
  const filed = "551155550011@s.whatsapp.net";
  const given = "+5511955550011";
  w.server.canonical.set(jid(given), filed);
  w.server.lids.set(filed, "900000000000055@lid");
  const add = () => call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [given] });
  assert.deepEqual(statuses((await add()).json), ["added"]);
  assert.deepEqual(statuses((await add()).json), ["already_member"]);
  const promoted = await call(w.mcp, "whatsapp_set_group_admin", { chat_id, member: given });
  assert.equal(promoted.json.member.phone_number, "+551155550011");
});

test("a write that landed says so when only the read after it fails", async () => {
  const w = await world();
  w.server.failReads.set("metadata", { how: "lost" });
  const made = await call(w.mcp, "whatsapp_create_group", { name: "G" });
  assert.equal(made.isError, false, made.text);
  assert.equal(made.json.created, true);
  assert.equal(made.json.group, null);
  assert.match(made.json.note, /could not be read back/);
  const chat_id = made.json.chat_id;
  w.server.join(chat_id, jid(ANN));
  w.server.failReads.set("metadata", { how: "lost", skip: 1 });
  const promoted = await call(w.mcp, "whatsapp_set_group_admin", { chat_id, member: ANN });
  assert.equal(promoted.json.changed, true);
  w.server.failReads.set("metadata", { how: "lost", skip: 1 });
  w.server.lose.set("demote", "after");
  const unsure = await call(w.mcp, "whatsapp_set_group_admin", { chat_id, member: ANN, admin: false });
  assert.match(unsure.text, /may or may not have changed/);
  w.server.failReads.set("metadata", { how: "lost", skip: 3 });
  const updated = await call(w.mcp, "whatsapp_update_group", { chat_id, name: "H" });
  assert.equal(updated.json.group, null);
  assert.deepEqual(updated.json.settings, [{ setting: "name", status: "changed" }]);
});

test("a rate limit on a read, a pin, a promote or an approval stops writes too", async () => {
  const cases: [string, (w: Awaited<ReturnType<typeof world>>, chat_id: string) => Promise<unknown>][] = [
    ["read", (w, chat_id) => {
      w.server.failReads.set("metadata", { how: 429 });
      return call(w.mcp, "whatsapp_get_group", { chat_id });
    }],
    ["pin", async (w, chat_id) => {
      await call(w.mcp, "whatsapp_get_group", { chat_id });
      const { id } = (await call(w.mcp, "whatsapp_send_message", { chat_id, text: "Hi" })).json;
      w.server.refuse.set("pin", 429);
      const res = await call(w.mcp, "whatsapp_pin_message", { chat_id, message_id: id });
      assert.match(res.text, /Do not repeat this now/);
    }],
    ["promote", (w, chat_id) => {
      w.server.join(chat_id, jid(ANN));
      w.fake.latest().groupParticipantsUpdate = async () => [{ status: "429", jid: jid(ANN) }];
      return call(w.mcp, "whatsapp_set_group_admin", { chat_id, member: ANN });
    }],
    ["approve", (w, chat_id) => {
      w.server.group(chat_id).requests.push({ jid: jid(ANN) });
      w.fake.latest().groupRequestParticipantsUpdate = async () => [{ status: "429", jid: jid(ANN) }];
      return call(w.mcp, "whatsapp_review_join_requests", { chat_id, requesters: [ANN], decision: "approve" });
    }],
  ];
  for (const [name, limit] of cases) {
    const w = await world();
    const chat_id = w.server.make("G");
    await limit(w, chat_id);
    const next = await call(w.mcp, "whatsapp_update_group", { chat_id, name: "X" });
    assert.match(next.text, /rate-limited this account/, name);
    assert.equal((await call(w.mcp, "whatsapp_get_group", { chat_id })).json.adds_left_today, 0, name);
  }
});

test("another group's live link is not called dead", async () => {
  const w = await world();
  const [a, b] = [w.server.make("A"), w.server.make("B")];
  const { invite_link } = (await call(w.mcp, "whatsapp_get_group_invite", { chat_id: a })).json;
  const res = await call(w.mcp, "whatsapp_revoke_group_invite", { chat_id: b, invite_link });
  assert.equal(res.json.revoked, false);
  assert.match(res.json.note, /ANOTHER group's/);
});

test("somebody seen in the group is not added back after they leave", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  const add = () => call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [ANN] });
  w.server.lose.set("add", "after");
  w.server.failReads.set("metadata", { how: "lost", skip: 1 });
  assert.deepEqual(statuses((await add()).json), ["unknown"]);
  assert.deepEqual(statuses((await add()).json), ["already_member"]);
  const g = w.server.group(chat_id);
  g.participants = g.participants.filter((p) => p.id !== jid(ANN));
  assert.deepEqual(statuses((await add()).json), ["left_after_add"]);
});

test("a logout during an add writes nobody's number back", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  const socket = w.fake.latest();
  const lookup = socket.onWhatsApp.bind(socket);
  let loggedOut: Promise<unknown> | undefined;
  socket.onWhatsApp = async (...jids) => {
    loggedOut = call(w.mcp, "whatsapp_logout");
    await loggedOut;
    return lookup(...jids);
  };
  const res = await call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [ANN, BOB] });
  await loggedOut;
  assert.equal(res.json.results[1].status, "not_attempted");
  assert.equal(w.sent("add").length, 0);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual((await w.blobs.list("whatsapp/")).filter((n) => !n.endsWith("lease.json")), []);
});

test("a hung query is given up on, and work queued behind it too long is dropped unsent", async () => {
  const time = { ms: 0 };
  const said: string[] = [];
  const never = new Promise<never>(() => {});
  const server = new FakeGroupServer();
  const chat_id = server.make("G");
  const socket = {
    groupMetadata: async () => structuredClone(server.group(chat_id)),
    groupUpdateSubject: async () => {
      said.push("subject");
      time.ms += 31_000;
      return never;
    },
  } as unknown as WaSocket;
  const groups = new GroupAdmin(
    {
      enabled: true,
      socket: () => socket,
      self: () => ({ jid: SELF_PN, lid: SELF_LID }),
      clock: () => time.ms,
      sleep: async (ms) => void (time.ms += ms),
      persist: async () => {},
      learnGroup: () => {},
      learnLid: () => {},
      phoneOf: () => undefined,
      nameOf: () => undefined,
    },
    { ...DEFAULT_GROUP_LIMITS, askTimeoutMs: 20 },
  );
  const first = groups.update(chat_id, { name: "X" });
  const second = groups.update(chat_id, { name: "Y" }).catch((err: Error) => err.message);
  assert.deepEqual((await first).settings.map((r) => r.status), ["unconfirmed"]);
  assert.match(String(await second), /dropped before anything was sent/);
  assert.deepEqual(said, ["subject"]);
});

test("an answer under the person's other address still counts, for and against", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  const lid = "900000000000011@lid";
  const review = () =>
    call(w.mcp, "whatsapp_review_join_requests", { chat_id, requesters: [ANN], decision: "approve" });
  w.server.group(chat_id).requests.push({ jid: lid, phone_number: jid(ANN) });
  const socket = w.fake.latest();
  socket.groupRequestParticipantsUpdate = async () => [{ jid: jid(ANN), status: "403" }];
  assert.deepEqual(statuses((await review()).json), ["failed"]);
  socket.groupRequestParticipantsUpdate = async () => [{ jid: jid(ANN), status: "200" }];
  assert.deepEqual(statuses((await review()).json), ["approved"]);
  // An answer about nobody asked for is settled by the group itself.
  socket.groupRequestParticipantsUpdate = async () => {
    w.server.group(chat_id).requests = [];
    w.server.join(chat_id, jid(ANN));
    return [{ jid: "900000000000099@lid", status: "200" }];
  };
  assert.deepEqual(statuses((await review()).json), ["approved"]);
});

test("an unanswered reject is not claimed when somebody else let them in", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  w.server.group(chat_id).requests.push({ jid: jid(ANN) });
  w.fake.latest().groupRequestParticipantsUpdate = async () => {
    w.server.group(chat_id).requests = [];
    w.server.join(chat_id, jid(ANN));
    return [];
  };
  const res = await call(w.mcp, "whatsapp_review_join_requests", {
    chat_id,
    requesters: [ANN],
    decision: "reject",
  });
  assert.deepEqual(statuses(res.json), ["unknown"]);
});

test("a 409 is remembered as having been in the group", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  const add = () => call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [ANN] });
  w.server.addAnswers.set(jid(ANN), "409");
  assert.deepEqual(statuses((await add()).json), ["already_member"]);
  w.server.addAnswers.clear();
  assert.deepEqual(statuses((await add()).json), ["left_after_add"]);
  assert.equal(w.sent("add").length, 1);
});

test("somebody who left is recognised however their number is written", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  const filed = "551155550011@s.whatsapp.net";
  w.server.canonical.set("5511955550011@s.whatsapp.net", filed);
  const add = (phone: string) =>
    call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [phone] });
  // Added as filed, tried again as people write it: only the lookup can tell,
  // both that they are still there and, later, that they left.
  assert.deepEqual(statuses((await add("+551155550011")).json), ["added"]);
  assert.deepEqual(statuses((await add("+5511955550011")).json), ["already_member"]);
  const g = w.server.group(chat_id);
  g.participants = g.participants.filter((p) => p.id !== filed);
  assert.deepEqual(statuses((await add("+5511955550011")).json), ["left_after_add"]);
  assert.deepEqual(statuses((await add("+551155550011")).json), ["left_after_add"]);
  assert.equal(w.sent("add").length, 1);
});

test("a create that could not be recorded was not sent, and does not block its retry", async () => {
  const w = await world();
  const bridge = w.created.bridge()!;
  const flush = bridge.flush.bind(bridge);
  bridge.flush = () => Promise.reject(new Error("bucket is down"));
  assert.match((await call(w.mcp, "whatsapp_create_group", { name: "G" })).text, /bucket is down/);
  bridge.flush = flush;
  assert.equal((await call(w.mcp, "whatsapp_create_group", { name: "G" })).json.created, true);
  assert.equal(w.sent("create").length, 1);
});

test("a lost create whose group cannot be read says it may exist", async () => {
  const w = await world();
  w.server.lose.set("create", "after");
  w.server.failReads.set("metadata", { how: "lost" });
  const lost = await call(w.mcp, "whatsapp_create_group", { name: "G" });
  assert.match(lost.text, /may or may not exist/);
  const again = await call(w.mcp, "whatsapp_create_group", { name: "G", description: "Hi" });
  assert.equal(again.json.created, false);
  assert.equal(again.json.group.description, "Hi");
  assert.equal(w.server.groups.size, 1);
});

test("pins that fail on the way back still count toward the sending limit", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  await call(w.mcp, "whatsapp_get_group", { chat_id });
  const { id } = (await call(w.mcp, "whatsapp_send_message", { chat_id, text: "Hi" })).json;
  const socket = w.fake.latest();
  let sent = 0;
  socket.sendMessage = async () => {
    sent++;
    throw new Error("socket closed before the ack");
  };
  for (let i = 0; i < 8; i++) {
    w.time.ms += 1_000;
    await call(w.mcp, "whatsapp_pin_message", { chat_id, message_id: id });
  }
  assert.equal(sent, 5);
});

test("the description change is the node the pinned Baileys sends", () => {
  const node = descriptionNode("1@g.us", "Hi", "OLD", "NEW") as any;
  assert.deepEqual(node.attrs, { type: "set", xmlns: "w:g2", to: "1@g.us" });
  assert.deepEqual(node.content[0].attrs, { id: "NEW", prev: "OLD" });
  assert.equal(String(node.content[0].content[0].content), "Hi");
  assert.deepEqual((descriptionNode("1@g.us", "", null, "NEW") as any).content[0], {
    tag: "description",
    attrs: { delete: "true" },
    content: undefined,
  });
  const source = readFileSync(
    new URL("../../node_modules/baileys/lib/Socket/groups.js", import.meta.url),
    "utf8",
  ).replace(/\s+/g, "");
  assert.include(
    source,
    "tag:'description',attrs:{...(description?{id:generateMessageIDV2()}:{delete:'true'})," +
      "...(prev?{prev}:{})},content:description?[{tag:'body',attrs:{},content:Buffer.from(description,'utf-8')}]:undefined",
  );
});

test("somebody refused by number who then joined is a member, however the number is written", async () => {
  const w = await world();
  const chat_id = w.server.make("G");
  const filed = "551155550011@s.whatsapp.net";
  w.server.canonical.set("5511955550011@s.whatsapp.net", filed);
  w.server.addAnswers.set(filed, "403");
  const add = (phone: string) =>
    call(w.mcp, "whatsapp_add_group_members", { chat_id, phone_numbers: [phone] });
  assert.deepEqual(statuses((await add("+551155550011")).json), ["invite_needed"]);
  w.server.join(chat_id, filed);
  assert.deepEqual(statuses((await add("+5511955550011")).json), ["already_member"]);
});
