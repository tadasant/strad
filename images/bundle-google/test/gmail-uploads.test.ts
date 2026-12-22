/**
 * `create_upload_url` and the `upload_id` an attachment is given by: FORK.md
 * delta 10. The store's rules (what a link takes, what bounds the memory, who
 * may use a file, when it is let go of), then both tools on top of it.
 *
 * The HTTP half is the bundle host's `test/upload-route.test.ts`.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  AttachmentUploads,
  UPLOAD_LIMITS,
  type ScopedUploads,
  type UploadLimits,
} from "../vendor/gmail-shared/src/attachment-uploads.js";
import {
  AttachmentsSchema,
  resolveAttachments,
} from "../vendor/gmail-shared/src/utils/attachments.js";
import { createUploadUrlTool } from "../vendor/gmail-shared/src/tools/create-upload-url.js";
import { upsertDraftEmailTool } from "../vendor/gmail-shared/src/tools/draft-email.js";
import { sendEmailTool } from "../vendor/gmail-shared/src/tools/send-email.js";
import type { IGmailClient } from "../vendor/gmail-shared/src/server.js";

const MB = 1024 * 1024;
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const store = (limits?: Partial<UploadLimits>) =>
  new AttachmentUploads({ publicBaseUrl: "https://strad.example/", limits });

async function* inChunks(content: Buffer, size = 64 * 1024) {
  for (let i = 0; i < content.length; i += size) yield content.subarray(i, i + size);
}

const tokenOf = (url: string) => url.split("/").pop()!;

const put = (s: ScopedUploads, url: string, content: Buffer, declared = true) =>
  s.receive(tokenOf(url), {
    ...(declared ? { contentLength: content.length } : {}),
    body: inChunks(content),
  });

/** A link with its file already in. */
async function uploaded(s: ScopedUploads, content: Buffer, name = "a.pdf") {
  const link = s.create(name);
  expect((await put(s, link.url, content)).status).toBe(200);
  return link.uploadId;
}

afterEach(() => vi.useRealTimers());

describe("an upload link", () => {
  it("is served at the caller's gateway slug and says nothing about the file", () => {
    const link = store().scoped("gmail", "gmail-rw").create("tax return.pdf");
    expect(link.url).toMatch(
      /^https:\/\/strad\.example\/mcp-upload\/gmail-rw\/[A-Za-z0-9_-]{43}$/,
    );
    expect(link.url).not.toContain(link.uploadId);
    expect(link.mimeType).toBe("application/pdf");
  });

  it.each([true, false])(
    "takes one file and answers with its SHA-256 (length declared: %s)",
    async (declared) => {
      const uploads = store();
      const s = uploads.scoped("gmail", "gmail-rw");
      const content = randomBytes(3 * MB + 7);
      const link = s.create("a.pdf");
      const answer = await put(s, link.url, content, declared);
      expect(answer).toMatchObject({
        status: 200,
        body: {
          upload_id: link.uploadId,
          filename: "a.pdf",
          bytes: content.length,
          sha256: sha256(content),
        },
      });
      expect(uploads.heldBytes).toBe(content.length);
    },
  );

  it("is refused a second time, and the first file is kept", async () => {
    const s = store().scoped("gmail", "gmail-rw");
    const link = s.create("a.pdf");
    await put(s, link.url, Buffer.from("first"));
    const again = await put(s, link.url, Buffer.from("second"));
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/already been used/);
    expect(s.claims().take(link.uploadId).content.toString()).toBe("first");
  });

  it("expires after 15 minutes", async () => {
    vi.useFakeTimers();
    const s = store().scoped("gmail", "gmail-rw");
    const link = s.create("a.pdf");
    vi.advanceTimersByTime(UPLOAD_LIMITS.linkTtlMs);
    const late = await put(s, link.url, Buffer.from("late"));
    expect(late.status).toBe(410);
    expect(late.body.error).toMatch(/expired.*create_upload_url again/s);
  });

  it("is refused at another slug's route, and at another mount's", async () => {
    const uploads = store();
    const link = uploads.scoped("gmail", "gmail-rw").create("a.pdf");
    for (const other of [
      uploads.scoped("gmail", "gmail-rw-external"),
      uploads.scoped("gmail-someone-rw", "gmail-rw"),
    ]) {
      expect((await put(other, link.url, Buffer.from("x"))).status).toBe(410);
    }
    expect(uploads.heldBytes).toBe(0);
  });

  it("can be used again after an empty or a broken upload", async () => {
    const uploads = store();
    const s = uploads.scoped("gmail", "gmail-rw");
    const link = s.create("a.pdf");
    expect((await put(s, link.url, Buffer.alloc(0))).body.error).toMatch(/empty/);

    const broken = await s.receive(tokenOf(link.url), {
      contentLength: 10,
      body: (async function* () {
        yield Buffer.from("half");
        throw new Error("aborted");
      })(),
    });
    expect(broken).toMatchObject({
      status: 400,
      body: { error: expect.stringMatching(/broke off/) },
    });
    const short = await s.receive(tokenOf(link.url), {
      contentLength: 10,
      body: inChunks(Buffer.from("half")),
    });
    expect(short.status).toBe(400);
    expect(uploads.heldBytes).toBe(0);
    expect((await put(s, link.url, Buffer.from("whole"))).status).toBe(200);
  });

  it("takes one upload at a time", async () => {
    const s = store().scoped("gmail", "gmail-rw");
    const link = s.create("a.pdf");
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const first = s.receive(tokenOf(link.url), {
      body: (async function* () {
        yield Buffer.from("first");
        await gate;
      })(),
    });
    expect((await put(s, link.url, Buffer.from("second"))).status).toBe(409);
    finish();
    expect((await first).status).toBe(200);
  });
});

