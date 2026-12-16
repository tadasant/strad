/**
 * The tools, through a REAL MCP client, against the fake Apple (fake-apple.ts:
 * the server half of SRP, SMS two-factor, the setup service, CloudKit and the
 * media host) and an in-memory GCS with real generation preconditions.
 * Nothing talks to Apple.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { DownloadLinks } from "../src/download-link.js";
import {
  createMCPServer,
  ICloudPhotosService,
  MemoryBlobStore,
  SEAL_FORMAT,
  toolNames,
  type ICloudPhotosConfig,
  type ICloudSession,
} from "../src/index.js";
import { open as unseal } from "../src/state-store.js";
import { ENDPOINTS, FakeApple, JPEG, MOVIE, photo } from "./fake-apple.js";

const NOW0 = Date.parse("2026-12-04T17:00:00Z");

function config(apple: FakeApple, key = randomBytes(32)): ICloudPhotosConfig {
  return {
    appleId: apple.appleId,
    password: apple.password,
    encryptionKey: key,
    bucket: "test-bucket",
    clientEmail: "state@example.iam.gserviceaccount.com",
    privateKey: "unused",
    prefix: "icloud-photos/test",
  };
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

interface Harness {
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string; json: any; images: Array<{ data: string; mimeType: string }> }>;
  list: () => Promise<string[]>;
  /** What the bundle host does with `GET /icloud-photos/download/:token`. */
  fetchLink: (command: string) => Promise<{ status: number; error?: string; filename?: string; contentType?: string; contentLength?: number; bytes?: Buffer }>;
}

const LINK = { publicSlug: "icloud-photos-x", publicBaseUrl: "https://gateway.test", internalToken: "internal-token" };
const tokenOf = (command: string) => /\/mcp-download\/icloud-photos-x\/([A-Za-z0-9_-]+)'$/.exec(command)![1]!;

async function connect(options: { apple: FakeApple; blobs: MemoryBlobStore; cfg: ICloudPhotosConfig; clock: { now: number }; groups?: ("readonly" | "admin")[]; link?: typeof LINK | null }): Promise<Harness> {
  const created = createMCPServer({
    version: "test",
    config: options.cfg,
    blobs: options.blobs,
    endpoints: ENDPOINTS,
    fetch: options.apple.fetch,
    now: () => options.clock.now,
    env: {},
    ...(options.link === null ? {} : { downloadLink: options.link ?? LINK }),
    ...(options.groups ? { toolGroups: options.groups } : {}),
  });
  await created.registerHandlers(created.server);
  const mcp = new Client({ name: "test", version: "1" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(a), created.server.connect(b)]);
  cleanups.push(() => mcp.close());
  return {
    call: async (name, args = {}) => {
      const res = (await mcp.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      };
      const text = res.content.find((c) => c.type === "text")?.text ?? "";
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return {
        isError: res.isError === true,
        text,
        json,
        images: res.content.filter((c) => c.type === "image").map((c) => ({ data: c.data!, mimeType: c.mimeType! })),
      };
    },
    list: async () => (await mcp.listTools()).tools.map((t) => t.name),
    fetchLink: async (command) => {
      const out = await created.handleDownload(tokenOf(command));
      if (!out.ok) return { status: out.status, error: out.error };
      const { body, ok: _ok, ...rest } = out;
      return { status: 200, ...rest, bytes: Buffer.from(await new Response(body).arrayBuffer()) };
    },
  };
}

function setup(extra: { photos?: number } = {}) {
  const apple = new FakeApple();
  for (let i = 0; i < (extra.photos ?? 25); i++) apple.photos.push(photo(i, NOW0 - 60 * 60_000));
  const blobs = new MemoryBlobStore();
  const cfg = config(apple);
  const clock = { now: NOW0 };
  return { apple, blobs, cfg, clock };
}

async function signIn(h: Harness, apple: FakeApple) {
  const started = await h.call("start_login");
  expect(started.isError, started.text).toBe(false);
  expect(started.json.state).toBe("code_sent");
  const done = await h.call("submit_login_code", { code: apple.texts.at(-1)! });
  expect(done.isError, done.text).toBe(false);
  return done;
}

describe("tool surface", () => {
  it("lists eight tools, five of them readonly, and no write tool", async () => {
    const s = setup();
    const h = await connect(s);
    expect((await h.list()).sort()).toEqual(
      ["get_photo", "get_status", "get_video_download_url", "list_albums", "list_photos", "logout", "start_login", "submit_login_code"].sort(),
    );
    expect(toolNames(["readonly"])).toEqual(["get_status", "list_photos", "get_photo", "get_video_download_url", "list_albums"]);
    const ro = await connect({ ...s, groups: ["readonly"] });
    expect(await ro.list()).toEqual(["get_status", "list_photos", "get_photo", "get_video_download_url", "list_albums"]);
  });
});

