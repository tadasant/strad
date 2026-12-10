/**
 * `create_download_url` and the link it mints: what is refused before a link is
 * made, what the printed command is safe to paste, and that a link opens one
 * file, once, on one slug, for fifteen minutes.
 */
import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMCPServer, type IGoogleDriveClient } from "../src/server.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DownloadLinks, DOWNLOAD_LIMITS } from "../src/download-link.js";
import { DriveApiError } from "../src/drive-client/api-errors.js";
import { DriveTimeoutError, openDownload } from "../src/drive-client/files.js";
import { createDownloadUrlTool } from "../src/tools/create-download-url.js";
import { getFileTool } from "../src/tools/get-file.js";
import { readFileTool } from "../src/tools/read-file.js";
import { localFileName } from "../src/utils/download.js";
import type { DriveFile } from "../src/types.js";

const G = "application/vnd.google-apps.";
const CONFIG = { publicSlug: "google-drive-a-ro", publicBaseUrl: "https://strad.test/", internalToken: "internal" };

const FILES: Record<string, DriveFile> = {
  zip1: { id: "zip1", name: "photos.zip", mimeType: "application/zip", size: "5", sha256Checksum: "abc123", webViewLink: "https://drive/zip1" },
  doc1: { id: "doc1", name: "Plan", mimeType: `${G}document` },
  sheet1: { id: "sheet1", name: "Budget.xlsx", mimeType: `${G}spreadsheet` },
  drawing1: { id: "drawing1", name: "Map", mimeType: `${G}drawing` },
  form1: { id: "form1", name: "Survey", mimeType: `${G}form` },
  folder1: { id: "folder1", name: "Reports", mimeType: `${G}folder` },
  short1: { id: "short1", name: "to zip", mimeType: `${G}shortcut`, shortcutDetails: { targetId: "zip1" } },
  locked1: { id: "locked1", name: "locked.pdf", mimeType: "application/pdf", size: "5", capabilities: { canDownload: false } },
  huge1: { id: "huge1", name: "huge.bin", mimeType: "application/octet-stream", size: String(DOWNLOAD_LIMITS.maxBytes + 1) },
  odd1: { id: "odd1", name: "bad\ud800name", mimeType: "text/plain\r\nx-evil: 1", size: "5" },
};

function fakeDrive(opts: { fail?: () => Error | undefined; files?: Record<string, DriveFile> } = {}) {
  const opened: Array<[string, string | undefined]> = [];
  const client = {
    async getFile(id: string) {
      const file = (opts.files ?? FILES)[id];
      if (!file) throw new DriveApiError(404, "not_found", "notFound", `No ${id}`);
      return file;
    },
    async openDownload(id: string, mime: string | undefined) {
      opened.push([id, mime]);
      const error = opts.fail?.();
      if (error) throw error;
      return { contentLength: 5, body: new Blob(["bytes"]).stream() };
    },
  } as unknown as IGoogleDriveClient;
  return { client, opened };
}

async function ask(file_id: string, extra: object = {}, links: DownloadLinks | null = new DownloadLinks(CONFIG, "refresh"), client = fakeDrive().client) {
  const result = await createDownloadUrlTool(() => client, links ? { downloads: links } : {}).handler({ file_id, ...extra });
  const content = result.content[0];
  return { text: content.type === "text" ? content.text : "", isError: result.isError };
}
const tokenIn = (text: string) => /\/mcp-download\/google-drive-a-ro\/([\w-]+)'/.exec(text)![1];

test("a stored file: one curl line, the checksum, and a token that names nothing", async () => {
  const { text, isError } = await ask("zip1");
  assert.equal(isError, undefined);
  assert.match(text, /^Download link for "photos\.zip" \(application\/zip, 5 B\):/);
  assert.match(text, /\ncurl -fsS -o 'photos\.zip' 'https:\/\/strad\.test\/mcp-download\/google-drive-a-ro\/[\w-]+'\n/);
  assert.match(text, /SHA-256 of the file: abc123/);
  assert.match(text, /works once and expires at \d{4}-/);
  assert.ok(!Buffer.from(tokenIn(text), "base64url").toString("latin1").includes("zip1"), "the file id is sealed");
});

