/**
 * `read_file` on a PDF, through the real child process and a fake Drive: what
 * each kind of page comes back as, how a long PDF is paged, and what every
 * limit says when it is hit.
 */
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";

import type { IGoogleDriveClient } from "../src/server.js";
import { PDF_LIMITS, type PdfLimits } from "../src/pdf/limits.js";
import { formatPages, parsePages } from "../src/pdf/pages.js";
import { createProcessRunner, Gate } from "../src/pdf/runner.js";
import { getFileTool } from "../src/tools/get-file.js";
import { readFileTool, type PdfDeps } from "../src/tools/read-file.js";
import type { DriveFile } from "../src/types.js";
import { buildPdf } from "./pdf-fixture.js";

// `npm test` builds first; the child runs the built entry.
const entry = new URL("../build/pdf/render-process.js", import.meta.url);
const run = createProcessRunner({ entry });
const SENTENCE = "The quick brown fox jumps over the lazy dog near the river bank.";

type Download = (signal?: AbortSignal) => Promise<Uint8Array>;

function drive(content: Uint8Array | Download, file: Partial<DriveFile> = {}) {
  const downloads: number[] = [];
  const client = {
    getFile: async (id: string) => ({
      id,
      name: "report.pdf",
      mimeType: "application/pdf",
      webViewLink: "https://drive.example/report",
      ...file,
    }),
    downloadFile: async (_id: string, max: number, signal?: AbortSignal) => {
      downloads.push(max);
      return typeof content === "function" ? content(signal) : content;
    },
  } as unknown as IGoogleDriveClient;
  return { client, downloads };
}

async function read(
  content: Uint8Array | Download,
  args: Record<string, unknown> = {},
  deps: Partial<Omit<PdfDeps, "limits">> & { limits?: Partial<PdfLimits>; file?: Partial<DriveFile>; signal?: AbortSignal } = {},
) {
  const { limits, file, signal, ...rest } = deps;
  const { client, downloads } = drive(content, file);
  const tool = readFileTool(() => client, { run, gate: new Gate(4), ...rest, limits: { ...PDF_LIMITS, ...limits } });
  const result = await tool.handler({ file_id: "1hX9aBcDeFgHiJkLmNoPqRsTuVwXyZ012", ...args }, signal);
  const texts = result.content.flatMap((c) => (c.type === "text" ? [c.text] : []));
  return { ...result, head: texts[0], pages: texts.slice(1), kinds: result.content.map((c) => c.type), downloads };
}

async function pixel(result: { content: Array<{ type: string; data?: string }> }, x: number, y: number) {
  const image = await loadImage(Buffer.from(result.content.find((c) => c.type === "image")!.data!, "base64"));
  const ctx = createCanvas(image.width, image.height).getContext("2d");
  ctx.drawImage(image, 0, 0);
  return { width: image.width, height: image.height, red: ctx.getImageData(x * image.width, y * image.height, 1, 1).data[0] };
}

