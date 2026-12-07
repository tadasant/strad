/**
 * The server end to end, through a real MCP client over an in-memory transport,
 * against the fake Yunmai in `fake-yunmai.ts`.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createMCPServer,
  isoWithOffset,
  missingCredentials,
  readingFrom,
  requestCode,
  resetSessions,
  TOOL_NAMES,
  wallToInstant,
} from "../src/index.js";
import { fakeYunmai } from "./fake-yunmai.js";

const USER = "scale-owner@example.com";
const PASS = "correct horse 9!";
const ENV = { YUNMAI_USERNAME: USER, YUNMAI_PASSWORD: PASS, YUNMAI_TZ: "America/Los_Angeles" };
// 2026-12-06 12:00 in Los Angeles.
const NOW = Date.parse("2026-12-06T20:00:00Z");

/** A row as Yunmai sends it; `__epoch` is for the fake's startTime filter only. */
function row(createTime: string, over: Record<string, unknown> = {}) {
  const [d, t] = createTime.split(" ");
  return {
    __epoch: /^\d{4}-\d{2}-\d{2}$/.test(d) && t ? wallToInstant(d, t, "America/Los_Angeles") / 1000 : 4e9,
    objRow: 1000 + Math.floor(Math.random() * 1e6),
    userId: 31415926,
    createTime,
    weight: "82.3",
    fat: "21.3",
    bmi: "24.6",
    bone: "3.1",
    bmr: "1754",
    muscle: "47.2",
    water: "54.9",
    protein: "17.8",
    visFat: 9,
    skeletalMuscle: "42.1",
    somaAge: 33,
    resistance: 512,
    dataType: "0",
    deviceName: "YUNMAI-ISM2",
    syncTime: createTime,
    ...over,
  };
}

const open: Client[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});
beforeEach(() => resetSessions());

async function connect(env: Record<string, string | undefined>, fetchImpl?: typeof fetch) {
  const created = createMCPServer({ version: "t", env, ...(fetchImpl ? { fetch: fetchImpl } : {}), now: () => NOW });
  const server = new Server({ name: "t", version: "0" }, { capabilities: { tools: {} } });
  await created.registerHandlers(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  open.push(client);
  const call = async (args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name: "list_weigh_ins", arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content[0].text, isError: !!r.isError, json: r.isError ? null : (JSON.parse(r.content[0].text) as Record<string, any>) };
  };
  return { client, call, created };
}

describe("tools/list", () => {
  it("lists the one read with nothing configured, and every call names what is missing", async () => {
    const { client, call, created } = await connect({});
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["list_weigh_ins"]);
    expect(TOOL_NAMES).toEqual(["list_weigh_ins"]);
    expect(tools[0].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(created.missing).toEqual(["YUNMAI_USERNAME", "YUNMAI_PASSWORD"]);
    expect(missingCredentials({ YUNMAI_USERNAME: "x" })).toEqual(["YUNMAI_PASSWORD"]);
    const r = await call();
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/YUNMAI_USERNAME and YUNMAI_PASSWORD are not set/);
  });
});

