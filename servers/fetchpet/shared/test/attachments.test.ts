// Attachments a remote caller can supply to prepare_claim_to_submit.
//
// A caller behind strad is on another machine, so a path from its disk names
// nothing on this server (`ENOENT … stat '<its own path>'`). These pin the two
// forms that work from anywhere (inline base64, an https URL), the guard on the
// URL form, and the local-path form being off by default — with a fake
// transport and a fake DNS: no network, no Fetch account.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  AttachmentError,
  MAX_INLINE_BYTES,
  MAX_URL_BYTES,
  assertFetchableUrl,
  blockedAddressReason,
  createGuardedLookup,
  createRegisterTools,
  decodeInline,
  downloadAttachment,
  localPathsAllowed,
  resolveAttachments,
  safeFileName,
} from '../src/index.js';

const PDF = Buffer.from('%PDF-1.4\n% a tiny invoice\n%%EOF\n');

/** A fake transport: a map of URL -> response. */
function fakeGet(routes) {
  const seen = [];
  const get = async (url, _signal) => {
    seen.push(url.toString());
    const route = routes[url.toString()];
    if (!route) return { statusCode: 404, headers: {}, body: [], destroy() {} };
    const body = route.body ?? Buffer.alloc(0);
    return {
      statusCode: route.status ?? 200,
      headers: route.headers ?? {},
      body: (async function* () {
        // Two chunks, so the running size check is exercised.
        yield body.subarray(0, Math.ceil(body.length / 2));
        yield body.subarray(Math.ceil(body.length / 2));
      })(),
      destroy() {},
    };
  };
  get.seen = seen;
  return get;
}

// ---------------------------------------------------------------------------
// The address and URL rules
// ---------------------------------------------------------------------------

test('private, loopback, metadata and mapped addresses are blocked; public ones are not', () => {
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
  ]) {
    assert.notEqual(blockedAddressReason(address), null, address);
  }
  for (const address of ['142.250.80.4', '2607:f8b0:4005:80b::2004']) {
    assert.equal(blockedAddressReason(address), null, address);
  }
});

test('only https URLs to public names pass the pre-dispatch check', () => {
  assert.equal(assertFetchableUrl('https://storage.googleapis.com/b/o?X-Goog=1').hostname, 'storage.googleapis.com');
  for (const [raw, why] of [
    ['http://example.com/a.pdf', /https/],
    ['file:///etc/passwd', /https/],
    ['https://127.0.0.1/a.pdf', /loopback/],
    ['https://169.254.169.254/latest/meta-data', /link-local/],
    ['https://[::1]/a.pdf', /loopback/],
    ['https://localhost/a.pdf', /not a public name/],
    ['https://bundle-fetchpet:8080/mcp', /not a public name/],
    ['https://metadata.google.internal/x', /private name/],
    ['https://user:pw@example.com/a.pdf', /username or password/],
    ['not a url', /not a valid URL/],
  ]) {
    assert.throws(() => assertFetchableUrl(raw), (e) => e instanceof AttachmentError && why.test(e.message), raw);
  }
});

test('the guarded lookup refuses a name that resolves inward, even beside a public answer', async () => {
  const lookupWith = (addresses) =>
    createGuardedLookup((_host, _opts, cb) => cb(null, addresses));
  const call = (lookup) =>
    new Promise((resolve) => lookup('files.example.com', {}, (err, address) => resolve({ err, address })));

  const inward = await call(lookupWith([{ address: '10.0.0.5', family: 4 }]));
  assert.match(inward.err.message, /resolves to a private address/);

  const mixed = await call(
    lookupWith([
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ])
  );
  assert.match(mixed.err.message, /loopback/);

  const ok = await call(lookupWith([{ address: '93.184.216.34', family: 4 }]));
  assert.equal(ok.err, null);
  assert.equal(ok.address, '93.184.216.34');

  // Happy Eyeballs asks with `all: true` and gets the whole list back.
  const all = await new Promise((resolve) =>
    lookupWith([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1::1', family: 6 },
    ])('files.example.com', { all: true }, (err, list) => resolve({ err, list }))
  );
  assert.equal(all.err, null);
  assert.equal(all.list.length, 2);
});

