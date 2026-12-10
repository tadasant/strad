/**
 * A PDF's pages as text and as pictures. Runs in a child process
 * (`render-process.ts`, started by `runner.ts`); exported so tests can run it
 * inline.
 *
 * Each page is RENDERED, the way a viewer draws it, by PDF.js onto a canvas
 * (@napi-rs/canvas, the one PDF.js itself uses in Node). strad-fetch's
 * `read_document` instead pulls out the largest image a page paints, which is
 * the page when the page is a scan. Drive holds every other kind too (charts
 * drawn as vectors, scans stored in strips, filled-in forms), and only a render
 * shows those.
 */
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import type { PDFPageProxy } from 'pdfjs-dist';
import { parsePages } from './pages.js';

/** `auto`: pages whose text layer does not carry them. `always`: every page. `never`: text only. */
export type ImageMode = 'auto' | 'always' | 'never';

export interface PdfJob {
  bytes: Uint8Array;
  /** The caller's selection, or null for the whole document, `defaultPages` at a time. */
  pages: string | null;
  images: ImageMode;
  /** Where to start in the first selected page's text. */
  startChar: number;
  /** Characters of page text returned, across all pages. */
  maxChars: number;
  defaultPages: number;
  maxPagesPerCall: number;
  maxImageWidth: number;
  maxImagePixels: number;
  maxImageBytes: number;
}

export interface PdfPage {
  page: number;
  /** This call's slice of the page's text layer. */
  text: string;
  /** The length of the whole text layer. */
  textLength: number;
  /** Where the slice starts and ends in it. `end < textLength` means it was cut. */
  start: number;
  end: number;
  /** `ocr`: an invisible layer laid over a scan. `none`: the page has no text layer. */
  textSource: 'text' | 'ocr' | 'none';
  image: { data: Uint8Array; mimeType: string } | null;
  /** Why the page could not be read in full, when it could not. */
  failed: string | null;
  /** What the caller should know about the picture, or about not getting one. */
  notes: string[];
}

/** What the reader says as it goes, so a read that is stopped keeps what it finished. */
export type PdfEvent =
  | { type: 'opened'; pageCount: number; selected: number[] }
  | { type: 'page'; page: PdfPage }
  | { type: 'done' };

/** A text layer with fewer visible characters than this does not carry its page. */
const MIN_TEXT = 40;
/** Larger embedded images are not decoded. A 600 dpi letter page is ~34 million pixels. */
export const MAX_EMBEDDED_IMAGE_PIXELS = 40_000_000;
/** A page picture larger than this as a PNG (a photograph, a colour scan) is sent as a JPEG. */
const MAX_PNG_BYTES = 1024 * 1024;

const visibleLength = (s: string) => s.replace(/\s+/g, '').length;

/**
 * PDF.js reports an image it could not decode, or refused as too large, only as
 * a console warning, and draws the page without it. The page must not then be
 * called blank, so the warnings are collected while a page is read.
 */
async function withWarnings<T>(read: (warnings: string[]) => Promise<T>): Promise<T> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(' '));
  try {
    return await read(warnings);
  } finally {
    console.warn = original;
  }
}

const IMAGE_LOST = /maximum allowed size|unable to decode image|image.*(fail|error)|(jbig2|jpx|openjpeg|jpeg).*(fail|error|warn)/i;

