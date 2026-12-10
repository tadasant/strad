/**
 * Preloaded (`node --import`) into the BUILT standalone google-drive entrypoint
 * by `../standalone.test.ts`, so the real binary, its real Drive client and its
 * real PDF child process run against a fake Drive that holds one PDF: the file
 * `DRIVE_STUB_PDF` names. Two seams, as in `./docs-api-stub.mjs`: the token
 * exchange and `globalThis.fetch`.
 */
import { readFileSync } from "node:fs";
import { OAuth2Client } from "google-auth-library";

OAuth2Client.prototype.getAccessToken = async () => ({ token: "stub-token", res: null });

const bytes = readFileSync(process.env.DRIVE_STUB_PDF);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname !== "www.googleapis.com") return realFetch(input, init);
  if (url.searchParams.get("alt") === "media") return new Response(bytes, { status: 200 });
  const id = url.pathname.split("/").pop();
  return Response.json({ id, name: "Sample.pdf", mimeType: "application/pdf", size: String(bytes.length) });
};
