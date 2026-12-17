/**
 * Preloaded (`node --import`) into the BUILT standalone google-docs entrypoint
 * by `../standalone.test.ts`, so the real binary — its real client, its real
 * `documents.get` — runs against a fake Docs API rather than Google's.
 *
 * Four seams: the OAuth token exchange (`OAuth2Client.getAccessToken`, which
 * goes through gaxios and node-fetch, not `globalThis.fetch`), the Docs API's
 * `documents.get` (`globalThis.fetch`), its `documents.batchUpdate`, and
 * Drive's comment writes (the same `globalThis.fetch`, below). The stub answers like the API does —
 * every tab with `includeTabsContent=true`, the first tab alone without it —
 * so a server that stops asking for tabs reads one tab here exactly as it
 * would against Google.
 */
import { OAuth2Client } from "google-auth-library";
import { DOCUMENT_ID, LEGACY_FIRST_TAB, TABBED_DOC } from "./tabbed-doc.mjs";

OAuth2Client.prototype.getAccessToken = async () => ({ token: "stub-token", res: null });

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname !== "docs.googleapis.com") return realFetch(input, init);
  if (url.pathname !== `/v1/documents/${DOCUMENT_ID}`) {
    return new Response(JSON.stringify({ error: { code: 404, message: "not found" } }), {
      status: 404,
    });
  }
  const doc = url.searchParams.get("includeTabsContent") === "true" ? TABBED_DOC : LEGACY_FIRST_TAB;
  return new Response(JSON.stringify(doc), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

/**
 * `documents.batchUpdate`, for the suggest-mode and anchored-comment tests
 * (`HACKS.md` #135). It answers as the reference documents: a
 * suggestion per request under `writeMode: SUGGEST`, `commentUpdateState`, and
 * a comment thread for `insertComment`. A range or an insertion outside the
 * addressed tab's body is the 400 Google gives one.
 */
const getFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.pathname !== `/v1/documents/${DOCUMENT_ID}:batchUpdate`) return getFetch(input, init);
  const { requests, writeControl } = JSON.parse(String(init.body));
  const suggest = writeControl?.writeMode === "SUGGEST";
  const replies = [];
  for (const request of requests) {
    if (request.insertText) {
      const { index, tabId } = request.insertText.location;
      if (passageAt({ startIndex: index, endIndex: index, tabId }) === undefined) {
        return new Response(JSON.stringify({ error: { code: 400, message: "Invalid location" } }), {
          status: 400,
        });
      }
      replies.push({});
    } else if (request.replaceAllText) {
      replies.push({ replaceAllText: { occurrencesChanged: 1 } });
    } else if (request.insertComment) {
      const { content, range } = request.insertComment;
      const quote = passageAt(range);
      if (quote === undefined) {
        return new Response(JSON.stringify({ error: { code: 400, message: "Invalid range" } }), {
          status: 400,
        });
      }
      replies.push({
        insertComment: {
          commentThread: {
            commentId: `docs-comment-${range.startIndex}-${range.endIndex}`,
            plainTextQuote: quote,
            headPost: { content, author: { displayName: "Stub User", me: true }, createTime: "2026-11-06T12:00:00.000Z" },
          },
        },
      });
    } else {
      replies.push({});
    }
  }
  const commented = requests.some((r) => r.insertComment);
  return new Response(
    JSON.stringify({
      documentId: DOCUMENT_ID,
      replies,
      ...(suggest
        ? { suggestionResponses: requests.map((_, i) => ({ createdSuggestionIds: [`suggest.stub${i}`] })) }
        : {}),
      commentUpdateState: suggest || commented ? "ALL_SAVED" : "NO_UPDATES_REQUESTED",
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

/** The text a range covers in the tab it names, or undefined if it covers none of it. */
function passageAt({ startIndex, endIndex, tabId }) {
  const flat = (tabs) => tabs.flatMap((t) => [t, ...flat(t.childTabs ?? [])]);
  const tab = tabId ? flat(TABBED_DOC.tabs).find((t) => t.tabProperties.tabId === tabId) : TABBED_DOC.tabs[0];
  for (const element of tab?.documentTab.body.content ?? []) {
    for (const run of element.paragraph.elements) {
      if (run.startIndex <= startIndex && endIndex <= run.endIndex) {
        return run.textRun.content.slice(startIndex - run.startIndex, endIndex - run.startIndex);
      }
    }
  }
  return undefined;
}

/**
 * Drive's `comments` and `replies`, for the comment-write tests (`HACKS.md`
 * #132). One in-memory thread per comment, so an edit or a delete shows in the
 * next `comments.list`. It answers as the reference documents: a 400 for any
 * call but a delete without a `fields` mask, a 404 for a post that is not
 * there, and a refusal for a post somebody else wrote. Google does not publish
 * that refusal's status or text; the 403 here is a guess.
 */
const STUB_USER = { displayName: "Stub User", emailAddress: "stub@example.com", me: true };
const OTHER_USER = { displayName: "Another Editor", me: false };
const STUB_TIME = "2026-10-30T12:00:00.000Z";
const comments = new Map([
  [
    "AAAAtheirs",
    { id: "AAAAtheirs", author: OTHER_USER, createdTime: STUB_TIME, content: "Not yours.", resolved: false, replies: [] },
  ],
]);

const docsFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname !== "www.googleapis.com") return docsFetch(input, init);
  const answer = (status, body) =>
    new Response(body === undefined ? "" : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const refuse = (code, message) => answer(code, { error: { code, message } });

  const match = url.pathname.match(
    /^\/drive\/v3\/files\/([^/]+)\/comments(?:\/([^/]+))?(\/replies(?:\/([^/]+))?)?$/,
  );
  const method = init?.method ?? "GET";
  if (!match || (method !== "DELETE" && !url.searchParams.get("fields"))) return refuse(400, "bad request");
  const [, fileId, commentId, inReplies, replyId] = match;
  const thread = comments.get(commentId);

  if (method === "POST") {
    const body = JSON.parse(String(init.body));
    if (inReplies) {
      const reply = { id: `reply-to-${commentId}`, author: STUB_USER, createdTime: STUB_TIME, ...body };
      thread?.replies.push(reply);
      return answer(200, reply);
    }
    const created = { id: `comment-on-${fileId}`, author: STUB_USER, createdTime: STUB_TIME, resolved: false, ...body };
    comments.set(created.id, { ...created, replies: [] });
    return answer(200, created);
  }
  if (!commentId) return answer(200, { comments: [...comments.values()] });

  const post = replyId ? thread?.replies.find((r) => r.id === replyId) : thread;
  if (!post) return refuse(404, `Comment not found: ${replyId ?? commentId}`);
  if (method === "GET") return answer(200, post);
  if (!post.author.me) return refuse(403, "The user does not have sufficient permissions.");
  if (method === "PATCH") {
    post.content = JSON.parse(String(init.body)).content;
    post.modifiedTime = "2026-10-30T13:00:00.000Z";
    return answer(200, post);
  }
  if (method === "DELETE") {
    if (replyId) thread.replies = thread.replies.filter((r) => r !== post);
    else comments.delete(commentId);
    return answer(200);
  }
  return refuse(400, "bad request");
};
