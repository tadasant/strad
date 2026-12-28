/**
 * Draft, message and attachment IDs are held to their shape before a request
 * is built: the fork's delta 11 (`vendor/gmail-shared/FORK.md`).
 *
 * Three claims. A malformed ID sends NOTHING, with an error naming the
 * parameter and where a valid one comes from. A valid one, a long attachment
 * ID included, reaches Gmail at the URL it always did. And a tool refuses
 * before its first side effect: no token, no label, no download, no prompt.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { getDraft } from "../vendor/gmail-shared/src/gmail-client/lib/drafts.js";
import { getMessage } from "../vendor/gmail-shared/src/gmail-client/lib/get-message.js";
import { modifyMessage } from "../vendor/gmail-shared/src/gmail-client/lib/modify-message.js";
import { getAttachment } from "../vendor/gmail-shared/src/gmail-client/lib/get-attachment.js";
import { getEmailConversationTool } from "../vendor/gmail-shared/src/tools/get-email-conversation.js";
import { changeEmailConversationTool } from "../vendor/gmail-shared/src/tools/change-email-conversation.js";
import { downloadEmailAttachmentsTool } from "../vendor/gmail-shared/src/tools/download-email-attachments.js";
import { deleteDraftEmailTool } from "../vendor/gmail-shared/src/tools/delete-draft-email.js";
import { upsertDraftEmailTool } from "../vendor/gmail-shared/src/tools/draft-email.js";
import { sendEmailTool } from "../vendor/gmail-shared/src/tools/send-email.js";
import type { IGmailClient } from "../vendor/gmail-shared/src/server.js";

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const server = new Server({ name: "t", version: "0" }, { capabilities: {} });

const MESSAGE_ID = "19a0000000000001";
/** Real ones run to hundreds of characters; this is past any limit worth guessing. */
const LONG_ATTACHMENT_ID = "ANGjdJ8_-".repeat(300);

const MALFORMED: Array<[string, string]> = [
  ["a subject line", "Re: the apartment"],
  ["a link", `https://mail.google.com/mail/u/0/#all/${MESSAGE_ID}`],
  ["a stray character", `${MESSAGE_ID}>`],
  ["a leading space", ` ${MESSAGE_ID}`],
  ["a trailing newline", `${MESSAGE_ID}\n`],
  ["a path", `../drafts/${MESSAGE_ID}`],
  ["a query", `${MESSAGE_ID}?format=raw`],
  ["an escaped slash", "a%2Fb"],
  ["nothing", ""],
];

