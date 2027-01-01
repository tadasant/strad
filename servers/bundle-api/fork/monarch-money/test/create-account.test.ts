// `create_manual_account`, over a real MCP client and a fake Monarch.
//
// Monarch has no public API and this was never run against the live one, so
// what these pin is what the server SENDS and what it tells the caller, not
// that Monarch accepts it. The property that matters most is that no outcome
// leaves the caller unsure whether an account now exists.
//
// Every name, id and amount is invented.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createMCPServer } from '../src/server.js';
import { ACCOUNT_TYPES } from '../src/monarch-client/account-types.js';
import { createMemorySessionStore } from '../src/monarch-client/session-store.js';

type Input = {
  type: string;
  subtype: string;
  name: string;
  displayBalance: number;
  includeInNetWorth: boolean;
};
type Row = { id: string; displayName: string; isAsset: boolean; type: { name: string }; signed: number | null };

const LOGIN = 'https://api.monarch.test/auth/login/';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A Monarch that keeps accounts, answering the operations this tool uses. */
class FakeMonarch {
  rows: Row[] = [];
  creates: Input[] = [];
  queries: string[] = [];
  lists = 0;
  /** Replaces the create's answer. Call `commit` to have the account exist anyway. */
  onCreate?: (commit: () => string, signal?: AbortSignal | null) => Response | Promise<Response>;
  onList?: (nth: number) => Response | undefined;
  /** What Monarch makes of `displayBalance` on a liability. */
  sign = (isAsset: boolean, n: number): number | null => (isAsset ? n : -n);

  add(input: Input): string {
    const isAsset = ACCOUNT_TYPES[input.type as keyof typeof ACCOUNT_TYPES].isAsset;
    const id = `acct-${this.rows.length + 1}`;
    this.rows.push({
      id,
      displayName: input.name,
      isAsset,
      type: { name: input.type },
      signed: this.sign(isAsset, input.displayBalance),
    });
    return id;
  }

  fetch = (async (url: string, init: RequestInit) => {
    if (url === LOGIN) return json({ token: 'token-fake' });
    const { query, variables } = JSON.parse(String(init.body));
    this.queries.push(query);
    if (query.includes('createManualAccount(')) {
      this.creates.push(variables.input);
      const commit = () => this.add(variables.input);
      if (this.onCreate) return this.onCreate(commit, init.signal);
      return json({ data: { createManualAccount: { account: { id: commit() }, errors: null } } });
    }
    if (query.includes('snapshotsForAccount')) {
      const row = this.rows.find((r) => r.id === variables.accountId);
      const snaps =
        row?.signed == null ? [] : [{ date: '2026-01-02', signedBalance: row.signed }];
      return json({ data: { snapshotsForAccount: snaps } });
    }
    if (query.includes('GetAccounts')) {
      this.lists += 1;
      return this.onList?.(this.lists) ?? json({ data: { accounts: this.rows } });
    }
    throw new Error(`unexpected operation: ${query}`);
  }) as unknown as typeof fetch;
}

