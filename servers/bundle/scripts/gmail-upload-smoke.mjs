/**
 * An attachment upload through a RUNNING bundle: a link made on the shared
 * `/gmail` mount for one gateway slug, refused at another, then used. No Google
 * credential works here and none is needed, because nothing is drafted.
 *
 *   docker exec <container> node /app/scripts/gmail-upload-smoke.mjs
 *
 * The container needs STRAD_PUBLIC_URL and STRAD_INTERNAL_TOKEN.
 */
import { createHash, randomBytes } from "node:crypto";

const BASE = process.env.SMOKE_BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8080}`;
const as = (slug) => ({
  authorization: `Bearer ${process.env.STRAD_INTERNAL_TOKEN}`,
  "x-strad-slug": slug,
});

const called = await fetch(`${BASE}/gmail`, {
  method: "POST",
  headers: {
    ...as("gmail-ci-rw"),
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "create_upload_url", arguments: { filename: "ci.pdf" } },
  }),
});
const answer = await called.text();
const token = answer.match(/\/mcp-upload\/gmail-ci-rw\/([A-Za-z0-9_-]+)/)?.[1];
if (!token) throw new Error(`create_upload_url made no link for gmail-ci-rw: ${answer}`);

const file = randomBytes(5 * 1024 * 1024);
const send = async (slug) => {
  const res = await fetch(`${BASE}/gmail/upload/${token}`, {
    method: "POST",
    headers: as(slug),
    body: file,
  });
  return { status: res.status, body: await res.json() };
};

const other = await send("gmail-ci-rw-external");
if (other.status !== 410) throw new Error(`another slug's upload answered ${other.status}, expected 410`);
const own = await send("gmail-ci-rw");
const sha256 = createHash("sha256").update(file).digest("hex");
if (own.status !== 200 || own.body.sha256 !== sha256)
  throw new Error(`the upload answered ${own.status} ${JSON.stringify(own.body)}, expected 200 and ${sha256}`);
const again = await send("gmail-ci-rw");
if (again.status !== 409) throw new Error(`a used link answered ${again.status}, expected 409`);

console.log(`gmail upload: ${file.length} bytes in, SHA-256 matches; 410 for another slug, 409 for a second use`);