describe("sign-in", () => {
  it("signs in with SRP and an SMS code, then reads from a fresh process with no code", async () => {
    const s = setup();
    const h = await connect(s);

    const before = await h.call("list_photos");
    expect(before.isError).toBe(true);
    expect(before.text).toMatch(/not signed in.*start_login/i);
    expect(s.apple.log).toHaveLength(0); // a read never signs in on its own

    const done = await signIn(h, s.apple);
    expect(done.json.state).toBe("signed_in");
    expect(done.json.trust_expires_around).toBe("2027-02-02T17:00:00.000Z");
    expect(s.apple.texts).toHaveLength(1);

    // The password never crossed the wire, in any form we can recognise.
    const sent = s.apple.log.map((r) => `${r.url} ${r.body} ${JSON.stringify(r.headers)}`).join("\n");
    expect(sent).not.toContain(s.apple.password);
    expect(sent).not.toContain(Buffer.from(s.apple.password).toString("base64"));

    // The session is sealed: the object does not contain a token in the clear, and opens with the key.
    const obj = s.blobs.objects.get("icloud-photos/test/session.sealed")!;
    expect(obj.data.toString("latin1")).not.toContain("webauth-");
    const plain = JSON.parse(unseal(s.cfg.encryptionKey, "icloud-photos/test/session.sealed", obj.data, SEAL_FORMAT).toString());
    expect(plain.headers.trustToken).toMatch(/^trust-/);
    expect(JSON.stringify(plain)).not.toContain(s.apple.password);
    expect(s.blobs.objects.has("icloud-photos/test/login.sealed")).toBe(false);

    // Another instance (a second container) reads with what the first one stored.
    const other = await connect(s);
    const listed = await other.call("list_photos", { limit: 3 });
    expect(listed.isError, listed.text).toBe(false);
    expect(listed.json.photos.map((p: any) => p.photo_id)).toEqual(["ASSET-24", "ASSET-23", "ASSET-22"]);
    expect(s.apple.texts).toHaveLength(1);
  });

  it("answers a code on a different instance than the one that asked for it", async () => {
    const s = setup();
    const a = await connect(s);
    const b = await connect(s);
    expect((await a.call("start_login")).json.state).toBe("code_sent");
    const status = await b.call("get_status");
    expect(status.json.state).toBe("code_sent");
    expect(status.json.login_pending.phone).toBe("+1 (•••) •••-••12");
    const done = await b.call("submit_login_code", { code: s.apple.texts[0] });
    expect(done.isError, done.text).toBe(false);
  });

  it("accepts Apple's 409-with-valid-code answer", async () => {
    const s = setup();
    s.apple.acceptWith409 = true;
    const h = await connect(s);
    await signIn(h, s.apple);
    expect((await h.call("list_photos")).isError).toBe(false);
  });

  it("refuses a wrong code, counts attempts, and ends the attempt at three", async () => {
    const s = setup();
    const h = await connect(s);
    await h.call("start_login");
    const one = await h.call("submit_login_code", { code: "000000" });
    expect(one.isError).toBe(true);
    expect(one.text).toMatch(/2 attempt/);
    await h.call("submit_login_code", { code: "000001" });
    const three = await h.call("submit_login_code", { code: "000002" });
    expect(three.text).toMatch(/three times/);
    const late = await h.call("submit_login_code", { code: s.apple.texts[0] });
    expect(late.text).toMatch(/No sign-in is waiting/);
  });

  it("rejects a malformed code before contacting Apple", async () => {
    const s = setup();
    const h = await connect(s);
    await h.call("start_login");
    const n = s.apple.log.length;
    const res = await h.call("submit_login_code", { code: "12ab56" });
    expect(res.text).toMatch(/six digits/);
    expect(s.apple.log.length).toBe(n);
  });

  it("does not text a second code while one is pending, unless forced", async () => {
    const s = setup();
    const h = await connect(s);
    await h.call("start_login");
    const again = await h.call("start_login");
    expect(again.isError).toBe(true);
    expect(again.text).toMatch(/already texted/);
    expect(s.apple.texts).toHaveLength(1);
    const forced = await h.call("start_login", { force: true });
    expect(forced.json.state).toBe("code_sent");
    expect(s.apple.texts).toHaveLength(2);
  });

  it("expires a pending sign-in after fifteen minutes", async () => {
    const s = setup();
    const h = await connect(s);
    await h.call("start_login");
    s.clock.now += 16 * 60_000;
    const res = await h.call("submit_login_code", { code: s.apple.texts[0] });
    expect(res.text).toMatch(/expired/);
  });

  it("reports a wrong password without echoing it", async () => {
    const s = setup();
    const h = await connect({ ...s, cfg: { ...s.cfg, password: "wrong password value" } });
    const res = await h.call("start_login");
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/refused the Apple ID or password/);
    expect(res.text).not.toContain("wrong password value");
  });

  it("signs straight in without a code when the stored trust is still honoured", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    const again = await h.call("start_login", { force: true });
    expect(again.json.state).toBe("signed_in");
    expect(s.apple.texts).toHaveLength(1);
  });

  it("works with the s2k_fo password protocol", async () => {
    const s = setup();
    s.apple.protocol = "s2k_fo";
    const h = await connect(s);
    await signIn(h, s.apple);
  });

  it("logout forgets the session", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    expect((await h.call("logout")).json.signed_out).toBe(true);
    expect(s.blobs.objects.size).toBe(0);
    expect((await h.call("list_photos")).text).toMatch(/not signed in/);
  });
});

describe("CloudKit's Origin check", () => {
  // Apple checks a cookie request's Origin BEFORE its cookies: without one it
  // answers `421 Missing validate token` to a perfectly good session — every
  // read in prod failed that way while get_status, on the setup service,
  // reported the session healthy.
  it("sends iCloud.com's Origin on every CloudKit request a read makes", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    const listed = await h.call("list_photos", { limit: 1 });
    expect(listed.isError, listed.text).toBe(false);
    expect((await h.call("list_albums")).isError).toBe(false);
    const got = await h.call("get_photo", { photo_id: listed.json.photos[0].photo_id, size: "thumb" });
    expect(got.isError, got.text).toBe(false);
    expect(s.apple.ckdbOrigins.length).toBeGreaterThan(2);
    expect(new Set(s.apple.ckdbOrigins)).toEqual(new Set([ENDPOINTS.home]));
  });

  it("revives once on an Origin refusal, then reports it as this server's fault without signing in", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    s.apple.ckdbAllowedOrigin = "https://elsewhere.test";
    const signInsBefore = s.apple.signIns;
    const res = await h.call("list_photos", { limit: 1 });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/421: Invalid or missing Origin header/);
    expect(res.text).toMatch(/re-checked and is fine/);
    expect(res.text).toMatch(/signing in again will not help/);
    // One refused read, one revive, one refused retry: not a loop.
    expect(s.apple.ckdbOrigins).toHaveLength(2);
    expect(s.apple.signIns).toBe(signInsBefore);
    expect(s.apple.texts).toHaveLength(1);
    // The session was never at fault: once Apple takes the Origin, reads work.
    s.apple.ckdbAllowedOrigin = ENDPOINTS.home;
    expect((await h.call("list_photos", { limit: 1 })).isError).toBe(false);
    expect((await h.call("get_status")).json.state).toBe("signed_in");
  });
});