async function connect(monarch: FakeMonarch, env: NodeJS.ProcessEnv = {}) {
  const { server, registerHandlers } = createMCPServer({
    version: '0.0.0',
    sessionStore: createMemorySessionStore(),
    env: { MONARCH_COOKIE: 'csrftoken=csrf-fake; sessionid=sess-fake', ...env },
    endpoint: 'https://api.monarch.test/graphql',
    loginEndpoint: LOGIN,
    fetchImpl: monarch.fetch,
  });
  await registerHandlers(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (args: Record<string, unknown>) => {
    const res = await client.callTool({ name: 'create_manual_account', arguments: args });
    const text = (res.content as Array<{ text: string }>)[0]!.text;
    return { isError: res.isError === true, text, json: () => JSON.parse(text) };
  };
}

const HOUSE = {
  name: 'Example House',
  type: 'real_estate',
  subtype: 'primary_home',
  balance: 350000,
};
const MORTGAGE = { name: 'Example Mortgage', type: 'loan', subtype: 'mortgage', balance: -200000 };

let monarch: FakeMonarch;
let create: Awaited<ReturnType<typeof connect>>;
beforeEach(async () => {
  monarch = new FakeMonarch();
  create = await connect(monarch);
});

describe('creating', () => {
  test('a real-estate asset: the mutation sent, and the id returned', async () => {
    const res = await create(HOUSE);
    expect(res.isError).toBe(false);
    expect(res.json()).toEqual({
      created: true,
      accountId: 'acct-1',
      name: 'Example House',
      type: 'real_estate',
      subtype: 'primary_home',
      isAsset: true,
      balance: 350000,
      recordedBalance: 350000,
      includeInNetWorth: true,
    });
    expect(monarch.creates).toEqual([
      {
        type: 'real_estate',
        subtype: 'primary_home',
        includeInNetWorth: true,
        name: 'Example House',
        displayBalance: 350000,
      },
    ]);
    const sent = monarch.queries.find((q) => q.includes('createManualAccount('))!;
    expect(sent).toContain('$input: CreateManualAccountMutationInput!');
    expect(sent).toContain('account { id }');
  });

  test('a mortgage: negative in, amount owed on the wire, negative read back', async () => {
    const res = await create({ ...MORTGAGE, includeInNetWorth: false });
    expect(res.json()).toMatchObject({
      accountId: 'acct-1',
      isAsset: false,
      balance: -200000,
      recordedBalance: -200000,
      includeInNetWorth: false,
    });
    expect(res.json().warnings).toBeUndefined();
    expect(monarch.creates[0]).toMatchObject({ displayBalance: 200000, includeInNetWorth: false });
  });

  test('a liability Monarch stores with the other sign is reported, with its id', async () => {
    monarch.sign = (_isAsset, n) => n;
    const res = await create(MORTGAGE);
    expect(res.isError).toBe(false);
    expect(res.json()).toMatchObject({ accountId: 'acct-1', recordedBalance: 200000 });
    expect(res.json().warnings[0]).toContain('not the -200000 asked for');
    expect(res.json().warnings[0]).toContain('set_account_balance_history');
  });

  test('a failed or empty read-back still returns the id', async () => {
    monarch.onList = (n) => (n > 1 ? json({}, 502) : undefined);
    const failed = await create(HOUSE);
    expect(failed.isError).toBe(false);
    expect(failed.json()).toMatchObject({ accountId: 'acct-1', recordedBalance: null });
    expect(failed.json().warnings[0]).toContain('The account was created');

    monarch.onList = undefined;
    monarch.sign = () => null;
    const empty = await create(MORTGAGE);
    expect(empty.json()).toMatchObject({ accountId: 'acct-2', recordedBalance: null });
    expect(empty.json().warnings[0]).toContain('no balance snapshot');
  });
});

describe('refused before anything is sent', () => {
  test.each([
    ['an unknown type', { ...HOUSE, type: 'house' }, 'real_estate'],
    ['a subtype of another type', { ...HOUSE, subtype: 'mortgage' }, 'primary_home, secondary_home'],
    ['a positive liability', { ...MORTGAGE, balance: 200000 }, 'Pass -200000'],
    ['a blank name', { ...HOUSE, name: '  ' }, 'name'],
  ])('%s', async (_label, args, says) => {
    const res = await create(args);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^No account was created/);
    expect(res.text).toContain(says);
    expect(monarch.queries).toEqual([]);
  });

  test('an unreadable account list', async () => {
    monarch.onList = () => json({}, 502);
    const res = await create(HOUSE);
    expect(res.text).toMatch(/^No account was created: the existing accounts could not be read/);
    expect(monarch.creates).toEqual([]);
  });

  test('an expired session', async () => {
    monarch.onList = () => json({}, 401);
    const res = await create(HOUSE);
    expect(res.text).toMatch(/^No account was created\. Monarch cookie expired/);
  });
});

