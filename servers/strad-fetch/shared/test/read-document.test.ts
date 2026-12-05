import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';

import {
  defaultRoutes,
  fetchDocument,
  filenameFromDisposition,
  sniffKind,
  type DocumentRoutes,
  type Route,
} from '../src/documents/fetch-document.js';
import { createWorkerRunner, executeJob } from '../src/documents/jobs.js';
import { DEFAULT_LIMITS } from '../src/documents/limits.js';
import { DocumentInputError, parsePages, resolveDocumentUrl } from '../src/documents/links.js';
import { renderPdf } from '../src/documents/render.js';
import { ranges, readDocumentTool } from '../src/tools/read-document.js';
import { buildPdf } from './pdf-fixture.js';

const ID = '0F1E2D3C-4B5A-4978-8796-A5B4C3D2E1F0';
const API = `https://sharedapi.inhere.com/documenthub/Documents/${ID}/Content`;

const pdfResponse = (bytes: Uint8Array, filename = 'DEED 1234-567.pdf') =>
  new Response(bytes, {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    },
  });

const refuse: Route = async () => new Response('Web Page Blocked', { status: 403 });

describe('resolveDocumentUrl', () => {
  it('resolves an inHere share link to the file behind it', () => {
    const r = resolveDocumentUrl(`https://shared.inhere.com/?id=${ID.toLowerCase()}`);
    expect(r.fetchUrl).toBe(API);
    expect(r.viewer?.name).toBe('inHere');
  });

  it('refuses the signed-in title portal, naming the link to use instead', () => {
    expect(() => resolveDocumentUrl('https://title.inhere.com/report/123')).toThrow(
      /shared\.inhere\.com/
    );
  });

  it('refuses a share link with no id rather than fetching the viewer shell', () => {
    expect(() => resolveDocumentUrl('https://shared.inhere.com/?id=../../admin')).toThrow(
      DocumentInputError
    );
    expect(() => resolveDocumentUrl('https://shared.inhere.com/')).toThrow(/no document id/);
  });

  it('passes any other URL through unchanged', () => {
    expect(resolveDocumentUrl('https://example.com/a.pdf')).toEqual({
      fetchUrl: 'https://example.com/a.pdf',
    });
  });
});

describe('parsePages', () => {
  it('reads singles, ranges, lists and all', () => {
    expect(parsePages('3', 7)).toEqual([3]);
    expect(parsePages('5-7, 1,2', 7)).toEqual([1, 2, 5, 6, 7]);
    expect(parsePages('all', 3)).toEqual([1, 2, 3]);
  });

  it('says how many pages there are when asked for one past the end', () => {
    expect(() => parsePages('6-9', 7)).toThrow(/has 7 pages/);
    expect(() => parsePages('0', 7)).toThrow(/count from 1/);
    expect(() => parsePages('two', 7)).toThrow(/not a page selection/);
  });

  it('formats page lists back into ranges', () => {
    expect(ranges([1, 2, 3, 5, 7, 8])).toBe('1-3,5,7-8');
  });
});