describe("keeping the session alive", () => {
  it("buys new cookies with the session token when they lapse", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    s.apple.expireCookies();
    const signInsBefore = s.apple.signIns;
    const res = await h.call("list_photos", { limit: 1 });
    expect(res.isError, res.text).toBe(false);
    expect(s.apple.signIns).toBe(signInsBefore);
  });

  it("signs in silently with the trust token when the session token lapses too, and texts nobody", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    s.clock.now += 11 * 60_000;
    s.apple.expireSessionTokens();
    const res = await h.call("list_photos", { limit: 1 });
    expect(res.isError, res.text).toBe(false);
    expect(s.apple.texts).toHaveLength(1);
  });

  it("stops — across instances, without texting — when Apple ends the trust", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    s.clock.now += 11 * 60_000;
    s.apple.revokeAllTrust();
    const res = await h.call("list_photos");
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/trusted session has ended.*start_login/);
    expect(s.apple.texts).toHaveLength(1);

    const other = await connect(s);
    const n = s.apple.log.length;
    const again = await other.call("list_photos");
    expect(again.text).toMatch(/ended the trusted session/);
    expect(s.apple.log.length).toBe(n); // the recorded state answers; Apple is not asked
    expect((await other.call("get_status")).json.state).toBe("reauth_required");

    // A human signs in again and reads resume.
    await signIn(other, s.apple);
    expect((await h.call("list_photos")).isError).toBe(false);
  });
});

describe("never locking the Apple ID, never spamming the owner", () => {
  it("tries a changed password once, then stops every instance without asking Apple again", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    s.clock.now += 11 * 60_000;
    s.apple.expireSessionTokens();
    s.apple.password = "the owner changed it";
    const first = await h.call("list_photos");
    expect(first.isError).toBe(true);
    expect(first.text).toMatch(/refused the Apple ID or password/);
    const signIns = s.apple.signIns;
    s.clock.now += 30 * 60_000;
    const other = await connect(s);
    const again = await other.call("list_photos");
    expect(again.text).toMatch(/Apple ended the trusted session \(Apple refused the silent sign-in/);
    expect(s.apple.signIns).toBe(signIns);
    expect((await other.call("get_status")).json.state).toBe("reauth_required");
  });

  it("counts a FAILED silent sign-in against the ten-minute budget", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    s.clock.now += 11 * 60_000;
    s.apple.expireSessionTokens();
    s.apple.failSignInWith500 = true;
    expect((await h.call("list_photos")).isError).toBe(true);
    const signIns = s.apple.signIns;
    s.apple.failSignInWith500 = false;
    s.clock.now += 60_000;
    const soon = await (await connect(s)).call("list_photos");
    expect(soon.text).toMatch(/already ran in the last ten minutes/);
    expect(s.apple.signIns).toBe(signIns);
    s.clock.now += 10 * 60_000;
    expect((await (await connect(s)).call("list_photos")).isError).toBe(false);
  });

  it("lets only one of two racing instances sign in", async () => {
    const s = setup();
    const a = await connect(s);
    await signIn(a, s.apple);
    s.clock.now += 11 * 60_000;
    s.apple.expireSessionTokens();
    const b = await connect(s);
    const before = s.apple.signIns;
    const [ra, rb] = await Promise.all([a.call("list_photos"), b.call("list_photos")]);
    expect(s.apple.signIns - before).toBe(1);
    expect([ra.isError, rb.isError].filter((e) => !e).length).toBeGreaterThanOrEqual(1);
    const loser = [ra, rb].find((r) => r.isError);
    if (loser) expect(loser.text).toMatch(/Another instance is refreshing|already ran/);
  });

  it("does not leave a spent code to be answered again when the trust step fails", async () => {
    const s = setup();
    const h = await connect(s);
    await h.call("start_login");
    s.apple.failTrust = true;
    const res = await h.call("submit_login_code", { code: s.apple.texts[0] });
    expect(res.text).toMatch(/accepted the code but the sign-in did not complete.*start_login/);
    expect(s.blobs.objects.has("icloud-photos/test/login.sealed")).toBe(false);
  });

  it("shows the Apple ID masked", async () => {
    const s = setup();
    const h = await connect(s);
    expect((await h.call("get_status")).json.apple_id).toBe("t•••@example.com");
  });
});