describe('retries and errors', () => {
  test('a retry creates nothing and names the account that exists', async () => {
    await create(HOUSE);
    const res = await create({ ...HOUSE, name: 'example house ' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^No account was created by this call/);
    expect(res.text).toContain('id acct-1');
    expect(monarch.creates).toHaveLength(1);
  });

  test('the same name on a different type is a different account', async () => {
    await create(HOUSE);
    const res = await create({ ...MORTGAGE, name: HOUSE.name });
    expect(res.json().accountId).toBe('acct-2');
  });

  test('two overlapping calls create one account', async () => {
    const other = await connect(monarch);
    const results = await Promise.all([create(HOUSE), other(HOUSE)]);
    expect(results.map((r) => r.isError).sort()).toEqual([false, true]);
    expect(monarch.creates).toHaveLength(1);
  });

  const refusal = { message: 'Nope', code: 'INVALID', fieldErrors: [{ field: 'name', messages: ['bad'] }] };
  test.each([
    ['an object', refusal, 'Nope; name: bad; code: INVALID'],
    ['a list', [refusal], 'Nope; name: bad; code: INVALID'],
    ['an object with no reason', {}, 'Monarch gave no reason'],
  ])('a rejection as %s', async (_label, errors, says) => {
    monarch.onCreate = () => json({ data: { createManualAccount: { account: null, errors } } });
    const res = await create(HOUSE);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^No account was created: Monarch rejected it/);
    expect(res.text).toContain(says);
    expect(monarch.lists).toBe(1);
  });

  test('an empty error list is not a rejection', async () => {
    monarch.onCreate = (commit) =>
      json({ data: { createManualAccount: { account: { id: commit() }, errors: [] } } });
    expect((await create(HOUSE)).json().warnings).toBeUndefined();
  });

  test.each<[string, (commit: () => string) => Response]>([
    ['a dropped connection', (commit) => { commit(); throw new TypeError('fetch failed'); }],
    ['a 502', (commit) => { commit(); return json({}, 502); }],
    ['a GraphQL error', (commit) => { commit(); return json({ errors: [{ message: 'Something went wrong' }] }); }],
    ['neither an id nor an error', (commit) => { commit(); return json({ data: { createManualAccount: null } }); }],
  ])('%s after the account was made: found, and its id returned', async (_label, answer) => {
    monarch.onCreate = answer;
    const res = await create(MORTGAGE);
    expect(res.isError).toBe(false);
    expect(res.json()).toMatchObject({ created: true, accountId: 'acct-1', recordedBalance: -200000 });
    expect(res.json().warnings[0]).toContain('Do not create it again');
    expect(monarch.creates).toHaveLength(1);
  });

  test('an account that shows up late is still found', async () => {
    let commitLate = () => {};
    monarch.onCreate = (commit) => {
      commitLate = () => void commit();
      throw new TypeError('fetch failed');
    };
    monarch.onList = (n) => {
      if (n === 3) commitLate();
      return undefined;
    };
    expect((await create(HOUSE)).json().accountId).toBe('acct-1');
  });

  test('an account never seen is called unknown, and the create is sent once', async () => {
    monarch.onCreate = () => {
      throw new TypeError('fetch failed');
    };
    const res = await create(HOUSE);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^It is not known whether the account was created/);
    expect(res.text).toContain('Wait a minute');
    expect(monarch.creates).toHaveLength(1);
  });

  test('when the list cannot be read either, the outcome is called unknown', async () => {
    monarch.onCreate = () => json({}, 502);
    monarch.onList = (n) => (n > 1 ? json({}, 502) : undefined);
    const res = await create(HOUSE);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^It is not known whether the account was created/);
  });

  test('a missing account list is not read as an empty one', async () => {
    monarch.onList = () => json({ data: { accounts: null } });
    const res = await create(HOUSE);
    expect(res.text).toMatch(/^No account was created: the existing accounts could not be read/);
    expect(monarch.creates).toEqual([]);
  });

  test('a create that hangs is given up on, then looked for', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const c = new AbortController();
      if (ms === 15_000) setTimeout(() => c.abort(new Error('timed out')), 10);
      return c.signal;
    });
    monarch.onCreate = (commit, signal) =>
      new Promise((_resolve, reject) => {
        commit();
        signal!.addEventListener('abort', () => reject(signal!.reason));
      });
    try {
      const res = await create(HOUSE);
      expect(res.json()).toMatchObject({ created: true, accountId: 'acct-1' });
      expect(res.json().warnings[0]).toContain('timed out');
    } finally {
      timeout.mockRestore();
    }
  });

  describe('with a headless login configured', () => {
    beforeEach(async () => {
      create = await connect(monarch, { MONARCH_EMAIL: 'a@example.com', MONARCH_PASSWORD: 'fake' });
    });

    test('a 401 is replayed once after the login', async () => {
      monarch.onCreate = (commit) =>
        monarch.creates.length === 1
          ? json({}, 401)
          : json({ data: { createManualAccount: { account: { id: commit() }, errors: null } } });
      const res = await create(HOUSE);
      expect(res.json()).toMatchObject({ created: true, accountId: 'acct-1' });
      expect(monarch.creates).toHaveLength(2);
      expect(monarch.rows).toHaveLength(1);
    });

    test('an auth-shaped GraphQL error on a 200 is not replayed: the account is found', async () => {
      monarch.onCreate = (commit) => {
        commit();
        return json({ errors: [{ message: 'Forbidden' }] });
      };
      const res = await create(HOUSE);
      expect(res.json()).toMatchObject({ created: true, accountId: 'acct-1' });
      expect(monarch.creates).toHaveLength(1);
    });
  });

  test('a create refused with a 401 made nothing', async () => {
    monarch.onCreate = () => json({}, 401);
    const res = await create(HOUSE);
    expect(res.text).toMatch(/^No account was created\. Monarch cookie expired/);
  });
});

describe('the surface', () => {
  afterEach(() => vi.unstubAllEnvs());

  async function toolsFor(groups: string) {
    vi.stubEnv('MONARCH_ENABLED_TOOL_GROUPS', groups);
    const { server, registerHandlers } = createMCPServer({
      version: '0.0.0',
      sessionStore: createMemorySessionStore(),
      env: {},
    });
    await registerHandlers(server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  test('absent from the readonly group, and not callable through it', async () => {
    const client = await toolsFor('readonly');
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('get_accounts');
    expect(names).not.toContain('create_manual_account');
    const res = await client
      .callTool({ name: 'create_manual_account', arguments: HOUSE })
      .catch((err: Error) => ({ isError: true, content: [{ text: err.message }] }));
    expect(JSON.stringify(res)).toContain('Unknown tool');
  });

  test('present in manage, and it lists every type and subtype and the sign', async () => {
    const tool = (await (await toolsFor('manage')).listTools()).tools.find(
      (t) => t.name === 'create_manual_account'
    )!;
    for (const [type, { subtypes }] of Object.entries(ACCOUNT_TYPES)) {
      expect(tool.description).toContain(`- \`${type}\`: ${subtypes.join(', ')}`);
    }
    expect(tool.description).toContain('A liability is NEGATIVE');
    expect((tool.inputSchema.properties!.type as { enum: string[] }).enum).toEqual(
      Object.keys(ACCOUNT_TYPES)
    );
    expect(tool.inputSchema.required).toEqual(['name', 'type', 'subtype', 'balance']);
  });
});
