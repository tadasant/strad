// Reaching content that is not on a channel's first page.
//
// `conversations.history` returns TOP-LEVEL messages, newest first, one page at
// a time. A thread reply is not in it, and neither is a file attached to one.
// An agent that read the newest page of a channel and nothing else once told
// two people a set of documents had "never been shared" when they had been
// posted, weeks earlier, as a file in a thread reply. Nothing errored: the tool
// answered truthfully about the one page it read, and said nothing about what
// it had not.
//
// So what is pinned here is the SIGNPOSTING as much as the mechanics:
//
//   1. slack_get_channel pages back (cursor, oldest, latest) and says on every
//      page that replies and their files are elsewhere, and where.
//   2. slack_list_files finds a file wherever it was posted and names the
//      thread it sits in, falling back to files.info when files.list omits it.
//   3. slack_scan_channel is a SCAN, and its answer always carries its coverage,
//      so "no match" is never mistaken for "never said".
import { test } from 'vitest';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';

import { SlackClient, createMCPServer } from '../src/server.js';

import { getChannelTool } from '../src/tools/get-channel.js';
import { getThreadTool } from '../src/tools/get-thread.js';
import { listFilesTool, MAX_SHARE_LOOKUPS } from '../src/tools/list-files.js';
import { scanChannelTool } from '../src/tools/scan-channel.js';
import { parseTimeBound } from '../src/tools/time-bounds.js';
import { listFiles } from '../src/slack-client/lib/list-files.js';
import { getMessages } from '../src/slack-client/lib/get-messages.js';

const CHANNEL = 'C0TESTCHAN1';

function msg(ts: string, text: string, extra: Record<string, unknown> = {}) {
  return { type: 'message', user: 'U0POSTER01', text, ts, ...extra };
}

/** A client whose every call is recorded. Only the methods a test supplies exist. */
function fakeClient(impl: Record<string, (...args: any[]) => any>) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const client: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(impl)) {
    client[name] = async (...args: unknown[]) => {
      calls.push({ name, args });
      return fn(...args);
    };
  }
  return { client: client as any, calls };
}

async function call(tool: { handler: (a: unknown) => Promise<any> }, args: unknown) {
  const result = await tool.handler(args);
  return { text: result.content[0].text as string, isError: result.isError === true };
}

const CHANNEL_INFO = {
  id: CHANNEL,
  name: 'test',
  is_channel: true,
  is_private: false,
  is_archived: false,
  is_general: false,
  created: 1_700_000_000,
};

// ---------------------------------------------------------------------------
// Time bounds
// ---------------------------------------------------------------------------

test('a time bound accepts a Slack ts, Unix seconds, or an ISO date — and refuses anything else by name', () => {
  assert.equal(parseTimeBound('1793100000.000100', 'oldest'), '1793100000.000100');
  assert.equal(parseTimeBound('1793100000', 'oldest'), '1793100000');
  assert.equal(parseTimeBound('2026-10-07', 'oldest'), String(Date.UTC(2026, 9, 7) / 1000));
  assert.equal(parseTimeBound('2026-10-07T15:00:00Z', 'latest'), String(Date.UTC(2026, 9, 7, 15) / 1000));
  // Slack answers a malformed bound with an empty page, which reads as "nothing
  // was posted then". Refusing is the only honest answer.
  assert.throws(() => parseTimeBound('last week', 'oldest'), /oldest "last week" is not a time/);
  assert.throws(() => parseTimeBound('2026-13-45', 'latest'), /latest/);
  // Date.parse would roll this over to 2026-03-02.
  assert.throws(() => parseTimeBound('2026-02-30', 'latest'), /latest/);
  // No offset is UTC, never the server's zone.
  assert.equal(parseTimeBound('2026-10-07T15:00:00', 'latest'), String(Date.UTC(2026, 9, 7, 15) / 1000));
});

// ---------------------------------------------------------------------------
// slack_get_channel
// ---------------------------------------------------------------------------