describe("signing in the way the app does", () => {
  it("prelogin, an RSA-encrypted password, then the list with the token and the app's common parameters", async () => {
    const fake = fakeYunmai({ username: USER, password: PASS, rows: [row("2026-12-06 07:05:11")] });
    const { call } = await connect(ENV, fake.fetchImpl);
    const r = await call();
    expect(r.isError).toBe(false);
    expect(r.json!.count).toBe(1);

    const [pre, login, list] = fake.state.calls;
    expect(`${pre.url.host}${pre.url.pathname}`).toBe("intaccount.iyunmai.com/api/android/user/prelogin.json");
    expect(login.method).toBe("POST");
    expect(login.form?.get("loginType")).toBe("2");
    expect(login.form?.get("regionId")).toBe("0");
    expect(login.form?.get("versionCode")).toBe("3");
    expect(Buffer.from(login.form!.get("userName")!, "base64").toString()).toBe(USER);
    // The password never crosses the wire in the clear.
    expect(login.form!.toString()).not.toContain(encodeURIComponent(PASS));
    expect(list.headers.accesstoken).toBe("access-1-zzzzzzzzzz");
    expect(list.headers["user-agent"]).toBe("yunmai_android");
    expect(Object.fromEntries(list.url.searchParams)).toMatchObject({
      userid: String(fake.userId),
      userId: String(fake.userId),
      versionCode: "2",
      signVersion: "3",
      lang: "2",
      code: requestCode(NOW),
      // 2026-11-23 00:00 in Los Angeles: the first day of the default 14.
      startTime: String(Date.parse("2026-11-23T08:00:00Z") / 1000),
    });
    // The second call reuses the session.
    await call();
    expect(fake.state.logins).toBe(1);
  });

  it("a phone number signs in as loginType 1", async () => {
    const fake = fakeYunmai({ username: "15551234567", password: PASS });
    const { call } = await connect({ ...ENV, YUNMAI_USERNAME: "15551234567" }, fake.fetchImpl);
    expect((await call()).isError).toBe(false);
    expect(fake.state.calls[1].form?.get("loginType")).toBe("1");
  });

  it("says what to check on a wrong password, and never echoes the password", async () => {
    const fake = fakeYunmai({ username: USER, password: "something else" });
    const { call } = await connect(ENV, fake.fetchImpl);
    const r = await call();
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Yunmai refused the sign-in: The account or password {2}is incorrect\. \(code 107\)/);
    expect(r.text).toMatch(/Google, Apple or Facebook/);
    expect(r.text).not.toContain(PASS);
    // A refusal is remembered: the next call does not sign in again.
    const again = await call();
    expect(again.text).toMatch(/Not retried for 5 minutes after a refusal\./);
    expect(fake.state.logins).toBe(1);
  });

  it("a numeric password does not corrupt a result that happens to contain its digits", async () => {
    const fake = fakeYunmai({ username: USER, password: "1754", rows: [row("2026-12-06 07:05:11")] });
    const { call } = await connect({ ...ENV, YUNMAI_PASSWORD: "1754" }, fake.fetchImpl);
    const r = await call();
    expect(r.isError).toBe(false);
    expect(r.json!.readings[0].bmr_kcal).toBe(1754);
  });

  it("a refresh whose new token is also refused falls back to one fresh sign-in", async () => {
    const fake = fakeYunmai({ username: USER, password: PASS, rows: [row("2026-12-06 07:05:11")] });
    const { call } = await connect(ENV, fake.fetchImpl);
    await call();
    fake.state.validTokens.clear();
    // The refresh mints a token, but Yunmai forgets it at once.
    const origAdd = fake.state.validTokens.add.bind(fake.state.validTokens);
    let refreshing = true;
    fake.state.validTokens.add = ((t: string) => (refreshing && t.startsWith("access-2") ? fake.state.validTokens : origAdd(t))) as never;
    const r = await call();
    refreshing = false;
    expect(r.json!.count).toBe(1);
    expect(fake.state.refreshes).toBe(1);
    expect(fake.state.logins).toBe(2);
  });

  it("refreshes an expired token, and signs in again when the refresh is refused", async () => {
    const fake = fakeYunmai({ username: USER, password: PASS, rows: [row("2026-12-06 07:05:11")] });
    const { call } = await connect(ENV, fake.fetchImpl);
    await call();
    // Yunmai forgets the token: the next call refreshes it.
    fake.state.validTokens.clear();
    expect((await call()).json!.count).toBe(1);
    expect(fake.state.refreshes).toBe(1);
    expect(fake.state.logins).toBe(1);
    // And when the refresh token is refused too, it signs in again, once.
    fake.state.validTokens.clear();
    fake.state.refreshWorks = false;
    expect((await call()).json!.count).toBe(1);
    expect(fake.state.refreshes).toBe(2);
    expect(fake.state.logins).toBe(2);
  });

  it("concurrent first calls share one sign-in", async () => {
    const fake = fakeYunmai({ username: USER, password: PASS });
    const { call } = await connect(ENV, fake.fetchImpl);
    await Promise.all([call(), call(), call()]);
    expect(fake.state.logins).toBe(1);
  });

  it("reports an unreachable Yunmai by host, not as a crash", async () => {
    const failing = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const { call } = await connect(ENV, failing);
    const r = await call();
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Yunmai could not be reached \(intaccount\.iyunmai\.com\): fetch failed/);
  });
});