test('odd spellings of inward addresses are normalised and refused', () => {
  for (const raw of [
    'https://0x7f.1/a.pdf',
    'https://2130706433/a.pdf',
    'https://0177.0.0.1/a.pdf',
    'https://[::ffff:127.0.0.1]/a.pdf',
    'https://[64:ff9b::a9fe:a9fe]/a.pdf',
    'https://[2002:7f00:1::]/a.pdf',
  ]) {
    assert.throws(() => assertFetchableUrl(raw), AttachmentError, raw);
  }
});

// ---------------------------------------------------------------------------
// Downloading
// ---------------------------------------------------------------------------

test('a URL attachment is downloaded, named from the response, and bounded', async () => {
  const get = fakeGet({
    'https://files.example.com/dl?sig=secret': {
      body: PDF,
      headers: { 'content-disposition': 'attachment; filename="vet-invoice.pdf"' },
    },
  });
  const { bytes, name } = await downloadAttachment('https://files.example.com/dl?sig=secret', get);
  assert.deepEqual(bytes, PDF);
  assert.equal(name, 'vet-invoice.pdf');
});

test('every redirect hop is re-checked: an https link cannot bounce to http or inward', async () => {
  const toHttp = fakeGet({
    'https://a.example.com/x': { status: 302, headers: { location: 'http://a.example.com/y' } },
  });
  await assert.rejects(downloadAttachment('https://a.example.com/x', toHttp), /must be https/);

  const inward = fakeGet({
    'https://a.example.com/x': { status: 301, headers: { location: 'https://169.254.169.254/' } },
  });
  await assert.rejects(downloadAttachment('https://a.example.com/x', inward), /link-local/);

  const followed = fakeGet({
    'https://a.example.com/x': { status: 302, headers: { location: '/real.pdf' } },
    'https://a.example.com/real.pdf': { body: PDF },
  });
  const { name } = await downloadAttachment('https://a.example.com/x', followed);
  assert.equal(name, 'real.pdf');
});

test('a redirect loop stops at the hop limit', async () => {
  const loop = fakeGet({
    'https://a.example.com/x': { status: 302, headers: { location: '/x' } },
  });
  await assert.rejects(downloadAttachment('https://a.example.com/x', loop), /redirected more than/);
});

test('an over-size download is refused, declared or not', async () => {
  const declared = fakeGet({
    'https://a.example.com/big': { body: PDF, headers: { 'content-length': String(MAX_URL_BYTES + 1) } },
  });
  await assert.rejects(downloadAttachment('https://a.example.com/big', declared), /limit/);

  const undeclared = fakeGet({ 'https://a.example.com/big': { body: Buffer.alloc(MAX_URL_BYTES + 10) } });
  await assert.rejects(downloadAttachment('https://a.example.com/big', undeclared), /over the/);
});

test('a non-200 answer is an error that echoes neither the path nor the query', async () => {
  const get = fakeGet({});
  await assert.rejects(
    downloadAttachment('https://a.example.com/s/PATHSECRET/x.pdf?token=SECRET', get),
    (e) => {
      assert.match(e.message, /a\.example\.com answered HTTP 404/);
      assert.doesNotMatch(e.message, /SECRET/);
      return true;
    }
  );
});

test('a download that drips past the deadline is cut off, whatever the socket does', async () => {
  const drip = async (_url, signal) => ({
    statusCode: 200,
    headers: {},
    body: (async function* () {
      for (;;) {
        yield Buffer.from('x');
        await new Promise((r) => setTimeout(r, 20));
        if (signal.aborted) throw signal.reason;
      }
    })(),
    destroy() {},
  });
  await assert.rejects(downloadAttachment('https://a.example.com/slow.pdf', drip, 100), (e) => {
    assert.ok(e instanceof AttachmentError);
    assert.match(e.message, /did not finish within/);
    return true;
  });
});