let calls: Array<{ url: string; method: string }>;

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? "GET" });
      return new Response("{}", { status: 200 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("a draft ID", () => {
  it.each(MALFORMED)("that is %s is refused with no request", async (_what, id) => {
    await expect(getDraft(BASE, {}, id)).rejects.toThrow(
      /^Not a Gmail draft ID: .*draft_id takes.*list_draft_emails/s,
    );
    expect(calls).toEqual([]);
  });

  it("that is valid goes through", async () => {
    await getDraft(BASE, {}, "r-8111111111111111111");
    expect(calls).toEqual([{ url: `${BASE}/drafts/r-8111111111111111111`, method: "GET" }]);
  });
});

describe("a message ID", () => {
  it.each(MALFORMED)("that is %s is refused with no request", async (_what, id) => {
    const refusal = /^Not a Gmail message ID: .*email_id takes.*search_email_conversations/s;
    await expect(getMessage(BASE, {}, id, { format: "full" })).rejects.toThrow(refusal);
    await expect(modifyMessage(BASE, {}, id, { addLabelIds: ["STARRED"] })).rejects.toThrow(
      refusal,
    );
    await expect(getAttachment(BASE, {}, id, LONG_ATTACHMENT_ID)).rejects.toThrow(refusal);
    expect(calls).toEqual([]);
  });

  it("that is valid goes through", async () => {
    await getMessage(BASE, {}, MESSAGE_ID, { format: "full" });
    await modifyMessage(BASE, {}, MESSAGE_ID, { addLabelIds: ["STARRED"] });
    expect(calls).toEqual([
      { url: `${BASE}/messages/${MESSAGE_ID}?format=full`, method: "GET" },
      { url: `${BASE}/messages/${MESSAGE_ID}/modify`, method: "POST" },
    ]);
  });
});

describe("an attachment ID", () => {
  it.each(MALFORMED)("that is %s is refused with no request", async (_what, id) => {
    await expect(getAttachment(BASE, {}, MESSAGE_ID, id)).rejects.toThrow(
      /^Not a Gmail attachment ID: .*attachmentId takes.*body\.attachmentId/s,
    );
    expect(calls).toEqual([]);
  });

  it.each([
    ["short", "ANGjdJ8_-x"],
    [`${LONG_ATTACHMENT_ID.length} characters long`, LONG_ATTACHMENT_ID],
    ["padded", "ANGjdJ8=="],
  ])("that is valid and %s goes through whole", async (_what, id) => {
    await getAttachment(BASE, {}, MESSAGE_ID, id);
    expect(calls).toEqual([
      { url: `${BASE}/messages/${MESSAGE_ID}/attachments/${id}`, method: "GET" },
    ]);
  });
});

describe("an ID that is too long", () => {
  it("is refused with the limit in the error", async () => {
    await expect(getMessage(BASE, {}, "a".repeat(257))).rejects.toThrow(/at most 256/);
    await expect(getDraft(BASE, {}, "a".repeat(257))).rejects.toThrow(/at most 256/);
    expect(calls).toEqual([]);
  });
});

describe("the tools refuse a malformed ID before doing anything", () => {
  const SUBJECT = "Re: the apartment";
  // Every property is a spy, so any client call at all is seen.
  function watched() {
    const used: string[] = [];
    const client = new Proxy({} as IGmailClient, {
      get: (_t, name) => async () => {
        used.push(String(name));
        return name === "getAccountEmail" ? "me@example.com" : { id: "r-1", message: {} };
      },
    });
    return { client, used };
  }

  it.each([
    ["get_email_conversation", getEmailConversationTool, {}],
    // `labels` names a label that does not exist, which the tool would create.
    ["change_email_conversation", changeEmailConversationTool, { labels: "Brand new" }],
    ["download_email_attachments", downloadEmailAttachmentsTool, {}],
  ])("%s, naming email_id", async (_name, make, extra) => {
    const { client, used } = watched();
    const result = await make(server, () => client).handler({ email_id: SUBJECT, ...extra });
    expect(result.isError).toBe(true);
    const [block] = result.content as Array<{ text: string }>;
    expect(block.text).toContain(`Not a Gmail message ID: "${SUBJECT}"`);
    expect(block.text).toContain("email_id takes");
    expect(used).toEqual([]);
    expect(calls).toEqual([]);
  });

  const REPLY = {
    to: "a@example.com",
    subject: "s",
    plaintext_body: "b",
    thread_id: "19a00000000000aa",
    reply_to_email_id: SUBJECT,
    attachments: [{ url: "https://example.com/a.pdf" }],
  };

  it.each([
    ["upsert_draft_email", upsertDraftEmailTool],
    ["send_email", sendEmailTool],
  ])("%s, naming reply_to_email_id", async (_name, make) => {
    const prompt = vi.spyOn(server, "elicitInput");
    const { client, used } = watched();
    const result = await make(server, () => client).handler(REPLY);
    expect(result.isError).toBe(true);
    const [block] = result.content as Array<{ text: string }>;
    expect(block.text).toContain("Not a Gmail message ID");
    expect(block.text).toContain("reply_to_email_id takes");
    expect(used).toEqual([]);
    expect(calls).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
  });

  const NEW_MAIL = { to: "a@example.com", subject: "s", plaintext_body: "b" };

  it.each([
    ["delete_draft_email", deleteDraftEmailTool, "draft_id", {}],
    [
      "upsert_draft_email",
      upsertDraftEmailTool,
      "draft_id",
      { ...NEW_MAIL, attachments: [{ url: "https://example.com/a.pdf" }] },
    ],
    ["send_email", sendEmailTool, "from_draft_id", {}],
  ])("%s, naming its draft parameter", async (_name, make, parameter, extra) => {
    const prompt = vi.spyOn(server, "elicitInput");
    const { client, used } = watched();
    const result = await make(server, () => client).handler({ ...extra, [parameter]: SUBJECT });
    expect(result.isError).toBe(true);
    const [block] = result.content as Array<{ text: string }>;
    expect(block.text).toContain(`Not a Gmail draft ID: "${SUBJECT}". ${parameter} takes`);
    expect(used).toEqual([]);
    expect(calls).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("but leave a reply_to_email_id nothing reads alone", async () => {
    // Without a thread_id the tool does not look the original message up.
    const { client, used } = watched();
    const result = await upsertDraftEmailTool(server, () => client).handler({
      ...NEW_MAIL,
      reply_to_email_id: SUBJECT,
    });
    expect(result.isError).toBeUndefined();
    expect(used).toContain("createDraft");
    expect(used).not.toContain("getMessage");

    // Nor does a send of an existing draft, which has its own reply headers.
    const sent = await sendEmailTool(server, () => client).handler({
      from_draft_id: "r-1",
      thread_id: "19a00000000000aa",
      reply_to_email_id: SUBJECT,
    });
    expect(JSON.stringify(sent.content)).not.toContain("Not a Gmail message ID");
  });
});
