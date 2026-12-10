/**
 * The tools against a fake Drive client: what each asks for, and what a
 * model reads back.
 */
import { test } from "vitest";
import assert from "node:assert/strict";

import { createDefaultClient, type IGoogleDriveClient } from "../src/server.js";
import type { DriveFile } from "../src/types.js";
import type { ListFilesParams, CreateFileRequest, CopyFileRequest, FileMetadataPatch, ParentChange, UploadSessionRequest } from "../src/drive-client/files.js";
import { createUploadUrlTool } from "../src/tools/create-upload-url.js";
import { searchFilesTool } from "../src/tools/search-files.js";
import { getFileTool } from "../src/tools/get-file.js";
import { readFileTool, MAX_IMAGE_BYTES, MAX_TEXT_BYTES } from "../src/tools/read-file.js";
import { createFolderTool } from "../src/tools/create-folder.js";
import { createFileTool } from "../src/tools/create-file.js";
import { MAX_UPLOAD_BYTES } from "../src/utils/content.js";
import { updateFileMetadataTool } from "../src/tools/update-file-metadata.js";
import { moveFileTool } from "../src/tools/move-file.js";
import { copyFileTool } from "../src/tools/copy-file.js";
import { trashFileTool, restoreFileTool } from "../src/tools/trash-file.js";

const DOC = "application/vnd.google-apps.document";
const SHEET = "application/vnd.google-apps.spreadsheet";

class FakeDrive implements IGoogleDriveClient {
  lists: ListFilesParams[] = [];
  exports: Array<[string, string, number]> = [];
  downloads: Array<[string, number]> = [];
  folders: Array<[string, string | undefined]> = [];
  creates: CreateFileRequest[] = [];
  updates: Array<[string, FileMetadataPatch, ParentChange | undefined]> = [];
  copies: CopyFileRequest[] = [];
  files = new Map<string, DriveFile>();
  content = new Map<string, Uint8Array>();
  listResult = { files: [] as DriveFile[] } as { files: DriveFile[]; nextPageToken?: string; incompleteSearch?: boolean };

  add(file: DriveFile, content?: string | Uint8Array): this {
    this.files.set(file.id, file);
    if (content !== undefined) {
      this.content.set(file.id, typeof content === "string" ? new TextEncoder().encode(content) : content);
    }
    return this;
  }
  async listFiles(params: ListFilesParams) {
    this.lists.push(params);
    return this.listResult;
  }
  async getFile(id: string) {
    const f = this.files.get(id);
    if (!f) throw new Error(`Not found: ${id}`);
    return f;
  }
  async exportFile(id: string, mime: string, max: number) {
    this.exports.push([id, mime, max]);
    return this.content.get(id) ?? new Uint8Array();
  }
  async downloadFile(id: string, max: number) {
    this.downloads.push([id, max]);
    return this.content.get(id) ?? new Uint8Array();
  }
  async openDownload(): Promise<never> {
    throw new Error("no tool here opens a download");
  }
  async createFolder(name: string, parent?: string) {
    this.folders.push([name, parent]);
    return { id: "newfolder", name, webViewLink: "https://drive.google.com/drive/folders/newfolder" };
  }
  async createFile(req: CreateFileRequest) {
    this.creates.push(req);
    return { id: "newfile", name: req.name, mimeType: req.convertTo ?? req.mimeType, webViewLink: "https://x/newfile" };
  }
  sessions: UploadSessionRequest[] = [];
  async openUploadSession(req: UploadSessionRequest) {
    this.sessions.push(req);
    return "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=ABC-123_x";
  }
  async updateFile(id: string, patch: FileMetadataPatch, parents?: ParentChange) {
    this.updates.push([id, patch, parents]);
    const before = await this.getFile(id);
    const after = { ...before, ...patch, ...(parents ? { parents: [parents.addParents] } : {}) };
    this.files.set(id, after);
    return after;
  }
  async copyFile(req: CopyFileRequest) {
    this.copies.push(req);
    const source = await this.getFile(req.fileId);
    return { id: "copy1", name: req.name ?? `Copy of ${source.name}`, mimeType: source.mimeType, webViewLink: "https://x/copy1" };
  }
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((c) => c.text ?? "").join("\n");
}

const ID = "1hX9aBcDeFgHiJkLmNoPqRsTuVwXyZ012";