describe('fetchDocument', () => {
  const pdf = buildPdf([{ text: 'hello' }]);
  const opts = (routes: DocumentRoutes) => ({ maxBytes: 1024 * 1024, timeoutMs: 5_000, routes });

  it('takes the native answer when it is a document', async () => {
    const doc = await fetchDocument(API, opts({ native: async () => pdfResponse(pdf) }));
    expect(doc.source).toBe('native');
    expect(doc.kind).toBe('pdf');
    expect(doc.filename).toBe('DEED 1234-567.pdf');
  });

  it('falls back to BrightData when the direct request is refused', async () => {
    const seen: string[] = [];
    const doc = await fetchDocument(
      API,
      opts({
        native: refuse,
        brightData: async (url) => {
          seen.push(url);
          return pdfResponse(pdf);
        },
      })
    );
    expect(doc.source).toBe('brightdata');
    expect(seen).toEqual([API]);
  });

  it('treats a 200 block page as a failure of that route, not as the document', async () => {
    const doc = await fetchDocument(
      API,
      opts({
        native: async () =>
          new Response('<html>Loading document… 0%</html>', {
            headers: { 'content-type': 'text/html' },
          }),
        brightData: async () => pdfResponse(pdf),
      })
    );
    expect(doc.source).toBe('brightdata');
  });

  it('names every route and why it failed', async () => {
    const err = await fetchDocument(API, opts({ native: refuse })).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/native: HTTP 403/);
    expect((err as Error).message).toMatch(/brightdata: not configured/);
  });

  it("repeats BrightData's own refusal, which says why", async () => {
    const err = await fetchDocument(
      API,
      opts({
        native: refuse,
        brightData: async () => new Response('Token expired', { status: 401 }),
      })
    ).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/brightdata: HTTP 401 - Token expired/);
  });

  it('stops reading a body past the size cap', async () => {
    const big = new Uint8Array(4096);
    big.set(Buffer.from('%PDF-1.4'));
    const err = await fetchDocument(API, {
      maxBytes: 1024,
      timeoutMs: 5_000,
      routes: { native: async () => new Response(big) },
    }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/larger than/);
  });

  it('refuses a private URL on the native route without handing it to BrightData', async () => {
    let brightDataCalls = 0;
    const err = await fetchDocument('http://127.0.0.1/a.pdf', {
      maxBytes: 1024,
      timeoutMs: 5_000,
      routes: {
        native: defaultRoutes(undefined).native,
        brightData: async () => {
          brightDataCalls++;
          return pdfResponse(pdf);
        },
      },
    }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(brightDataCalls).toBe(0);
  });

  it('stops at once when the call is cancelled', async () => {
    const controller = new AbortController();
    let brightDataCalls = 0;
    const pending = fetchDocument(API, {
      maxBytes: 1024,
      timeoutMs: 5_000,
      signal: controller.signal,
      routes: {
        native: (_url, signal) =>
          new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
        brightData: async () => {
          brightDataCalls++;
          return pdfResponse(pdf);
        },
      },
    });
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    expect(brightDataCalls).toBe(0);
  });

  it('does not take a page that merely mentions %PDF- for a PDF', () => {
    expect(sniffKind(Buffer.from('<html><p>Download the %PDF-1.4 file</p></html>'))).toBeNull();
    expect(sniffKind(Buffer.from('\uFEFF  %PDF-1.7\n'))).toBe('pdf');
  });

  it('sniffs by magic bytes and reads both filename forms', () => {
    expect(sniffKind(Buffer.from('%PDF-1.3\n'))).toBe('pdf');
    expect(sniffKind(Buffer.from('<html>'))).toBeNull();
    expect(sniffKind(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(
      filenameFromDisposition(`attachment; filename="a b.pdf"; filename*=UTF-8''c%20d.pdf`)
    ).toBe('c d.pdf');
    expect(filenameFromDisposition('attachment; filename=plain.pdf')).toBe('plain.pdf');
  });
});

const job = (bytes: Uint8Array, over: Partial<Parameters<typeof renderPdf>[0]> = {}) => ({
  bytes,
  pages: null,
  images: 'auto' as const,
  defaultPages: 5,
  maxPagesPerCall: 10,
  maxImageWidth: 100,
  maxTextChars: 10_000,
  ...over,
});

const decode = (png: Uint8Array) => PNG.sync.read(Buffer.from(png));

describe('renderPdf', () => {
  it('returns a scanned page as a downscaled grayscale image, and a text page as text', async () => {
    const bytes = buildPdf([
      { scan: { width: 400, height: 600 } },
      { text: 'THIS DEED, made this 1st day of March, 1970, is by and between the parties.' },
    ]);
    const result = await renderPdf(job(bytes));
    expect(result.pageCount).toBe(2);
    const [scan, text] = result.rendered;
    expect(scan!.textSource).toBe('none');
    expect(scan!.image).toMatchObject({ width: 100, height: 150 });
    const png = decode(scan!.image!.png);
    // Dark band at the top, white at the bottom.
    expect(png.data[0]).toBeLessThan(32);
    expect(png.data[(png.height - 1) * png.width * 4]).toBeGreaterThan(223);
    expect(text!.textSource).toBe('text');
    expect(text!.text).toContain('1st day of March, 1970');
    expect(text!.image).toBeNull();
  });

  it('decodes a CCITT fax page, the compression real scans use', async () => {
    const bytes = buildPdf([{ ccitt: { width: 200, height: 300 } }]);
    const [page] = (await renderPdf(job(bytes))).rendered;
    expect(page!.imageNote).toBeNull();
    expect(page!.image).toMatchObject({ width: 100, height: 150 });
    const png = decode(page!.image!.png);
    expect(png.data[0]).toBeGreaterThan(223);
  });

  it('turns a page by its /Rotate', async () => {
    const bytes = buildPdf([{ scan: { width: 400, height: 600 }, rotate: 90 }]);
    const [page] = (await renderPdf(job(bytes))).rendered;
    expect(page!.image).toMatchObject({ width: 100, height: 66 });
    const png = decode(page!.image!.png);
    // The band that was along the top is now down the right edge.
    expect(png.data[(png.width - 1) * 4]).toBeLessThan(32);
    expect(png.data[0]).toBeGreaterThan(223);
  });

  it('cuts text at the per-call budget and says which pages were cut', async () => {
    const bytes = buildPdf([{ text: 'a'.repeat(60) }, { text: 'b'.repeat(60) }]);
    const result = await renderPdf(job(bytes, { maxTextChars: 70, images: 'never' }));
    expect(result.textTruncated).toBe(true);
    expect(result.rendered[0]!.textCut).toBe(false);
    expect(result.rendered[1]).toMatchObject({ textCut: true, text: 'b'.repeat(10) });
  });

  it('returns at most maxPagesPerCall pages and names the rest', async () => {
    const bytes = buildPdf(Array.from({ length: 4 }, () => ({ text: 'x'.repeat(60) })));
    const result = await renderPdf(
      job(bytes, { pages: 'all', maxPagesPerCall: 3, images: 'never' })
    );
    expect(result.rendered.map((p) => p.page)).toEqual([1, 2, 3]);
    expect(result.deferredPages).toEqual([4]);
  });

  it('refuses bytes that are not a PDF with a message for the caller', async () => {
    await expect(renderPdf(job(Buffer.from('%PDF-1.4 but nothing else')))).rejects.toThrow(
      /does not parse as a PDF/
    );
  });
});

describe('read_document', () => {
  const deed = buildPdf([
    { scan: { width: 300, height: 450 } },
    { scan: { width: 300, height: 450 } },
    { scan: { width: 300, height: 450 } },
  ]);

  it('reads an inHere link through BrightData when the direct request is refused', async () => {
    const tool = readDocumentTool({
      routes: () => ({ native: refuse, brightData: async () => pdfResponse(deed) }),
      runJob: executeJob,
      limits: { defaultPages: 2 },
    });
    const result = (await tool.handler({ url: `https://shared.inhere.com/?id=${ID}` })) as {
      content: Array<{ type: string; text?: string; mimeType?: string }>;
      isError?: boolean;
    };
    expect(result.isError).toBeUndefined();
    const [head, ...rest] = result.content;
    expect(head!.text).toContain('DEED 1234-567.pdf — PDF, 3 pages');
    expect(head!.text).toContain('fetched by brightdata');
    expect(head!.text).toContain(`resolved from the inHere share link`);
    expect(head!.text).toContain('Not returned: 3 — pass pages: "3"');
    expect(rest.map((c) => c.type)).toEqual(['text', 'image', 'text', 'image']);
    expect(rest[0]!.text).toBe('## Page 1 — scanned, no text layer; image follows');
    expect(rest[1]!.mimeType).toBe('image/png');
  });

  it('runs the render in a worker thread', async () => {
    const tool = readDocumentTool({
      routes: () => ({ native: async () => pdfResponse(deed, 'scan.pdf') }),
      runJob: createWorkerRunner({
        limits: DEFAULT_LIMITS,
        workerUrl: new URL('../build/documents/worker.js', import.meta.url),
      }),
    });
    const result = (await tool.handler({ url: 'https://example.com/scan.pdf', pages: '2' })) as {
      content: Array<{ type: string; text?: string }>;
    };
    expect(result.content.map((c) => c.type)).toEqual(['text', 'text', 'image']);
    expect(result.content[1]!.text).toMatch(/^## Page 2/);
  });

  it('returns an image document as it is', async () => {
    const png = new PNG({ width: 2, height: 2 });
    const bytes = PNG.sync.write(png);
    const tool = readDocumentTool({
      routes: () => ({ native: async () => new Response(bytes) }),
      runJob: executeJob,
    });
    const result = (await tool.handler({ url: 'https://example.com/a.png' })) as {
      content: Array<{ type: string; mimeType?: string; data?: string }>;
    };
    expect(result.content[1]).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
      data: bytes.toString('base64'),
    });
  });

  it('names the pages before the selection as well as after it', async () => {
    const tool = readDocumentTool({
      routes: () => ({ native: async () => pdfResponse(deed) }),
      runJob: executeJob,
    });
    const result = (await tool.handler({ url: 'https://example.com/a.pdf', pages: '2' })) as {
      content: Array<{ text?: string }>;
    };
    expect(result.content[0]!.text).toContain('Not returned: 1,3 — pass pages: "1,3"');
  });

  it('adds https:// to a bare host with a port rather than reading the host as a scheme', async () => {
    const seen: string[] = [];
    const tool = readDocumentTool({
      routes: () => ({
        native: async (url) => {
          seen.push(url);
          return pdfResponse(deed);
        },
      }),
      runJob: executeJob,
    });
    await tool.handler({ url: 'example.com:8080/a.pdf', pages: '1' });
    expect(seen).toEqual(['https://example.com:8080/a.pdf']);
  });

  it('answers a caller error as a tool error', async () => {
    const tool = readDocumentTool({ routes: () => ({ native: refuse }), runJob: executeJob });
    const bad = (await tool.handler({ url: 'https://title.inhere.com/x' })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toMatch(/signed-in title portal/);
    const pages = (await tool.handler({ url: 'https://example.com/a.pdf', pages: '9' })) as {
      isError?: boolean;
    };
    expect(pages.isError).toBe(true);
  });
});