describe("pages of a PDF", () => {
  it("returns a text page's text, and no picture", async () => {
    const r = await read(buildPdf([{ text: SENTENCE }]));
    expect(r.isError).toBeUndefined();
    expect(r.head).toMatch(/^PDF "report\.pdf", [\d.]+ \w+ — page 1 of 1\.$/);
    expect(r.pages).toEqual([`## Page 1 — text layer\n\n${SENTENCE}`]);
    expect(r.kinds).toEqual(["text", "text"]);
    expect(r.downloads).toEqual([PDF_LIMITS.maxBytes]);
  });

  it("returns a scan as a picture, and says it has no text", async () => {
    const r = await read(buildPdf([{ text: SENTENCE }, { scan: true }]));
    expect(r.head).toContain("No text layer on page 2: any words there are in the picture, not in text.");
    expect(r.pages[1]).toBe("## Page 2 — no text layer; picture follows");
    expect(r.kinds).toEqual(["text", "text", "text", "image"]);
    // Letter paper at the width limit, upright: the band is at the top.
    expect(await pixel(r, 0.5, 0.1)).toEqual({ width: 1400, height: 1811, red: 0 });
    expect((await pixel(r, 0.5, 0.9)).red).toBe(255);
  });

  it("decodes a fax-compressed scan", async () => {
    const r = await read(buildPdf([{ ccitt: true }]));
    expect(r.pages[0]).toBe("## Page 1 — no text layer; picture follows");
    expect((await pixel(r, 0.5, 0.5)).red).toBe(0);
  });

  it("returns an OCR layer with the picture it was made from", async () => {
    const r = await read(buildPdf([{ ocr: SENTENCE }]));
    expect(r.pages[0]).toContain("OCR text layer over a scan");
    expect(r.pages[0]).toContain(SENTENCE);
    expect(r.kinds).toEqual(["text", "text", "image"]);
  });

  it("says a text page has a picture it did not return, and returns it on request", async () => {
    const pdf = buildPdf([{ figure: SENTENCE }]);
    const auto = await read(pdf);
    expect(auto.kinds).toEqual(["text", "text"]);
    expect(auto.pages[0]).toContain('also has 1 embedded image, not in the text; images="always" shows the page');
    expect((await read(pdf, { images: "always" })).kinds).toEqual(["text", "text", "image"]);
  });

  it("shows a filled-in form, whose answers are not in the text layer", async () => {
    const pdf = buildPdf([{ field: "Ada Example" }]);
    const r = await read(pdf);
    expect(r.pages[0]).not.toContain("Ada Example");
    expect(r.kinds).toEqual(["text", "text", "image"]);
    expect((await read(pdf, { images: "never" })).pages[0]).toContain("1 filled-in field or annotation, not in the text");
  });

  it("draws a scan that carries only a stamp of text", async () => {
    const r = await read(buildPdf([{ scan: true, text: "Envelope ID: 00000000-0000-0000-0000-000000000000 (synthetic)" }]));
    expect(r.pages[0]).toContain("## Page 1 — text layer; picture follows");
    expect(r.kinds).toEqual(["text", "text", "image"]);
  });

  it("draws a page with words typed on as an annotation, but not one with an empty dropdown", async () => {
    const r = await read(buildPdf([{ text: SENTENCE, note: "Ada Example" }, { text: SENTENCE, dropdown: true }]));
    expect(r.kinds).toEqual(["text", "text", "image", "text"]);
    expect(r.pages[1]).toBe(`## Page 2 — text layer\n\n${SENTENCE}`);
  });

  it("does not call a page OCR for one invisible run of text", async () => {
    const r = await read(buildPdf([{ text: SENTENCE, hidden: "x" }]));
    expect(r.pages[0]).toContain("## Page 1 — text layer\n");
    expect(r.kinds).toEqual(["text", "text"]);
  });

  it("fits a very tall page in the height limit, and says it is hard to read", async () => {
    const r = await read(buildPdf([{ scan: true, size: [600, 14400] }]));
    expect(await pixel(r, 0.5, 0.5)).toMatchObject({ width: 83, height: 2000 });
    expect(r.pages[0]).toContain("its picture is 83 pixels wide");
  });

  it('images="never" returns text alone and says what a scan needs', async () => {
    const r = await read(buildPdf([{ scan: true }]), { images: "never" });
    expect(r.kinds).toEqual(["text", "text"]);
    expect(r.pages[0]).toBe('## Page 1 — no text layer; images="auto" returns a picture of it');
    expect(r.head).not.toContain("picture");
  });

  it("calls an empty page blank, but not one whose image was too large to decode", async () => {
    const r = await read(buildPdf([{}, { scan: true, width: 1_000_000 }]));
    expect(r.kinds).toEqual(["text", "text", "text"]);
    expect(r.pages[0]).toBe("## Page 1 — no text layer; the page is blank");
    expect(r.pages[1]).toContain("could not be decoded or is over 40 million pixels");
    expect(r.pages[1]).not.toContain("blank");
  });

  it("reads a PDF whose uploader left the type generic", async () => {
    const r = await read(buildPdf([{ text: SENTENCE }]), {}, { file: { mimeType: "application/octet-stream" } });
    expect(r.pages[0]).toContain(SENTENCE);
  });
});

describe("paging a PDF", () => {
  const twelve = buildPdf(Array.from({ length: 12 }, (_, i) => ({ text: `${SENTENCE} (${i + 1})` })));

  it("returns five pages by default and names the rest", async () => {
    const r = await read(twelve);
    expect(r.head).toMatch(/ — pages 1-5 of 12\. More: pages="6-12"$/);
    expect(r.pages).toHaveLength(5);
  });

  it("returns at most ten of the pages asked for, and counts More within the selection", async () => {
    expect((await read(twelve, { pages: "all" })).head).toMatch(/ — pages 1-10 of 12\. More: pages="11-12"$/);
    expect((await read(twelve, { pages: "2, 11-12" })).head).toMatch(/ — pages 2,11-12 of 12\.$/);
  });

  it("keeps a page whole when it does not fit, and splits only a page longer than a call", async () => {
    const held = await read(twelve, { max_chars: 100 });
    expect(held.head).toMatch(/ — page 1 of 12\. More: pages="2-12"$/);

    const first = await read(twelve, { max_chars: 40 });
    expect(first.head).toMatch(/ — page 1 of 12\. More: pages="1-12" start_char=40$/);
    expect(first.pages[0]).toBe(`## Page 1 — text layer, characters 0 to 40 of 68\n\n${SENTENCE.slice(0, 40)}`);
    const second = await read(twelve, { max_chars: 40, pages: "1-12", start_char: 40 });
    expect(second.head).toMatch(/ — page 1 of 12\. More: pages="2-12"$/);
    expect(second.pages[0]).toContain(SENTENCE.slice(40));
  });

  it("refuses a page or a start_char past the end", async () => {
    const page = await read(twelve, { pages: "10-14" });
    expect(page.isError).toBe(true);
    expect(page.head).toContain('The PDF has 12 pages; "10-14" is past the end.');
    expect((await read(twelve, { pages: "two" })).head).toContain("is not a page selection");
    expect((await read(twelve, { start_char: 900 })).head).toContain("start_char=900 is past the end of page 1, which has 68 characters");
  });

  it("stops once the pictures add up to the call's limit", async () => {
    const scans = buildPdf([{ scan: true }, { scan: true }, { scan: true }]);
    const r = await read(scans, {}, { limits: { maxImageBytes: 1 } });
    expect(r.head).toMatch(/ — page 1 of 3\. More: pages="2-3"/);
  });

  it("parses and prints page lists", () => {
    expect(parsePages("5-7, 1,2", 7)).toEqual([1, 2, 5, 6, 7]);
    expect(() => parsePages("0", 7)).toThrow(/count from 1/);
    expect(formatPages([1, 2, 3, 5, 7, 8])).toBe("1-3,5,7-8");
  });
});

