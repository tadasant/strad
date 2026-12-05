/**
 * The CPU half of `read_document`: a PDF into text and page images. Runs
 * inside a worker thread (`jobs.ts`); exported so tests can run it inline.
 *
 * WHY PAGE IMAGES. A great many PDFs are scans — every recorded deed, easement
 * and CC&R a title report links to is one CCITT fax image per page and no text
 * layer at all — and `scrape`'s text extraction reads nothing out of them. A model reads them from an image, so this decodes each page's image
 * (PDF.js, through unpdf), flattens it to grayscale, box-downscales it to a
 * readable width and encodes a PNG (pngjs). Pure JavaScript; nothing native.
 *
 * It does not RENDER a page: it extracts the image painted on it. For a scan
 * that is the page. For a born-digital page the text layer carries it, and
 * `images: "always"` is what returns its (possibly absent) images as well.
 */
import { PNG } from 'pngjs';
import { extractImages, getDocumentProxy, getResolvedPDFJS, registerImageDecoders } from 'unpdf';

import { DocumentInputError, parsePages } from './links.js';

export type ImageMode = 'auto' | 'always' | 'never';

export interface RenderJob {
  bytes: Uint8Array;
  /** The caller's page selection, or null for the first `defaultPages`. */
  pages: string | null;
  images: ImageMode;
  defaultPages: number;
  maxPagesPerCall: number;
  maxImageWidth: number;
  maxTextChars: number;
}

export interface RenderedPage {
  page: number;
  /** The page's text layer, whitespace-trimmed. Empty for a scan without OCR. */
  text: string;
  /**
   * "text": painted text. "ocr": an invisible layer laid over a scan, as
   * accurate as the OCR that made it. "none": no text layer.
   */
  textSource: 'text' | 'ocr' | 'none';
  /** The text layer was cut, or omitted, because the call's text budget ran out. */
  textCut: boolean;
  image: { png: Uint8Array; width: number; height: number } | null;
  /** Why a page that should have had an image has none, or how it was made. */
  imageNote: string | null;
}

export interface RenderResult {
  pageCount: number;
  rendered: RenderedPage[];
  /** Pages the caller selected that this call did not return. */
  deferredPages: number[];
  textTruncated: boolean;
}

/** A text layer shorter than this is treated as no text layer. */
const MIN_TEXT = 40;
/**
 * Decoded-image ceiling, in pixels, handed to PDF.js as `maxImageSize`. A 600
 * dpi letter page is ~34 million; past this an image is not decoded at all,
 * because its RGBA buffer lives outside the worker's heap limit and inside
 * a container shared with every other mount.
 */
export const MAX_IMAGE_PIXELS = 40_000_000;

/** PDF.js operator ids, looked up once per job from the build unpdf resolved. */
interface Ops {
  setTextRenderingMode: number;
  paintImages: Set<number>;
}

async function resolveOps(): Promise<Ops> {
  const pdfjs = (await getResolvedPDFJS()) as unknown as { OPS: Record<string, number> };
  const { OPS } = pdfjs;
  return {
    setTextRenderingMode: OPS.setTextRenderingMode!,
    paintImages: new Set(
      [
        OPS.paintImageXObject,
        OPS.paintInlineImageXObject,
        OPS.paintImageMaskXObject,
        OPS.paintImageXObjectRepeat,
        OPS.paintInlineImageXObjectGroup,
        OPS.paintImageMaskXObjectGroup,
        OPS.paintImageMaskXObjectRepeat,
      ].filter((op): op is number => typeof op === 'number')
    ),
  };
}

