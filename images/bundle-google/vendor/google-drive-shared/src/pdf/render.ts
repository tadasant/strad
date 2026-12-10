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
  maxPages: number;
  maxImageWidth: number;
  maxImageHeight: number;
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
/** Images over this share of a page, together, are the page: a scan, whatever text is stamped on it. */
const SCAN_COVERAGE = 0.5;
/** A picture narrower than this came from a page too long to draw at a readable size. */
const MIN_READABLE_WIDTH = 600;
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

  if (pdf.numPages > job.maxPages) {
    throw new Error(`The PDF says it has ${pdf.numPages} pages, past the ${job.maxPages} read_file opens.`);
  }
  const selected = parsePages(job.pages ?? 'all', pdf.numPages);
  emit({ type: 'opened', pageCount: pdf.numPages, selected });

  const { OPS } = pdfjs;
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
        // Set first, so a page that fails further on still returns its text.
        const visible = visibleLength(full);
        if (visible > 0) out.textSource = 'text';
        out.textLength = full.length;
        out.start = Math.min(start, full.length);
        out.end = Math.min(out.start + charsLeft, full.length);
        // Never split a surrogate pair across two calls, but always move forward.
        if (out.end < full.length && out.end > out.start + 1 && /[\uD800-\uDBFF]/.test(full[out.end - 1])) out.end -= 1;
        out.text = full.slice(out.start, out.end);

        let images = 0;
        let scan = visible < MIN_TEXT;
        if (visible > 0) {
          const paint = inspectPaint(await page.getOperatorList(), OPS, page.view);
          images = paint.images;
          if (images > 0 && paint.hiddenText > paint.shownText) out.textSource = 'ocr';
          scan ||= out.textSource === 'ocr' || paint.coverage >= SCAN_COVERAGE;
        }
        const marks = (await page.getAnnotations()).filter((a) => holdsContent(a, pdfjs.AnnotationType)).length;

        if (job.images === 'always' || (job.images === 'auto' && (scan || marks > 0))) {
          const drawn = await drawPage(pdf.canvasFactory as CanvasFactory, page, job);
          out.image = drawn.image;
          const lost = warnings.some((w) => IMAGE_LOST.test(w));
          if (lost) {
            out.notes.push(
              `an image on this page could not be decoded or is over ${MAX_EMBEDDED_IMAGE_PIXELS / 1_000_000} million pixels, so the picture is incomplete`
            );
          }
          if (drawn.image && drawn.width < MIN_READABLE_WIDTH) {
            out.notes.push(`the page is so long and narrow that its picture is ${drawn.width} pixels wide, and small print may not be legible`);
          }
          if (drawn.blank) out.notes.push(lost ? 'nothing else is drawn on it' : 'the page is blank');
        } else {
          const unseen: string[] = [];
          if (images > 0) unseen.push(`${images} embedded image${images === 1 ? '' : 's'}`);
          if (marks > 0) unseen.push(`${marks} filled-in field${marks === 1 ? '' : 's'} or annotation${marks === 1 ? '' : 's'}`);
          if (unseen.length > 0) out.notes.push(`also has ${unseen.join(' and ')}, not in the text; images="always" shows the page`);
          else if (scan) out.notes.push('images="auto" returns a picture of it');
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

type Matrix = [number, number, number, number, number, number];

/**
 * What a page's drawing instructions paint: how many images, how much of the
 * page they cover together, and how much text is shown or hidden. Hidden text
 * (rendering modes 3 and 7) over an image is OCR.
 */
function inspectPaint(
  ops: { fnArray: number[]; argsArray: unknown[] },
  OPS: typeof import('pdfjs-dist').OPS,
  view: number[]
): { images: number; coverage: number; shownText: number; hiddenText: number } {
  const imageOps = new Set<number>([
    OPS.paintImageXObject,
    OPS.paintInlineImageXObject,
    OPS.paintImageMaskXObject,
    OPS.paintImageXObjectRepeat,
    OPS.paintInlineImageXObjectGroup,
    OPS.paintImageMaskXObjectGroup,
    OPS.paintImageMaskXObjectRepeat,
  ]);
  const found = { images: 0, coverage: 0, shownText: 0, hiddenText: 0 };
  const pageArea = Math.abs((view[2] - view[0]) * (view[3] - view[1])) || 1;
  // An image is drawn into the unit square, so the area it covers is the
  // determinant of the transform in force. That is all that is tracked.
  let state = { area: 1, hidden: false };
  const stack: Array<typeof state> = [];
  const apply = (m: unknown) => {
    const [a, b, c, d] = (m ?? [1, 0, 0, 1, 0, 0]) as Matrix;
    state = { ...state, area: state.area * Math.abs(a * d - b * c) };
  };
  ops.fnArray.forEach((fn, at) => {
    const args = ops.argsArray[at] as unknown[] | null;
    if (fn === OPS.save) stack.push(state);
    else if (fn === OPS.restore || fn === OPS.paintFormXObjectEnd) state = stack.pop() ?? state;
    else if (fn === OPS.transform) apply(args);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(state);
      apply(args?.[0]);
    } else if (fn === OPS.setTextRenderingMode) state = { ...state, hidden: args?.[0] === 3 || args?.[0] === 7 };
    else if (fn === OPS.showText) found[state.hidden ? 'hiddenText' : 'shownText'] += (args?.[0] as unknown[] | undefined)?.length ?? 0;
    else if (imageOps.has(fn)) {
      found.images++;
      found.coverage += state.area / pageArea;
    }
  });
  return found;
}

/**
 * An annotation that puts words or marks on the page which its text layer does
 * not hold: a filled-in or signed field, typed-on text, a stamp, handwriting.
 */
function holdsContent(a: Record<string, unknown>, types: typeof import('pdfjs-dist').AnnotationType): boolean {
  if (a.annotationType === types.WIDGET) {
    const value = a.fieldValue;
    if (a.fieldType === 'Sig') return a.hasAppearance === true;
    return Array.isArray(value) ? value.some(Boolean) : Boolean(value) && value !== 'Off';
  }
  return [types.FREETEXT, types.STAMP, types.INK].includes(a.annotationType as number);
}

interface CanvasFactory {
  create(width: number, height: number): { canvas: import('@napi-rs/canvas').Canvas; context: unknown };
  destroy(canvasAndContext: unknown): void;
}

async function drawPage(
  factory: CanvasFactory,
  page: PDFPageProxy,
  limits: Pick<PdfJob, 'maxImageWidth' | 'maxImageHeight'>
): Promise<{ image: PdfPage['image']; width: number; blank: boolean }> {
  const natural = page.getViewport({ scale: 1 });
  const scale = Math.min(limits.maxImageWidth / natural.width, limits.maxImageHeight / natural.height);
  const viewport = page.getViewport({ scale });
  const target = factory.create(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
  const { canvas } = target;
  try {
    await page.render({ canvas: canvas as never, viewport, background: 'white' }).promise;
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const pixels = new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4);
    if (pixels.every((p) => p === 0xffffffff)) return { image: null, width: canvas.width, blank: true };
    const png = await canvas.encode('png');
    const image =
      png.byteLength <= MAX_PNG_BYTES
        ? { data: new Uint8Array(png), mimeType: 'image/png' }
        : { data: new Uint8Array(await canvas.encode('jpeg', 85)), mimeType: 'image/jpeg' };
    return { image, width: canvas.width, blank: false };
  } finally {
    factory.destroy(target);
  }
}