describe("the memory bound", () => {
  it("refuses a file over 17 MB from its declared length, reading nothing", async () => {
    const s = store().scoped("gmail", "gmail-rw");
    let read = false;
    const answer = await s.receive(tokenOf(s.create("a.zip").url), {
      contentLength: 17 * MB + 1,
      body: (async function* () {
        read = true;
        yield Buffer.alloc(1);
      })(),
    });
    expect(answer).toMatchObject({
      status: 413,
      body: { error: expect.stringContaining("17 MB") },
    });
    expect(read).toBe(false);
  });

  it("stops an undeclared one at the limit and lets go of what it read", async () => {
    const uploads = store({ maxFileBytes: 1000 });
    const s = uploads.scoped("gmail", "gmail-rw");
    let yielded = 0;
    const answer = await s.receive(tokenOf(s.create("a.zip").url), {
      body: (async function* () {
        for (;;) {
          yielded += 400;
          yield Buffer.alloc(400);
        }
      })(),
    });
    expect(answer.status).toBe(413);
    expect(yielded).toBe(1200);
    expect(uploads.heldBytes).toBe(0);
  });

  it("is one total across every mailbox, and frees up as files are attached", async () => {
    const uploads = store({ maxHeldBytes: 1000 });
    const a = uploads.scoped("gmail", "gmail-rw");
    const b = uploads.scoped("gmail-someone-rw", "gmail-someone-rw");
    const first = await uploaded(a, Buffer.alloc(600, 1));

    const link = b.create("b.pdf");
    const full = await put(b, link.url, Buffer.alloc(600, 2));
    expect(full).toMatchObject({
      status: 503,
      body: { error: expect.stringMatching(/run the same command again/) },
    });
    expect(uploads.heldBytes).toBe(600);

    const claims = a.claims();
    claims.take(first);
    claims.commit();
    expect(uploads.heldBytes).toBe(0);
    // The refused link was handed back, so the same command works.
    expect((await put(b, link.url, Buffer.alloc(600, 2))).status).toBe(200);
  });

  it("counts a declared length before the bytes arrive", async () => {
    const uploads = store({ maxHeldBytes: 1000 });
    const s = uploads.scoped("gmail", "gmail-rw");
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const slow = s.receive(tokenOf(s.create("a").url), {
      contentLength: 800,
      body: (async function* () {
        await gate;
        yield Buffer.alloc(800);
      })(),
    });
    expect((await put(s, s.create("b").url, Buffer.alloc(300))).status).toBe(503);
    finish();
    expect((await slow).status).toBe(200);
  });

  it.each([undefined, 300_000])(
    "costs what it counts for, however small the pieces (length declared: %s)",
    async (contentLength) => {
      const uploads = store();
      const s = uploads.scoped("gmail", "gmail-rw");
      const content = randomBytes(300_000);
      let peak = 0;
      const answer = await s.receive(tokenOf(s.create("a").url), {
        contentLength,
        body: (async function* () {
          for (let i = 0; i < content.length; i++) {
            yield Uint8Array.of(content[i]!);
            if (i % 50_000 === 0) peak = Math.max(peak, uploads.heldBytes);
          }
        })(),
      });
      expect(answer.body.sha256).toBe(sha256(content));
      expect(peak).toBeLessThanOrEqual(2 * content.length);
      expect(uploads.heldBytes).toBe(content.length);
      // Kept as one buffer of the file's size, not a view onto a larger one.
      const { content: kept } = s.claims().take(String(answer.body.upload_id));
      expect(kept.buffer.byteLength).toBe(content.length);
    },
  );

  it("lets go of a file nobody attached, with nobody calling", async () => {
    vi.useFakeTimers();
    const uploads = store();
    const s = uploads.scoped("gmail", "gmail-rw");
    const id = await uploaded(s, Buffer.alloc(5000, 1));
    vi.advanceTimersByTime(UPLOAD_LIMITS.holdTtlMs);
    expect(uploads.heldBytes).toBe(0);
    expect(() => s.claims().take(id)).toThrow(/upload the file again/);
  });

  it("bounds the links outstanding", () => {
    const s = store({ maxOpen: 2 }).scoped("gmail", "gmail-rw");
    s.create("a");
    s.create("b");
    expect(() => s.create("c")).toThrow(/too many uploads/);
  });
});