test('slack_get_channel forwards cursor, oldest and latest, and prints the next cursor', async () => {
  const { client, calls } = fakeClient({
    getChannel: () => CHANNEL_INFO,
    getMessages: () => ({
      messages: [msg('1795000000.000200', 'newer'), msg('1794000000.000100', 'older')],
      hasMore: true,
      nextCursor: 'bmV4dA==',
    }),
  });
  const { text } = await call(getChannelTool(null as any, () => client), {
    channel_id: CHANNEL,
    message_limit: 2,
    cursor: 'cHJldg==',
    oldest: '2026-10-07',
    latest: '1795500000.000000',
  });

  const [, opts] = calls.find((c) => c.name === 'getMessages')!.args as [string, any];
  assert.deepEqual(opts, {
    limit: 2,
    cursor: 'cHJldg==',
    oldest: String(Date.UTC(2026, 9, 7) / 1000),
    latest: '1795500000.000000',
    inclusive: true,
  });
  assert.match(text, /next_cursor: bmV4dA== — pass it as cursor/);
  assert.match(text, /reaches back to ts 1794000000\.000100/);
  // Upstream's hint was "increase message_limit", which tops out at 100.
  assert.doesNotMatch(text, /Increase message_limit/);
});

test('every page says thread replies and their files are not in it, and a thread parent says how to open it', async () => {
  const { client } = fakeClient({
    getChannel: () => CHANNEL_INFO,
    getMessages: () => ({
      messages: [
        msg('1793100000.000100', 'please review these', {
          thread_ts: '1793100000.000100',
          reply_count: 15,
          latest_reply: '1795900000.000500',
        }),
        msg('1793000000.000100', 'no thread here'),
      ],
      hasMore: false,
    }),
  });
  const { text } = await call(getChannelTool(null as any, () => client), { channel_id: CHANNEL });

  assert.match(
    text,
    /🧵 Thread: 15 replies, latest 2026-11-28T\S+\. Replies and any files in them are NOT shown here — open with slack_get_thread \(thread_ts: 1793100000\.000100\)/
  );
  assert.equal(text.match(/🧵 Thread:/g)?.length, 1, 'a message with no replies gets no pointer');
  assert.match(text, /this is the start of the history/);
  assert.match(text, /slack_list_files and slack_scan_channel/);
});

test('an empty bounded page does not read as "the channel is empty"', async () => {
  const { client } = fakeClient({
    getChannel: () => CHANNEL_INFO,
    getMessages: () => ({ messages: [], hasMore: false }),
  });
  const { text } = await call(getChannelTool(null as any, () => client), {
    channel_id: CHANNEL,
    oldest: '2026-10-07',
  });
  assert.match(text, /No top-level messages in this range/);
  assert.doesNotMatch(text, /No messages in this channel yet/);
});

test('a bad time bound is an error, never an empty page', async () => {
  const { client, calls } = fakeClient({ getChannel: () => CHANNEL_INFO, getMessages: () => ({}) });
  const { text, isError } = await call(getChannelTool(null as any, () => client), {
    channel_id: CHANNEL,
    oldest: 'yesterday',
  });
  assert.ok(isError);
  assert.match(text, /oldest "yesterday" is not a time/);
  assert.ok(!calls.some((c) => c.name === 'getMessages'));
});

