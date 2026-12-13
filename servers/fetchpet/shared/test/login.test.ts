// Login tests for the Fetch Pet server.
//
// These run against the TypeScript sources (../src) under vitest — no browser, no
// real Fetch Pet account. They pin the two things that took this server down in
// staging and prod (strad#28):
//
//   1. The selectors match the login form Fetch actually serves. The form uses
//      floating labels, so the fields carry `type` and nothing else — the DOM
//      recorded in LIVE_LOGIN_FORM below is the one captured from the live page
//      in that issue.
//   2. A failed login is retried on the next tool call. It used to be cached for
//      the life of the container, so one bad boot disabled the server until a
//      redeploy.
//
// The browser is a fake: a small DOM of attribute bags, a locator that WAITS for
// them and a `$` that does not. That difference is the bug — the old code probed
// with the non-waiting `$` and, when the React tree had not rendered yet, fell
// through to a waiting fill on a selector that could never match.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  EMAIL_FIELD_SELECTOR,
  PASSWORD_FIELD_SELECTOR,
  fillLoginField,
  isLoginUrl,
  describeLoginPage,
  failedRequestRecorder,
  loginBackoffMs,
  LOGIN_BACKOFF_MAX_MS,
  FetchPetClient,
  createMCPServer,
  setSharedBrowserProvider,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// A DOM small enough to reason about, and a matcher for the selector subset we
// ship: `tag`, `#id`, `[attr="v"]`, `[attr*="v" i]`. Anything else (Playwright's
// `:has-text()`) matches nothing, which is what a CSS engine would do with it.
// ---------------------------------------------------------------------------

