/**
 * `read_document` — a document's text and page images, for the PDFs `scrape`
 * cannot read.
 *
 * `scrape` is a text pipeline: every strategy hands its body on as a string,
 * and a PDF's text layer is what it reads. A scanned PDF has none, so `scrape`
 * honestly answers UNKNOWN. This tool fetches the BYTES (../documents/fetch-document.ts),
 * returns each page's text layer, and returns every page that is a scan as an
 * image a model can read. It also resolves a document viewer's share link to
 * the file behind it (../documents/links.ts), because a viewer page is a script
 * that draws a file, not the file.
 *
 * Nothing is cached and nothing is learned: a document is one GET, and the
 * page images are too large for the resource store `scrape` writes to.
 */
import { z } from 'zod';

import {
  DocumentFetchError,
  fetchDocument,
  type DocumentRoutes,
} from '../documents/fetch-document.js';
import { createWorkerRunner, Gate, JobError, type RunJob } from '../documents/jobs.js';
import { DEFAULT_LIMITS, type Limits } from '../documents/limits.js';
import { DocumentInputError, resolveDocumentUrl } from '../documents/links.js';
import type { RenderResult } from '../documents/render.js';

const PARAM_DESCRIPTIONS = {
  url:
    "The document to read: a direct link to a PDF, PNG or JPEG, or a document viewer's share link it knows how to resolve — " +
    'an inHere link like "https://shared.inhere.com/?id=0F1E2D3C-4B5A-4978-8796-A5B4C3D2E1F0" is fetched from the file behind it.',
  pages:
    'Which PDF pages to return: "3", "1-4", "2,5,7-9" or "all". At most 10 pages come back per call; the rest are named in the ' +
    'result so you can ask for them next. Default: the first 5 pages.',
  images:
    'Page images. "auto" (default): an image for every page that is a scan or has almost no text layer, text alone for a ' +
    'born-digital page. "always": an image for every returned page that paints one. "never": text layers only.',
  timeout:
    'Milliseconds to wait for the download, per route (a direct request, then BrightData). Default: 60000. Maximum: 300000.',
} as const;

const ArgsSchema = z.object({
  url: z.string().trim().min(1).describe(PARAM_DESCRIPTIONS.url),
  pages: z.string().trim().min(1).optional().describe(PARAM_DESCRIPTIONS.pages),
  images: z
    .enum(['auto', 'always', 'never'])
    .optional()
    .default('auto')
    .describe(PARAM_DESCRIPTIONS.images),
  timeout: z.number().int().positive().max(300_000).optional().describe(PARAM_DESCRIPTIONS.timeout),
});

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface ReadDocumentDeps {
  routes: () => DocumentRoutes;
  limits?: Partial<Limits>;
  /** Injected in tests; production shares one worker runner per process. */
  runJob?: RunJob;
}

let sharedRunner: RunJob | undefined;
let sharedGate: Gate | undefined;

