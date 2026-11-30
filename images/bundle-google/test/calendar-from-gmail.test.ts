/**
 * Events Gmail creates from an email (Google `eventType: "fromGmail"`) accept
 * only some fields on update — a strad delta on the vendored tree
 * (`vendor/google-calendar-shared/README.md`). Google 400s a title change on
 * one and answers 200 to a description change while discarding it, so
 * `update_calendar_event` reads the event's type first whenever an update
 * touches a locked field, and refuses without writing.
 *
 * Driven over a real MCP client through the OAuth client and the real request
 * builders; only `fetch` and the token are stubbed. The stub plays Google: a
 * PATCH with `summary` on a fromGmail event is a 400 with Google's message.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { OAuth2Client } from "google-auth-library";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  createDefaultClient,
  createMCPServer,
} from "google-calendar-workspace-mcp-server-shared";

const realFetch = globalThis.fetch;
type Call = { method: string; url: URL; body?: Record<string, unknown> };
let calls: Call[] = [];
let eventType: string | undefined;
let n = 0;

beforeEach(() => {
  calls = [];
  eventType = "fromGmail";
  vi.spyOn(OAuth2Client.prototype, "getAccessToken").mockResolvedValue({
    token: "tok",
    res: null,
  } as never);
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/calendars/primary")) {
      return new Response(JSON.stringify({ id: "me@gmail.com" }), {
        status: 200,
      });
    }
    const method = String(init.method ?? "GET");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: u, body });
    if (method === "PATCH" && body?.summary !== undefined) {
      return new Response(
        JSON.stringify({
          error: { code: 400, message: "Invalid event type for this update." },
        }),
        { status: 400 },
      );
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    const event = {
      id: "gm1",
      summary: "Stay at Hotel",
      start: { date: "2026-11-30" },
      end: { date: "2026-12-03" },
      htmlLink: "https://www.google.com/calendar/event?eid=abc",
      ...(eventType ? { eventType } : {}),
      ...body,
    };
    if (method === "GET" && u.pathname.endsWith("/events")) {
      return new Response(
        JSON.stringify({ summary: "me", timeZone: "UTC", items: [event] }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify(event), { status: 200 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

async function call(name: string, args: Record<string, unknown>) {
  n += 1;
  const env = {
    GOOGLE_CALENDAR_AUTH_MODE: "oauth",
    GOOGLE_CALENDAR_OAUTH_CLIENT_ID: `from-gmail-${n}`,
    GOOGLE_CALENDAR_OAUTH_CLIENT_SECRET: "secret",
    GOOGLE_CALENDAR_OAUTH_REFRESH_TOKEN: `refresh-${n}`,
  };
  const { server, registerHandlers } = createMCPServer({ version: "0" });
  await registerHandlers(server, () => createDefaultClient(env));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  try {
    const result = await client.callTool({ name, arguments: args });
    return { result, text: JSON.stringify(result.content) };
  } finally {
    await client.close();
  }
}

test.each([
  [{ summary: "CANCELED: Stay" }, "summary"],
  [{ description: "cancelled" }, "description"],
  [{ start_date: "2026-12-01" }, "start"],
  [{ attachments: [{ file_url: "https://example.com/a" }] }, "attachments"],
  [{ location: "x", show_as: "free" }, "location"],
])(
  "update %j on a fromGmail event is refused before any write",
  async (args, named) => {
    const { result, text } = await call("update_calendar_event", {
      event_id: "gm1",
      ...args,
    });
    expect(result.isError).toBe(true);
    expect(text).toContain('eventType \\"fromGmail\\"');
    expect(text).toContain(named);
    expect(text).toContain("delete_calendar_event");
    expect(text).toContain("Nothing was changed");
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  },
);

test("an allowed field on a fromGmail event PATCHes without a read first", async () => {
  const { result } = await call("update_calendar_event", {
    event_id: "gm1",
    show_as: "free",
  });
  expect(result.isError).toBeFalsy();
  expect(calls.map((c) => c.method)).toEqual(["PATCH"]);
});

test.each([[{ attendees: ["a@example.com"] }], [{ start_timezone: "UTC" }]])(
  "%j on a fromGmail event is not locked, and PATCHes without a read",
  async (args) => {
    const { result } = await call("update_calendar_event", {
      event_id: "gm1",
      ...args,
    });
    expect(result.isError).toBeFalsy();
    expect(calls.map((c) => c.method)).toEqual(["PATCH"]);
  },
);

test("an ordinary event's description change reads, then PATCHes", async () => {
  eventType = "default";
  const { result, text } = await call("update_calendar_event", {
    event_id: "gm1",
    description: "notes",
  });
  expect(result.isError).toBeFalsy();
  expect(text).toContain("Event Updated Successfully");
  expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
  expect(calls[1].body).toEqual({ description: "notes" });
});

test("a 400 surfaces Google's own message", async () => {
  eventType = undefined;
  const { result, text } = await call("update_calendar_event", {
    event_id: "gm1",
    summary: "x",
  });
  expect(result.isError).toBe(true);
  expect(text).toContain("Google said: Invalid event type for this update.");
  expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
});

test("get and list name a fromGmail event's type; a default event gets no line", async () => {
  const got = await call("get_calendar_event", { event_id: "gm1" });
  expect(got.text).toContain("**Type:** Created from Gmail (fromGmail)");
  const listed = await call("list_calendar_events", {
    calendar_ids: ["primary"],
  });
  expect(listed.text).toContain("**Type:** Created from Gmail (fromGmail)");
  eventType = "default";
  const plain = await call("get_calendar_event", { event_id: "gm1" });
  expect(plain.text).not.toContain("**Type:**");
});

test("delete works on a fromGmail event and says so in its description", async () => {
  const { result } = await call("delete_calendar_event", {
    event_id: "gm1",
    send_updates: "none",
  });
  expect(result.isError).toBeFalsy();
  expect(calls.map((c) => c.method)).toEqual(["DELETE"]);
});