function matchesOne(selector, el) {
  const sel = selector.trim();
  if (sel.includes(':')) return false; // :has-text() and friends — not CSS
  const tagMatch = sel.match(/^[a-z]+/);
  if (tagMatch && el.tag !== tagMatch[0]) return false;
  const idMatch = sel.match(/#([\w-]+)/);
  if (idMatch && el.attrs.id !== idMatch[1]) return false;
  for (const attr of sel.matchAll(/\[([\w-]+)(\*?)=["']([^"']*)["'](\s+i)?\]/g)) {
    const [, name, star, want, insensitive] = attr;
    const have = el.attrs[name];
    if (have === undefined || have === null) return false;
    const a = insensitive ? have.toLowerCase() : have;
    const b = insensitive ? want.toLowerCase() : want;
    if (star ? !a.includes(b) : a !== b) return false;
  }
  return true;
}

const matches = (selector, el) => selector.split(',').some((s) => matchesOne(s, el));

/** What https://my.fetchpet.com/login serves today, recorded in strad#28. */
const LIVE_LOGIN_FORM = [
  { tag: 'input', attrs: { type: 'email' }, name: 'email' },
  { tag: 'input', attrs: { type: 'password' }, name: 'password' },
  { tag: 'button', attrs: { type: 'submit' }, name: 'submit' },
];

/** The shape the old selectors were written for: placeholders, no floating labels. */
const PLACEHOLDER_LOGIN_FORM = [
  { tag: 'input', attrs: { type: 'text', placeholder: 'Email address' }, name: 'email' },
  { tag: 'input', attrs: { type: 'password', placeholder: 'Password' }, name: 'password' },
  { tag: 'button', attrs: { type: 'submit' }, name: 'submit' },
];

/** The selector pair the server timed out on for every boot in strad#28. */
const STALE_EMAIL_SELECTOR = 'input[placeholder*="email" i], input[autocomplete="email"]';

test('the email selector matches the field Fetch actually renders', () => {
  const hits = LIVE_LOGIN_FORM.filter((el) => matches(EMAIL_FIELD_SELECTOR, el));
  assert.deepEqual(
    hits.map((el) => el.name),
    ['email'],
    'the union must match the floating-label <input type="email"> and nothing else'
  );
});

test('the password selector matches the field Fetch actually renders', () => {
  const hits = LIVE_LOGIN_FORM.filter((el) => matches(PASSWORD_FIELD_SELECTOR, el));
  assert.deepEqual(
    hits.map((el) => el.name),
    ['password']
  );
});

test('the stale placeholder-only selector matches nothing on that form', () => {
  // The regression witness: this is what the server waited 30s for, every boot.
  assert.equal(
    LIVE_LOGIN_FORM.some((el) => matches(STALE_EMAIL_SELECTOR, el)),
    false
  );
});

test('widening did not drop the placeholder form it used to match', () => {
  assert.deepEqual(
    PLACEHOLDER_LOGIN_FORM.filter((el) => matches(EMAIL_FIELD_SELECTOR, el)).map((el) => el.name),
    ['email']
  );
  assert.deepEqual(
    PLACEHOLDER_LOGIN_FORM.filter((el) => matches(PASSWORD_FIELD_SELECTOR, el)).map(
      (el) => el.name
    ),
    ['password']
  );
});

// ---------------------------------------------------------------------------
// The fake browser
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeLocator {
  constructor(page, selector) {
    this.page = page;
    this.selector = selector;
  }
  first() {
    return this;
  }
  async waitFor({ timeout = 5000 } = {}) {
    this.page.waited.push(this.selector);
    const deadline = Date.now() + timeout;
    for (;;) {
      if (this.page.query(this.selector).length > 0) return;
      if (Date.now() >= deadline) {
        // The shape Playwright reports, so the assertions read like the logs.
        throw new Error(
          `page.fill: Timeout ${timeout}ms exceeded.\n  - waiting for locator('${this.selector}')`
        );
      }
      await sleep(2);
    }
  }
  async isVisible() {
    return this.page.query(this.selector).length > 0;
  }
  async fill(value) {
    const el = this.page.query(this.selector)[0];
    if (!el) throw new Error(`fill: no element matches ${this.selector}`);
    this.page.filled.push({ field: el.name, value });
  }
}

class FakePage {
  constructor(form) {
    this.form = form; // a live reference; tests re-render by assigning .elements
    this.currentUrl = 'https://my.fetchpet.com/login';
    // Cookies are per context, so a session is per page: a fresh context starts
    // signed out, and a test expires one by setting this back to false.
    this.signedIn = false;
    this.filled = [];
    this.waited = [];
    this.probed = [];
    this.clicked = [];
    this.gotos = [];
    this.closed = false;
  }
  /**
   * The login form is on screen while the page is on Fetch's login URL — or,
   * with `form.formInPlace`, on any page while signed out: a portal that renders
   * its sign-in form without changing the URL.
   */
  query(selector) {
    const inPlace = this.form.formInPlace && !this.signedIn;
    if (!isLoginUrl(this.currentUrl) && !inPlace) return [];
    return this.form.elements.filter((el) => matches(selector, el));
  }
  setDefaultTimeout() {}
  locator(selector) {
    return new FakeLocator(this, selector);
  }
  /** Non-waiting, exactly like Playwright's: null when the tree has not rendered. */
  async $(selector) {
    this.probed.push(selector);
    const el = this.query(selector)[0];
    if (!el) return null;
    return {
      fill: async (value) => this.filled.push({ field: el.name, value }),
      click: async () => this.clicked.push(el.name),
      textContent: async () => el.text ?? '',
    };
  }
  async $$() {
    return [];
  }
  /**
   * What Fetch does: a signed-out request for any portal page lands on
   * `/login?redirect=…`.
   */
  async goto(url) {
    this.gotos.push(new URL(url).pathname);
    if (!this.signedIn && !this.form.formInPlace) {
      this.currentUrl = `https://my.fetchpet.com/login?redirect=${encodeURIComponent(url)}`;
    } else {
      this.currentUrl = url;
    }
  }
  async waitForTimeout() {}
  async waitForSelector() {
    return null;
  }
  /**
   * Stands in for the post-sign-in navigation. `form.loginOnly` is a sign-in
   * that navigates away from the form and leaves no session behind — the shape
   * a new verification step would have. `form.rejectSignIn` is a sign-in Fetch
   * refuses: the page stays on the login form.
   */
  async waitForFunction() {
    if (this.form.rejectSignIn) return;
    this.signedIn = !this.form.loginOnly;
    this.currentUrl = 'https://my.fetchpet.com/';
  }
  async evaluate() {
    return [];
  }
  url() {
    return this.currentUrl;
  }
  async screenshot() {}
  on() {}
  off() {}
}

class FakeBrowser {
  constructor(form) {
    this.form = form;
    this.pages = [];
    this.contextsOpened = 0;
    this.contextsClosed = 0;
  }
  async newContext() {
    this.contextsOpened += 1;
    return {
      newPage: async () => {
        const page = new FakePage(this.form);
        this.pages.push(page);
        return page;
      },
      close: async () => {
        this.contextsClosed += 1;
      },
    };
  }
}

const CONFIG = () => ({
  username: 'agent@example.com',
  password: 'hunter2',
  headless: true,
  timeout: 300,
  downloadDir: mkdtempSync(join(tmpdir(), 'fetchpet-test-')),
});

// ---------------------------------------------------------------------------
// fillLoginField waits
// ---------------------------------------------------------------------------

test('fillLoginField waits for a field the SPA has not rendered yet', async () => {
  const form = { elements: [] };
  const page = new FakePage(form);
  setTimeout(() => {
    form.elements = LIVE_LOGIN_FORM;
  }, 30);

  await fillLoginField(page, EMAIL_FIELD_SELECTOR, 'agent@example.com', 2000);

  assert.deepEqual(page.filled, [{ field: 'email', value: 'agent@example.com' }]);
  assert.deepEqual(page.waited, [EMAIL_FIELD_SELECTOR]);
  assert.deepEqual(page.probed, [], 'no non-waiting probe may decide which field to fill');
});

test('fillLoginField reports the whole union when the form never appears', async () => {
  const page = new FakePage({ elements: [] });
  await assert.rejects(() => fillLoginField(page, EMAIL_FIELD_SELECTOR, 'x', 40), (err) => {
    assert.match(err.message, /Timeout 40ms exceeded/);
    assert.match(err.message, /input\[type="email"\]/);
    return true;
  });
});

// ---------------------------------------------------------------------------
// initialize() over the fake browser
// ---------------------------------------------------------------------------

test('initialize logs in against the live form shape, rendered late', async () => {
  const form = { elements: [] };
  const browser = new FakeBrowser(form);
  setSharedBrowserProvider(async () => browser);
  setTimeout(() => {
    form.elements = LIVE_LOGIN_FORM;
  }, 30);

  try {
    const client = new FetchPetClient(CONFIG());
    await client.initialize();

    assert.deepEqual(browser.pages[0].filled, [
      { field: 'email', value: 'agent@example.com' },
      { field: 'password', value: 'hunter2' },
    ]);
    assert.deepEqual(browser.pages[0].clicked, ['submit']);
    // A shared browser belongs to the host: close our context, never its browser.
    await client.close();
    assert.equal(browser.contextsClosed, 1);
  } finally {
    setSharedBrowserProvider(null);
  }
});

test('initialize fails when no login form is served', async () => {
  const browser = new FakeBrowser({ elements: [] });
  setSharedBrowserProvider(async () => browser);
  try {
    const client = new FetchPetClient(CONFIG());
    await assert.rejects(() => client.initialize(), /Timeout 300ms exceeded/);
  } finally {
    setSharedBrowserProvider(null);
  }
});

// ---------------------------------------------------------------------------
// A failed login is retried on the next tool call
// ---------------------------------------------------------------------------

class FakeServer {
  constructor() {
    this.handlers = new Map();
  }
  setRequestHandler(schema, handler) {
    this.handlers.set(schema, handler);
  }
  call(schema, request) {
    return this.handlers.get(schema)(request);
  }
}

/** Boot a factory against the fake browser, with credentials in the env. */
async function bootFetchpet(form) {
  process.env.FETCHPET_USERNAME = 'agent@example.com';
  process.env.FETCHPET_PASSWORD = 'hunter2';
  process.env.TIMEOUT = '300';
  process.env.FETCHPET_DOWNLOAD_DIR = mkdtempSync(join(tmpdir(), 'fetchpet-test-'));

  const browser = new FakeBrowser(form);
  setSharedBrowserProvider(async () => browser);

  const created = createMCPServer({ version: 'test' });
  const server = new FakeServer();
  await created.registerHandlers(server);
  return { created, server, browser };
}

const getClaims = (server) =>
  server.call(CallToolRequestSchema, {
    params: { name: 'get_claims', arguments: {} },
  });

test('a boot-time login failure is retried on the next tool call', async () => {
  const form = { elements: [] }; // Fetch serves a form we cannot fill
  const { created, server, browser } = await bootFetchpet(form);
  const failures = [];
  const recoveries = [];

  try {
    created.startBackgroundLogin(
      (error) => failures.push(error.message),
      () => recoveries.push('recovered')
    );

    // The boot attempt fails, and says so once.
    const failed = await getClaims(server);
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /Login failed/);
    assert.match(failed.content[0].text, /retry the call/);
    assert.equal(failures.length, 1);
    // The half-initialized client is not left holding a context on the login page.
    assert.equal(browser.contextsClosed, 1);

    // Fetch fixes its form (or the container stops thrashing) — no redeploy.
    form.elements = LIVE_LOGIN_FORM;

    const recovered = await getClaims(server);
    assert.equal(recovered.isError, undefined);
    assert.equal(recoveries.length, 1, 'the host is told the mount is no longer degraded');
    assert.equal(browser.contextsOpened, 2, 'the retry logged in on a FRESH context');
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

test('a missing credential is reported and retried, not thrown at the host', async () => {
  // createClient() throws rather than rejects when the env is incomplete. Every
  // failure has to leave through the same door, or a host that starts the login
  // before checking its own env gets an exception where it expected a callback.
  const form = { elements: LIVE_LOGIN_FORM };
  const { created, server, browser } = await bootFetchpet(form);
  const failures = [];

  try {
    delete process.env.FETCHPET_PASSWORD;
    created.startBackgroundLogin((error) => failures.push(error.message));

    assert.equal(failures.length, 1);
    assert.match(failures[0], /FETCHPET_USERNAME and FETCHPET_PASSWORD/);
    assert.equal(browser.contextsOpened, 0, 'no browser is opened without credentials');

    // The credential arrives (a restart with the secret plumbed, say).
    process.env.FETCHPET_PASSWORD = 'hunter2';
    const recovered = await getClaims(server);
    assert.equal(recovered.isError, undefined);
    assert.equal(browser.contextsOpened, 1);
  } finally {
    process.env.FETCHPET_PASSWORD = 'hunter2';
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

test('concurrent tool calls share one login attempt', async () => {
  const form = { elements: LIVE_LOGIN_FORM };
  const { created, server, browser } = await bootFetchpet(form);

  try {
    created.startBackgroundLogin(() => {});
    const [a, b, c] = await Promise.all([
      getClaims(server),
      getClaims(server),
      getClaims(server),
    ]);
    for (const result of [a, b, c]) assert.equal(result.isError, undefined);
    assert.equal(browser.contextsOpened, 1, 'one login, not one per call');
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

// ---------------------------------------------------------------------------
// A session Fetch dropped after boot is signed back into, not read as "empty"
//
// 2026-12-13: the boot login had succeeded hours earlier and the mount was not
// degraded, but Fetch had expired the session. Every portal page answered with
// the login form, so get_claims said "No claims found", get_claim_details could
// not find a claim the account has, and prepare_claim_to_submit could not find
// the "Submit a claim" button.
// ---------------------------------------------------------------------------

test('isLoginUrl knows Fetch\'s login redirect and nothing else', () => {
  assert.equal(
    isLoginUrl('https://my.fetchpet.com/login?redirect=https%3A%2F%2Fmy.fetchpet.com%2Fclaims%2Factive'),
    true
  );
  assert.equal(isLoginUrl('https://my.fetchpet.com/login'), true);
  assert.equal(isLoginUrl('https://my.fetchpet.com/signin'), true);
  assert.equal(isLoginUrl('https://my.fetchpet.com/claims/active'), false);
  // A redirect PARAMETER naming the login page is not the login page.
  assert.equal(isLoginUrl('https://my.fetchpet.com/home?from=login'), false);
  assert.equal(isLoginUrl('https://my.fetchpet.com/'), false);
  assert.equal(isLoginUrl('not a url'), false);
});

test('an expired session is signed back into before the claims are read', async () => {
  const form = { elements: LIVE_LOGIN_FORM };
  const { created, server, browser } = await bootFetchpet(form);

  try {
    created.startBackgroundLogin(() => {});
    const first = await getClaims(server);
    assert.equal(first.isError, undefined);
    const page = browser.pages[0];
    assert.equal(page.filled.length, 2, 'one sign-in at boot');

    // Hours later, Fetch drops the session. The process still holds the client.
    page.signedIn = false;
    page.gotos = [];

    const later = await getClaims(server);
    assert.equal(later.isError, undefined);
    assert.equal(page.filled.length, 4, 'the expired session was signed back into');
    assert.deepEqual(
      page.gotos,
      ['/claims/active', '/', '/claims/active', '/claims/closed'],
      'the page that bounced to the login form is loaded again after the sign-in'
    );
    assert.equal(browser.contextsOpened, 1, 'on the same context: no new login attempt');
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

test('a portal that keeps answering with its login form is an error, never "no claims"', async () => {
  const form = { elements: LIVE_LOGIN_FORM, loginOnly: true };
  const { created, server } = await bootFetchpet(form);

  try {
    created.startBackgroundLogin(() => {});
    const result = await getClaims(server);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /login page even after a fresh sign-in/);
    assert.doesNotMatch(result.content[0].text, /No claims found/);
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

test('get_claim_details signs back in rather than reporting a claim missing', async () => {
  const form = { elements: LIVE_LOGIN_FORM };
  const { created, server, browser } = await bootFetchpet(form);

  try {
    created.startBackgroundLogin(() => {});
    await getClaims(server);
    const page = browser.pages[0];
    page.signedIn = false;
    page.gotos = [];

    const result = await server.call(CallToolRequestSchema, {
      params: { name: 'get_claim_details', arguments: { claim_id: '006000001' } },
    });
    assert.deepEqual(page.gotos.slice(0, 3), ['/claims/closed', '/', '/claims/closed']);
    assert.equal(page.signedIn, true);
    assert.equal(page.filled.length, 4, 'signed in at boot, and again on the lapsed session');
    // Whatever the fake page yields past this point, it was read signed in.
    assert.doesNotMatch(result.content[0].text, /Login failed|login page/);
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

test('a sign-in form rendered in place, at the portal URL, is also signed back into', async () => {
  const form = { elements: LIVE_LOGIN_FORM };
  const { created, server, browser } = await bootFetchpet(form);

  try {
    created.startBackgroundLogin(() => {});
    await getClaims(server);
    const page = browser.pages[0];

    form.formInPlace = true; // the URL stays /claims/active; the form is on screen
    page.signedIn = false;
    page.gotos = [];

    const later = await getClaims(server);
    assert.equal(later.isError, undefined);
    assert.equal(page.filled.length, 4);
    assert.deepEqual(page.gotos, ['/claims/active', '/', '/claims/active', '/claims/closed']);
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

test('a re-sign-in that fails marks the mount degraded, and one that works clears it', async () => {
  const form = { elements: LIVE_LOGIN_FORM };
  const { created, server, browser } = await bootFetchpet(form);
  const failures = [];
  const recoveries = [];

  try {
    created.startBackgroundLogin(
      (error) => failures.push(error.message),
      () => recoveries.push('recovered')
    );
    await getClaims(server);
    const page = browser.pages[0];

    // The session lapses and Fetch refuses the sign-in (a changed password, say).
    page.signedIn = false;
    form.rejectSignIn = true;
    const failed = await getClaims(server);
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /Login failed/);
    assert.equal(failures.length, 1, 'the host hears about it, as it does for the boot login');

    form.rejectSignIn = false;
    const recovered = await getClaims(server);
    assert.equal(recovered.isError, undefined);
    assert.equal(recoveries.length, 1, 'and is told when it clears');
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

test('concurrent calls on a lapsed session share one re-sign-in', async () => {
  const form = { elements: LIVE_LOGIN_FORM };
  const { created, server, browser } = await bootFetchpet(form);

  try {
    created.startBackgroundLogin(() => {});
    await getClaims(server);
    const page = browser.pages[0];
    page.signedIn = false;

    const results = await Promise.all([getClaims(server), getClaims(server)]);
    for (const r of results) assert.equal(r.isError, undefined);
    assert.equal(page.filled.length, 4, 'one re-sign-in, not one per call');
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

// ---------------------------------------------------------------------------
// A login form that never appears says what appeared instead, and repeated
// sign-in failures back off rather than hammering Fetch
//
// 2026-12-13 19:22Z: after a deploy, every boot login timed out waiting for the
// email field — "Timeout 30000ms exceeded" and nothing else — while the same
// page rendered the form for a browser on another network. Each failing tool
// call was a fresh sign-in at Fetch.
// ---------------------------------------------------------------------------

test('describeLoginPage names the URL without its query, the title, the text and failed requests', async () => {
  const page = {
    url: () => 'https://my.fetchpet.com/login?redirect=https%3A%2F%2Fsecret',
    title: async () => 'Just a moment...',
    evaluate: async () => 'Checking   your browser\n before accessing my.fetchpet.com. ' + 'x'.repeat(500),
  };
  const line = await describeLoginPage(page, ['403 api.fetchpet.com/v1/config']);
  assert.match(line, /^at https:\/\/my\.fetchpet\.com\/login; /);
  assert.doesNotMatch(line, /redirect|secret/);
  assert.match(line, /title "Just a moment\.\.\."/);
  assert.match(line, /showing "Checking your browser before accessing my\.fetchpet\.com\. x+"/);
  assert.ok(line.length < 500, 'the text is capped');
  assert.match(line, /failed requests: 403 api\.fetchpet\.com\/v1\/config$/);
});

test('describeLoginPage survives a page that cannot answer', async () => {
  const page = {
    url: () => 'not a url',
    title: async () => {
      throw new Error('closed');
    },
    evaluate: async () => {
      throw new Error('closed');
    },
  };
  assert.equal(await describeLoginPage(page), 'at an unreadable URL; page did not answer');
});

test('the failed-request recorder keeps Fetch\'s own 4xx/5xx, as host and path', () => {
  const { failed, onResponse, onRequestFailed } = failedRequestRecorder();
  const res = (status, url) => ({ status: () => status, url: () => url });
  onResponse(res(200, 'https://api.fetchpet.com/ok'));
  onResponse(res(403, 'https://api.fetchpet.com/v1/session?token=SECRET'));
  onResponse(res(429, 'https://my.fetchpet.com/login'));
  onResponse(res(500, 'https://api2.branch.io/v1/pageview'));
  onResponse(res(403, 'https://evilfetchpet.com/x'));
  // A request with no response at all: Fetch's as host and path, anyone else's as host only.
  onRequestFailed({ url: () => 'https://api.fetchpet.com/v1/config?k=SECRET' });
  onRequestFailed({ url: () => 'https://challenges.example.com/turnstile/v0/api.js?x=1' });
  onRequestFailed({ url: () => 'data:text/plain,hi' });
  assert.deepEqual(failed, [
    '403 api.fetchpet.com/v1/session',
    '429 my.fetchpet.com/login',
    'ERR api.fetchpet.com/v1/config',
    'ERR challenges.example.com',
  ]);
});

test('describeLoginPage scrubs the credentials a two-step page can echo back', async () => {
  const page = {
    url: () => 'https://my.fetchpet.com/login',
    title: async () => 'Log in',
    evaluate: async () => 'Enter the password for agent@example.com (not hunter2?)',
  };
  const line = await describeLoginPage(page, [], ['agent@example.com', 'hunter2']);
  assert.doesNotMatch(line, /agent@example\.com|hunter2/);
  assert.match(line, /password for \[redacted\] \(not \[redacted\]\?\)/);
});

test('describeLoginPage cannot hang on a page whose scripts never answer', async () => {
  const never = () => new Promise(() => {});
  const page = { url: () => 'https://my.fetchpet.com/login', title: never, evaluate: never };
  const started = Date.now();
  const line = await describeLoginPage(page, [], [], 30);
  assert.ok(Date.now() - started < 1000, 'bounded by the probe timeout');
  assert.equal(line, 'at https://my.fetchpet.com/login; page did not answer');
});

test('a boot login whose form never appears reports what Fetch served', async () => {
  const form = { elements: [] }; // the page renders, the form does not
  const { created, server } = await bootFetchpet(form);
  try {
    created.startBackgroundLogin(() => {});
    const result = await getClaims(server);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Fetch's email field did not appear \(.*Timeout/);
    assert.match(result.content[0].text, /Fetch served: at https:\/\/my\.fetchpet\.com\/login/);
    assert.doesNotMatch(result.content[0].text, /hunter2|agent@example\.com/, 'no credential');
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

test('the backoff lets one retry through, then doubles to a cap', () => {
  assert.equal(loginBackoffMs(1), 0);
  assert.equal(loginBackoffMs(2), 60_000);
  assert.equal(loginBackoffMs(3), 120_000);
  assert.equal(loginBackoffMs(4), 240_000);
  assert.equal(loginBackoffMs(20), LOGIN_BACKOFF_MAX_MS);
});

/** bootFetchpet, with a clock the test controls. */
async function bootWithClock(form, clock) {
  process.env.FETCHPET_USERNAME = 'agent@example.com';
  process.env.FETCHPET_PASSWORD = 'hunter2';
  process.env.TIMEOUT = '300';
  process.env.FETCHPET_DOWNLOAD_DIR = mkdtempSync(join(tmpdir(), 'fetchpet-test-'));
  const browser = new FakeBrowser(form);
  setSharedBrowserProvider(async () => browser);
  const created = createMCPServer({ version: 'test', now: () => clock.t });
  const server = new FakeServer();
  await created.registerHandlers(server);
  return { created, server, browser };
}

test('repeated sign-in failures stop reaching Fetch until the backoff has passed', async () => {
  const clock = { t: 1_000_000 };
  const form = { elements: [] };
  const { created, server, browser } = await bootWithClock(form, clock);
  try {
    created.startBackgroundLogin(() => {});
    await getClaims(server); // failure 1, at boot
    const second = await getClaims(server); // retried at once: failure 2
    assert.equal(second.isError, true);
    assert.equal(browser.contextsOpened, 2);

    // Inside the minute: no sign-in at all, and the caller is told when to come back.
    clock.t += 30_000;
    const held = await getClaims(server);
    assert.equal(held.isError, true);
    assert.match(held.content[0].text, /2 sign-in failures in a row; the next attempt is allowed in 30s/);
    assert.equal(browser.contextsOpened, 2, 'no new sign-in inside the backoff');

    // After it, a real attempt — and a fixed form logs in and resets the count.
    clock.t += 31_000;
    form.elements = LIVE_LOGIN_FORM;
    const recovered = await getClaims(server);
    assert.equal(recovered.isError, undefined);
    assert.equal(browser.contextsOpened, 3);
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

test('a failed re-sign-in retires the client, so the next calls back off too', async () => {
  const clock = { t: 1_000_000 };
  const form = { elements: LIVE_LOGIN_FORM };
  const { created, server, browser } = await bootWithClock(form, clock);
  try {
    created.startBackgroundLogin(() => {});
    assert.equal((await getClaims(server)).isError, undefined);
    const page = browser.pages[0];

    page.signedIn = false; // the session lapses
    form.rejectSignIn = true; // and Fetch refuses the sign-in
    assert.equal((await getClaims(server)).isError, true); // re-sign-in fails: failure 1
    assert.equal((await getClaims(server)).isError, true); // fresh boot-style attempt: failure 2
    const opened = browser.contextsOpened;

    const held = await getClaims(server);
    assert.match(held.content[0].text, /the next attempt is allowed in \d+s/);
    assert.equal(browser.contextsOpened, opened, 'held, not re-attempted');
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});

test('a sign-in that reports success but does not stick counts as a failure, and backs off', async () => {
  const clock = { t: 1_000_000 };
  // `loginOnly`: the sign-in navigates away from the form but leaves no session.
  const form = { elements: LIVE_LOGIN_FORM };
  const { created, server, browser } = await bootWithClock(form, clock);
  const failures = [];
  try {
    created.startBackgroundLogin((error) => failures.push(error.message));
    assert.equal((await getClaims(server)).isError, undefined);
    browser.pages[0].signedIn = false;
    form.loginOnly = true;

    const first = await getClaims(server);
    assert.match(first.content[0].text, /even after a fresh sign-in/);
    assert.equal(failures.length, 1, 'reported, so the mount is marked degraded');

    await getClaims(server); // retried at once from a fresh client: failure 2
    const opened = browser.contextsOpened;
    const held = await getClaims(server);
    assert.match(held.content[0].text, /the next attempt is allowed in \d+s/);
    assert.equal(browser.contextsOpened, opened, 'no sign-in while held');
  } finally {
    await created.cleanup();
    setSharedBrowserProvider(null);
  }
});
