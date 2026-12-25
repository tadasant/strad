/**
 * `list_calendar_events` with no `time_min` starts from now, which is what its
 * schema promises. A strad delta on the vendored tree
 * (`vendor/google-calendar-shared/README.md`, `HACKS.md` #166): upstream sent no
 * `timeMin`, and Google's own default is no lower bound, so "what's next"
 * answered with the oldest events in the calendar.
 *
 * Driven over a real MCP client, through the OAuth client and the real request
 * builders. The `fetch` stub applies `timeMin` / `timeMax` / `maxResults` the
 * way Google documents them (the lower bound is on an event's END), so the
 * tests see the wrong events and not only the wrong parameter.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { OAuth2Client } from 'google-auth-library';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createDefaultClient, createMCPServer } from 'google-calendar-workspace-mcp-server-shared';

const NOW = '2026-12-01T18:00:00.000Z';
const realFetch = globalThis.fetch;
let requests: URL[] = [];
let n = 0;

const EVENTS = [
  { summary: 'Years ago', start: '2019-03-01T17:00:00Z', end: '2019-03-01T18:00:00Z' },
  { summary: 'This morning', start: '2026-12-01T16:00:00Z', end: '2026-12-01T17:00:00Z' },
  { summary: 'In progress', start: '2026-12-01T17:30:00Z', end: '2026-12-01T18:30:00Z' },
  { summary: 'Next', start: '2026-12-01T20:00:00Z', end: '2026-12-01T21:00:00Z' },
];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  requests = [];
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
  vi.spyOn(OAuth2Client.prototype, 'getAccessToken').mockResolvedValue({
    token: 'tok',
    res: null,
  } as never);
  globalThis.fetch = (async (url: string) => {
    const u = new URL(String(url));
    const path = decodeURIComponent(u.pathname);
    if (path.endsWith('/calendars/primary')) return json({ id: 'me@example.com' });
    if (path.endsWith('/users/me/calendarList')) {
      return json({
        items: [
          { id: 'me@example.com', summary: 'Me', primary: true, selected: true },
          { id: 'shared@example.com', summary: 'Partner', selected: true },
        ],
      });
    }
    if (!/\/calendars\/[^/]+\/events$/.test(path)) return json({}, 500);
    requests.push(u);
    const min = u.searchParams.get('timeMin');
    const max = u.searchParams.get('timeMax');
    if (min && max && Date.parse(min) >= Date.parse(max)) {
      return json({ error: { code: 400, message: 'The specified time range is empty.' } }, 400);
    }
    const items = EVENTS.filter(
      (e) =>
        (!min || Date.parse(e.end) > Date.parse(min)) &&
        (!max || Date.parse(e.start) < Date.parse(max)),
    )
      .slice(0, Number(u.searchParams.get('maxResults') ?? 250))
      .map((e, i) => ({
        id: `e${i}`,
        iCalUID: `${e.summary}@google.com`,
        summary: e.summary,
        start: { dateTime: e.start },
        end: { dateTime: e.end },
      }));
    return json({ summary: 'Me', timeZone: 'UTC', items });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function list(args: Record<string, unknown>) {
  n += 1;
  const env = {
    GOOGLE_CALENDAR_AUTH_MODE: 'oauth',
    GOOGLE_CALENDAR_OAUTH_CLIENT_ID: `time-min-${n}`,
    GOOGLE_CALENDAR_OAUTH_CLIENT_SECRET: 'secret',
    GOOGLE_CALENDAR_OAUTH_REFRESH_TOKEN: `refresh-${n}`,
  };
  const { server, registerHandlers } = createMCPServer({ version: '0' });
  await registerHandlers(server, () => createDefaultClient(env));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(b);
  try {
    const result = await client.callTool({ name: 'list_calendar_events', arguments: args });
    const text = (result.content as Array<{ text: string }>).map((c) => c.text).join('\n');
    return { result, text, titles: [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]) };
  } finally {
    await client.close();
  }
}

const mins = () => requests.map((u) => u.searchParams.get('timeMin'));

test('with no time_min it lists from now, in-progress events included, and says so', async () => {
  const { text, titles } = await list({ calendar_ids: ['primary'], max_results: 2 });
  expect(titles).toEqual(['In progress', 'Next']);
  expect(mins()).toEqual([NOW]);
  expect(text).toContain(`**From:** now (${NOW}). Earlier events are not included; pass time_min`);
});

test('every calendar searched gets the same bound', async () => {
  await list({});
  expect(mins()).toEqual([NOW, NOW]);
});

test('a time_max in the future and a query both keep the default', async () => {
  await list({ calendar_ids: ['primary'], time_max: '2026-12-02T00:00:00Z' });
  await list({ calendar_ids: ['primary'], query: 'dentist' });
  expect(mins()).toEqual([NOW, NOW]);
});

test('a time_min the caller gives is sent as given, and nothing is said about a default', async () => {
  const { text, titles } = await list({
    calendar_ids: ['primary'],
    time_min: '2019-01-01T00:00:00Z',
  });
  expect(titles).toEqual(['Years ago', 'This morning', 'In progress', 'Next']);
  expect(mins()).toEqual(['2019-01-01T00:00:00Z']);
  expect(text).not.toContain('**From:**');
});

test('a time_max that is not in the future gets no default, which Google would refuse', async () => {
  const past = await list({ calendar_ids: ['primary'], time_max: '2020-01-01T00:00:00Z' });
  expect(past.result.isError).toBeFalsy();
  expect(past.titles).toEqual(['Years ago']);
  expect(past.text).not.toContain('**From:**');
  const atNow = await list({ calendar_ids: ['primary'], time_max: NOW });
  expect(atNow.result.isError).toBeFalsy();
  expect(mins()).toEqual([null, null]);
});