describe("claiming a file for a message", () => {
  it("keeps it on release and lets go of it on commit", async () => {
    const uploads = store();
    const s = uploads.scoped("gmail", "gmail-rw");
    const id = await uploaded(s, Buffer.from("bytes"));

    const failed = s.claims();
    failed.take(id);
    expect(() => s.claims().take(id)).toThrow(/already being attached/);
    failed.release();

    const sent = s.claims();
    expect(sent.take(id).content.toString()).toBe("bytes");
    sent.commit();
    sent.release();
    expect(uploads.heldBytes).toBe(0);
    expect(() => s.claims().take(id)).toThrow(/already attached/);
  });

  it("survives its time running out while a human decides, and not after", async () => {
    vi.useFakeTimers();
    const uploads = store();
    const s = uploads.scoped("gmail", "gmail-rw");
    const id = await uploaded(s, Buffer.from("bytes"));
    const claims = s.claims();
    const file = claims.take(id);
    vi.advanceTimersByTime(UPLOAD_LIMITS.holdTtlMs + 1);
    expect(file.content.toString()).toBe("bytes");
    expect(uploads.heldBytes).toBe(5);
    claims.release();
    expect(uploads.heldBytes).toBe(0);
  });

  it("is refused to another slug on the same mailbox, and to another mailbox", async () => {
    const uploads = store();
    const id = await uploaded(uploads.scoped("gmail", "gmail-rw"), Buffer.from("x"));
    for (const [mount, slug] of [
      ["gmail", "gmail-rw-external"],
      ["gmail-someone-rw", "gmail-someone-rw"],
    ]) {
      expect(() => uploads.scoped(mount!, slug!).claims().take(id)).toThrow(
        /different Gmail server/,
      );
    }
  });

  it("says a file is missing when only the link was made", () => {
    const s = store().scoped("gmail", "gmail-rw");
    const { uploadId } = s.create("a.pdf");
    expect(() => s.claims().take(uploadId)).toThrow(/has no file yet.*curl/s);
  });
});

describe("upload_id as an attachment", () => {
  it("is one of the three sources, and exactly one is allowed", () => {
    const ok = (item: object) => AttachmentsSchema.safeParse([item]).success;
    expect(ok({ upload_id: "upl_x" })).toBe(true);
    expect(ok({ upload_id: "upl_x", filename: "b.pdf" })).toBe(true);
    expect(ok({ upload_id: "upl_x", url: "https://example.com/a" })).toBe(false);
    expect(ok({ upload_id: "upl_x", content_base64: "YQ==", filename: "a" })).toBe(false);
    expect(ok({ filename: "a.pdf" })).toBe(false);
  });

  it("takes the item's filename and type over the upload's", async () => {
    const s = store().scoped("gmail", "gmail-rw");
    const id = await uploaded(s, Buffer.from("x"), "a.pdf");
    const [file] = await resolveAttachments(
      [{ upload_id: id, filename: 'b".csv', mime_type: "text/csv" }],
      s.claims(),
    );
    expect(file).toMatchObject({ filename: "b_.csv", mimeType: "text/csv" });
  });

  it("sends the type the upload was made with, a generic one included", async () => {
    const s = store().scoped("gmail", "gmail-rw");
    const link = s.create("a.pdf", "application/octet-stream");
    await put(s, link.url, Buffer.from("x"));
    const [file] = await resolveAttachments([{ upload_id: link.uploadId }], s.claims());
    expect(file!.mimeType).toBe("application/octet-stream");
  });

  it("counts toward the 17 MB one message carries", async () => {
    const s = store().scoped("gmail", "gmail-rw");
    const a = await uploaded(s, Buffer.alloc(10 * MB, 1));
    const b = await uploaded(s, Buffer.alloc(10 * MB, 2));
    await expect(
      resolveAttachments([{ upload_id: a }, { upload_id: b }], s.claims()),
    ).rejects.toThrow(/remaining size limit/);
  });

  it("is refused where uploads are not taken", async () => {
    await expect(resolveAttachments([{ upload_id: "upl_x" }])).rejects.toThrow(
      /cannot take uploads/,
    );
  });
});