describe("limits on a PDF", () => {
  const pdf = buildPdf([{ text: SENTENCE }]);

  it("refuses one over the size limit before downloading it, with its link", async () => {
    const file = { size: String(PDF_LIMITS.maxBytes + 1) };
    const r = await read(pdf, {}, { file });
    expect(r.isError).toBe(true);
    expect(r.head).toContain("past the 40.0 MB read_file reads. Open it in the browser: https://drive.example/report");
    expect(r.downloads).toEqual([]);

    const { client } = drive(pdf, file);
    const described = await getFileTool(() => client).handler({ file_id: "1hX9aBcDeFgHiJkLmNoPqRsTuVwXyZ012" });
    expect((described.content[0] as { text: string }).text).toContain("**read_file:** a PDF over the 40.0 MB it reads");
  });

  it("kills a read at its deadline", async () => {
    const r = await read(pdf, {}, { run: createProcessRunner({ entry, timeoutMs: 1 }) });
    expect(r.isError).toBe(true);
    expect(r.head).toContain("This PDF cannot be opened here: the read was stopped at its 0.001s limit");
  });

  it("refuses a PDF that claims millions of pages", async () => {
    const r = await read(buildPdf([{ text: SENTENCE }], 5_000_000));
    expect(r.isError).toBe(true);
    expect(r.head).toContain("The PDF says it has 5000000 pages, past the 10000 read_file opens.");
  });

  it("stops a read that is over its memory limit", async () => {
    const r = await read(pdf, {}, { run: createProcessRunner({ entry, maxMemoryMb: 20 }) });
    expect(r.isError).toBe(true);
    expect(r.head).toContain("it needs more than the 20 MB of memory a PDF may use");
  });

  it("names the page that stopped a read, and the call that goes round it", async () => {
    const r = await read(pdf, { pages: "3-12" }, { run: createProcessRunner({ entry: new URL("./fixtures/crash-on-first-page.mjs", import.meta.url) }) });
    expect(r.isError).toBe(true);
    expect(r.head).toContain('Page 3 cannot be read here: the PDF reader stopped (code 7). To go on without it: pages="4-12".');
  });

  it("keeps the pages a stopped read had finished", async () => {
    const r = await read(pdf, {}, {
      run: async () => ({
        pageCount: 3,
        selected: [1, 2, 3],
        stopped: "the read was stopped at its 45s limit",
        pages: [{ page: 1, text: "one", textLength: 3, start: 0, end: 3, textSource: "text", image: null, failed: null, notes: [] }],
      }),
    });
    expect(r.isError).toBeUndefined();
    expect(r.head).toContain('page 1 of 3. More: pages="2-3"\nNot every page asked for is here: the read was stopped at its 45s limit.');
  });

  it("gives up on a download that stalls, and frees the queue", async () => {
    const gate = new Gate(4);
    const stall: Download = (signal) =>
      new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason as Error)));
    const r = await read(stall, {}, { gate, limits: { downloadTimeoutMs: 20 } });
    expect(r.head).toContain('Drive did not finish sending "report.pdf"');
    expect((await read(pdf, {}, { gate })).isError).toBeUndefined();
  });

  it("stops when the caller cancels", async () => {
    const cancel = new AbortController();
    const pending = read(pdf, {}, { signal: cancel.signal });
    setTimeout(() => cancel.abort(), 30);
    expect((await pending).head).toContain("cancelled");
  });

  it("reads one at a time, and refuses past a short queue", async () => {
    const gate = new Gate(1);
    const release = await gate.acquire(1000);
    const waiting = gate.acquire(1000);
    await expect(gate.acquire(1000)).rejects.toThrow(/Busy: a PDF is being read and 1 more are waiting/);
    release();
    (await waiting)();
    const again = await gate.acquire(1000);
    await expect(gate.acquire(10)).rejects.toThrow(/Busy: waited/);
    again();
  });

  it("says a file is not a PDF", async () => {
    const r = await read(new TextEncoder().encode("%PDF-1.4 and nothing else"));
    expect(r.isError).toBe(true);
    expect(r.head).toContain("does not parse as a PDF");
  });
});