test("a link serves its file once; a shortcut's link serves the target", async () => {
  const links = new DownloadLinks(CONFIG, "refresh");
  const { client, opened } = fakeDrive();
  const token = tokenIn((await ask("short1", {}, links, client)).text);
  const first = await links.serve(token, () => client);
  assert.ok(first.ok);
  assert.deepEqual([first.filename, first.contentType, first.contentLength], ["photos.zip", "application/zip", 5]);
  assert.equal(await new Response(first.body).text(), "bytes");
  assert.deepEqual(opened, [["zip1", undefined]]);
  const second = await links.serve(token, () => client);
  assert.ok(!second.ok);
  assert.equal(second.status, 410);
  assert.match(second.error, /already been used/);
  assert.equal(opened.length, 1, "Drive is not asked again");
});

test("of simultaneous requests for one link, one wins", async () => {
  const links = new DownloadLinks(CONFIG, "refresh");
  const { client, opened } = fakeDrive();
  const token = links.mint("zip1").url.split("/").pop()!;
  const outcomes = await Promise.all([1, 2, 3].map(() => links.serve(token, () => client)));
  assert.equal(outcomes.filter((o) => o.ok).length, 1);
  assert.equal(opened.length, 1);
});

test("a link expires after fifteen minutes, used or not", async () => {
  let now = 1_000_000;
  const links = new DownloadLinks(CONFIG, "refresh", () => now);
  const { client, opened } = fakeDrive();
  const { url, expiresAt } = links.mint("zip1");
  assert.equal(Date.parse(expiresAt), now + 15 * 60_000);
  now += 15 * 60_000;
  const outcome = await links.serve(url.split("/").pop()!, () => client);
  assert.ok(!outcome.ok);
  assert.equal(outcome.status, 410);
  assert.match(outcome.error, /expired/);
  assert.equal(opened.length, 0);
});

test("a link opens only on the slug, account and deployment that made it, and not if altered", async () => {
  const { client } = fakeDrive();
  const links = new DownloadLinks(CONFIG, "refresh");
  const token = links.mint("zip1").url.split("/").pop()!;
  const altered = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");
  for (const [other, presented] of [
    [new DownloadLinks({ ...CONFIG, publicSlug: "google-drive-b-ro" }, "refresh"), token],
    [new DownloadLinks(CONFIG, "another account"), token],
    [new DownloadLinks({ ...CONFIG, internalToken: "x" }, "refresh"), token],
    [links, altered],
    [links, ""],
    [links, "AAAA"],
  ] as const) {
    const outcome = await other.serve(presented, () => client);
    assert.ok(!outcome.ok);
    assert.equal(outcome.status, 403);
  }
  assert.ok((await links.serve(token, () => client)).ok, "none of that spent it");
});

test("a link Drive produced no bytes for is not spent, and the answer carries no file id", async () => {
  const errors: Array<[Error, number]> = [
    [new DriveApiError(403, "forbidden", "exportSizeLimitExceeded", "file zip1"), 413],
    [new DriveApiError(403, "forbidden", "cannotDownloadAbusiveFile", "file zip1"), 403],
    [new DriveApiError(404, "not_found", "notFound", "file zip1"), 404],
    [new DriveApiError(403, "rate_limit", "userRateLimitExceeded", "file zip1"), 503],
    [new DriveApiError(500, "server", undefined, "file zip1"), 502],
    [new DriveTimeoutError("slow zip1"), 504],
    [new Error("socket zip1"), 502],
  ];
  let next: Error | undefined;
  const { client } = fakeDrive({ fail: () => next });
  const links = new DownloadLinks(CONFIG, "refresh");
  const token = links.mint("zip1").url.split("/").pop()!;
  for (const [error, status] of errors) {
    next = error;
    const outcome = await links.serve(token, () => client);
    assert.ok(!outcome.ok);
    assert.equal(outcome.status, status, error.message);
    assert.doesNotMatch(outcome.error, /zip1/);
  }
  next = undefined;
  assert.ok((await links.serve(token, () => client)).ok);
});