describe("reading", () => {
  it("lists newest first with dates, kinds and a cursor that pages back", async () => {
    const s = setup();
    s.apple.photos[24]!.timeZoneOffset = -8 * 3600;
    s.apple.photos[23]!.live = true;
    s.apple.photos[22]!.itemType = "com.apple.quicktime-movie";
    s.apple.photos[21]!.hidden = true;
    const h = await connect(s);
    await signIn(h, s.apple);
    const page1 = await h.call("list_photos", { limit: 4 });
    expect(page1.json.total).toBe(24);
    const ids = page1.json.photos.map((p: any) => p.photo_id);
    expect(ids).toEqual(["ASSET-24", "ASSET-23", "ASSET-22", "ASSET-20"]);
    const top = page1.json.photos[0];
    expect(top).toMatchObject({
      taken_at: "2026-12-04T16:24:00.000Z",
      taken_at_local: "2026-12-04T08:24:00-08:00",
      minutes_ago: 36,
      filename: "IMG_1024.HEIC",
      kind: "photo",
      width: 4032,
      height: 3024,
    });
    expect(page1.json.photos[1].kind).toBe("live_photo");
    expect(page1.json.photos[2].kind).toBe("video");
    const page2 = await h.call("list_photos", { limit: 4, cursor: page1.json.next_cursor });
    expect(page2.json.photos[0].photo_id).toBe("ASSET-19");
  });

  it("pages the way CloudKit ranks: rank 0 is the newest, the cursor walks up into the past", async () => {
    const s = setup({ photos: 0 });
    // Added out of date order, so neither insertion order nor its reverse is the answer.
    for (const n of [5, 0, 11, 3, 8, 1, 10, 4, 7, 2, 9, 6]) s.apple.photos.push(photo(n, NOW0 - 24 * 60 * 60_000));
    const h = await connect(s);
    await signIn(h, s.apple);

    const first = await h.call("list_photos", { limit: 5 });
    expect(first.json.photos.map((p: any) => p.photo_id)).toEqual(["ASSET-11", "ASSET-10", "ASSET-9", "ASSET-8", "ASSET-7"]);
    expect(first.json.next_cursor).toBe("5");
    // What was asked of CloudKit: the newest rank, walked ASCENDING.
    const query = JSON.parse(s.apple.log.filter((r) => r.path.endsWith("/records/query")).at(-1)!.body);
    const filter = (name: string) => query.query.filterBy.find((f: any) => f.fieldName === name).fieldValue.value;
    expect(filter("direction")).toBe("ASCENDING");
    expect(filter("startRank")).toBe(0);

    const seen: string[] = first.json.photos.map((p: any) => p.photo_id);
    let cursor = first.json.next_cursor;
    while (cursor !== undefined) {
      const page = await h.call("list_photos", { limit: 5, cursor });
      seen.push(...page.json.photos.map((p: any) => p.photo_id));
      cursor = page.json.next_cursor;
    }
    // Every item once, newest to oldest, and the last page carries no cursor.
    expect(seen).toEqual(Array.from({ length: 12 }, (_, i) => `ASSET-${11 - i}`));
  });

  it("finds the newest items with `since` alone in a library mostly years old", async () => {
    const s = setup({ photos: 0 });
    const yearsAgo = NOW0 - 3 * 365 * 24 * 60 * 60_000;
    for (let i = 0; i < 40; i++) s.apple.photos.push(photo(i, yearsAgo));
    s.apple.photos.push({ ...photo(100, 0), takenAt: NOW0 - 2 * 24 * 60 * 60_000, addedAt: NOW0 - 2 * 24 * 60 * 60_000 });
    s.apple.photos.push({ ...photo(101, 0), takenAt: NOW0 - 3 * 60 * 60_000, addedAt: NOW0 - 3 * 60 * 60_000 });
    const h = await connect(s);
    await signIn(h, s.apple);

    const week = await h.call("list_photos", { since: "7d" });
    expect(week.json.photos.map((p: any) => p.photo_id)).toEqual(["ASSET-101", "ASSET-100"]);
    expect(week.json.note).toBeUndefined();
    expect(week.json.next_cursor).toBeUndefined();

    const hour = await h.call("list_photos", { since: "1h" });
    expect(hour.json.photos).toEqual([]);
    expect(hour.json.note).toMatch(/uploads/);
  });

  it("does not claim an empty window when a page held only hidden items", async () => {
    const s = setup();
    s.apple.albums = [{ id: "ALB-1", name: "Receipts", type: 0 }];
    s.apple.hiddenInAlbums = true;
    for (const i of [24, 23, 22]) {
      s.apple.photos[i]!.albums = ["ALB-1"];
      s.apple.photos[i]!.hidden = true;
    }
    s.apple.photos[21]!.albums = ["ALB-1"];
    const h = await connect(s);
    await signIn(h, s.apple);
    const page = await h.call("list_photos", { album_id: "ALB-1", since: "1h", limit: 2 });
    // It reads past them to fill the page.
    expect(page.json.photos.map((p: any) => p.photo_id)).toEqual(["ASSET-21"]);
    expect(page.json.note).toBeUndefined();
    expect(page.json.next_cursor).toBeUndefined();
  });

  it("says a page is short when a long run of hidden items outlasts its reads", async () => {
    const s = setup({ photos: 0 });
    for (let i = 0; i < 15; i++) s.apple.photos.push(photo(i, NOW0 - 60 * 60_000, { hidden: i > 2 }));
    const h = await connect(s);
    await signIn(h, s.apple);
    const page = await h.call("list_photos", { sort: "added", limit: 1 });
    expect(page.json.photos).toEqual([]);
    expect(page.json.note).toMatch(/next_cursor/);
    const next = await h.call("list_photos", { sort: "added", limit: 1, cursor: page.json.next_cursor });
    expect(next.json.photos.map((p: any) => p.photo_id)).toEqual(["ASSET-2"]);
    expect(next.json.note).toBeUndefined();
  });

  it("reports a video's length in seconds (CloudKit stores milliseconds)", async () => {
    const s = setup();
    s.apple.photos[24]!.itemType = "com.apple.quicktime-movie";
    s.apple.photos[24]!.durationMs = 21_200;
    const h = await connect(s);
    await signIn(h, s.apple);
    const res = await h.call("list_photos", { limit: 1 });
    expect(res.json.photos[0]).toMatchObject({ kind: "video", duration_seconds: 21.2 });
  });

  it("narrows to a time window with `since`, and says so when nothing has arrived", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    const recent = await h.call("list_photos", { since: "40m", limit: 20 });
    expect(recent.json.photos.map((p: any) => p.photo_id)).toEqual(["ASSET-24", "ASSET-23", "ASSET-22", "ASSET-21", "ASSET-20"]);
    expect(recent.json.next_cursor).toBeUndefined();
    const none = await h.call("list_photos", { since: "5m" });
    expect(none.json.photos).toEqual([]);
    expect(none.json.note).toMatch(/uploads/);
    const bad = await h.call("list_photos", { since: "yesterday-ish" });
    expect(bad.text).toMatch(/ISO 8601/);
  });

  it("a photo taken a minute ago shows up first", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    s.apple.photos.push({ ...photo(99, 0), takenAt: NOW0 - 60_000, addedAt: NOW0 - 20_000, filename: "IMG_9999.HEIC" });
    const res = await h.call("list_photos", { limit: 1 });
    expect(res.json.photos[0]).toMatchObject({ photo_id: "ASSET-99", minutes_ago: 1, filename: "IMG_9999.HEIC" });
  });

  it("returns a photo as a JPEG image block, edited when edited, with fallbacks", async () => {
    const s = setup();
    s.apple.photos[3]!.edited = true;
    s.apple.photos[4]!.mediumSize = 9 * 1024 * 1024;
    s.apple.photos[5]!.mediumBytes = Buffer.from("not a jpeg at all");
    const h = await connect(s);
    await signIn(h, s.apple);

    const got = await h.call("get_photo", { photo_id: "ASSET-2" });
    expect(got.isError, got.text).toBe(false);
    expect(got.images).toHaveLength(1);
    expect(got.images[0]!.mimeType).toBe("image/jpeg");
    expect(Buffer.from(got.images[0]!.data, "base64")).toEqual(JPEG("MASTER-2-medium"));
    expect(got.json).toMatchObject({ photo_id: "ASSET-2", rendition: "medium", image_width: 2048, edited: false });

    const edited = await h.call("get_photo", { photo_id: "ASSET-3" });
    expect(Buffer.from(edited.images[0]!.data, "base64")).toEqual(JPEG("ASSET-3-edited-medium"));
    expect(edited.json.edited).toBe(true);

    const big = await h.call("get_photo", { photo_id: "ASSET-4" });
    expect(big.json).toMatchObject({ rendition: "thumb", requested: "medium" });
    expect(big.json.fell_back).toMatch(/medium is \d+ bytes, over/);

    const notJpeg = await h.call("get_photo", { photo_id: "ASSET-5" });
    expect(notJpeg.json).toMatchObject({ rendition: "thumb", requested: "medium" });
    expect(notJpeg.json.fell_back).toMatch(/medium is not a JPEG or a PNG/);

    // A HEIC original is never downloaded as a stand-in.
    expect(s.apple.originalDownloads).toEqual([]);

    const thumb = await h.call("get_photo", { photo_id: "ASSET-6", size: "thumb" });
    expect(Buffer.from(thumb.images[0]!.data, "base64")).toEqual(JPEG("MASTER-6-thumb"));

    // Media requests carry no cookies and go only to Apple's media host.
    const media = s.apple.log.filter((r) => r.host === "cvws.icloud-content.com");
    expect(media.length).toBeGreaterThan(0);
    expect(media.every((r) => !r.headers.cookie)).toBe(true);
    expect(media[0]!.path).toContain("IMG_1002.HEIC");
  });

  it("serves a screenshot with no medium rendition at its own resolution, as a PNG, and says why", async () => {
    const s = setup();
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("synthetic")]);
    Object.assign(s.apple.photos[7]!, { filename: "IMG_2000.PNG", itemType: "public.png", originalType: "public.png", originalBytes: png, noMedium: true });
    Object.assign(s.apple.photos[8]!, { noMedium: true });
    const h = await connect(s);
    await signIn(h, s.apple);

    const shot = await h.call("get_photo", { photo_id: "ASSET-7" });
    expect(shot.isError, shot.text).toBe(false);
    expect(shot.images[0]!.mimeType).toBe("image/png");
    expect(Buffer.from(shot.images[0]!.data, "base64")).toEqual(png);
    expect(shot.json).toMatchObject({ rendition: "original", requested: "medium", image_width: 4032, image_height: 3024 });
    expect(shot.json.fell_back).toMatch(/no medium rendition/);

    // A HEIC with no medium falls to the thumb, says so, and its original stays put.
    const heic = await h.call("get_photo", { photo_id: "ASSET-8" });
    expect(heic.json).toMatchObject({ rendition: "thumb", requested: "medium" });
    expect(heic.json.fell_back).toMatch(/no medium rendition/);
    expect(s.apple.originalDownloads).toEqual(["MASTER-7-original"]);

    // `large` with no full-size JPEG serves a JPEG original at its own resolution.
    Object.assign(s.apple.photos[9]!, { originalType: "public.jpeg", originalBytes: JPEG("MASTER-9-original") });
    const large = await h.call("get_photo", { photo_id: "ASSET-9", size: "large" });
    expect(large.images[0]!.mimeType).toBe("image/jpeg");
    expect(large.json).toMatchObject({ rendition: "original", requested: "large" });
    expect(large.json.fell_back).toMatch(/no large rendition/);

    // An edited photo never falls back to its pre-edit original.
    Object.assign(s.apple.photos[10]!, { edited: true, originalType: "public.jpeg", originalBytes: JPEG("MASTER-10-original") });
    const edited = await h.call("get_photo", { photo_id: "ASSET-10", size: "large" });
    expect(Buffer.from(edited.images[0]!.data, "base64")).toEqual(JPEG("ASSET-10-edited-medium"));
    expect(edited.json).toMatchObject({ rendition: "medium", requested: "large", edited: true });

    // An original whose size CloudKit leaves out is never fetched.
    Object.assign(s.apple.photos[11]!, { noMedium: true, originalType: "public.png", originalBytes: png, originalSizeUnknown: true });
    const unsized = await h.call("get_photo", { photo_id: "ASSET-11" });
    expect(unsized.json.rendition).toBe("thumb");
    expect(s.apple.originalDownloads).toEqual(["MASTER-7-original", "MASTER-9-original"]);

    // Asked for exactly what it got: no fallback fields.
    const thumb = await h.call("get_photo", { photo_id: "ASSET-7", size: "thumb" });
    expect(thumb.json.rendition).toBe("thumb");
    expect(thumb.json.requested).toBeUndefined();
    expect(thumb.json.fell_back).toBeUndefined();
  });

  it("refuses hidden, deleted and unknown photos", async () => {
    const s = setup();
    s.apple.photos[1]!.hidden = true;
    s.apple.photos[2]!.deleted = true;
    const h = await connect(s);
    await signIn(h, s.apple);
    expect((await h.call("get_photo", { photo_id: "ASSET-1" })).text).toMatch(/Hidden/);
    expect((await h.call("get_photo", { photo_id: "ASSET-2" })).text).toMatch(/Recently Deleted/);
    expect((await h.call("get_photo", { photo_id: "NOPE" })).text).toMatch(/No photo/);
  });

  it("lists albums and an album's photos", async () => {
    const s = setup();
    s.apple.albums = [
      { id: "ALB-1", name: "Receipts", type: 0 },
      { id: "FOLD-1", name: "Trips", type: 3 },
      { id: "ALB-3", name: "Lisbon", type: 0, parentId: "FOLD-1" },
      { id: "ALB-2", name: "Old", type: 0, deleted: true },
      { id: "SMART", name: "Favorites", type: 6 },
    ];
    s.apple.photos[3]!.albums = ["ALB-1"];
    s.apple.photos[7]!.albums = ["ALB-1"];
    s.apple.photos[9]!.albums = ["ALB-1"];
    const h = await connect(s);
    await signIn(h, s.apple);
    const albums = await h.call("list_albums");
    expect(albums.json.albums).toEqual([
      { album_id: "ALB-1", name: "Receipts", kind: "album" },
      { album_id: "FOLD-1", name: "Trips", kind: "folder" },
      { album_id: "ALB-3", name: "Lisbon", kind: "album", parent_id: "FOLD-1" },
    ]);
    // A hidden item in an album is not listed (the album index keeps it).
    s.apple.photos[9]!.hidden = true;
    s.apple.hiddenInAlbums = true;
    const inAlbum = await h.call("list_photos", { album_id: "ALB-1" });
    expect(inAlbum.json.photos.map((p: any) => p.photo_id)).toEqual(["ASSET-7", "ASSET-3"]);
  });

  it("sends CloudKit only queries, lookups and counts — nothing that writes", async () => {
    const s = setup();
    const h = await connect(s);
    await signIn(h, s.apple);
    await h.call("list_photos");
    await h.call("get_photo", { photo_id: "ASSET-1" });
    await h.call("list_albums");
    const paths = new Set(s.apple.log.filter((r) => r.host.includes("ckdatabasews")).map((r) => r.path.split("/private")[1]));
    expect([...paths].sort()).toEqual(["/internal/records/query/batch", "/records/lookup", "/records/query"]);
  });
});