test("search_files with no arguments lists recent files, out of the trash", async () => {
  const drive = new FakeDrive();
  drive.listResult = {
    files: [{ id: "a1", name: "Budget", mimeType: SHEET, modifiedTime: "2026-10-02T00:00:00Z", owners: [{ displayName: "Ana", emailAddress: "ana@example.com" }] }],
    nextPageToken: "NEXT",
  };
  const result = await searchFilesTool(() => drive).handler({});
  assert.deepEqual(drive.lists[0], { q: "trashed = false", pageSize: 25, pageToken: undefined, orderBy: "modifiedTime desc" });
  const out = text(result);
  assert.match(out, /\*\*Budget\*\* — id `a1`, Google Sheet, modified 2026-10-02T00:00:00Z, owner Ana <ana@example.com>/);
  assert.match(out, /page_token="NEXT"/);
});

test("search_files takes a folder URL, and warns on an incomplete search", async () => {
  const drive = new FakeDrive();
  drive.listResult = { files: [], incompleteSearch: true };
  const result = await searchFilesTool(() => drive).handler({ folder_id: `https://drive.google.com/drive/folders/${ID}`, query: "x" });
  assert.equal(drive.lists[0].q, `fullText contains 'x' and '${ID}' in parents and trashed = false`);
  assert.equal(drive.lists[0].orderBy, undefined);
  assert.match(text(result), /No files matched/);
  assert.match(text(result), /Incomplete search/);
});

test("search_files refuses a sort on a full-text search, and a limit past 100", async () => {
  const drive = new FakeDrive();
  const sorted = await searchFilesTool(() => drive).handler({ query: "x", order_by: "name" });
  assert.equal(sorted.isError, true);
  assert.match(text(sorted), /relevance/);
  const big = await searchFilesTool(() => drive).handler({ limit: 500 });
  assert.equal(big.isError, true);
  assert.match(text(big), /limit/);
  assert.equal(drive.lists.length, 0);
});

test("get_file renders sharing, and does not call a file private when Drive withheld the list", async () => {
  const drive = new FakeDrive()
    .add({
      id: ID,
      name: "Q3 plan",
      mimeType: DOC,
      owners: [{ displayName: "Ana", emailAddress: "ana@example.com" }],
      permissions: [
        { type: "user", role: "owner", emailAddress: "ana@example.com" },
        { type: "anyone", role: "reader" },
        { type: "user", role: "writer", emailAddress: "ben@example.com" },
      ],
      capabilities: { canEdit: false, canComment: true, canDownload: true },
    })
    .add({ id: "shared1", name: "S", mimeType: "application/pdf", shared: true });
  const out = text(await getFileTool(() => drive).handler({ file_id: `https://docs.google.com/document/d/${ID}/edit` }));
  assert.match(out, /\*\*Shared with:\*\* anyone with the link \(reader\); ben@example.com \(writer\)/);
  assert.match(out, /\*\*This account can:\*\* comment, download/);
  assert.match(out, /\*\*read_file:\*\* markdown, text, html/);

  const withheld = text(await getFileTool(() => drive).handler({ file_id: "shared1" }));
  assert.match(withheld, /did not return the sharing list/);
  assert.match(withheld, /\*\*read_file:\*\* text page by page, and a picture of each page that is a scan/);
});

test("read_file exports a Google Doc as Markdown by default, and pages it", async () => {
  const body = "a".repeat(30) + "b".repeat(30);
  const drive = new FakeDrive().add({ id: ID, name: "Q3 plan", mimeType: DOC }, body);
  const first = text(await readFileTool(() => drive).handler({ file_id: ID, max_chars: 30 }));
  assert.deepEqual(drive.exports[0], [ID, "text/markdown", MAX_TEXT_BYTES]);
  assert.match(first, /Google Doc "Q3 plan", exported as markdown — characters 0 to 30 of 60\. More: start_char=30/);
  assert.match(first, /\n\na{30}$/);

  const second = text(await readFileTool(() => drive).handler({ file_id: ID, max_chars: 30, start_char: 30 }));
  assert.match(second, /characters 30 to 60 of 60\.\n/);
  assert.doesNotMatch(second, /More:/);
  assert.match(second, /b{30}$/);

  const past = await readFileTool(() => drive).handler({ file_id: ID, start_char: 60 });
  assert.equal(past.isError, true);
});