describe("the tools", () => {
  const server = {} as Server;
  let client: IGmailClient;
  let uploads: AttachmentUploads;
  let s: ScopedUploads;

  beforeEach(() => {
    // A Zimmer session's environment names a real approval endpoint, and the
    // library would ask the person behind it. The stub below is the human here.
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("ELICITATION_")) vi.stubEnv(name, undefined);
    }
    const message = { id: "m1", threadId: "t1", payload: { headers: [] } };
    client = {
      createDraft: vi.fn(async () => ({ id: "d1", message })),
      updateDraft: vi.fn(async () => ({ id: "d1", message })),
      sendMessage: vi.fn(async () => message),
      getAccountEmail: vi.fn(async () => "me@example.com"),
    } as unknown as IGmailClient;
    uploads = store();
    s = uploads.scoped("gmail", "gmail-rw");
  });
  afterEach(() => vi.unstubAllEnvs());

  const draft = (attachments: unknown, scope = s) =>
    upsertDraftEmailTool(server, () => client, { uploads: scope }).handler({
      to: "r@example.com",
      subject: "s",
      plaintext_body: "b",
      attachments,
    });

  it("create_upload_url gives a command, and the id that attaches the file", async () => {
    const result = await createUploadUrlTool(server, () => client, { uploads: s }).handler({
      filename: "q3 report.pdf",
    });
    const text = result.content[0]!.text;
    const url = text.match(
      /^curl -sS --fail-with-body -X POST -g --upload-file '<path-to-file>' '(\S+)'$/m,
    )![1]!;
    const id = text.match(/\*\*Upload ID:\*\* (\S+)/)![1]!;
    const content = randomBytes(2 * MB);
    await put(s, url, content);

    const drafted = await draft([{ upload_id: id }]);
    expect(drafted.isError).toBeUndefined();
    const [{ attachments }] = vi.mocked(client.createDraft).mock.calls[0]!;
    expect(attachments).toHaveLength(1);
    expect(attachments![0]).toMatchObject({
      filename: "q3 report.pdf",
      mimeType: "application/pdf",
    });
    expect(sha256(attachments![0]!.content)).toBe(sha256(content));
    expect(uploads.heldBytes).toBe(0);
  });

  it("create_upload_url says so when no gateway can serve a link", async () => {
    const result = await createUploadUrlTool(server, () => client).handler({ filename: "a.pdf" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/no strad gateway.*url.*content_base64/s);
  });

  it("writes no draft when an upload is gone, even beside one that is there", async () => {
    const here = await uploaded(s, Buffer.from("here"));
    // A restart is a store that never heard of the id.
    const lost = await uploaded(store().scoped("gmail", "gmail-rw"), Buffer.from("lost"));
    const result = await draft([{ upload_id: here }, { upload_id: lost }]);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/server restarted.*upload the file again/s);
    expect(client.createDraft).not.toHaveBeenCalled();
    // The one that was there was not used up.
    expect((await draft([{ upload_id: here }])).isError).toBeUndefined();
  });

  it("keeps the upload when Gmail refuses the draft, so the call can be retried", async () => {
    const id = await uploaded(s, Buffer.from("x"));
    vi.mocked(client.createDraft).mockRejectedValueOnce(new Error("HTTP 500"));
    expect((await draft([{ upload_id: id }])).isError).toBe(true);
    expect((await draft([{ upload_id: id }])).isError).toBeUndefined();
    expect((await draft([{ upload_id: id }])).isError).toBe(true);
    expect(client.createDraft).toHaveBeenCalledTimes(2);
  });

  it("send_email attaches one after its approval, and keeps it when a human says no", async () => {
    const id = await uploaded(s, Buffer.from("x"), "a.pdf");
    const answers = ["decline", "accept"];
    const asked: string[] = [];
    const human = {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: async ({ message }: { message: string }) => {
        asked.push(message);
        return { action: answers.shift(), content: { confirm: true } };
      },
    } as unknown as Server;
    const send = () =>
      sendEmailTool(human, () => client, { uploads: s }).handler({
        to: "r@example.com",
        subject: "s",
        plaintext_body: "b",
        attachments: [{ upload_id: id }],
      });

    expect((await send()).content[0]!.text).toMatch(/cancelled/);
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect((await send()).content[0]!.text).toMatch(/sent successfully/);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("a.pdf (application/pdf");
    expect(uploads.heldBytes).toBe(0);
  });
});
