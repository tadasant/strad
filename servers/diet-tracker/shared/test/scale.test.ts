/**
 * The smart-scale sync, end to end through a real MCP client: `get_body`'s
 * sync on read, `sync_scale`, and what is and is not filed, against a fake
 * `yunmai` target that answers `list_weigh_ins` in that server's shape.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { afterEach, describe, expect, it } from "vitest";

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createMCPServer, MemoryStore, syncRange, type ReachClient } from "../src/index.js";

// 2026-11-30 12:00 in Los Angeles: a Monday.
const NOW = Date.parse("2026-11-30T20:00:00Z");

function reading(taken_at: string, source: string, weight_kg: number, body_fat_pct: number | null) {
  return { yunmai_id: 1, taken_at, date: taken_at.slice(0, 10), time: taken_at.slice(11, 16), source, weight_kg, body_fat_pct, bmi: 24.6 };
}

const WEEK = [
  reading("2026-11-28T07:05:11-08:00", "scale", 82.3, 21.3),
  reading("2026-11-29T07:12:40-08:00", "scale_no_impedance", 82.0, 30), // a stray fat value: not filed
  reading("2026-11-29T21:00:00-08:00", "manual", 85.0, null), // typed into the app: never filed
  reading("2026-11-30T06:58:02-08:00", "scale", 81.8, 21.0),
  reading("2026-11-30T07:30:00-08:00", "unknown", 81.9, null), // unknown origin: never filed
];

function fakeScale(answer: () => { text: string; isError?: boolean } = () => ({ text: JSON.stringify({ readings: WEEK }) })) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client: ReachClient = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name !== "yunmai__list_weigh_ins") return { content: [{ type: "text", text: `tool ${name} is not granted` }], isError: true };
      const a = answer();
      return { content: [{ type: "text", text: a.text }], ...(a.isError ? { isError: true } : {}) };
    },
    async close() {},
  };
  return { calls, factory: () => client };
}

const open: Client[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

async function connect(opts: { scale?: string; reach?: () => ReachClient; now?: () => number } = {}) {
  let clock = opts.now ?? (() => NOW);
  const created = createMCPServer({
    version: "t",
    env: { DIET_TRACKER_STORE: "memory", ...(opts.scale ? { DIET_TRACKER_SCALE_SLUG: opts.scale } : {}) },
    store: new MemoryStore(),
    now: () => new Date(clock()),
    ...(opts.reach ? { reach: opts.reach } : {}),
  });
  const server = new Server({ name: "t", version: "0" }, { capabilities: { tools: {}, resources: {} } });
  await created.registerHandlers(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  open.push(client);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    if (r.isError) return { error: r.content[0].text } as Record<string, any>;
    return JSON.parse(r.content[0].text) as Record<string, any>;
  };
  return { client, call, setClock: (f: () => number) => (clock = f) };
}

describe("get_body syncs the scale on read", () => {
  it("files only what the scale produced, before it reads the week back", async () => {
    const scale = fakeScale();
    const { call } = await connect({ scale: "yunmai", reach: scale.factory });
    const body = await call("get_body", { from: "2026-11-23", to: "2026-12-06" });
    // Every reading is asked for, so the ones left out are counted here, with why.
    expect(scale.calls).toEqual([{ name: "yunmai__list_weigh_ins", args: { from: "2026-11-23", to: "2026-11-30", include_manual: true } }]);
    expect(body.scale_sync).toEqual({
      status: "synced", slug: "yunmai", from: "2026-11-23", to: "2026-11-30", imported: 5, already_imported: 0,
      readings: 5, not_from_scale: 2,
      skipped: [
        { taken_at: "2026-11-29T21:00:00-08:00", source: "manual", reason: "typed into the scale's app, not taken on the scale" },
        { taken_at: "2026-11-30T07:30:00-08:00", source: "unknown", reason: 'source "unknown" is not the scale\'s' },
      ],
    });
    expect(body.days.map((d: any) => [d.date, d.weight, d.body_fat_pct, d.records.map((r: any) => r.source)])).toEqual([
      ["2026-11-28", 82.3, 21.3, ["yunmai", "yunmai"]],
      ["2026-11-29", 82, null, ["yunmai"]],
      ["2026-11-30", 81.8, 21, ["yunmai", "yunmai"]],
    ]);
    expect(body.days[0].records.map((r: any) => r.id)).toEqual(["yunmai:body_fat:20261128T150511Z", "yunmai:weight:20261128T150511Z"]);
    expect(body.weeks.map((w: any) => [w.week_start, w.days_weighed, w.average_weight])).toEqual([
      ["2026-11-23", 2, 82.2],
      ["2026-11-30", 1, 81.8],
    ]);
  });

  it("does not ask again for a range it synced minutes ago, and files nothing twice when it does", async () => {
    const scale = fakeScale();
    let t = NOW;
    const { call } = await connect({ scale: "yunmai", reach: scale.factory, now: () => t });
    await call("get_body", { from: "2026-11-23", to: "2026-11-30" });
    const again = await call("get_body", { from: "2026-11-28", to: "2026-11-30" });
    expect(again.scale_sync).toEqual({ status: "current", slug: "yunmai", from: "2026-11-28", to: "2026-11-30" });
    expect(scale.calls).toHaveLength(1);
    t += 6 * 60_000;
    const later = await call("get_body", { from: "2026-11-23", to: "2026-11-30" });
    expect(later.scale_sync).toMatchObject({ status: "synced", imported: 0, already_imported: 5 });
    expect(later.days.flatMap((d: any) => d.records)).toHaveLength(5);
  });

  it("answers from the sheet when the scale fails, and says why", async () => {
    const refused = fakeScale(() => ({ text: "Yunmai refused the sign-in: The account or password  is incorrect. (code 107).", isError: true }));
    const { call } = await connect({ scale: "yunmai", reach: refused.factory });
    await call("log_measurements", { date: "2026-11-30", readings: [{ metric: "weight", value: 80, unit: "kg" }] });
    const body = await call("get_body", { from: "2026-11-30", to: "2026-11-30" });
    expect(body.days[0].weight).toBe(80);
    expect(body.scale_sync).toMatchObject({ status: "failed", error: expect.stringMatching(/^The scale \(yunmai\) said: Yunmai refused the sign-in/) });

    const ungranted = fakeScale();
    const other = await connect({ scale: "yunmai-other", reach: ungranted.factory });
    const b2 = await other.call("get_body", { from: "2026-11-30", to: "2026-11-30" });
    expect(b2.scale_sync.error).toMatch(/could not be reached \(yunmai-other__list_weigh_ins\).*reaches: grant/);

    const garbled = fakeScale(() => ({ text: "<html>" }));
    const b3 = await (await connect({ scale: "yunmai", reach: garbled.factory })).call("get_body", { from: "2026-11-30", to: "2026-11-30" });
    expect(b3.scale_sync).toMatchObject({ status: "failed", error: expect.stringMatching(/expected JSON/) });
  });

  it("without a scale, get_body reads the sheet alone and stays read-only", async () => {
    const { client, call } = await connect();
    const body = await call("get_body", { from: "2026-11-30", to: "2026-11-30" });
    expect(body.scale_sync).toBeUndefined();
    const listed = (await client.listTools()).tools.find((t) => t.name === "get_body")!;
    expect(listed.annotations?.readOnlyHint).toBe(true);
    const withScale = await connect({ scale: "yunmai", reach: fakeScale().factory });
    const listed2 = (await withScale.client.listTools()).tools.find((t) => t.name === "get_body")!;
    expect(listed2.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  });

  it("does not sync a range that is all in the future", async () => {
    const scale = fakeScale();
    const { call } = await connect({ scale: "yunmai", reach: scale.factory });
    const body = await call("get_body", { from: "2026-12-07", to: "2026-12-13" });
    expect(body.scale_sync).toBeUndefined();
    expect(scale.calls).toEqual([]);
  });
});

describe("sync_scale", () => {
  it("names the variable when no scale is configured", async () => {
    const { call } = await connect();
    expect((await call("sync_scale")).error).toMatch(/DIET_TRACKER_SCALE_SLUG is not set/);
  });

  it("syncs the last 14 days by default, and a hand-deleted reading stays deleted", async () => {
    const scale = fakeScale();
    const { call } = await connect({ scale: "yunmai", reach: scale.factory });
    const r = await call("sync_scale");
    expect(scale.calls[0].args).toEqual({ from: "2026-11-17", to: "2026-11-30", include_manual: true });
    expect(r).toMatchObject({ status: "synced", imported: 5, not_from_scale: 2 });
    await call("update_body_entry", { id: "yunmai:weight:20261128T150511Z", deleted: true });
    const again = await call("sync_scale", { from: "2026-11-28", to: "2026-11-28" });
    expect(again).toMatchObject({ imported: 0, already_imported: 5 });
    const day = await call("get_body", { from: "2026-11-28", to: "2026-11-28" });
    expect(day.days[0].weight).toBeNull();
    expect((await call("sync_scale", { from: "2026-12-01", to: "2026-12-05" })).error).toMatch(/after today/);
    expect((await call("sync_scale", { from: "2025-01-01", to: "2026-11-30" })).error).toMatch(/at most 366/);
  });

  it("shares its keys with import_scale_readings: the same reading by either path is one row", async () => {
    const scale = fakeScale();
    const { call } = await connect({ scale: "yunmai", reach: scale.factory });
    await call("import_scale_readings", { source: "yunmai", readings: [{ taken_at: "2026-11-28T07:05:11-08:00", metric: "weight", value: 82.3, unit: "kg" }] });
    const r = await call("sync_scale", { from: "2026-11-28", to: "2026-11-30" });
    expect(r).toMatchObject({ imported: 4, already_imported: 1 });
  });
});

describe("syncRange", () => {
  it("ends at today and asks for at most 366 days", () => {
    expect(syncRange("2026-11-01", "2026-12-31", "2026-11-30")).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(syncRange("2026-12-01", "2026-12-31", "2026-11-30")).toBeNull();
    expect(syncRange("2025-01-01", "2026-11-30", "2026-11-30")).toEqual({ from: "2025-11-30", to: "2026-11-30" });
  });
});

describe("the built module", () => {
  it("loads under plain node: no import cycle leaves a constant uninitialised", () => {
    // Vitest's loader orders modules differently from Node's, so a cycle can pass here and crash the bundle.
    const build = fileURLToPath(new URL("../build/index.js", import.meta.url));
    const out = execFileSync(process.execPath, ["-e", `import(${JSON.stringify(build)}).then((m) => console.log(m.TOOL_NAMES.length))`]).toString();
    expect(out.trim()).toBe("18");
  });
});

describe("bounds on the sync on read", () => {
  it("reports a failure without retrying it on every read, and sync_scale retries at once", async () => {
    let n = 0;
    const refused = fakeScale(() => {
      n += 1;
      return { text: "Yunmai refused the sign-in (code 107).", isError: true };
    });
    let t = NOW;
    const { call } = await connect({ scale: "yunmai", reach: refused.factory, now: () => t });
    await call("get_body", { from: "2026-11-30", to: "2026-11-30" });
    const again = await call("get_body", { from: "2026-11-29", to: "2026-11-30" });
    expect(again.scale_sync.error).toMatch(/Not retried on read for another 5 min; sync_scale retries now\./);
    expect(n).toBe(1);
    expect((await call("sync_scale")).error).toMatch(/code 107/);
    expect(n).toBe(2);
    t += 6 * 60_000;
    await call("get_body", { from: "2026-11-30", to: "2026-11-30" });
    expect(n).toBe(3);
  });

  it("two reads at once share one sync, and file each reading once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const client: ReachClient = {
      async callTool() {
        calls += 1;
        await gate;
        return { content: [{ type: "text", text: JSON.stringify({ readings: WEEK }) }] };
      },
      async close() {},
    };
    const { call } = await connect({ scale: "yunmai", reach: () => client });
    const a = call("get_body", { from: "2026-11-23", to: "2026-11-30" });
    const b = call("get_body", { from: "2026-11-23", to: "2026-11-30" });
    await new Promise((r) => setTimeout(r, 20));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(calls).toBe(1);
    expect([ra.scale_sync.status, rb.scale_sync.status].sort()).toEqual(["current", "synced"]);
    expect(rb.days.flatMap((d: any) => d.records)).toHaveLength(5);
  });

  it("answers without the scale when it does not answer in time", async () => {
    const client: ReachClient = {
      callTool: () => new Promise(() => {}),
      async close() {},
    };
    const { call } = await connect({ scale: "yunmai", reach: () => client });
    const started = Date.now();
    const body = await call("get_body", { from: "2026-11-30", to: "2026-11-30" });
    expect(body.scale_sync).toMatchObject({ status: "failed", error: "The scale (yunmai) did not answer in 8s." });
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 20_000);
});

describe("a Wi-Fi scale's weigh-in, as production first saw it", () => {
  // What the yunmai server answers for a Wi-Fi scale's reading that Yunmai marks
  // dataType 3 (anonymised): the scale's, weight only, no Yunmai record id.
  const WIFI = {
    yunmai_id: null,
    taken_at: "2026-11-30T06:41:07-08:00",
    date: "2026-11-30",
    time: "06:41",
    source: "scale_no_impedance",
    source_basis: "taken on YUNMAI-SIGNAL-H1WS; dataType 3, no body-fat reading, so weight only",
    weight_kg: 82.3,
    body_fat_pct: null,
    bmi: 24.6,
    device: "YUNMAI-SIGNAL-H1WS",
  };

  it("is filed once, keyed on its instant, with no record id", async () => {
    const scale = fakeScale(() => ({ text: JSON.stringify({ readings: [WIFI] }) }));
    let t = NOW;
    const { call } = await connect({ scale: "yunmai", reach: scale.factory, now: () => t });
    const body = await call("get_body", { from: "2026-11-30", to: "2026-11-30" });
    expect(body.scale_sync).toMatchObject({ status: "synced", imported: 1, readings: 1, not_from_scale: 0 });
    expect(body.days[0].records.map((r: any) => [r.id, r.metric, r.value, r.unit, r.time, r.source])).toEqual([
      ["yunmai:weight:20261130T144107Z", "weight", 82.3, "kg", "06:41", "yunmai"],
    ]);
    // A later sync and an explicit one file nothing twice.
    t += 6 * 60_000;
    expect((await call("get_body", { from: "2026-11-30", to: "2026-11-30" })).scale_sync).toMatchObject({ imported: 0, already_imported: 1 });
    expect(await call("sync_scale", { from: "2026-11-30", to: "2026-11-30" })).toMatchObject({ imported: 0, already_imported: 1 });
    expect((await call("get_body", { from: "2026-11-30", to: "2026-11-30" })).days[0].weigh_ins).toBe(1);
  });

  it("a reading typed into the app is counted and explained, never filed", async () => {
    const typed = { ...WIFI, source: "manual", source_basis: "typed into the app: the placeholder device the app stamps on a hand entry", device: "YUNMAI-UNKOWN" };
    const scale = fakeScale(() => ({ text: JSON.stringify({ readings: [typed] }) }));
    const { call } = await connect({ scale: "yunmai", reach: scale.factory });
    const r = await call("sync_scale", { from: "2026-11-30", to: "2026-11-30" });
    expect(r).toMatchObject({ imported: 0, readings: 1, not_from_scale: 1 });
    expect(r.skipped).toEqual([
      { taken_at: "2026-11-30T06:41:07-08:00", source: "manual", reason: "typed into the app: the placeholder device the app stamps on a hand entry" },
    ]);
  });
});

describe("a truncated answer from the scale", () => {
  it("reports how many readings the scale has and how many it did not see", async () => {
    const scale = fakeScale(() => ({ text: JSON.stringify({ count: 1500, truncated: "Showing the newest 1000 of 1500", readings: WEEK }) }));
    const { call } = await connect({ scale: "yunmai", reach: scale.factory });
    const r = await call("sync_scale", { from: "2026-11-23", to: "2026-11-30" });
    expect(r).toMatchObject({ readings: 1500, not_seen: 1495, not_from_scale: 2 });
  });
});