describe("readings", () => {
  it("reports what the scale measured, nulls what it did not, and says who produced each reading", async () => {
    const fake = fakeYunmai({
      username: USER,
      password: PASS,
      rows: [
        row("2026-12-01 07:01:00"),
        row("2026-12-02 07:02:00", { dataType: "1", fat: "0", muscle: "0", water: "0", visFat: 0 }),
        // A weight typed into the app, stamped as MainDataUtil#a stamps it.
        row("2026-12-03 21:10:00", { dataType: "3", fat: "0", deviceName: "YUNMAI-UNKOWN", macNo: "00:00:00:00:00:10", deviceNo: "100000000000000" }),
        row("2026-12-04 07:04:00", { dataType: "2" }),
        row("2026-12-05 07:05:00", { dataType: "7", deviceName: undefined }),
        row("2026-12-05 08:00:00", { dataType: "", deviceName: undefined }), // present but empty: not a value the app knows
        row("2026-12-06 07:06:00", { weight: "0" }), // no weight: not a weigh-in
        row("bad time"),
      ],
    });
    const { call } = await connect(ENV, fake.fetchImpl);
    const r = (await call({ from: "2026-12-01", to: "2026-12-06" })).json!;
    expect(r.readings.map((x: any) => [x.date, x.time, x.source, x.weight_kg, x.body_fat_pct])).toEqual([
      ["2026-12-01", "07:01", "scale", 82.3, 21.3],
      ["2026-12-02", "07:02", "scale_no_impedance", 82.3, null],
      ["2026-12-03", "21:10", "manual", 82.3, null],
      ["2026-12-04", "07:04", "scale", 82.3, 21.3],
      ["2026-12-05", "07:05", "unknown", 82.3, null],
      ["2026-12-05", "08:00", "unknown", 82.3, null],
    ]);
    expect(r.by_source).toEqual({ scale: 2, scale_no_impedance: 1, manual: 1, unknown: 2 });
    expect(r.from_scale).toBe(3);
    expect(r.unreadable_rows).toBe(2);
    // A reading with no impedance carries no composition at all, even a stray nonzero one.
    expect(r.readings[1]).toMatchObject({ muscle_pct: null, protein_pct: null, bone_mass_kg: null, visceral_fat: null, bmi: 24.6 });
    expect(r.readings[0]).toMatchObject({
      taken_at: "2026-12-01T07:01:00-08:00",
      bmi: 24.6, muscle_pct: 47.2, skeletal_muscle_pct: 42.1, water_pct: 54.9, protein_pct: 17.8,
      bone_mass_kg: 3.1, visceral_fat: 9, bmr_kcal: 1754, body_age: 33, device: "YUNMAI-ISM2",
    });
    const noManual = (await call({ from: "2026-12-01", to: "2026-12-06", include_manual: false })).json!;
    expect(noManual.readings.map((x: any) => x.source)).not.toContain("manual");
    expect(r.readings[2].source_basis).toMatch(/placeholder device/);
    expect(r.readings[0].source_basis).toBe("taken on YUNMAI-ISM2");
  });

  it("a Wi-Fi scale's weigh-in that Yunmai marks dataType 3 is the scale's: the device decides, not dataType", async () => {
    // The shape of the first real weigh-in seen in production, anonymised: a
    // Wi-Fi scale's reading with no record id, no body composition, a BMI, a
    // real device name, and dataType 3.
    const wifi = {
      __epoch: wallToInstant("2026-12-07", "06:41:07", "America/Los_Angeles") / 1000,
      userId: 31415926,
      createTime: "2026-12-07 06:41:07",
      weight: "82.3",
      bmi: "24.6",
      fat: "0",
      bone: "0",
      bmr: "0",
      muscle: "0",
      water: "0",
      protein: "0",
      visFat: 0,
      skeletalMuscle: "0",
      somaAge: 0,
      resistance: 0,
      dataType: "3",
      deviceName: "YUNMAI-SIGNAL-H1WS",
    };
    const fake = fakeYunmai({ username: USER, password: PASS, rows: [wifi] });
    const { call } = await connect(ENV, fake.fetchImpl);
    const r = (await call({ from: "2026-12-01", to: "2026-12-07" })).json!;
    expect(r.readings).toEqual([
      {
        yunmai_id: null,
        taken_at: "2026-12-07T06:41:07-08:00",
        date: "2026-12-07",
        time: "06:41",
        source: "scale_no_impedance",
        source_basis: "taken on YUNMAI-SIGNAL-H1WS; dataType 3, no body-fat reading, so weight only",
        weight_kg: 82.3,
        body_fat_pct: null,
        bmi: 24.6,
        muscle_pct: null,
        skeletal_muscle_pct: null,
        water_pct: null,
        protein_pct: null,
        bone_mass_kg: null,
        visceral_fat: null,
        bmr_kcal: null,
        body_age: null,
        device: "YUNMAI-SIGNAL-H1WS",
      },
    ]);
    expect(r.from_scale).toBe(1);
    // include_manual: false keeps it: it is not a hand entry.
    expect((await call({ from: "2026-12-01", to: "2026-12-07", include_manual: false })).json!.count).toBe(1);
  });

  it("a real device with any other dataType is the scale's, its composition used only when it measured one", () => {
    const at = { createTime: "2026-12-07 06:41:07", weight: 82.3, bmi: 24.6 };
    const r = (o: Record<string, unknown>) => readingFrom({ ...at, deviceName: "YUNMAI-SIGNAL-H1WS", ...o }, "UTC")!;
    expect(r({ dataType: "3", fat: "21.3", muscle: "47.2" })).toMatchObject({ source: "scale", body_fat_pct: 21.3, muscle_pct: 47.2 });
    expect(r({ dataType: "3", fat: "0", muscle: "47.2" })).toMatchObject({ source: "scale_no_impedance", body_fat_pct: null, muscle_pct: null });
    expect(r({ dataType: "7" }).source).toBe("scale_no_impedance");
    expect(r({ dataType: "" }).source).toBe("scale_no_impedance");
    // dataType 1 is the app's own "no impedance", whatever the row carries.
    expect(r({ dataType: "1", fat: "21.3" })).toMatchObject({ source: "scale_no_impedance", body_fat_pct: null });
  });

  it("a name Java wrote for no device is no device", () => {
    for (const name of ["null", "NULL", "undefined", "unknown", "  "]) {
      const x = readingFrom({ createTime: "2026-12-07 06:41:07", weight: 80, dataType: "3", deviceName: name }, "UTC")!;
      expect([x.source, x.device]).toEqual(["manual", null]);
    }
  });

  it("the placeholder device is a hand entry whichever of its three marks is present", () => {
    for (const mark of [
      { deviceName: "yunmai-unkown" },
      { deviceName: " YUNMAI-UNKNOWN " }, // a later app spelling it right
      { macNo: "00:00:00:00:00:10" },
      { macNo: "00-00-00-00-00-10" },
      { macNo: "000000000010" },
      { deviceNo: "100000000000000" },
      // The placeholder MAC wins over a real-looking name.
      { deviceName: "YUNMAI-SIGNAL-H1WS", macNo: "00:00:00:00:00:10" },
    ]) {
      expect(readingFrom({ createTime: "2026-12-07 06:41:07", weight: 80, dataType: "0", ...mark }, "UTC")?.source).toBe("manual");
    }
    // With no device at all, dataType 3 still means a hand entry.
    expect(readingFrom({ createTime: "2026-12-07 06:41:07", weight: 80, dataType: "3" }, "UTC")?.source).toBe("manual");
  });

  it("include_manual: false drops a hand entry even when Yunmai marks it dataType 0", async () => {
    const typed = row("2026-12-06 07:00:00", { dataType: "0", deviceName: "YUNMAI-UNKOWN", macNo: "00:00:00:00:00:10" });
    const fake = fakeYunmai({ username: USER, password: PASS, rows: [typed, row("2026-12-06 07:05:00")] });
    const { call } = await connect(ENV, fake.fetchImpl);
    const all = (await call({ from: "2026-12-06", to: "2026-12-06" })).json!;
    expect(all.readings.map((x: any) => x.source)).toEqual(["manual", "scale"]);
    const scaleOnly = (await call({ from: "2026-12-06", to: "2026-12-06", include_manual: false })).json!;
    expect(scaleOnly.readings.map((x: any) => x.source)).toEqual(["scale"]);
  });

  it("filters the end of the range, drops a doubled row, and bounds the range", async () => {
    const twice = row("2026-12-02 07:00:00");
    const fake = fakeYunmai({ username: USER, password: PASS, rows: [row("2026-12-01 23:59:59"), twice, { ...twice }, row("2026-12-03 00:00:00")] });
    const { call } = await connect(ENV, fake.fetchImpl);
    const r = (await call({ from: "2026-12-01", to: "2026-12-02" })).json!;
    expect(r.readings.map((x: any) => x.taken_at)).toEqual(["2026-12-01T23:59:59-08:00", "2026-12-02T07:00:00-08:00"]);
    expect((await call({ from: "2025-01-01", to: "2026-12-06" })).text).toMatch(/at most 366/);
    expect((await call({ from: "2026-12-06", to: "2026-12-01" })).text).toMatch(/before/);
    expect((await call({ from: "2026-13-01" })).text).toMatch(/YYYY-MM-DD/);
  });
});