test("one deadline covers the metadata too; past it the link is handed back and a late body is dropped", async () => {
  for (const slow of ["getFile", "openDownload"] as const) {
    const { client } = fakeDrive();
    const real = client[slow].bind(client) as (...args: unknown[]) => Promise<unknown>;
    let answer!: () => void;
    let cancelled = false;
    const stalled = {
      ...client,
      openDownload: async () => ({ body: new ReadableStream({ cancel: () => void (cancelled = true) }) }),
    } as unknown as IGoogleDriveClient;
    const then = stalled[slow].bind(stalled) as (...args: unknown[]) => Promise<unknown>;
    (stalled as unknown as Record<string, unknown>)[slow] = async (...args: unknown[]) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return (slow === "getFile" ? real : then)(...args);
    };
    const links = new DownloadLinks(CONFIG, "refresh", Date.now, 20);
    const token = links.mint("zip1").url.split("/").pop()!;
    const outcome = await links.serve(token, () => stalled);
    assert.ok(!outcome.ok);
    assert.equal(outcome.status, 504, slow);
    answer();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(cancelled, true, slow);
    assert.ok((await links.serve(token, () => client)).ok, "the link still works");
  }
});

test("one server mints and honours its links, whichever request's handlers minted them", async () => {
  const drive = fakeDrive().client;
  const created = createMCPServer({ version: "0", env: { GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN: "r" }, download: CONFIG });
  const mintOnAFreshServer = async () => {
    const server = new Server({ name: "t", version: "0" }, { capabilities: { tools: {} } });
    await created.registerHandlers(server, () => drive);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const result = await client.callTool({ name: "create_download_url", arguments: { file_id: "zip1" } });
    await client.close();
    return tokenIn((result.content as Array<{ text: string }>)[0].text);
  };
  const first = await mintOnAFreshServer();
  assert.ok((await created.handleDownload(first, () => drive)).ok);
  const second = await mintOnAFreshServer();
  const again = await created.handleDownload(first, () => drive);
  assert.equal(again.ok ? 200 : again.status, 410);
  assert.ok((await created.handleDownload(second, () => drive)).ok);
});

test("the file is checked again when the link is used", async () => {
  const files = { zip1: FILES.zip1 };
  const { client } = fakeDrive({ files });
  const links = new DownloadLinks(CONFIG, "refresh");
  const token = links.mint("zip1").url.split("/").pop()!;
  files.zip1 = { ...FILES.zip1, capabilities: { canDownload: false } };
  const outcome = await links.serve(token, () => client);
  assert.ok(!outcome.ok);
  assert.equal(outcome.status, 409);
});

test("an uploader's own type and name cannot break the response headers", async () => {
  const links = new DownloadLinks(CONFIG, "refresh");
  const { client } = fakeDrive();
  const outcome = await links.serve(links.mint("odd1").url.split("/").pop()!, () => client);
  assert.ok(outcome.ok);
  assert.equal(outcome.contentType, "application/octet-stream");
  assert.equal(encodeURIComponent(outcome.filename), "bad%EF%BF%BDname");
});