describe("a recently added item with an old capture date", () => {
  it("is found with sort: added, where the default order and `since` miss it", async () => {
    const s = setup();
    const day = 24 * 60 * 60_000;
    s.apple.photos.push({
      ...photo(99, 0),
      takenAt: NOW0 - 400 * day,
      addedAt: NOW0 - 5 * 60_000,
      filename: "AIRDROPPED.MOV",
      itemType: "com.apple.quicktime-movie",
    });
    s.apple.photos.push({ ...photo(98, 0), takenAt: NOW0 - day, addedAt: NOW0 - 60_000, hidden: true });
    s.apple.photos.push({ ...photo(97, 0), takenAt: NOW0 - day, addedAt: NOW0 - 60_000, deleted: true });
    const h = await connect(s);
    await signIn(h, s.apple);

    const taken = await h.call("list_photos", { since: "10m" });
    expect(taken.json.photos).toEqual([]);
    expect(taken.json.note).toMatch(/sort: "added"/);

    const added = await h.call("list_photos", { since: "10m", sort: "added" });
    expect(added.json.photos.map((p: any) => p.photo_id)).toEqual(["ASSET-99"]);
    // Hidden and deleted items are neither listed nor counted.
    expect(added.json.total).toBe(26);
    expect(added.json.next_cursor).toBeUndefined();

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await h.call("list_photos", { sort: "added", limit: 10, ...(cursor ? { cursor } : {}) });
      expect(page.isError, page.text).toBe(false);
      seen.push(...page.json.photos.map((p: any) => p.photo_id));
      cursor = page.json.next_cursor;
    } while (cursor);
    expect(seen).toEqual(["ASSET-99", ...Array.from({ length: 25 }, (_, i) => `ASSET-${24 - i}`)]);

    const empty = await h.call("list_photos", { sort: "added", since: "1m" });
    expect(empty.json.note).toMatch(/Nothing added/);
    expect(empty.json.note).not.toMatch(/sort:/);
    expect((await h.call("list_photos", { sort: "added", album_id: "ALB-1" })).text).toMatch(/cannot be combined/);
    expect((await h.call("list_photos", { sort: "newest" })).text).toMatch(/taken or added/);
  });

  it("never calls a still image a video", async () => {
    const types = ["org.webmproject.webp", "public.avif", "com.compuserve.gif", "public.png", "com.adobe.raw-image"];
    const s = setup({ photos: types.length });
    types.forEach((t, i) => Object.assign(s.apple.photos[i]!, { itemType: t, videos: ["Small"] }));
    const h = await connect(s);
    await signIn(h, s.apple);
    const res = await h.call("list_photos");
    expect(res.json.photos.map((p: any) => p.kind)).toEqual(types.map(() => "photo"));
  });

  it("calls every movie type a video", async () => {
    const s = setup({ photos: 6 });
    s.apple.photos[5]!.itemType = "public.avi";
    s.apple.photos[4]!.itemType = "org.webmproject.webm";
    s.apple.photos[3]!.itemType = "public.3gpp";
    s.apple.photos[2]!.itemType = "com.example.unheard-of";
    s.apple.photos[2]!.videos = ["Small"];
    s.apple.photos[1]!.live = true;
    s.apple.photos[1]!.videos = ["Small"];
    const h = await connect(s);
    await signIn(h, s.apple);
    const res = await h.call("list_photos");
    expect(res.json.photos.map((p: any) => p.kind)).toEqual(["video", "video", "video", "video", "live_photo", "photo"]);
  });
});