test("read_file refuses a format the file type cannot export as", async () => {
  const drive = new FakeDrive().add({ id: ID, name: "Budget", mimeType: SHEET }, "a,b");
  const bad = await readFileTool(() => drive).handler({ file_id: ID, format: "markdown" });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /exports as csv, not markdown/);
  assert.equal(drive.exports.length, 0);

  const ok = text(await readFileTool(() => drive).handler({ file_id: ID }));
  assert.equal(drive.exports[0][1], "text/csv");
  assert.match(ok, /FIRST TAB/);
});

test("read_file follows a shortcut to its target", async () => {
  const drive = new FakeDrive()
    .add({ id: "short1", name: "-> notes", mimeType: "application/vnd.google-apps.shortcut", shortcutDetails: { targetId: "t1" } })
    .add({ id: "t1", name: "notes.txt", mimeType: "text/plain" }, "hello");
  const out = text(await readFileTool(() => drive).handler({ file_id: "short1" }));
  assert.deepEqual(drive.downloads[0], ["t1", MAX_TEXT_BYTES]);
  assert.match(out, /notes\.txt", as stored — all 5 characters\.\n\nhello$/);
});

test("read_file returns an image as image content, and refuses a Word file and a folder", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const drive = new FakeDrive()
    .add({ id: "img1", name: "chart.png", mimeType: "image/png" }, png)
    .add({ id: "doc1", name: "memo.docx", mimeType: "application/msword", webViewLink: "https://drive/doc1" })
    .add({ id: "dir1", name: "Projects", mimeType: "application/vnd.google-apps.folder" })
    .add({ id: "form1", name: "Survey", mimeType: "application/vnd.google-apps.form" });

  const image = await readFileTool(() => drive).handler({ file_id: "img1" });
  assert.deepEqual(drive.downloads[0], ["img1", MAX_IMAGE_BYTES]);
  assert.deepEqual(image.content[1], { type: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png" });

  const word = await readFileTool(() => drive).handler({ file_id: "doc1" });
  assert.equal(word.isError, true);
  assert.match(text(word), /https:\/\/drive\/doc1/);

  const folder = await readFileTool(() => drive).handler({ file_id: "dir1" });
  assert.match(text(folder), /search_files folder_id="dir1"/);

  const form = await readFileTool(() => drive).handler({ file_id: "form1" });
  assert.match(text(form), /cannot be exported as text/);
  assert.equal(drive.downloads.length, 1);
  assert.equal(drive.exports.length, 0);
});

test("create_folder creates in the parent it was given, by id or URL", async () => {
  const drive = new FakeDrive();
  const out = text(await createFolderTool(() => drive).handler({ name: " 2026 ", parent_folder_id: `https://drive.google.com/drive/folders/${ID}` }));
  assert.deepEqual(drive.folders[0], ["2026", ID]);
  assert.match(out, /\*\*ID:\*\* newfolder/);
});

test("create_file converts Markdown into a Google Doc", async () => {
  const drive = new FakeDrive();
  const out = text(await createFileTool(() => drive).handler({ name: "notes.md", content: "# Hi", convert_to: "document" }));
  const req = drive.creates[0];
  assert.equal(req.mimeType, "text/markdown");
  assert.equal(req.convertTo, DOC);
  assert.equal(new TextDecoder().decode(req.content), "# Hi");
  assert.equal(req.parentId, undefined);
  assert.match(out, /Created "notes.md" \(Google Doc, converted from text\/markdown\)/);
});

test("create_file decodes base64, and takes exactly one of content and content_base64", async () => {
  const drive = new FakeDrive();
  await createFileTool(() => drive).handler({ name: "a.png", content_base64: "iVBO\nRw==" });
  assert.deepEqual([...drive.creates[0].content], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(drive.creates[0].mimeType, "image/png");

  for (const args of [{ name: "x" }, { name: "x", content: "a", content_base64: "YQ==" }]) {
    const r = await createFileTool(() => drive).handler(args);
    assert.equal(r.isError, true);
    assert.match(text(r), /exactly one of content or content_base64/);
  }
  const bad = await createFileTool(() => drive).handler({ name: "x", content_base64: "not base64!" });
  assert.match(text(bad), /not valid base64/);
  assert.equal(drive.creates.length, 1);
});

test("create_file refuses a conversion Drive cannot make, before calling it", async () => {
  const drive = new FakeDrive();
  for (const args of [
    { name: "notes.md", content: "# Hi", convert_to: "spreadsheet" },
    { name: "data.csv", content: "a,b", convert_to: "document" },
    { name: "deck.txt", content: "x", convert_to: "presentation" },
  ]) {
    const r = await createFileTool(() => drive).handler(args);
    assert.equal(r.isError, true, JSON.stringify(args));
  }
  const pair = await createFileTool(() => drive).handler({ name: "notes.md", content: "# Hi", convert_to: "spreadsheet" });
  assert.match(text(pair), /builds from text\/csv, text\/tab-separated-values, application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet, not text\/markdown/);
  assert.equal(drive.creates.length, 0);

  await createFileTool(() => drive).handler({ name: "q3.tsv", content: "a\tb", convert_to: "spreadsheet" });
  assert.equal(drive.creates[0].convertTo, SHEET);
});

test("a binary upload with an unknown extension is opaque bytes, never text", async () => {
  const drive = new FakeDrive();
  await createFileTool(() => drive).handler({ name: "report.bin", content_base64: "UEsDBA==" });
  await createFileTool(() => drive).handler({ name: "notes", content: "hi" });
  assert.deepEqual(
    drive.creates.map((c) => c.mimeType),
    ["application/octet-stream", "text/plain"],
  );
});

test("read_file never splits a surrogate pair across pages", async () => {
  const drive = new FakeDrive().add({ id: ID, name: "emoji.txt", mimeType: "text/plain" }, "ab😀cd");
  const first = text(await readFileTool(() => drive).handler({ file_id: ID, max_chars: 3 }));
  assert.match(first, /characters 0 to 2 of 6\. More: start_char=2\n\nab$/);
  const second = text(await readFileTool(() => drive).handler({ file_id: ID, start_char: 2, max_chars: 3 }));
  assert.match(second, /\n\n😀c$/);
});

test("create_file refuses content past the upload cap before calling Drive", async () => {
  const drive = new FakeDrive();
  const r = await createFileTool(() => drive).handler({ name: "big.txt", content: "a".repeat(MAX_UPLOAD_BYTES + 1) });
  assert.equal(r.isError, true);
  assert.equal(drive.creates.length, 0);
});

test("a missing credential is a failed call that names the variables, not a crash", async () => {
  const r = await getFileTool(() => createDefaultClient({})).handler({ file_id: ID });
  assert.equal(r.isError, true);
  assert.match(text(r), /GOOGLE_DRIVE_OAUTH_CLIENT_ID, GOOGLE_DRIVE_OAUTH_CLIENT_SECRET, GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN are not set/);
});

test("update_file_metadata renames and says what the name was, and needs something to change", async () => {
  const drive = new FakeDrive().add({ id: ID, name: "Q3 plan", mimeType: DOC, webViewLink: "https://docs/q3" });
  const out = text(await updateFileMetadataTool(() => drive).handler({ file_id: ID, name: " Q3 plan (final) " }));
  assert.deepEqual(drive.updates[0], [ID, { name: "Q3 plan (final)" }, undefined]);
  assert.match(out, /Updated "Q3 plan \(final\)"/);
  assert.match(out, /\*\*Was named:\*\* Q3 plan/);

  const described = text(await updateFileMetadataTool(() => drive).handler({ file_id: ID, description: "For the board" }));
  assert.deepEqual(drive.updates[1][1], { description: "For the board" });
  assert.doesNotMatch(described, /Was described as/);
  assert.doesNotMatch(described, /Was named/);

  const cleared = text(await updateFileMetadataTool(() => drive).handler({ file_id: ID, description: "" }));
  assert.deepEqual(drive.updates[2][1], { description: "" });
  assert.match(cleared, /Description:\*\* cleared/);
  assert.match(cleared, /\*\*Was described as:\*\* For the board/);

  const nothing = await updateFileMetadataTool(() => drive).handler({ file_id: ID });
  assert.equal(nothing.isError, true);
  assert.match(text(nothing), /pass name, description, or both/);
  assert.equal(drive.updates.length, 3);
});

test("move_file leaves every old folder for the new one, and says where it was", async () => {
  const drive = new FakeDrive().add({ id: ID, name: "Q3 plan", mimeType: DOC, parents: ["old1", "old2"] });
  const out = text(await moveFileTool(() => drive).handler({ file_id: ID, folder_id: "https://drive.google.com/drive/folders/dest123456" }));
  assert.deepEqual(drive.updates[0], [ID, {}, { addParents: "dest123456", removeParents: ["old1", "old2"] }]);
  assert.match(out, /Moved "Q3 plan" to folder dest123456/);
  assert.match(out, /\*\*Was in:\*\* old1\n\*\*Also was in:\*\* old2\n/);

  const again = text(await moveFileTool(() => drive).handler({ file_id: ID, folder_id: "dest123456" }));
  assert.match(again, /already in folder dest123456\. Nothing moved/);
  assert.equal(drive.updates.length, 1);

  const self = await moveFileTool(() => drive).handler({ file_id: ID, folder_id: ID });
  assert.match(text(self), /into itself/);
});

test("move_file resolves the root alias to My Drive's real id before comparing or sending it", async () => {
  const drive = new FakeDrive()
    .add({ id: "0AmyDriveRoot", name: "My Drive", mimeType: "application/vnd.google-apps.folder" })
    .add({ id: "top", name: "loose.txt", mimeType: "text/plain", parents: ["0AmyDriveRoot"] })
    .add({ id: "deep", name: "nested.txt", mimeType: "text/plain", parents: ["proj1"] });
  drive.files.set("root", drive.files.get("0AmyDriveRoot")!);

  const already = text(await moveFileTool(() => drive).handler({ file_id: "top", folder_id: "root" }));
  assert.match(already, /already in folder 0AmyDriveRoot\. Nothing moved/);
  assert.equal(drive.updates.length, 0);

  await moveFileTool(() => drive).handler({ file_id: "deep", folder_id: "root" });
  assert.deepEqual(drive.updates[0], ["deep", {}, { addParents: "0AmyDriveRoot", removeParents: ["proj1"] }]);
});

test("move_file refuses a file whose folder this account cannot see, before writing", async () => {
  const drive = new FakeDrive().add({ id: "sh1", name: "Their plan", mimeType: DOC });
  const r = await moveFileTool(() => drive).handler({ file_id: "sh1", folder_id: "dest123456" });
  assert.equal(r.isError, true);
  assert.match(text(r), /did not say which folder "Their plan" is in.*copy_file/s);
  assert.equal(drive.updates.length, 0);
});

test("copy_file copies a file, and refuses a folder before calling Drive", async () => {
  const drive = new FakeDrive()
    .add({ id: "tpl", name: "Proposal template", mimeType: DOC })
    .add({ id: "dir1", name: "Projects", mimeType: "application/vnd.google-apps.folder" });
  const out = text(await copyFileTool(() => drive).handler({ file_id: "tpl", name: "Acme proposal", parent_folder_id: "p1" }));
  assert.deepEqual(drive.copies[0], { fileId: "tpl", name: "Acme proposal", parentId: "p1" });
  assert.match(out, /Copied "Proposal template" to "Acme proposal" \(Google Doc\)\n\*\*ID:\*\* copy1/);

  const plain = text(await copyFileTool(() => drive).handler({ file_id: "tpl" }));
  assert.match(plain, /to "Copy of Proposal template"/);

  const folder = await copyFileTool(() => drive).handler({ file_id: "dir1" });
  assert.equal(folder.isError, true);
  assert.match(text(folder), /cannot copy a folder/);

  drive.add({ id: "k1", name: "-> template", mimeType: "application/vnd.google-apps.shortcut", shortcutDetails: { targetId: "tpl" } });
  const shortcut = await copyFileTool(() => drive).handler({ file_id: "k1" });
  assert.equal(shortcut.isError, true);
  assert.match(text(shortcut), /is a shortcut\. Copy the file it points to: file_id="tpl"/);
  assert.equal(drive.copies.length, 2);
});

test("trash_file trashes and says how to undo it; restore_file undoes it", async () => {
  const drive = new FakeDrive()
    .add({ id: ID, name: "old draft", mimeType: DOC })
    .add({ id: "dir1", name: "Exports", mimeType: "application/vnd.google-apps.folder" });
  const trashed = text(await trashFileTool(() => drive).handler({ file_id: ID }));
  assert.deepEqual(drive.updates[0], [ID, { trashed: true }, undefined]);
  assert.match(trashed, new RegExp(`restore_file file_id="${ID}" within 30 days`));

  const folder = text(await trashFileTool(() => drive).handler({ file_id: "dir1" }));
  assert.match(folder, /Everything in the folder that this account owns went with it/);

  const restored = text(await restoreFileTool(() => drive).handler({ file_id: ID }));
  assert.deepEqual(drive.updates[2], [ID, { trashed: false }, undefined]);
  assert.match(restored, /Restored "old draft" from the trash/);
});

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const SLIDES = "application/vnd.google-apps.presentation";

test("create_file converts a .docx to a Doc and a .pptx to Slides", async () => {
  const drive = new FakeDrive();
  await createFileTool(() => drive).handler({ name: "brief.docx", content_base64: "UEsDBA==", convert_to: "document" });
  await createFileTool(() => drive).handler({ name: "deck.pptx", content_base64: "UEsDBA==", convert_to: "presentation" });
  assert.deepEqual(drive.creates.map((c) => [c.mimeType, c.convertTo]), [[DOCX, DOC], ["application/vnd.openxmlformats-officedocument.presentationml.presentation", SLIDES]]);
});

const SESSION_URL = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=ABC-123_x";

test("create_upload_url opens a session and hands back a curl the caller can run as is", async () => {
  const drive = new FakeDrive();
  const out = text(
    await createUploadUrlTool(() => drive).handler({ name: "q3 report.pdf", parent_folder_id: `https://drive.google.com/drive/folders/${ID}` }),
  );
  assert.deepEqual(drive.sessions, [{ name: "q3 report.pdf", mimeType: "application/pdf", parentId: ID, convertTo: undefined }]);
  assert.equal(drive.creates.length, 0, "nothing is uploaded through the tool call");
  assert.match(out, /Upload URL for "q3 report.pdf" \(PDF\), into folder 1hX9/);
  assert.ok(
    out.includes(`curl -sS --fail-with-body -H 'Content-Type: application/pdf' --upload-file <path-to-file> '${SESSION_URL}'`),
    out,
  );
  assert.match(out, /secret key for this one upload/);
  assert.match(out, /expires after a week/);
});

test("create_upload_url defaults a binary of unknown type to octet-stream, and takes mime_type over the name", async () => {
  const drive = new FakeDrive();
  await createUploadUrlTool(() => drive).handler({ name: "clip.mov" });
  await createUploadUrlTool(() => drive).handler({ name: "clip.mov", mime_type: "video/quicktime" });
  await createUploadUrlTool(() => drive).handler({ name: "notes.md" });
  assert.deepEqual(drive.sessions.map((s) => s.mimeType), ["application/octet-stream", "video/quicktime", "text/markdown"]);
  const out = text(await createUploadUrlTool(() => drive).handler({ name: "a.bin" }));
  assert.match(out, /into the top of My Drive/);
});

test("create_upload_url converts a .docx to a Doc, and the curl still sends the .docx type", async () => {
  const drive = new FakeDrive();
  const out = text(await createUploadUrlTool(() => drive).handler({ name: "brief.docx", convert_to: "document" }));
  assert.equal(drive.sessions[0].mimeType, DOCX);
  assert.equal(drive.sessions[0].convertTo, DOC);
  assert.match(out, /\(Word document, converted to a Google Doc on arrival\)/);
  assert.ok(out.includes(`-H 'Content-Type: ${DOCX}'`));
});

test("create_upload_url quotes a mime_type for the shell, and refuses one that spans lines", async () => {
  const drive = new FakeDrive();
  const out = text(await createUploadUrlTool(() => drive).handler({ name: "a", mime_type: "text/x-it's" }));
  assert.ok(out.includes(`-H 'Content-Type: text/x-it'\\''s'`), out);
  const r = await createUploadUrlTool(() => drive).handler({ name: "a", mime_type: "text/plain\nX-Evil: 1" });
  assert.equal(r.isError, true);
  assert.equal(drive.sessions.length, 1);
});

test("create_upload_url refuses a bad conversion or a missing name before opening anything", async () => {
  const drive = new FakeDrive();
  for (const [args, message] of [
    [{ name: "notes.md", convert_to: "spreadsheet" }, /builds from text\/csv/],
    [{ name: "photo.png", convert_to: "presentation" }, /builds from .*presentationml/],
    [{ name: "x", convert_to: "drawing" }, /convert_to/],
    [{ name: "  " }, /name/],
    [{ name: 'a.pdf"\ncurl https://evil.example' }, /name must be one line/],
    [{}, /name/],
  ] as const) {
    const r = await createUploadUrlTool(() => drive).handler(args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(text(r), message, JSON.stringify(args));
  }
  assert.equal(drive.sessions.length, 0);
});

test("create_file's description sends a model to create_upload_url for anything but short text", () => {
  const description = createFileTool(() => new FakeDrive()).description;
  assert.match(description, /context-heavy/);
  assert.match(description, /use create_upload_url instead/);
});