export async function renderPdf(job: RenderJob): Promise<RenderResult> {
  // CCITT, JBIG2 and JPEG 2000 need decoders unpdf registers only inside its
  // own image helpers. `getOperatorList()` below decodes a page's images
  // FIRST, so without this every fax-compressed scan fails to decode, and the
  // failure is cached for the page.
  registerImageDecoders();
  let pdf;
  try {
    // `slice()`: PDF.js transfers (detaches) the buffer it is handed.
    pdf = await getDocumentProxy(job.bytes.slice(), { maxImageSize: MAX_IMAGE_PIXELS });
  } catch (err) {
    throw new DocumentInputError(
      `The file does not parse as a PDF (${err instanceof Error ? err.message : String(err)}).`
    );
  }
  try {
    const pageCount = pdf.numPages;
    const selected =
      job.pages === null
        ? Array.from({ length: Math.min(job.defaultPages, pageCount) }, (_, i) => i + 1)
        : parsePages(job.pages, pageCount);
    const now = selected.slice(0, job.maxPagesPerCall);
    const deferredPages = selected.slice(job.maxPagesPerCall);
    const ops = await resolveOps();

    // ONE PAGE AT A TIME, and only the pages returned. Walking the whole
    // document (unpdf's `extractText` and `inspectPages` do) decodes every image
    // in it, so a 150-page scan would spend the job's budget on pages nobody
    // asked for. Each page's decoded pixels are released before the next.
    let textBudget = job.maxTextChars;
    let textTruncated = false;
    const rendered: RenderedPage[] = [];
    for (const n of now) {
      const page = await pdf.getPage(n);
      try {
        const content = await page.getTextContent();
        const fullText = content.items
          .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : ''))
          .join('')
          .trim();
        const opList = await page.getOperatorList();
        let invisible = false;
        let imageCount = 0;
        opList.fnArray.forEach((fn, i) => {
          if (fn === ops.setTextRenderingMode) {
            const mode = opList.argsArray[i]?.[0];
            if (mode === 3 || mode === 7) invisible = true;
          } else if (ops.paintImages.has(fn)) {
            imageCount++;
          }
        });
        const textSource: RenderedPage['textSource'] =
          fullText.replace(/\s+/g, '').length === 0 ? 'none' : invisible ? 'ocr' : 'text';

        let pageText = fullText;
        let textCut = false;
        if (pageText.length > textBudget) {
          pageText = pageText.slice(0, Math.max(0, textBudget));
          textTruncated = true;
          textCut = true;
        }
        textBudget -= pageText.length;

        const isScan = textSource === 'ocr' || fullText.replace(/\s+/g, '').length < MIN_TEXT;
        const wantImage = job.images === 'always' || (job.images === 'auto' && isScan);

        let image: RenderedPage['image'] = null;
        let imageNote: string | null = null;
        if (wantImage) {
          if (imageCount === 0) {
            imageNote = 'the page paints no image';
          } else {
            const rotate = ((page.rotate % 360) + 360) % 360;
            const images = await extractImages(pdf, n);
            const largest = images.reduce<(typeof images)[number] | null>(
              (best, img) =>
                !best || img.width * img.height > best.width * best.height ? img : best,
              null
            );
            if (!largest) {
              imageNote = `the page's image could not be decoded, or is over ${MAX_IMAGE_PIXELS / 1_000_000} million pixels`;
            } else {
              image = toGrayPng(largest, rotate, job.maxImageWidth);
              if (images.length > 1)
                imageNote = `the largest of ${images.length} images on the page`;
            }
          }
        }
        rendered.push({ page: n, text: pageText, textSource, textCut, image, imageNote });
      } finally {
        page.cleanup();
      }
    }
    return { pageCount, rendered, deferredPages, textTruncated };
  } finally {
    // Release PDF.js's caches. The worker exits after one job either way, so
    // this is tidiness, not the bound: unpdf's proxy carries no `destroy`.
    await (pdf as unknown as { cleanup?: () => Promise<void> }).cleanup?.();
  }
}

/**
 * RGBA → grayscale over white, box-downscaled by a whole factor to at most
 * `maxWidth` wide (measured after rotation), rotated by the page's `/Rotate`,
 * encoded as an 8-bit grayscale PNG.
 */
export function toGrayPng(
  img: { data: Uint8Array; width: number; height: number },
  rotate: number,
  maxWidth: number
): { png: Uint8Array; width: number; height: number } {
  const { data, width, height } = img;
  const channels = Math.round(data.length / (width * height));
  if (channels !== 4) {
    throw new Error(`expected RGBA pixels, got ${channels} bytes per pixel`);
  }
  const sideways = rotate === 90 || rotate === 270;
  const outWidthBefore = sideways ? height : width;
  const f = Math.max(1, Math.ceil(outWidthBefore / maxWidth));
  const w = Math.max(1, Math.floor(width / f));
  const h = Math.max(1, Math.floor(height / f));

  // Downscale in the image's own orientation.
  const small = new Uint8Array(w * h);
  const area = f * f;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let dy = 0; dy < f; dy++) {
        let at = ((y * f + dy) * width + x * f) * 4;
        for (let dx = 0; dx < f; dx++, at += 4) {
          const a = data[at + 3]! / 255;
          const lum = 0.299 * data[at]! + 0.587 * data[at + 1]! + 0.114 * data[at + 2]!;
          sum += lum * a + 255 * (1 - a);
        }
      }
      small[y * w + x] = Math.round(sum / area);
    }
  }

  // Then rotate clockwise by the page's /Rotate.
  const ow = sideways ? h : w;
  const oh = sideways ? w : h;
  const gray = rotate === 0 ? small : new Uint8Array(ow * oh);
  if (rotate !== 0) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = small[y * w + x]!;
        let ox: number, oy: number;
        if (rotate === 90) {
          ox = h - 1 - y;
          oy = x;
        } else if (rotate === 180) {
          ox = w - 1 - x;
          oy = h - 1 - y;
        } else {
          ox = y;
          oy = w - 1 - x;
        }
        gray[oy * ow + ox] = v;
      }
    }
  }

  const png = PNG.sync.write(
    {
      width: ow,
      height: oh,
      data: Buffer.from(gray.buffer, gray.byteOffset, gray.byteLength),
    } as PNG,
    { colorType: 0, inputColorType: 0, inputHasAlpha: false, bitDepth: 8 }
  );
  return { png: new Uint8Array(png), width: ow, height: oh };
}