test('an unreadable redirect location is an attachment error, not a crash', async () => {
  const get = fakeGet({
    'https://a.example.com/x': { status: 302, headers: { location: 'https://[bad' } },
  });
  await assert.rejects(downloadAttachment('https://a.example.com/x', get), (e) => {
    assert.ok(e instanceof AttachmentError);
    assert.match(e.message, /unreadable location/);
    return true;
  });
});

// ---------------------------------------------------------------------------
// Inline bytes and names
// ---------------------------------------------------------------------------

test('inline base64 decodes in standard, url-safe and data: forms', () => {
  const b64 = PDF.toString('base64');
  assert.deepEqual(decodeInline(b64), PDF);
  assert.deepEqual(decodeInline(PDF.toString('base64url')), PDF);
  assert.deepEqual(decodeInline(`data:application/pdf;base64,${b64}`), PDF);
  assert.throws(() => decodeInline('not base64 !!'), /not valid base64/);
  assert.throws(() => decodeInline(''), /empty/);
  assert.throws(() => decodeInline('ab+_'), /not valid base64/, 'mixed alphabets');
  assert.throws(() => decodeInline('abcde'), /not valid base64/, 'length 1 mod 4');
});

test('inline bytes over the gateway-sized cap are refused, pointing at the URL form', () => {
  const big = Buffer.alloc(MAX_INLINE_BYTES + 1024).toString('base64');
  assert.throws(() => decodeInline(big), /pass an https url instead/);
});

test('file names lose their directories and gain the extension the bytes carry', () => {
  assert.equal(safeFileName('../../etc/passwd', PDF, 'invoice'), 'passwd.pdf');
  assert.equal(safeFileName('C:\\\\Users\\\\me\\\\inv.pdf', PDF, 'invoice'), 'inv.pdf');
  assert.equal(safeFileName(undefined, PDF, 'invoice'), 'invoice.pdf');
  assert.equal(safeFileName('scan.jpeg', PDF, 'invoice'), 'scan.jpeg');
  assert.equal(safeFileName('inv\u202Efdp.exe', PDF, 'invoice'), 'invfdp.exe', 'bidi override stripped');
  assert.equal(safeFileName('.pdf', PDF, 'invoice'), 'invoice.pdf');
  const long = safeFileName('\u{1F600}'.repeat(200) + '.pdf', PDF, 'invoice');
  assert.ok(Buffer.byteLength(long) <= 200, 'capped in UTF-8 bytes');
  assert.ok(long.endsWith('.pdf'), 'the extension survives the cap');
});

// ---------------------------------------------------------------------------
// Resolution, and the tool
// ---------------------------------------------------------------------------

test('resolveAttachments turns inline and URL files into in-memory payloads', async () => {
  const get = fakeGet({ 'https://a.example.com/records.pdf': { body: PDF } });
  const resolved = await resolveAttachments(
    { base64: PDF.toString('base64'), name: 'inv1.pdf' },
    { url: 'https://a.example.com/records.pdf' },
    { get }
  );
  assert.deepEqual(resolved.invoice, { name: 'inv1.pdf', mimeType: 'application/pdf', buffer: PDF });
  assert.deepEqual(resolved.medicalRecords, {
    name: 'records.pdf',
    mimeType: 'application/pdf',
    buffer: PDF,
  });
});

test('two sources for one attachment, or a bare name, are refused by parameter name', async () => {
  await assert.rejects(
    resolveAttachments({ base64: 'JVBERi0=', url: 'https://a.example.com/a.pdf' }, {}),
    /exactly one of invoice_file_url, invoice_file_base64 or invoice_file_path/
  );
  await assert.rejects(
    resolveAttachments({}, { name: 'records.pdf' }),
    /medical_records_name was given without medical_records_base64 or medical_records_url/
  );
});

