// Pins: slack_pin_message, slack_unpin_message, slack_list_pins.
//
// Two things to defend. A repeated pin or unpin is a success that says nothing
// changed, because Slack answers it with an error. And a token without pins:write
// or pins:read, which is every Slack app installed before these tools existed,
// gets an error naming the scope while every other tool keeps working.
//
// Driven through createRegisterTools and the real SlackClient over a stubbed
// fetch, so the registration, the wire and the wording are checked together.
import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';

import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { SlackClient } from '../src/server.js';
import { createRegisterTools, parseEnabledToolGroups } from '../src/tools.js';
import { PIN_PREVIEW_CHARS } from '../src/tools/list-pins.js';
import { createIntegrationMockSlackClient } from '../src/slack-client/slack-client.integration-mock.js';

const CHANNEL = 'C1234567890';
const TS = '1700000000.000100';
const ARGS = { channel_id: CHANNEL, message_ts: TS };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers each Slack method from `routes` and records what was sent. */
function stubSlack(routes) {
  const requests = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = url.pathname.replace('/api/', '');
    requests.push({
      method,
      verb: init?.method,
      auth: init?.headers?.Authorization,
      query: Object.fromEntries(url.searchParams),
      body: init?.body ? JSON.parse(init.body) : undefined,
    });
    const answer = routes[method];
    assert.ok(answer, `unexpected call to ${method}`);
    return answer instanceof Response ? answer : Response.json(answer);
  };
  return requests;
}

/** The registered server surface, listed and called the way an MCP client does. */
function connect(groups, client = new SlackClient('xoxb-test')) {
  const handlers = new Map();
  const server = { setRequestHandler: (schema, handler) => handlers.set(schema, handler) };
  createRegisterTools(() => client, groups)(server);
  return {
    names: async () => (await handlers.get(ListToolsRequestSchema)()).tools.map((t) => t.name),
    call: async (name, args) => {
      const result = await handlers.get(CallToolRequestSchema)({ params: { name, arguments: args } });
      return { isError: result.isError === true, text: result.content[0].text };
    },
  };
}

// ---------------------------------------------------------------------------
// tool groups
// ---------------------------------------------------------------------------

test('pin and unpin are write-only; listing pins is in both groups', async () => {
  const pinTools = async (env) =>
    (await connect(parseEnabledToolGroups(env)).names()).filter((n) => /pin/.test(n)).sort();

  assert.deepEqual(await pinTools('readonly'), ['slack_list_pins']);
  const all = ['slack_list_pins', 'slack_pin_message', 'slack_unpin_message'];
  assert.deepEqual(await pinTools('write'), all);
  assert.deepEqual(await pinTools('readonly,write'), all);
  assert.deepEqual(await pinTools(undefined), all);
});

test('the read-only group cannot call pin or unpin, not merely fail to list them', async () => {
  const requests = stubSlack({});
  const readonly = connect(['readonly']);
  await assert.rejects(readonly.call('slack_pin_message', ARGS), /Unknown tool/);
  await assert.rejects(readonly.call('slack_unpin_message', ARGS), /Unknown tool/);
  assert.equal(requests.length, 0);
});

// ---------------------------------------------------------------------------
// pin and unpin
// ---------------------------------------------------------------------------

for (const { tool, method, done, noop, settled } of [
  {
    tool: 'slack_pin_message',
    method: 'pins.add',
    done: /^Message pinned\./,
    noop: /^Message was already pinned; nothing changed\./,
    settled: ['already_pinned'],
  },
  {
    tool: 'slack_unpin_message',
    method: 'pins.remove',
    done: /^Message unpinned\./,
    noop: /^Message was not pinned; nothing changed\..*slack_list_pins/,
    settled: ['no_pin', 'not_pinned'],
  },
]) {
  test(`${tool} sends channel and timestamp to ${method}`, async () => {
    const requests = stubSlack({ [method]: { ok: true } });
    const result = await connect(['write']).call(tool, ARGS);

    assert.equal(result.isError, false);
    assert.match(result.text, done);
    assert.ok(result.text.includes(CHANNEL) && result.text.includes(TS));
    assert.deepEqual(requests, [
      {
        method,
        verb: 'POST',
        auth: 'Bearer xoxb-test',
        query: {},
        body: { channel: CHANNEL, timestamp: TS },
      },
    ]);
  });

  for (const error of settled) {
    test(`${tool}: ${error} is a success that says nothing changed`, async () => {
      stubSlack({ [method]: { ok: false, error } });
      const result = await connect(['write']).call(tool, ARGS);
      assert.equal(result.isError, false);
      assert.match(result.text, noop);
    });
  }

  test(`${tool} refuses a missing or empty argument before calling Slack`, async () => {
    const requests = stubSlack({});
    const { call } = connect(['write']);
    for (const args of [{}, { channel_id: CHANNEL }, { ...ARGS, message_ts: '' }]) {
      assert.equal((await call(tool, args)).isError, true);
    }
    assert.equal(requests.length, 0);
  });
}

test("each tool forgives only its own already-done errors, not the other's", async () => {
  stubSlack({
    'pins.add': { ok: false, error: 'not_pinned' },
    'pins.remove': { ok: false, error: 'already_pinned' },
    'pins.list': { ok: false, error: 'no_pin' },
  });
  const { call } = connect(['write']);
  assert.equal((await call('slack_pin_message', ARGS)).isError, true);
  assert.equal((await call('slack_unpin_message', ARGS)).isError, true);
  assert.equal((await call('slack_list_pins', { channel_id: CHANNEL })).isError, true);
});

// ---------------------------------------------------------------------------
// failures
// ---------------------------------------------------------------------------