test('the history client sends cursor and bounds to conversations.history', async () => {
  const original = globalThis.fetch;
  let seen: URL | undefined;
  globalThis.fetch = (async (url: string) => {
    seen = new URL(url);
    return { ok: true, json: async () => ({ ok: true, messages: [], has_more: false }) };
  }) as any;
  try {
    await getMessages('https://slack.com/api', {}, CHANNEL, {
      limit: 5,
      cursor: 'abc',
      oldest: '1700000000',
      latest: '1800000000.000001',
    });
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(seen!.pathname, '/api/conversations.history');
  assert.equal(seen!.searchParams.get('cursor'), 'abc');
  assert.equal(seen!.searchParams.get('oldest'), '1700000000');
  assert.equal(seen!.searchParams.get('latest'), '1800000000.000001');
});

// ---------------------------------------------------------------------------
// slack_get_thread
// ---------------------------------------------------------------------------

test('slack_get_thread pages a long thread, and a cursor page without the parent does not invent one', async () => {
  const { client, calls } = fakeClient({
    getThread: () => ({
      messages: [msg('1793200000.000300', 'reply 201'), msg('1793200000.000400', 'reply 202')],
      hasMore: true,
      nextCursor: 'dGhyZWFk',
    }),
  });
  const { text } = await call(getThreadTool(null as any, () => client), {
    channel_id: CHANNEL,
    thread_ts: '1793100000.000100',
    cursor: 'cHJldg==',
  });
  assert.deepEqual((calls[0].args as any[])[2], { limit: 50, cursor: 'cHJldg==' });
  assert.doesNotMatch(text, /Parent Message/);
  assert.match(text, /Replies \(2\+\)/);
  assert.match(text, /next_cursor: dGhyZWFk/);
});

// ---------------------------------------------------------------------------
// slack_list_files
// ---------------------------------------------------------------------------

const THREAD_FILE = {
  id: 'F0THREAD001',
  name: 'report.zip',
  title: 'Quarterly report',
  filetype: 'zip',
  size: 39 * 1024 * 1024,
  user: 'U0POSTER01',
  created: 1793200000,
  permalink: 'https://example.slack.com/files/U0POSTER01/F0THREAD001/report.zip',
  shares: {
    private: {
      [CHANNEL]: [{ ts: '1793200000.000200', thread_ts: '1793100000.000100' }],
    },
  },
};

const TOP_LEVEL_FILE = {
  id: 'F0TOPLVL001',
  name: 'plan.pdf',
  filetype: 'pdf',
  size: 2048,
  user: 'U0POSTER02',
  created: 1793300000,
  shares: { public: { [CHANNEL]: [{ ts: '1793300000.000100', reply_count: 3 }] } },
};

test('slack_list_files names the thread a reply-attached file lives in, and how to open it', async () => {
  const { client } = fakeClient({
    listFiles: () => ({ files: [TOP_LEVEL_FILE, THREAD_FILE], page: 1, pages: 1, total: 2 }),
  });
  const { text } = await call(listFilesTool(null as any, () => client), { channel_id: CHANNEL });

  assert.match(text, /📄 report\.zip — "Quarterly report" \(zip, 39\.0 MB\) — id: F0THREAD001/);
  assert.match(text, /uploaded by U0POSTER01 at 2026-10-2\dT/);
  assert.match(
    text,
    /thread reply ts 1793200000\.000200 in thread 1793100000\.000100 → slack_get_thread \(channel_id: C0TESTCHAN1, thread_ts: 1793100000\.000100\)/
  );
  assert.match(text, /permalink: https:\/\/example\.slack\.com\/files\//);
  assert.match(text, /top-level message ts 1793300000\.000100, a thread parent with 3 replies/);
  assert.match(text, /2 in all, page 1 of 1/);
});

test('slack_list_files converts bounds and types into files.list parameters', async () => {
  const { client, calls } = fakeClient({
    listFiles: () => ({ files: [], page: 1, pages: 1, total: 0 }),
  });
  const { text } = await call(listFilesTool(null as any, () => client), {
    channel_id: CHANNEL,
    user: 'U0POSTER01',
    ts_from: '2026-10-07',
    ts_to: '1795000000.999999',
    types: ['pdfs', 'zips'],
    count: 10,
    page: 2,
  });
  assert.deepEqual(calls[0].args[0], {
    channel: CHANNEL,
    user: 'U0POSTER01',
    tsFrom: String(Date.UTC(2026, 9, 7) / 1000),
    tsTo: '1795000000', // files.list takes whole seconds
    types: 'pdfs,zips',
    count: 10,
    page: 2,
  });
  assert.match(text, /That includes files on thread replies/);
  assert.match(text, /a document shared as a link/);
});

test('a file files.list returns without `shares` is looked up with files.info, a bounded number of times', async () => {
  const bare = (i: number) => ({ id: `F0BARE${String(i).padStart(4, '0')}`, name: `f${i}.txt`, channels: [CHANNEL] });
  const files = Array.from({ length: MAX_SHARE_LOOKUPS + 2 }, (_, i) => bare(i));
  const { client, calls } = fakeClient({
    listFiles: () => ({ files, page: 1, pages: 3, total: 120 }),
    getFileInfo: (id: string) =>
      id === 'F0BARE0000'
        ? { id, shares: { public: { [CHANNEL]: [{ ts: '1793200000.000900', thread_ts: '1793100000.000100' }] } } }
        : { id },
  });
  const { text } = await call(listFilesTool(null as any, () => client), { channel_id: CHANNEL, count: 100 });

  assert.equal(calls.filter((c) => c.name === 'getFileInfo').length, MAX_SHARE_LOOKUPS);
  assert.match(text, /f0\.txt[\s\S]*thread reply ts 1793200000\.000900 in thread 1793100000\.000100/);
  assert.match(text, /shared in C0TESTCHAN1 — Slack did not say which message; it may be in a thread/);
  // 24 looked up and still unlocated, plus the 2 past the cap.
  assert.match(text, /26 file\(s\) above came without the message they are on/);
  assert.match(text, /pass page: 2 for the next \(older\) page/);
});

test('the files.list client carries the missing scope into its error', async () => {
  const original = globalThis.fetch;
  let seen: URL | undefined;
  globalThis.fetch = (async (url: string) => {
    seen = new URL(url);
    return { ok: true, json: async () => ({ ok: false, error: 'missing_scope', needed: 'files:read' }) };
  }) as any;
  try {
    await assert.rejects(
      listFiles('https://slack.com/api', {}, { channel: CHANNEL, tsFrom: '1700000000', types: 'pdfs' }),
      /files\.list: missing_scope — this call needs the OAuth scope: files:read/
    );
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(seen!.pathname, '/api/files.list');
  assert.equal(seen!.searchParams.get('channel'), CHANNEL);
  assert.equal(seen!.searchParams.get('ts_from'), '1700000000');
  assert.equal(seen!.searchParams.get('types'), 'pdfs');
  assert.equal(seen!.searchParams.get('count'), '50');
  assert.equal(seen!.searchParams.get('page'), '1');
});

// ---------------------------------------------------------------------------
// slack_scan_channel
// ---------------------------------------------------------------------------

const PARENT = msg('1793100000.000100', 'Please review the attached', {
  thread_ts: '1793100000.000100',
  reply_count: 2,
});

function scanFixture(overrides: Record<string, (...a: any[]) => any> = {}) {
  return fakeClient({
    getMessages: () => ({
      messages: [msg('1795000000.000100', 'nothing to see'), PARENT],
      hasMore: false,
    }),
    getThread: () => ({
      messages: [
        PARENT,
        msg('1793200000.000200', 'here you go', {
          thread_ts: PARENT.ts,
          files: [{ id: 'F0THREAD001', name: 'Quarterly-Report.zip' }],
        }),
        msg('1793200000.000300', 'thanks', { thread_ts: PARENT.ts }),
      ],
      hasMore: false,
    }),
    ...overrides,
  });
}

test('slack_scan_channel finds a file name inside a thread reply, and says which thread', async () => {
  const { client } = scanFixture();
  const { text } = await call(scanChannelTool(null as any, () => client), {
    channel_id: CHANNEL,
    query: 'quarterly',
  });
  assert.match(text, /1 match\(es\)/);
  assert.match(text, /reply in thread 1793100000\.000100 — matched in file Quarterly-Report\.zip \(id: F0THREAD001\)/);
  assert.match(text, /open with slack_get_thread \(thread_ts: 1793100000\.000100\)/);
  assert.match(text, /Reached the start of the channel history/);
  assert.match(text, /Threads: 1 of 1 opened, 2 replies read/);
  assert.match(text, /not a Slack search/);
});

test('a scan that stopped early says so, and hands back the cursor to continue', async () => {
  const { client, calls } = scanFixture({
    getMessages: (_c: string, opts: any) => ({
      messages: Array.from({ length: opts.limit }, (_, i) => msg(`17950000${String(i).padStart(2, '0')}.000100`, 'x')),
      hasMore: true,
      nextCursor: `after-${opts.limit}`,
    }),
  });
  const { text } = await call(scanChannelTool(null as any, () => client), {
    channel_id: CHANNEL,
    query: 'absent',
    max_messages: 250,
  });
  // 200 then exactly the 50 left: the cursor never points past a half-read page.
  assert.deepEqual(
    calls.filter((c) => c.name === 'getMessages').map((c) => (c.args[1] as any).limit),
    [200, 50]
  );
  assert.match(text, /0 match\(es\)/);
  assert.match(text, /Top-level messages: 250/);
  assert.match(text, /older messages were NOT scanned\. next_cursor: after-50/);
});

test('threads past max_threads are listed rather than silently skipped', async () => {
  const parents = ['1793000003.000100', '1793000002.000100', '1793000001.000100'].map((ts) =>
    msg(ts, 'p', { thread_ts: ts, reply_count: 1 })
  );
  const { client, calls } = scanFixture({
    getMessages: () => ({ messages: parents, hasMore: false }),
    getThread: (_c: string, ts: string) => ({ messages: [msg(ts, 'p')], hasMore: false }),
  });
  const { text } = await call(scanChannelTool(null as any, () => client), {
    channel_id: CHANNEL,
    query: 'q',
    max_threads: 1,
  });
  assert.equal(calls.filter((c) => c.name === 'getThread').length, 1);
  assert.match(text, /Threads: 1 of 3 opened/);
  assert.match(text, /NOT opened \(over max_threads\): 1793000002\.000100, 1793000001\.000100/);
});

test('a refused thread read stops the scan from opening more, and names what it skipped', async () => {
  const parents = ['1793000002.000100', '1793000001.000100'].map((ts) =>
    msg(ts, 'p', { thread_ts: ts, reply_count: 1 })
  );
  const { client, calls } = scanFixture({
    getMessages: () => ({ messages: parents, hasMore: false }),
    getThread: () => {
      throw new Error('Failed to fetch thread: 429 Too Many Requests');
    },
  });
  const { text, isError } = await call(scanChannelTool(null as any, () => client), {
    channel_id: CHANNEL,
    query: 'q',
  });
  assert.ok(!isError, 'a partial scan is still an answer');
  assert.equal(calls.filter((c) => c.name === 'getThread').length, 1);
  assert.match(text, /Threads: 0 of 2 opened/);
  assert.match(text, /NOT read \(Slack rate-limited a thread read: Failed to fetch thread: 429/);
  assert.match(text, /1793000002\.000100, 1793000001\.000100/);
});

test('a thread error that is not a rate limit skips that thread and reads the rest', async () => {
  const parents = ['1793000002.000100', '1793000001.000100'].map((ts) =>
    msg(ts, 'p', { thread_ts: ts, reply_count: 1 })
  );
  const { client } = scanFixture({
    getMessages: () => ({ messages: parents, hasMore: false }),
    getThread: (_c: string, ts: string) => {
      if (ts === '1793000002.000100') throw new Error('Slack API error on conversations.replies: thread_not_found');
      return { messages: [msg(ts, 'p'), msg('1793000001.000200', 'the needle', { thread_ts: ts })], hasMore: false };
    },
  });
  const { text } = await call(scanChannelTool(null as any, () => client), { channel_id: CHANNEL, query: 'needle' });
  assert.match(text, /1 match\(es\)/);
  assert.match(text, /Threads: 1 of 2 opened/);
  assert.match(text, /Thread 1793000002\.000100 could not be read: .*thread_not_found/);
  assert.doesNotMatch(text, /rate-limited/);
});

test('a history page that fails partway keeps every match so far, and the cursor to retry from', async () => {
  const { client } = scanFixture({
    getMessages: (_c: string, opts: any) => {
      if (opts.cursor === 'page2') throw new Error('Failed to fetch messages: 429 Too Many Requests');
      return { messages: [msg('1795000000.000100', 'the needle')], hasMore: true, nextCursor: 'page2' };
    },
  });
  const { text, isError } = await call(scanChannelTool(null as any, () => client), {
    channel_id: CHANNEL,
    query: 'needle',
  });
  assert.ok(!isError, 'a partial scan is still an answer');
  assert.match(text, /1 match\(es\)/);
  assert.match(text, /History read FAILED partway \(Failed to fetch messages: 429.*next_cursor: page2/);
});

test('an empty page that still claims more is followed, not mistaken for the end', async () => {
  const { client, calls } = scanFixture({
    getMessages: (_c: string, opts: any) =>
      opts.cursor
        ? { messages: [msg('1794000000.000100', 'the needle')], hasMore: false }
        : { messages: [], hasMore: true, nextCursor: 'next' },
  });
  const { text } = await call(scanChannelTool(null as any, () => client), { channel_id: CHANNEL, query: 'needle' });
  assert.equal(calls.filter((c) => c.name === 'getMessages').length, 2);
  assert.match(text, /1 match\(es\)/);
  assert.match(text, /Reached the start of the channel history/);
});

test('a scan with bounds asks Slack for inclusive bounds, and matches across Slack\'s HTML escaping', async () => {
  const { client, calls } = scanFixture({
    getMessages: () => ({ messages: [msg('1794000000.000100', 'Q&amp;A notes')], hasMore: false }),
  });
  const { text } = await call(scanChannelTool(null as any, () => client), {
    channel_id: CHANNEL,
    query: 'q&a',
    oldest: '1794000000.000100',
  });
  assert.equal((calls[0].args[1] as any).inclusive, true);
  assert.match(text, /1 match\(es\)/);
  assert.match(text, /> Q&A notes/);
  assert.match(text, /start of the requested range/);
});

test('a thread read across pages skips the parent each page repeats', async () => {
  const { client } = scanFixture({
    getThread: (_c: string, _ts: string, opts: any) =>
      opts.cursor
        ? { messages: [PARENT, msg('1793200000.000400', 'needle two', { thread_ts: PARENT.ts })], hasMore: false }
        : {
            messages: [PARENT, msg('1793200000.000200', 'needle one', { thread_ts: PARENT.ts })],
            hasMore: true,
            nextCursor: 'more',
          },
  });
  const { text } = await call(scanChannelTool(null as any, () => client), { channel_id: CHANNEL, query: 'needle' });
  assert.match(text, /2 match\(es\)/);
  assert.match(text, /Threads: 1 of 1 opened, 2 replies read/);
});

test('a reply also sent to the channel is reported once, not twice', async () => {
  const broadcast = msg('1793200000.000200', 'the needle', { thread_ts: PARENT.ts, subtype: 'thread_broadcast' });
  const { client } = scanFixture({
    getMessages: () => ({ messages: [broadcast, PARENT], hasMore: false }),
    getThread: () => ({ messages: [PARENT, broadcast], hasMore: false }),
  });
  const { text } = await call(scanChannelTool(null as any, () => client), {
    channel_id: CHANNEL,
    query: 'needle',
  });
  assert.match(text, /1 match\(es\)/);
  assert.match(text, /reply in thread 1793100000\.000100/);
});

test('include_thread_replies: false opens nothing and says the threads went unread', async () => {
  const { client, calls } = scanFixture();
  const { text } = await call(scanChannelTool(null as any, () => client), {
    channel_id: CHANNEL,
    query: 'quarterly',
    include_thread_replies: false,
  });
  assert.ok(!calls.some((c) => c.name === 'getThread'));
  assert.match(text, /0 match\(es\)/);
  assert.match(text, /Threads: 1 in range, NONE opened/);
});

// ---------------------------------------------------------------------------
// Descriptions
// ---------------------------------------------------------------------------

test('the channel and thread tools tell a caller that replies and their files exist, and where', () => {
  const channel = getChannelTool(null as any, () => ({}) as any);
  assert.match(channel.description, /Thread replies are NOT included, and neither are files attached to them/);
  assert.match(channel.description, /slack_list_files/);
  assert.match(channel.description, /slack_scan_channel/);
  assert.match(channel.description, /next_cursor/);

  const thread = getThreadTool(null as any, () => ({}) as any);
  assert.match(thread.description, /Files attached to the parent or to any reply/);

  const scan = scanChannelTool(null as any, () => ({}) as any);
  assert.match(scan.description, /not Slack search/);
  assert.match(scan.description, /user token/);

  for (const tool of [listFilesTool(null as any, () => ({}) as any), scan]) {
    assert.match(tool.description, /\*\*Returns/);
    assert.match(tool.description, /\*\*Use cases:\*\*/);
    for (const [param, schema] of Object.entries(tool.inputSchema.properties)) {
      assert.ok((schema as any).description?.length > 40, `${tool.name}.${param} needs a real description`);
    }
  }
});

// ---------------------------------------------------------------------------
// End to end: an MCP client, the real SlackClient, a stubbed Slack Web API
// ---------------------------------------------------------------------------

test('end to end: a file posted only in a thread reply is found by all three routes', async () => {
  // The shape of the incident. The channel's newest page holds a thread
  // parent and none of its replies; one reply carries the file.
  const parent = {
    type: 'message',
    user: 'U0ASKER001',
    text: 'documents for the review',
    ts: '1793100000.000100',
    thread_ts: '1793100000.000100',
    reply_count: 2,
    latest_reply: '1793200000.000300',
  };
  const reply = {
    type: 'message',
    user: 'U0POSTER01',
    text: 'attached',
    ts: '1793200000.000200',
    thread_ts: parent.ts,
    files: [{ id: 'F0THREAD001', name: 'Quarterly-Report.zip' }],
  };
  const routes: Record<string, (q: URLSearchParams) => unknown> = {
    'conversations.info': () => ({ ok: true, channel: CHANNEL_INFO }),
    'conversations.history': (q) =>
      q.get('cursor')
        ? { ok: true, messages: [parent], has_more: false }
        : {
            ok: true,
            messages: [{ type: 'message', user: 'U0ASKER001', text: 'newest', ts: '1795000000.000100' }],
            has_more: true,
            response_metadata: { next_cursor: 'cGFnZTI=' },
          },
    'conversations.replies': () => ({ ok: true, messages: [parent, reply], has_more: false }),
    'files.list': () => ({
      ok: true,
      files: [{ ...THREAD_FILE, name: 'Quarterly-Report.zip' }],
      paging: { count: 50, total: 1, page: 1, pages: 1 },
    }),
  };
  const original = globalThis.fetch;
  const hits: string[] = [];
  globalThis.fetch = (async (url: string) => {
    const u = new URL(url);
    const method = u.pathname.replace('/api/', '');
    hits.push(method);
    const route = routes[method];
    assert.ok(route, `unexpected Slack call ${method}`);
    return { ok: true, status: 200, json: async () => route(u.searchParams) };
  }) as any;

  try {
    const created = createMCPServer({ version: '0' });
    const server = new Server({ name: 'slack', version: '0' }, { capabilities: { tools: {} } });
    await created.registerHandlers(server, () => new SlackClient('xoxb-test'));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'c', version: '0' });
    await client.connect(b);

    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('slack_list_files') && names.includes('slack_scan_channel'));

    const text = async (name: string, args: Record<string, unknown>) =>
      ((await client.callTool({ name, arguments: args })) as any).content[0].text as string;

    // 1. Paging the channel reaches the parent, which points into its thread.
    const first = await text('slack_get_channel', { channel_id: CHANNEL, message_limit: 1 });
    assert.match(first, /next_cursor: cGFnZTI=/);
    const second = await text('slack_get_channel', { channel_id: CHANNEL, cursor: 'cGFnZTI=' });
    assert.match(second, /🧵 Thread: 2 replies.*thread_ts: 1793100000\.000100/);
    assert.doesNotMatch(second, /Quarterly-Report/, 'a reply\'s file is not on a channel page');

    // 2. Listing files names the file and the thread it sits in.
    const files = await text('slack_list_files', { channel_id: CHANNEL });
    assert.match(files, /Quarterly-Report\.zip[\s\S]*in thread 1793100000\.000100/);

    // 3. Scanning finds it inside the reply.
    const scan = await text('slack_scan_channel', { channel_id: CHANNEL, query: 'report' });
    assert.match(scan, /reply in thread 1793100000\.000100 — matched in file Quarterly-Report\.zip/);

    assert.ok(hits.includes('files.list') && hits.includes('conversations.replies'));
    await client.close();
  } finally {
    globalThis.fetch = original;
  }
});