test("a Google-native file exports: the default, a chosen format, and a refusal naming the choices", async () => {
  const links = new DownloadLinks(CONFIG, "refresh");
  const { client, opened } = fakeDrive();
  const doc = await ask("doc1", {}, links, client);
  assert.match(doc.text, /\(Google Doc, exported as docx\)/);
  assert.match(doc.text, /-o 'Plan\.docx'/);
  assert.match(doc.text, /413 means the export is over the 10MB/);
  assert.match((await ask("doc1", { export_format: "pdf" })).text, /-o 'Plan\.pdf'/);
  assert.match((await ask("sheet1")).text, /-o 'Budget\.xlsx'/, "the extension is not doubled");
  assert.match((await ask("drawing1")).text, /-o 'Map\.png'/);
  const refused = await ask("doc1", { export_format: "xlsx" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /A Google Doc exports as docx, pdf, odt, rtf, epub, md, txt, not xlsx/);
  await links.serve(tokenIn(doc.text), () => client);
  assert.deepEqual(opened, [["doc1", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]]);
});

test("what cannot be downloaded is refused before a link is made, saying what to do instead", async () => {
  const cases: Array<[string, object, RegExp]> = [
    ["folder1", {}, /search_files folder_id="folder1"/],
    ["form1", {}, /Google Form, which has no file to download/],
    ["locked1", {}, /owner of "locked\.pdf" has turned off downloading/],
    ["huge1", {}, /"huge\.bin" is 5\.0 GB, past the 5\.0 GB a download link serves/],
    ["zip1", { export_format: "pdf" }, /stored file .* Leave export_format out/],
    ["gone", {}, /No gone/],
    ["", {}, /file_id/],
  ];
  for (const [id, extra, message] of cases) {
    const { text, isError } = await ask(id, extra);
    assert.equal(isError, true, id);
    assert.match(text, message);
    assert.doesNotMatch(text, /curl/);
  }
});

test("with no gateway to serve a link, the tool says so without calling Drive", async () => {
  const { registerHandlers, handleDownload } = createMCPServer({ version: "0", env: {} });
  assert.equal(typeof registerHandlers, "function");
  const outcome = await handleDownload("anything");
  assert.ok(!outcome.ok);
  assert.equal(outcome.status, 404);
  const { text, isError } = await ask("zip1", {}, null, { getFile: () => assert.fail("no Drive call") } as unknown as IGoogleDriveClient);
  assert.equal(isError, true);
  assert.match(text, /no strad gateway .* read_file .* get_file/);
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("the local name is safe in a shell and in the current directory, and stays readable", () => {
  for (const [name, expected] of [
    ["Q3 plan (v2).docx", "Q3 plan (v2).docx"],
    ["Überblick 報告.pdf", "Überblick 報告.pdf"],
    ["a'; rm -rf ~ #`id`$(id).txt", "a__ rm -rf _ __id__(id).txt"],
    ["../../etc/passwd", "_.._etc_passwd"],
    ["-o evil", "o evil"],
    [".bashrc", "bashrc"],
    ["line\nbreak‮txt.exe", "line_break_txt.exe"],
    ["..", "id9"],
    ["", "id9"],
  ]) {
    assert.equal(localFileName(name, "id9"), expected);
  }
  const long = localFileName(`${"報".repeat(200)}.xlsx`, "id9");
  assert.ok(Buffer.byteLength(long) <= 200);
  assert.match(long, /報\.xlsx$/);
});

test("the printed command, run by a real shell, passes the name as one argument", async () => {
  const name = `x'$(touch pwned)"; touch pwned; '.zip`;
  const { client } = fakeDrive({ files: { zip1: { ...FILES.zip1, name } } });
  const line = (await ask("zip1", {}, undefined, client)).text.split("\n").find((l) => l.startsWith("curl"))!;
  const dir = mkdtempSync(join(tmpdir(), "drive-curl-"));
  dirs.push(dir);
  const run = spawnSync("sh", ["-c", `curl() { printf '%s\\n' "$#" "$3"; }; ${line}`], { cwd: dir, encoding: "utf8" });
  assert.equal(run.stdout, `4\n${localFileName(name, "zip1")}\n`);
  assert.deepEqual(readdirSync(dir), []);
});

test("read_file and get_file point at a download, where this server can make one", async () => {
  const { client } = fakeDrive();
  const context = { downloads: new DownloadLinks(CONFIG, "refresh") };
  const read = async (file_id: string, c = context as { downloads?: DownloadLinks }) =>
    (await readFileTool(() => client, {}, c).handler({ file_id })).content[0] as { text: string };
  assert.match((await read("zip1")).text, /Save it to disk with create_download_url file_id="zip1", or open it in the browser: https:\/\/drive\/zip1/);
  assert.match((await read("drawing1")).text, /create_download_url file_id="drawing1"/);
  assert.doesNotMatch((await read("form1")).text, /create_download_url/);

  const describe = async (file_id: string, c = context as { downloads?: DownloadLinks }) =>
    (await getFileTool(() => client, c).handler({ file_id })).content[0] as { text: string };
  assert.doesNotMatch((await read("zip1", {})).text, /create_download_url/);
  assert.match((await read("zip1", {})).text, /Open it in the browser: https:\/\/drive\/zip1/);
  assert.doesNotMatch((await describe("zip1", {})).text, /create_download_url/);
  assert.match((await describe("zip1")).text, /\*\*read_file:\*\* .*open the link\n\*\*create_download_url:\*\* the original file/);
  assert.match((await describe("sheet1")).text, /\*\*create_download_url:\*\* xlsx, pdf, ods, csv/);
  assert.match((await describe("folder1")).text, /\*\*create_download_url:\*\* no: a folder/);
  assert.match((await describe("locked1")).text, /\*\*create_download_url:\*\* no: the owner has turned off/);
});

// The wire.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const LIMITS = { maxBytes: 100, totalTimeoutMs: 1_000 };

test("opening a download asks for the stored bytes uncompressed and reads none of them", async () => {
  const calls: Array<[string, Record<string, string>]> = [];
  let pulled = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push([url, init.headers as Record<string, string>]);
    const body = new ReadableStream({ pull: (c) => (pulled++, c.enqueue(new Uint8Array(1))) }, { highWaterMark: 0 });
    return new Response(body, { headers: { "content-length": "7" } });
  }) as typeof fetch;
  const stored = await openDownload({ Authorization: "Bearer t" }, "a/b", undefined, LIMITS);
  assert.equal(stored.contentLength, 7);
  assert.equal(pulled, 0);
  await openDownload({}, "doc", "application/pdf", LIMITS);
  assert.match(calls[0][0], /\/files\/a%2Fb\?alt=media&supportsAllDrives=true$/);
  assert.deepEqual(calls[0][1], { Authorization: "Bearer t", "Accept-Encoding": "identity" });
  assert.match(calls[1][0], /\/files\/doc\/export\?mimeType=application%2Fpdf$/);
});

test("a body larger than the limit is refused, and a length that describes compressed bytes is dropped", async () => {
  globalThis.fetch = (async () => new Response("x", { headers: { "content-length": "101" } })) as typeof fetch;
  await assert.rejects(openDownload({}, "a", undefined, LIMITS), /101 bytes, past the 100/);
  globalThis.fetch = (async () => new Response("x", { headers: { "content-length": "9", "content-encoding": "gzip" } })) as typeof fetch;
  assert.equal((await openDownload({}, "a", undefined, LIMITS)).contentLength, undefined);
});

test("a body that runs past the transfer limit errors rather than ending", async () => {
  globalThis.fetch = (async (_: string, init: RequestInit) =>
    new Response(new ReadableStream({ start: (c) => init.signal!.addEventListener("abort", () => c.error(init.signal!.reason)) }))) as typeof fetch;
  const { body } = await openDownload({}, "a", undefined, { ...LIMITS, totalTimeoutMs: 20 });
  await assert.rejects(body.getReader().read(), DriveTimeoutError);
});