describe("time", () => {
  it("reads a wall clock in the account's zone, across both daylight-saving changes", () => {
    const tz = "America/Los_Angeles";
    expect(isoWithOffset(wallToInstant("2026-07-01", "07:00:00", tz), tz)).toBe("2026-07-01T07:00:00-07:00");
    expect(isoWithOffset(wallToInstant("2026-12-01", "07:00:00", tz), tz)).toBe("2026-12-01T07:00:00-08:00");
    // 01:30 happens twice on 2026-11-01: the earlier one, as SimpleDateFormat reads it.
    expect(new Date(wallToInstant("2026-11-01", "01:30:00", tz)).toISOString()).toBe("2026-11-01T08:30:00.000Z");
    // 02:30 never happens on 2026-03-08: read as standard time, 03:30 daylight.
    expect(isoWithOffset(wallToInstant("2026-03-08", "02:30:00", tz), tz)).toBe("2026-03-08T03:30:00-07:00");
    expect(isoWithOffset(wallToInstant("2026-12-06", "07:05:11", "Asia/Shanghai"), "Asia/Shanghai")).toBe("2026-12-06T07:05:11+08:00");
    expect(readingFrom({ createTime: "2026-12-06 07:05:11", weight: 80 }, "Europe/London")?.taken_at).toBe("2026-12-06T07:05:11+00:00");
    // Far from UTC, where half a day either side is not enough.
    const nz = "Pacific/Auckland";
    expect(isoWithOffset(wallToInstant("2026-09-27", "02:30:00", nz), nz)).toBe("2026-09-27T03:30:00+13:00");
    expect(new Date(wallToInstant("2026-04-05", "02:30:00", nz)).toISOString()).toBe("2026-04-04T13:30:00.000Z");
    expect(isoWithOffset(wallToInstant("2026-12-06", "07:05:11", nz), nz)).toBe("2026-12-06T07:05:11+13:00");
    expect(isoWithOffset(wallToInstant("2026-12-06", "07:05:11", "Pacific/Chatham"), "Pacific/Chatham")).toBe("2026-12-06T07:05:11+13:45");
  });

  it("refuses a zone that is not one", async () => {
    const { call } = await connect({ ...ENV, YUNMAI_TZ: "Pacific Time" });
    expect((await call()).text).toMatch(/YUNMAI_TZ is "Pacific Time", which is not an IANA time zone/);
  });

  it("computes the app's request code: this minute, /100,000, ×100", () => {
    expect(requestCode(Date.parse("2026-12-07T00:47:31.123Z"))).toBe(String(Math.floor(Date.parse("2026-12-07T00:47:00Z") / 100_000) * 100));
  });
});