test('a local path is refused unless the server opts in, and names the forms to use', async () => {
  assert.equal(localPathsAllowed({}), false);
  assert.equal(localPathsAllowed({ FETCHPET_ALLOW_LOCAL_PATHS: 'true' }), true);

  // Inside the bundle a path would reach /proc/self/environ: other mounts' credentials.
  await assert.rejects(
    resolveAttachments({ path: '/proc/self/environ' }, {}, { allowLocalPaths: false }),
    (e) => {
      assert.ok(e instanceof AttachmentError);
      assert.match(e.message, /invoice_file_url .* or invoice_file_base64 \+ invoice_file_name/);
      return true;
    }
  );

  const resolved = await resolveAttachments({ path: '/srv/invoice.pdf' }, {}, { allowLocalPaths: true });
  assert.equal(resolved.invoice, '/srv/invoice.pdf');
  assert.equal(resolved.medicalRecords, undefined);
});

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

/** A client that records what prepare received. */
function recordingClient() {
  const calls = [];
  return {
    calls,
    client: {
      async initialize() {},
      async prepareClaimToSubmit(pet, date, amount, provider, desc, invoice, records) {
        calls.push({ invoice, records });
        const label = typeof invoice === 'string' ? invoice : invoice?.name;
        return {
          isReadyToSubmit: true,
          validationErrors: [],
          confirmationMessage: `Ready.\n- Invoice File: ${label}`,
        };
      },
    },
  };
}

const PREPARE_ARGS = {
  pet_name: 'Nova',
  invoice_date: '12/01/2026',
  invoice_amount: '100.00',
  provider_name: 'Example Vet',
  claim_description: 'Exam',
};

function register(client, get) {
  const server = new FakeServer();
  createRegisterTools(() => client, async () => client, get)(server);
  return server;
}

test('prepare_claim_to_submit takes an inline invoice, uploads it, and shows its name', async () => {
  const { client, calls } = recordingClient();
  const server = register(client);
  const result = await server.call(CallToolRequestSchema, {
    params: {
      name: 'prepare_claim_to_submit',
      arguments: { ...PREPARE_ARGS, invoice_file_base64: PDF.toString('base64'), invoice_file_name: 'inv1.pdf' },
    },
  });
  assert.equal(result.isError, undefined, result.content[0].text);
  // In memory: the browser gets the bytes with the call, and nothing on disk
  // can be gone by the time Fetch's page reads the file.
  assert.deepEqual(calls[0].invoice, { name: 'inv1.pdf', mimeType: 'application/pdf', buffer: PDF });
  assert.match(result.content[0].text, /Invoice File: inv1\.pdf/);
});

test('prepare_claim_to_submit takes an https invoice URL', async () => {
  const { client, calls } = recordingClient();
  const get = fakeGet({ 'https://bucket.example.com/inv1.pdf?X-Sig=abc': { body: PDF } });
  const server = register(client, get);
  const result = await server.call(CallToolRequestSchema, {
    params: {
      name: 'prepare_claim_to_submit',
      arguments: { ...PREPARE_ARGS, invoice_file_url: 'https://bucket.example.com/inv1.pdf?X-Sig=abc' },
    },
  });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(calls[0].invoice.buffer, PDF);
  assert.match(result.content[0].text, /Invoice File: inv1\.pdf/);
});

test('a refused attachment never reaches the browser', async () => {
  const { client, calls } = recordingClient();
  const server = register(client, fakeGet({}));
  const result = await server.call(CallToolRequestSchema, {
    params: {
      name: 'prepare_claim_to_submit',
      arguments: { ...PREPARE_ARGS, invoice_file_url: 'http://169.254.169.254/latest' },
    },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^Attachment refused: .*https/);
  assert.equal(calls.length, 0, 'no form was filled');
});

test('the tool description tells a remote caller which form to use', async () => {
  const { client } = recordingClient();
  const server = register(client);
  const { ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const { tools } = await server.call(ListToolsRequestSchema, {});
  const prepare = tools.find((t) => t.name === 'prepare_claim_to_submit');
  for (const param of [
    'invoice_file_url',
    'invoice_file_base64',
    'invoice_file_name',
    'invoice_file_path',
    'medical_records_url',
    'medical_records_base64',
    'medical_records_name',
    'medical_records_path',
  ]) {
    assert.ok(prepare.inputSchema.properties[param], param);
  }
  assert.match(prepare.description, /a path on your own disk will not work/);
});
