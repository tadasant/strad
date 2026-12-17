/**
 * google-docs WRITES comments, a strad delta on the vendored tree
 * (`vendor/google-docs-shared/README.md`, `HACKS.md` #132): `add_comment`,
 * `reply_to_comment`, `edit_comment` and `delete_comment`, over Drive's
 * `comments` and `replies`, and the Docs API's `insertComment` when a comment names the passage it is about
 * (`HACKS.md` #135).
 *
 * The server is built through strad's own `src/docs.ts` layer, the one both
 * the bundle and the standalone entrypoint mount. The first tests fake the
 * CLIENT, to pin what each tool asks it for; the last ones fake `fetch`, to pin
 * the Drive requests the real client sends. `standalone.test.ts` drives the
 * built binary against the same Drive shapes.
 */
import { afterEach, expect, test, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { OAuth2Client } from "google-auth-library";
import type { IGoogleDocsClient } from "google-docs-workspace-mcp-server-shared";

import { createDefaultClient, createMCPServer } from "../src/docs.js";

const DOC_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

type Recorded = { method: string; args: unknown[] };

function fakeClient() {
  const calls: Recorded[] = [];
  const client = {
    async createComment(...args: unknown[]) {
      calls.push({ method: "createComment", args });
      const options = args[1] as { content: string };
      return {
        id: "AAAAcomment1",
        author: { displayName: "Tadas" },
        content: options.content,
        createdTime: "2026-10-30T12:00:00.000Z",
      };
    },
    async createReply(...args: unknown[]) {
      calls.push({ method: "createReply", args });
      const options = args[2] as { content?: string; action?: string };
      return {
        id: "AAAAreply1",
        author: { displayName: "Tadas" },
        content: options.content,
        createdTime: "2026-10-30T12:01:00.000Z",
        ...(options.action ? { action: options.action } : {}),
      };
    },
  } as unknown as IGoogleDocsClient;
  return { client, calls };
}

async function connect(
  client: () => IGoogleDocsClient,
  env: Record<string, string> = {},
): Promise<Client> {
  const server = new Server(
    { name: "google-docs-workspace-mcp-server", version: "test" },
    { capabilities: { tools: {} } },
  );
  await createMCPServer({ version: "test", env }).registerHandlers(server, client);
  const mcp = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), mcp.connect(a)]);
  return mcp;
}