for (const { tool, method, scope } of [
  { tool: 'slack_pin_message', method: 'pins.add', scope: 'pins:write' },
  { tool: 'slack_unpin_message', method: 'pins.remove', scope: 'pins:write' },
  { tool: 'slack_list_pins', method: 'pins.list', scope: 'pins:read' },
]) {
  test(`${tool}: missing_scope names ${scope}, whether or not Slack does`, async () => {
    for (const needed of [scope, undefined]) {
      stubSlack({ [method]: { ok: false, error: 'missing_scope', needed } });
      const result = await connect(['write']).call(tool, ARGS);
      assert.equal(result.isError, true);
      assert.match(result.text, /missing_scope/);
      assert.ok(result.text.includes(`needs the OAuth scope: ${scope}`), result.text);
    }
  });

  test(`${tool}: any other Slack error is an error carrying Slack's code, and no scope`, async () => {
    for (const error of ['channel_not_found', 'not_in_channel', 'ratelimited']) {
      stubSlack({ [method]: { ok: false, error } });
      const result = await connect(['write']).call(tool, ARGS);
      assert.equal(result.isError, true);
      assert.ok(result.text.includes(`Slack API error on ${method}: ${error}`), result.text);
      assert.doesNotMatch(result.text, /OAuth scope/);
    }
  });

  test(`${tool}: an HTTP failure reports its status`, async () => {
    stubSlack({ [method]: new Response('', { status: 503, statusText: 'Service Unavailable' }) });
    const result = await connect(['write']).call(tool, ARGS);
    assert.equal(result.isError, true);
    assert.match(result.text, /503 Service Unavailable/);
  });
}

test('a token without the pin scopes still serves the other tools', async () => {
  const missing = { ok: false, error: 'missing_scope' };
  stubSlack({ 'pins.add': missing, 'pins.list': missing, 'reactions.add': { ok: true } });
  const { names, call } = connect(['write']);
  assert.ok((await names()).includes('slack_pin_message'));
  assert.equal((await call('slack_pin_message', ARGS)).isError, true);
  assert.equal((await call('slack_react_to_message', { ...ARGS, emoji: 'eyes' })).isError, false);
});

// ---------------------------------------------------------------------------
// listing
// ---------------------------------------------------------------------------

test('slack_list_pins gives each pin the ts to unpin it by, its people, text and link', async () => {
  const requests = stubSlack({
    'pins.list': {
      ok: true,
      items: [
        {
          type: 'message',
          channel: CHANNEL,
          created: 1700000100,
          created_by: 'U045GH6IJKL',
          message: {
            type: 'message',
            user: 'U012AB3CDEF',
            text: 'Runbook\nsecond line',
            ts: TS,
            permalink: 'https://example.slack.com/archives/C1234567890/p1700000000000100',
          },
        },
        {
          type: 'message',
          created: 1700000050,
          message: {
            type: 'message',
            bot_id: 'B012AB3CDEF',
            text: 'x'.repeat(PIN_PREVIEW_CHARS + 1),
            ts: '1700000001.000200',
            thread_ts: TS,
          },
        },
        { type: 'message', message: { type: 'message', text: '', ts: '1700000002.000300' } },
        { type: 'file', created: 1700000000, file: { id: 'F0123ABCD', name: 'old.pdf' } },
      ],
    },
  });
  const { isError, text } = await connect(['readonly']).call('slack_list_pins', {
    channel_id: CHANNEL,
  });

  assert.equal(isError, false);
  assert.equal(requests[0].verb, 'GET');
  assert.deepEqual(requests[0].query, { channel: CHANNEL });

  assert.match(text, /^# Pins in C1234567890 — 4\n/);
  assert.ok(text.includes(`ts: ${TS} — by U012AB3CDEF`));
  assert.ok(text.includes('pinned by U045GH6IJKL at 2023-11-14T22:15:00.000Z'));
  assert.ok(text.includes('   Runbook\n   second line\n'));
  assert.ok(text.includes('permalink: https://example.slack.com/archives/'));
  assert.ok(text.includes(`(reply in thread ${TS}) — by B012AB3CDEF`));
  assert.ok(text.includes(`${'x'.repeat(PIN_PREVIEW_CHARS)}… [cut, ${PIN_PREVIEW_CHARS + 1} characters]`));
  assert.ok(text.includes('(no text'));
  assert.ok(text.includes('file: old.pdf — id: F0123ABCD'));
});

test('slack_list_pins does not cut an emoji in half', async () => {
  const text = `${'x'.repeat(PIN_PREVIEW_CHARS - 1)}🎉 tail`;
  stubSlack({ 'pins.list': { ok: true, items: [{ type: 'message', message: { text, ts: TS } }] } });
  const result = await connect(['readonly']).call('slack_list_pins', { channel_id: CHANNEL });
  assert.ok(result.text.includes('x… [cut'));
});

test('slack_list_pins says so when nothing is pinned', async () => {
  stubSlack({ 'pins.list': { ok: true, items: [] } });
  const result = await connect(['readonly']).call('slack_list_pins', { channel_id: CHANNEL });
  assert.deepEqual(result, { isError: false, text: `Nothing is pinned in ${CHANNEL}.` });
});

test('pin, list, repeat, unpin round-trips against the client mock', async () => {
  const { call } = connect(['write'], createIntegrationMockSlackClient());
  const list = async () => (await call('slack_list_pins', { channel_id: CHANNEL })).text;

  assert.match((await call('slack_pin_message', ARGS)).text, /^Message pinned/);
  assert.match((await call('slack_pin_message', ARGS)).text, /already pinned/);
  assert.ok((await list()).includes(TS));
  assert.match((await call('slack_unpin_message', ARGS)).text, /^Message unpinned/);
  assert.match((await call('slack_unpin_message', ARGS)).text, /was not pinned/);
  assert.match(await list(), /^Nothing is pinned/);
});