export function readDocumentTool(deps: ReadDocumentDeps) {
  const limits: Limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const runJob = (): RunJob => deps.runJob ?? (sharedRunner ??= createWorkerRunner({ limits }));
  // ONE admission gate per process, around the whole call — download and
  // render. The worker runner keeps its own gate; behind this one it is
  // never contended. Tests that inject a runner get a gate of their own.
  const ownGate = deps.runJob
    ? new Gate(limits.maxConcurrentJobs, limits.maxQueuedJobs)
    : undefined;
  const callGate = (): Gate =>
    ownGate ?? (sharedGate ??= new Gate(limits.maxConcurrentJobs, limits.maxQueuedJobs));

  return {
    name: 'read_document',
    description: `Read a document — a PDF, PNG or JPEG at a URL — as its text layer plus an image of every scanned page. Use it for the PDFs scrape cannot read: scans (recorded deeds, easements, CC&Rs, signed forms) have no text layer at all, and scrape answers UNKNOWN for them.

It also opens document viewer share links that are a script around a file rather than the file: an inHere link (https://shared.inhere.com/?id=<GUID>, the hub title reports link every recorded document from) is fetched from the file behind it. title.inhere.com is a signed-in portal and is refused.

Example response (a scanned 7-page deed, default arguments):
  text:  "Document: DEED 1234-567.pdf — PDF, 7 pages, 572 KB, fetched by brightdata (resolved from the inHere share link …)
          Returned: 1-5.
          Not returned: 6-7 — pass pages: \\"6-7\\" to read them."
  text:  "## Page 1 — scanned, no text layer; image follows"
  image: page 1, grayscale PNG about 1,300 px wide
  ... one text + image pair per page

Use cases:
- Read the easements and covenants a title report links to
- Read a scanned contract, disclosure or recorded document someone shared by link
- Get the text layer of a born-digital PDF page by page (images: "never")

Fetching: a direct request first, then BrightData's Web Unlocker when this deployment holds a BrightData key and the direct request was refused (some document hosts block datacenter IPs). Nothing signs in and nothing solves a challenge. Results are not cached.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        url: { type: 'string', description: PARAM_DESCRIPTIONS.url },
        pages: { type: 'string', description: PARAM_DESCRIPTIONS.pages },
        images: {
          type: 'string',
          enum: ['auto', 'always', 'never'],
          default: 'auto',
          description: PARAM_DESCRIPTIONS.images,
        },
        timeout: {
          type: 'number',
          default: 60000,
          maximum: 300000,
          description: PARAM_DESCRIPTIONS.timeout,
        },
      },
      required: ['url'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    handler: async (args: unknown, signal?: AbortSignal) => {
      let release: (() => void) | undefined;
      try {
        const { url, pages, images, timeout } = ArgsSchema.parse(args);
        // A scheme is `name://`. Testing for `name:` alone reads the host of
        // `example.com:8080/a.pdf` as a scheme and refuses it.
        const resolved = resolveDocumentUrl(
          /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`
        );
        // The gate is taken BEFORE the download: a caller waiting for the
        // worker holds its document in this process, so admitting downloads
        // first would let N waiting calls hold N documents.
        release = await callGate().acquire(limits.queueTimeoutMs, signal);
        const doc = await fetchDocument(resolved.fetchUrl, {
          maxBytes: limits.maxBytes,
          timeoutMs: timeout ?? limits.fetchTimeoutMs,
          routes: deps.routes(),
          signal,
        });

        const name =
          doc.filename ?? new URL(resolved.fetchUrl).pathname.split('/').pop() ?? 'document';
        const via = resolved.viewer
          ? ` (resolved from the ${resolved.viewer.name} share link ${resolved.viewer.link} to ${resolved.fetchUrl})`
          : '';
        const size = formatBytes(doc.bytes.length);

        if (doc.kind !== 'pdf') {
          if (doc.bytes.length > limits.maxImageBytes) {
            return errorResult(
              `${name} is a ${doc.kind.toUpperCase()} of ${size}, larger than the ${formatBytes(limits.maxImageBytes)} returned as an image.`
            );
          }
          return {
            content: [
              {
                type: 'text',
                text: `Document: ${name} — ${doc.kind.toUpperCase()} image, ${size}, fetched by ${doc.source}${via}.`,
              },
              {
                type: 'image',
                data: Buffer.from(doc.bytes).toString('base64'),
                mimeType: doc.kind === 'png' ? 'image/png' : 'image/jpeg',
              },
            ] satisfies Content[],
          };
        }

        const result = await runJob()(
          {
            bytes: doc.bytes,
            pages: pages ?? null,
            images,
            defaultPages: limits.defaultPages,
            maxPagesPerCall: limits.maxPagesPerCall,
            maxImageWidth: limits.maxImageWidth,
            maxTextChars: limits.maxTextChars,
          },
          signal
        );
        return {
          content: formatPdf(
            result,
            `Document: ${name} — PDF, ${result.pageCount} page${result.pageCount === 1 ? '' : 's'}, ${size}, fetched by ${doc.source}${via}.`
          ),
        };
      } catch (err) {
        if (err instanceof z.ZodError) {
          return errorResult(
            `Invalid arguments: ${err.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join(', ')}`
          );
        }
        if (
          err instanceof DocumentInputError ||
          err instanceof DocumentFetchError ||
          err instanceof JobError
        ) {
          return errorResult(err.message);
        }
        return errorResult(
          `read_document failed: ${err instanceof Error ? err.message : String(err)}`
        );
      } finally {
        release?.();
      }
    },
  };
}

function formatPdf(result: RenderResult, headline: string): Content[] {
  const lines = [headline];
  const returned = result.rendered.map((p) => p.page);
  lines.push(`Returned: ${ranges(returned) || 'no pages'}.`);
  // Every page this call did not return, before and after the selection, so a
  // caller reading pages 3-4 of 7 is told about 1-2 as well as 5-7.
  const returnedSet = new Set(returned);
  const missing = Array.from({ length: result.pageCount }, (_, i) => i + 1).filter(
    (p) => !returnedSet.has(p)
  );
  if (missing.length > 0) {
    const rest = ranges(missing);
    lines.push(`Not returned: ${rest} — pass pages: "${rest}" to read them.`);
  }
  if (result.textTruncated) {
    lines.push(
      'Text layers were cut at the per-call budget; ask for fewer pages to read the rest.'
    );
  }

  const out: Content[] = [{ type: 'text', text: lines.join('\n') }];
  for (const page of result.rendered) {
    const kind =
      page.textSource === 'none'
        ? 'scanned, no text layer'
        : page.textSource === 'ocr'
          ? 'OCR text layer (as accurate as the OCR that made it)'
          : 'text layer';
    const imageNote = page.image
      ? `image follows${page.imageNote ? ` (${page.imageNote})` : ''}`
      : page.imageNote
        ? `no image: ${page.imageNote}`
        : '';
    const cut = page.textCut
      ? page.text
        ? ' (cut at the per-call text budget)'
        : ' (omitted: the per-call text budget is spent)'
      : '';
    const header = `## Page ${page.page} — ${kind}${cut}${imageNote ? `; ${imageNote}` : ''}`;
    out.push({ type: 'text', text: page.text ? `${header}\n\n${page.text}` : header });
    if (page.image) {
      out.push({
        type: 'image',
        data: Buffer.from(page.image.png).toString('base64'),
        mimeType: 'image/png',
      });
    }
  }
  return out;
}

/** [1,2,3,5,7,8] → "1-3,5,7-8" */
export function ranges(pages: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < pages.length;) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j]! + 1) j++;
    parts.push(i === j ? `${pages[i]}` : `${pages[i]}-${pages[j]}`);
    i = j + 1;
  }
  return parts.join(',');
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function errorResult(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}