async function call(
  client: () => IGoogleDocsClient,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  const mcp = await connect(client);
  try {
    const result = (await mcp.callTool({ name, arguments: args })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    return { text: result.content[0].text, isError: result.isError === true };
  } finally {
    await mcp.close();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("add_comment without a passage stays a Drive comment on the whole document", async () => {
  const { client, calls } = fakeClient();
  const { text, isError } = await call(() => client, "add_comment", {
    document_id: `https://docs.google.com/document/d/${DOC_ID}/edit?tab=t.0`,
    content: "Should this say Q3?",
  });
  expect(isError).toBe(false);
  expect(calls).toEqual([
    { method: "createComment", args: [DOC_ID, { content: "Should this say Q3?" }] },
  ]);
  expect(text).toContain("**Comment ID:** AAAAcomment1");
  expect(text).toContain("on the document as a whole");
});

test("add_comment refuses empty text without calling Drive", async () => {
  const { client, calls } = fakeClient();
  const { text, isError } = await call(() => client, "add_comment", {
    document_id: DOC_ID,
    content: "   ",
  });
  expect(isError).toBe(true);
  expect(text).toMatch(/^Error adding comment/);
  expect(calls).toEqual([]);
});


test.each([
  [{ content: "Fixed." }, { content: "Fixed.", action: undefined }, undefined],
  [{ content: "Done.", resolve: true }, { content: "Done.", action: "resolve" }, "resolved"],
  [{ resolve: true }, { content: undefined, action: "resolve" }, "resolved"],
  [{ resolve: false }, { content: undefined, action: "reopen" }, "reopened"],
  [{ content: "  ", resolve: true }, { content: undefined, action: "resolve" }, "resolved"],
  [{ content: "  Indented.\n" }, { content: "  Indented.\n", action: undefined }, undefined],
])("reply_to_comment %j sends %j", async (extra, expected, thread) => {
  const { client, calls } = fakeClient();
  const { text, isError } = await call(() => client, "reply_to_comment", {
    document_id: DOC_ID,
    comment_id: "AAAAcomment1",
    ...extra,
  });
  expect(isError).toBe(false);
  expect(calls).toEqual([{ method: "createReply", args: [DOC_ID, "AAAAcomment1", expected] }]);
  expect(text).toContain("**Reply ID:** AAAAreply1");
  if (thread) expect(text).toContain(`**Thread:** ${thread}`);
  else expect(text).not.toContain("**Thread:**");
});

test("reply_to_comment with neither text nor resolve is refused without calling Drive", async () => {
  const { client, calls } = fakeClient();
  const { text, isError } = await call(() => client, "reply_to_comment", {
    document_id: DOC_ID,
    comment_id: "AAAAcomment1",
  });
  expect(isError).toBe(true);
  expect(text).toContain("content is required unless resolve is set");
  expect(calls).toEqual([]);
});

test("a resolve Drive does not confirm is reported, not dropped", async () => {
  const client = {
    async createReply() {
      return { id: "AAAAreply1" };
    },
  } as unknown as IGoogleDocsClient;
  const { text, isError } = await call(() => client, "reply_to_comment", {
    document_id: DOC_ID,
    comment_id: "AAAAcomment1",
    resolve: true,
  });
  expect(isError).toBe(false);
  expect(text).toContain("asked to resolve, and Drive's answer did not confirm it");
});

test("a Drive error comes back as a tool error naming the cause", async () => {
  vi.spyOn(OAuth2Client.prototype, "getAccessToken").mockResolvedValue({
    token: "stub-token",
    res: null,
  } as never);
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(JSON.stringify({ error: { code: 404, message: "Comment not found: nope" } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
  );
  const real = createDefaultClient({
    GOOGLE_DOCS_OAUTH_CLIENT_ID: "comments-err-id",
    GOOGLE_DOCS_OAUTH_CLIENT_SECRET: "comments-err-secret",
    GOOGLE_DOCS_OAUTH_REFRESH_TOKEN: "comments-err-refresh",
  });
  const { text, isError } = await call(() => real, "reply_to_comment", {
    document_id: DOC_ID,
    comment_id: "nope",
    content: "Hello?",
  });
  expect(isError).toBe(true);
  expect(text).toMatch(/^Error replying to comment: /);
  expect(text).toContain("Comment not found: nope");
});

test("no comment write is listed in readonly; all are in readwrite", async () => {
  const names = async (group: string) => {
    const mcp = await connect(() => fakeClient().client, {
      GOOGLE_DOCS_ENABLED_TOOLGROUPS: group,
    });
    try {
      return (await mcp.listTools()).tools.map((t) => t.name);
    } finally {
      await mcp.close();
    }
  };
  const readonly = await names("readonly");
  const writes = ["add_comment", "reply_to_comment", "edit_comment", "delete_comment"];
  expect(readonly.filter((name) => writes.includes(name))).toEqual([]);
  for (const group of ["readwrite", "readwrite_external"]) {
    expect(await names(group)).toEqual(expect.arrayContaining(writes));
  }
});

test("the real client POSTs comments.create and replies.create with a fields mask", async () => {
  vi.spyOn(OAuth2Client.prototype, "getAccessToken").mockResolvedValue({
    token: "stub-token",
    res: null,
  } as never);
  const requests: Array<{ url: URL; method?: string; body: unknown }> = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    requests.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) });
    const reply = url.pathname.endsWith("/replies");
    return new Response(
      JSON.stringify(reply ? { id: "r1", action: "resolve" } : { id: "c1" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });

  const client = createDefaultClient({
    GOOGLE_DOCS_OAUTH_CLIENT_ID: "comments-id",
    GOOGLE_DOCS_OAUTH_CLIENT_SECRET: "comments-secret",
    GOOGLE_DOCS_OAUTH_REFRESH_TOKEN: "comments-refresh",
  });
  await client.createComment(DOC_ID, { content: "Hi" });
  await client.createReply(DOC_ID, "c1", { action: "resolve" });
  await client.createComment(DOC_ID, { content: "No quote" });
  await client.createReply(DOC_ID, "c1", { content: "Back open.", action: "reopen" });

  expect(requests.map((r) => [r.method, r.url.origin + r.url.pathname])).toEqual([
    ["POST", `https://www.googleapis.com/drive/v3/files/${DOC_ID}/comments`],
    ["POST", `https://www.googleapis.com/drive/v3/files/${DOC_ID}/comments/c1/replies`],
    ["POST", `https://www.googleapis.com/drive/v3/files/${DOC_ID}/comments`],
    ["POST", `https://www.googleapis.com/drive/v3/files/${DOC_ID}/comments/c1/replies`],
  ]);
  expect(requests[2].body).toEqual({ content: "No quote" });
  expect(requests[3].body).toEqual({ content: "Back open.", action: "reopen" });
  expect(requests.every((r) => r.url.searchParams.get("fields")?.includes("id"))).toBe(true);
  // No `anchor`: Docs ignores one sent to Drive, and `insertComment` is the anchor.
  expect(requests[0].body).toEqual({ content: "Hi" });
  expect(requests[1].body).toEqual({ action: "resolve" });
});

/** A thread this account opened, with a reply of its own and one from somebody else. */
const THREAD = {
  id: "c1",
  author: { displayName: "Me", me: true },
  content: "Old text",
  replies: [
    { id: "r1", author: { displayName: "Me", me: true }, content: "Old reply" },
    { id: "r2", author: { displayName: "Ada", me: false }, content: "Their reply" },
  ],
};

function threadClient(thread: unknown = THREAD) {
  const calls: Recorded[] = [];
  const client = {
    async getComment(...args: unknown[]) {
      calls.push({ method: "getComment", args });
      return thread;
    },
    async updateComment(...args: unknown[]) {
      calls.push({ method: "updateComment", args });
      return { content: (args[2] as { content: string }).content, modifiedTime: "2026-12-17T12:00:00.000Z" };
    },
    async deleteComment(...args: unknown[]) {
      calls.push({ method: "deleteComment", args });
    },
  } as unknown as IGoogleDocsClient;
  return { client, calls };
}

test.each([
  [{}, undefined, "Old text"],
  [{ reply_id: "r1" }, "r1", "Old reply"],
])("edit_comment %j edits that post and returns the old text", async (extra, replyId, old) => {
  const { client, calls } = threadClient();
  const { text, isError } = await call(() => client, "edit_comment", {
    document_id: DOC_ID,
    comment_id: "c1",
    content: "New text",
    ...extra,
  });
  expect(isError, text).toBe(false);
  expect(calls).toEqual([
    { method: "getComment", args: [DOC_ID, "c1"] },
    { method: "updateComment", args: [DOC_ID, "c1", { content: "New text", replyId }] },
  ]);
  expect(text).toContain(`> ${old}`);
  expect(text).toContain("> New text");
});

test("delete_comment deletes the thread, and returns every text that went with it", async () => {
  const { client, calls } = threadClient();
  const { text, isError } = await call(() => client, "delete_comment", {
    document_id: DOC_ID,
    comment_id: "c1",
  });
  expect(isError, text).toBe(false);
  expect(calls[1]).toEqual({ method: "deleteComment", args: [DOC_ID, "c1", { replyId: undefined }] });
  expect(text).toContain("Its thread had 2 replies");
  expect(text).toContain("> Old text");
  expect(text).toContain("Reply from Ada");
  expect(text).toContain("> Their reply");
});

test("delete_comment with a reply_id deletes that reply alone", async () => {
  const { client, calls } = threadClient();
  const { text, isError } = await call(() => client, "delete_comment", {
    document_id: DOC_ID,
    comment_id: "c1",
    reply_id: "r1",
  });
  expect(isError, text).toBe(false);
  expect(calls[1]).toEqual({ method: "deleteComment", args: [DOC_ID, "c1", { replyId: "r1" }] });
  expect(text).toContain("> Old reply");
  expect(text).not.toContain("Old text");
});

test.each([
  ["somebody else's reply", { reply_id: "r2" }, THREAD, "reply was written by Ada"],
  ["somebody else's comment", {}, { ...THREAD, author: { displayName: "Ada", me: false } }, "comment was written by Ada"],
  ["a reply that is not there", { reply_id: "nope" }, THREAD, "Reply nope in comment c1 does not exist"],
  ["a deleted comment", {}, { ...THREAD, deleted: true }, "already deleted"],
])("editing or deleting %s is refused and changes nothing", async (_what, extra, thread, message) => {
  for (const [name, content] of [["edit_comment", { content: "New" }], ["delete_comment", {}]] as const) {
    const { client, calls } = threadClient(thread);
    const { text, isError } = await call(() => client, name, {
      document_id: DOC_ID,
      comment_id: "c1",
      ...extra,
      ...content,
    });
    expect(isError).toBe(true);
    expect(text).toContain(message);
    expect(text).toContain("Nothing was changed");
    expect(calls.map((c) => c.method)).toEqual(["getComment"]);
  }
});

test("a blank reply_id is refused, not read as the whole thread; blank content is refused", async () => {
  const { client, calls } = threadClient();
  const base = { document_id: DOC_ID, comment_id: "c1" };
  expect((await call(() => client, "delete_comment", { ...base, reply_id: " " })).isError).toBe(true);
  expect((await call(() => client, "edit_comment", { ...base, reply_id: "", content: "x" })).isError).toBe(true);
  expect((await call(() => client, "edit_comment", { ...base, content: "  " })).text).toContain("content must not be blank");
  expect(calls).toEqual([]);
});

test("a misspelled reply_id is refused, not dropped: dropping it would hit the whole thread", async () => {
  const { client, calls } = threadClient();
  const base = { document_id: DOC_ID, comment_id: "c1", replyId: "r1" };
  for (const [name, args] of [["delete_comment", base], ["edit_comment", { ...base, content: "x" }]] as const) {
    const { text, isError } = await call(() => client, name, args);
    expect(isError).toBe(true);
    expect(text).toContain("replyId");
  }
  expect(calls).toEqual([]);
});

test.each([
  ["a dropped connection", () => Promise.reject(new TypeError("fetch failed"))],
  ["a 502", () => Promise.resolve(new Response("bad gateway", { status: 502 }))],
])("%s during the write reports an unknown outcome and hands back the old text", async (_what, fail) => {
  for (const [name, extra] of [["edit_comment", { content: "New" }], ["delete_comment", {}]] as const) {
    const { client } = realClient(`comments-lost-${name}`, (method) =>
      method === "GET" ? new Response(JSON.stringify(THREAD)) : fail(),
    );
    const { text, isError } = await call(() => client, name, { document_id: DOC_ID, comment_id: "c1", ...extra });
    expect(isError).toBe(true);
    expect(text).toContain("is unknown: check with list_comments");
    expect(text).toContain("> Old text");
    if (name === "delete_comment") expect(text).toContain("> Their reply");
  }
});

test("both descriptions say only the author can, and delete_comment says it takes the thread", async () => {
  const mcp = await connect(() => threadClient().client);
  const { tools } = await mcp.listTools();
  await mcp.close();
  const description = (name: string) => (tools.find((t) => t.name === name)?.description ?? "").replace(/\s+/g, " ");
  for (const name of ["edit_comment", "delete_comment"]) {
    expect(description(name)).toContain("Google lets only the author of a comment or reply");
  }
  expect(description("delete_comment")).toContain("deletes the whole thread");
});

/** The real client over a faked `fetch`, recording each request. */
function realClient(id: string, respond: (method: string) => Response | Promise<Response>) {
  vi.spyOn(OAuth2Client.prototype, "getAccessToken").mockResolvedValue({ token: "stub-token", res: null } as never);
  const requests: Array<{ url: URL; method?: string; body?: string }> = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    requests.push({ url: new URL(input), method: init?.method, body: init?.body as string | undefined });
    return respond(init?.method ?? "GET");
  });
  const client = createDefaultClient({
    GOOGLE_DOCS_OAUTH_CLIENT_ID: `${id}-id`,
    GOOGLE_DOCS_OAUTH_CLIENT_SECRET: `${id}-secret`,
    GOOGLE_DOCS_OAUTH_REFRESH_TOKEN: `${id}-refresh`,
  });
  return { client, requests };
}

test("the real client PATCHes only content, and DELETEs, on the comment or the reply", async () => {
  // An empty body: the reference says "an empty JSON object", and the client must not parse either.
  const { client, requests } = realClient("comments-edit", (method) =>
    method === "DELETE" ? new Response(null, { status: 204 }) : new Response(JSON.stringify(THREAD)),
  );
  await client.getComment(DOC_ID, "c1");
  await client.updateComment(DOC_ID, "c1", { content: "New" });
  await client.updateComment(DOC_ID, "c1", { content: "New", replyId: "r1" });
  await client.deleteComment(DOC_ID, "c1");
  await client.deleteComment(DOC_ID, "c1", { replyId: "r1" });

  const thread = `https://www.googleapis.com/drive/v3/files/${DOC_ID}/comments/c1`;
  expect(requests.map((r) => [r.method, r.url.origin + r.url.pathname, r.body])).toEqual([
    ["GET", thread, undefined],
    // No anchor and no quote: the patch leaves an anchored comment's passage out of the request.
    ["PATCH", thread, JSON.stringify({ content: "New" })],
    ["PATCH", `${thread}/replies/r1`, JSON.stringify({ content: "New" })],
    ["DELETE", thread, undefined],
    ["DELETE", `${thread}/replies/r1`, undefined],
  ]);
  expect(requests.slice(0, 3).every((r) => r.url.searchParams.get("fields"))).toBe(true);
});

test.each([400, 403])("when Drive leaves author.me out, the call goes ahead, and a %i names the author rule", async (status) => {
  const { client, requests } = realClient(`comments-${status}`, (method) =>
    method === "GET"
      ? new Response(JSON.stringify({ id: "c1", author: { displayName: "Ada" }, content: "Hi" }))
      : new Response(JSON.stringify({ error: { code: status, message: "Insufficient permissions" } }), { status }),
  );
  const { text, isError } = await call(() => client, "delete_comment", { document_id: DOC_ID, comment_id: "c1" });
  expect(requests.map((r) => r.method)).toEqual(["GET", "DELETE"]);
  expect(isError).toBe(true);
  expect(text).toContain("Insufficient permissions");
  expect(text).toContain("Google lets only the author");
});

test("a 404 says where the IDs come from", async () => {
  const { client } = realClient("comments-404", () =>
    new Response(JSON.stringify({ error: { code: 404, message: "Comment not found" } }), { status: 404 }),
  );
  const { text, isError } = await call(() => client, "edit_comment", {
    document_id: DOC_ID,
    comment_id: "c1",
    content: "x",
  });
  expect(isError).toBe(true);
  expect(text).toContain("Take the ID from list_comments");
});