describe("video download links", () => {
  const VIDEO = { itemType: "com.apple.quicktime-movie", originalType: "com.apple.quicktime-movie", filename: "IMG_4821.MOV" };

  async function withVideo(extra: object = {}) {
    const s = setup({ photos: 3 });
    const original = MOVIE("the original, hundreds of megabytes of it");
    Object.assign(s.apple.photos[2]!, VIDEO, { originalBytes: original, videos: ["Small", "Med"], durationMs: 184_200 }, extra);
    const h = await connect(s);
    await signIn(h, s.apple);
    return { ...s, h, original };
  }

  it("hands out the small file by default, once, without showing Apple's link", async () => {
    const s = await withVideo();
    const before = s.apple.log.length;
    const got = await s.h.call("get_video_download_url", { photo_id: "ASSET-2" });
    expect(got.isError, got.text).toBe(false);
    expect(got.json).toMatchObject({
      photo_id: "ASSET-2",
      kind: "video",
      duration_seconds: 184.2,
      size: "small",
      video_width: 640,
      video_height: 360,
      filename: "IMG_4821-small.mp4",
      expires_at: "2026-12-04T17:15:00.000Z",
    });
    expect(got.json.requested).toBeUndefined();
    expect(got.json.command).toMatch(/^curl -fsS -o 'IMG_4821-small.mp4' 'https:\/\/gateway\.test\/mcp-download\/icloud-photos-x\/[A-Za-z0-9_-]+'$/);
    expect(got.text).not.toMatch(/icloud-content|ASSET-2'|signed/);
    // Nothing was downloaded to make the link, and the link says nothing.
    expect(s.apple.log.slice(before).some((r) => r.host.endsWith("icloud-content.com"))).toBe(false);
    expect(Buffer.from(tokenOf(got.json.command), "base64url").toString("latin1")).not.toContain("ASSET");

    const file = await s.h.fetchLink(got.json.command);
    expect(file).toMatchObject({ status: 200, filename: "IMG_4821-small.mp4", contentType: "video/mp4", contentLength: got.json.bytes });
    expect(file.bytes).toEqual(MOVIE("MASTER-2-vidSmall"));
    expect(await s.h.fetchLink(got.json.command)).toMatchObject({ status: 410, error: expect.stringMatching(/already been used/) });
  });

  it("serves the original only when asked, and says when a size was substituted", async () => {
    const s = await withVideo();
    const original = await s.h.call("get_video_download_url", { photo_id: "ASSET-2", size: "original" });
    expect(original.json).toMatchObject({ size: "original", filename: "IMG_4821.mov", bytes: s.original.length });
    expect((await s.h.fetchLink(original.json.command)).bytes).toEqual(s.original);

    const large = await s.h.call("get_video_download_url", { photo_id: "ASSET-2", size: "large" });
    expect(large.json).toMatchObject({ size: "original", requested: "large" });

    s.apple.photos[2]!.videos = ["Med"];
    const small = await s.h.call("get_video_download_url", { photo_id: "ASSET-2" });
    expect(small.json).toMatchObject({ size: "medium", requested: "small" });
  });

  it("serves an edited video as edited, and never mixes in the version from before the edit", async () => {
    const s = await withVideo({ edited: true, editedVideos: ["Med"] });
    const small = await s.h.call("get_video_download_url", { photo_id: "ASSET-2" });
    expect(small.json).toMatchObject({ size: "medium", requested: "small" });
    expect(small.json.note).toBeUndefined();
    expect((await s.h.fetchLink(small.json.command)).bytes).toEqual(MOVIE("ASSET-2-vidMed"));
    // The original is the pre-edit file: never a stand-in while the edit exists.
    const large = await s.h.call("get_video_download_url", { photo_id: "ASSET-2", size: "large" });
    expect(large.json).toMatchObject({ size: "medium", requested: "large" });
    const original = await s.h.call("get_video_download_url", { photo_id: "ASSET-2", size: "original" });
    expect(original.json.note).toMatch(/before the edit/);
    s.apple.photos[2]!.editedVideos = ["Small"];
    const medium = await s.h.call("get_video_download_url", { photo_id: "ASSET-2", size: "medium" });
    expect(medium.json).toMatchObject({ size: "small", requested: "medium" });
  });

  it("serves a Live Photo's motion, and refuses a still photo", async () => {
    const s = await withVideo();
    s.apple.photos[1]!.live = true;
    const live = await s.h.call("get_video_download_url", { photo_id: "ASSET-1" });
    expect(live.json).toMatchObject({ kind: "live_photo", size: "original", requested: "small", filename: "IMG_1001.mov" });
    expect((await s.h.fetchLink(live.json.command)).bytes).toEqual(MOVIE("MASTER-1-vidCompl"));
    const still = await s.h.call("get_video_download_url", { photo_id: "ASSET-0" });
    expect(still.isError).toBe(true);
    expect(still.text).toMatch(/get_photo/);
    expect(s.apple.originalDownloads).toEqual([]);
  });

  it("refuses hidden and deleted videos, including one hidden after the link was made", async () => {
    const s = await withVideo();
    const got = await s.h.call("get_video_download_url", { photo_id: "ASSET-2" });
    for (const key of ["hidden", "deleted"] as const) {
      s.apple.photos[2]![key] = true;
      expect((await s.h.call("get_video_download_url", { photo_id: "ASSET-2" })).isError).toBe(true);
      const refused = await s.h.fetchLink(got.json.command);
      expect(refused.status).toBe(404);
      expect(refused.error).not.toContain("ASSET-2");
      s.apple.photos[2]![key] = false;
    }
    expect((await s.h.call("get_video_download_url", { photo_id: "NOPE" })).text).toMatch(/list_photos/);
  });

  it("expires after fifteen minutes, refuses a foreign token, and hands a link back when Apple fails", async () => {
    const s = await withVideo();
    const got = await s.h.call("get_video_download_url", { photo_id: "ASSET-2" });
    s.apple.mediaStatus = 503;
    expect(await s.h.fetchLink(got.json.command)).toMatchObject({ status: 503 });
    s.apple.mediaStatus = 200;
    s.apple.mediaFault = "network";
    expect(await s.h.fetchLink(got.json.command)).toMatchObject({ status: 503 });
    s.apple.mediaFault = undefined;
    s.apple.mediaBase = "https://elsewhere.example";
    expect(await s.h.fetchLink(got.json.command)).toMatchObject({ status: 409 });
    expect(s.apple.log.some((r) => r.host === "elsewhere.example")).toBe(false);
    s.apple.mediaBase = "https://cvws.icloud-content.com";

    // Another slug's mount, and another account's, cannot open it.
    const other = createMCPServer({ version: "t", config: s.cfg, blobs: s.blobs, env: {}, downloadLink: { ...LINK, publicSlug: "other" } });
    expect(await other.handleDownload(tokenOf(got.json.command))).toMatchObject({ ok: false, status: 403 });
    const stranger = createMCPServer({ version: "t", config: { ...s.cfg, appleId: "b@example.com" }, blobs: s.blobs, env: {}, downloadLink: LINK });
    expect(await stranger.handleDownload(tokenOf(got.json.command))).toMatchObject({ ok: false, status: 403 });

    expect((await s.h.fetchLink(got.json.command)).status).toBe(200);
    const late = await s.h.call("get_video_download_url", { photo_id: "ASSET-2" });
    s.clock.now += 15 * 60_000;
    expect(await s.h.fetchLink(late.json.command)).toMatchObject({ status: 410, error: expect.stringMatching(/expired/) });
  });

  it("stays spent once bytes have flowed, and says when a human must sign in", async () => {
    const s = await withVideo();
    const cut = await s.h.call("get_video_download_url", { photo_id: "ASSET-2" });
    s.apple.mediaFault = "cut";
    await expect(s.h.fetchLink(cut.json.command)).rejects.toThrow();
    s.apple.mediaFault = undefined;
    expect((await s.h.fetchLink(cut.json.command)).status).toBe(410);

    const orphan = await s.h.call("get_video_download_url", { photo_id: "ASSET-2" });
    await s.h.call("logout");
    expect(await s.h.fetchLink(orphan.json.command)).toMatchObject({ status: 409, error: expect.stringMatching(/signs in/) });
  });

  it("gives up on a stalled lookup inside its own deadline, and hands the link back", async () => {
    const links = new DownloadLinks(LINK, "a@example.com");
    const { url } = links.mint("ASSET-2", "small");
    const token = url.split("/").at(-1)!;
    const stalled = { withDatabase: () => new Promise(() => undefined) } as unknown as ICloudSession;
    const service = new ICloudPhotosService(stalled, { videoOpenTimeoutMs: 20 });
    expect(await links.serve(token, () => service)).toMatchObject({ ok: false, status: 503 });
    expect(await links.serve(token, () => service)).toMatchObject({ ok: false, status: 503 });
  });

  it("is served by another instance with the same sealed session, and spends it once under a race", async () => {
    const s = await withVideo();
    const got = await s.h.call("get_video_download_url", { photo_id: "ASSET-2" });
    const second = await connect(s);
    const both = await Promise.all([second.fetchLink(got.json.command), second.fetchLink(got.json.command)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 410]);
  });

  it("makes no link, and asks Apple nothing, when no gateway slug is configured", async () => {
    const s = await withVideo();
    const bare = await connect({ ...s, link: null });
    const before = s.apple.log.length;
    const res = await bare.call("get_video_download_url", { photo_id: "ASSET-2" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/STRAD_PUBLIC_URL, STRAD_INTERNAL_TOKEN, ICLOUD_PHOTOS_PUBLIC_SLUG are not set/);
    expect(s.apple.log).toHaveLength(before);
  });

  it("names the file safely for a shell and a disk", async () => {
    const s = await withVideo({ filename: "../a'; rm -rf $HOME `x`.MOV" });
    const got = await s.h.call("get_video_download_url", { photo_id: "ASSET-2" });
    expect(got.json.filename).toMatch(/^[A-Za-z0-9 ._()-]+-small\.mp4$/);
    expect(got.json.filename).not.toMatch(/^[.-]/);
    expect(got.json.command.match(/'/g)).toHaveLength(4);
  });
});

describe("Advanced Data Protection", () => {
  it("fetches the session's Photos keys when consented, and explains when not", async () => {
    const s = setup();
    s.apple.adp = true;
    s.apple.adpConsented = false;
    const h = await connect(s);
    const done = await signIn(h, s.apple);
    expect(done.json.note).toMatch(/Advanced Data Protection is on.*approve/);
    expect(s.apple.consentPrompts).toBe(1);
    const refused = await h.call("list_photos");
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/Access iCloud Data on the Web/);
    await h.call("list_photos");
    await h.call("get_photo", { photo_id: "ASSET-1" });
    expect(s.apple.consentPrompts).toBe(1); // reads never prompt the owner's devices

    s.apple.adpConsented = true;
    s.clock.now += 61_000;
    const ok = await h.call("list_photos", { limit: 1 });
    expect(ok.isError, ok.text).toBe(false);
  });
});

describe("unconfigured", () => {
  it("names the missing variables and never leaks a value", async () => {
    const created = createMCPServer({ version: "t", env: { ICLOUD_PHOTOS_PASSWORD: "hunter2-secret" } });
    await created.registerHandlers(created.server);
    const mcp = new Client({ name: "t", version: "1" }, { capabilities: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(a), created.server.connect(b)]);
    cleanups.push(() => mcp.close());
    const res = (await mcp.callTool({ name: "list_photos", arguments: {} })) as { isError: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/ICLOUD_PHOTOS_APPLE_ID, ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY, STRAD_STATE_GCS_BUCKET/);
    expect(res.content[0]!.text).not.toContain("hunter2");
  });
});