export async function readPdf(job: PdfJob, emit: (event: PdfEvent) => void): Promise<void> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // Fonts, character maps and the fax, JBIG2 and JPEG 2000 decoders are files
  // beside the library, read from disk. Nothing is fetched.
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const asset = (name: string) => join(root, name) + sep;

  const pdf = await pdfjs
    .getDocument({
      // A copy: PDF.js detaches the buffer it is handed.
      data: job.bytes.slice(),
      cMapUrl: asset('cmaps'),
      cMapPacked: true,
      standardFontDataUrl: asset('standard_fonts'),
      wasmUrl: asset('wasm'),
      iccUrl: asset('iccs'),
      maxImageSize: MAX_EMBEDDED_IMAGE_PIXELS,
      // Glyphs are drawn as paths, so an embedded font never reaches a native font parser.
      disableFontFace: true,
      useSystemFonts: false,
      enableXfa: false,
      verbosity: pdfjs.VerbosityLevel.WARNINGS,
    })
    .promise.catch((err: unknown) => {
      if ((err as Error)?.name === 'PasswordException') {
        throw new Error('The PDF is password-protected, so it cannot be read here.');
      }
      throw new Error(`The file does not parse as a PDF (${err instanceof Error ? err.message : String(err)}).`);
    });

  const selected = parsePages(job.pages ?? 'all', pdf.numPages);
  emit({ type: 'opened', pageCount: pdf.numPages, selected });

  const { OPS, AnnotationType } = pdfjs;
  const paintOps = new Set<number>([
    OPS.paintImageXObject,
    OPS.paintInlineImageXObject,
    OPS.paintImageMaskXObject,
    OPS.paintImageXObjectRepeat,
    OPS.paintInlineImageXObjectGroup,
    OPS.paintImageMaskXObjectGroup,
    OPS.paintImageMaskXObjectRepeat,
  ]);

  let charsLeft = job.maxChars;
  let imageBytes = 0;
  // ONE PAGE AT A TIME, and each is released before the next: a decoded scan
  // is tens of megabytes of pixels.
  for (const [i, n] of selected.slice(0, job.pages === null ? job.defaultPages : job.maxPagesPerCall).entries()) {
    const start = i === 0 ? job.startChar : 0;
    const out: PdfPage = { page: n, text: '', textLength: 0, start, end: start, textSource: 'none', image: null, failed: null, notes: [] };
    let page: PDFPageProxy | undefined;
    let heldOver = false;
    await withWarnings(async (warnings) => {
      try {
        page = await pdf.getPage(n);
        const content = await page.getTextContent();
        const full = content.items
          .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : ''))
          .join('')
          .trim();
        // A page that does not fit in what is left goes whole into the next
        // call. Only a page longer than a whole call is ever split.
        if (i > 0 && full.length > charsLeft) {
          heldOver = true;
          return;
        }
        const visible = visibleLength(full);
        let images = 0;
        if (visible > 0) {
          out.textSource = 'text';
          const ops = await page.getOperatorList();
          ops.fnArray.forEach((fn, at) => {
            // Rendering modes 3 and 7 paint nothing: the text is OCR over a picture.
            if (fn === OPS.setTextRenderingMode && [3, 7].includes(ops.argsArray[at]?.[0])) out.textSource = 'ocr';
            else if (paintOps.has(fn)) images++;
          });
        }
        const filled = (await page.getAnnotations()).filter(
          (a) => a.annotationType === AnnotationType.WIDGET && a.fieldValue && a.fieldValue !== 'Off'
        ).length;

        out.textLength = full.length;
        out.start = Math.min(start, full.length);
        out.end = Math.min(out.start + charsLeft, full.length);
        // Never split a surrogate pair across two calls, but always move forward.
        if (out.end < full.length && out.end > out.start + 1 && /[\uD800-\uDBFF]/.test(full[out.end - 1])) out.end -= 1;
        out.text = full.slice(out.start, out.end);

        const thin = out.textSource !== 'text' || visible < MIN_TEXT;
        if (job.images === 'always' || (job.images === 'auto' && (thin || filled > 0))) {
          const drawn = await drawPage(pdf.canvasFactory as CanvasFactory, page, job);
          out.image = drawn.image;
          const lost = warnings.some((w) => IMAGE_LOST.test(w));
          if (lost) {
            out.notes.push(
              `an image on this page could not be decoded or is over ${MAX_EMBEDDED_IMAGE_PIXELS / 1_000_000} million pixels, so the picture is incomplete`
            );
          }
          if (drawn.blank) out.notes.push(lost ? 'nothing else is drawn on it' : 'the page is blank');
        } else {
          const unseen: string[] = [];
          if (images > 0) unseen.push(`${images} embedded image${images === 1 ? '' : 's'}`);
          if (filled > 0) unseen.push(`${filled} filled-in form field${filled === 1 ? '' : 's'}`);
          if (unseen.length > 0) out.notes.push(`also has ${unseen.join(' and ')}, not in the text; images="always" shows the page`);
          else if (thin) out.notes.push('images="auto" returns a picture of it');
        }
      } catch (err) {
        out.failed = err instanceof Error ? err.message : String(err);
      } finally {
        page?.cleanup();
      }
    });
    if (heldOver) break;
    if (i === 0 && start > 0 && !out.failed && start >= out.textLength) {
      throw new Error(`start_char=${start} is past the end of page ${n}, which has ${out.textLength} characters of text.`);
    }
    emit({ type: 'page', page: out });
    charsLeft -= out.text.length;
    imageBytes += out.image?.data.byteLength ?? 0;
    if (out.end < out.textLength || charsLeft <= 0 || imageBytes >= job.maxImageBytes) break;
  }
  emit({ type: 'done' });
}

interface CanvasFactory {
  create(width: number, height: number): { canvas: import('@napi-rs/canvas').Canvas; context: unknown };
  destroy(canvasAndContext: unknown): void;
}

async function drawPage(
  factory: CanvasFactory,
  page: PDFPageProxy,
  limits: Pick<PdfJob, 'maxImageWidth' | 'maxImagePixels'>
): Promise<{ image: PdfPage['image']; blank: boolean }> {
  const natural = page.getViewport({ scale: 1 });
  const scale = Math.min(
    limits.maxImageWidth / natural.width,
    Math.sqrt(limits.maxImagePixels / (natural.width * natural.height))
  );
  const viewport = page.getViewport({ scale });
  const target = factory.create(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
  const { canvas } = target;
  try {
    await page.render({ canvas: canvas as never, viewport, background: 'white' }).promise;
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const pixels = new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4);
    if (pixels.every((p) => p === 0xffffffff)) return { image: null, blank: true };
    const png = await canvas.encode('png');
    if (png.byteLength <= MAX_PNG_BYTES) return { image: { data: new Uint8Array(png), mimeType: 'image/png' }, blank: false };
    return { image: { data: new Uint8Array(await canvas.encode('jpeg', 85)), mimeType: 'image/jpeg' }, blank: false };
  } finally {
    factory.destroy(target);
  }
}
