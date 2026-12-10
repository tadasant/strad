/**
 * The response side of `GET /<mount>/download/:token`: one presented link, one
 * streamed answer. Its own module because nothing in `index.ts`, which boots
 * the whole bundle on import, can be reached by a test.
 */
import type { Response } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { errMessage, logError } from "./log.js";

/**
 * What a mount answers when a signed download link is presented.
 *
 * The body is a live stream, never a Buffer: the route pipes it, so an
 * attachment of any size costs this process a fixed amount of memory.
 */
export type DownloadOutcome =
  | {
      ok: true;
      filename: string;
      contentType: string;
      contentLength?: number;
      body: ReadableStream<Uint8Array>;
    }
  | { ok: false; status: number; error: string };

/** Ask the mount, then answer. Never rejects. */
export async function serveDownload(
  slug: string,
  download: () => Promise<DownloadOutcome>,
  res: Response,
): Promise<void> {
  try {
    const outcome = await download();
    if (!outcome.ok) {
      res.status(outcome.status).type("application/json").send({ error: outcome.error });
      return;
    }

    res.status(200);
    res.setHeader("content-type", outcome.contentType);
    if (outcome.contentLength !== undefined) {
      res.setHeader("content-length", String(outcome.contentLength));
    }
    // The filename lives HERE and nowhere else — never in the URL, which
    // would put it in every access log between here and the caller. See
    // the header comment in the slack fork's `src/download-link.ts`.
    res.setHeader(
      "content-disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(outcome.filename)}`,
    );
    // Signed, single-use and short-lived: there is nothing here a cache
    // could usefully hold, and a cached copy would outlive the link.
    res.setHeader("cache-control", "no-store");
    // The content type comes from the upstream, which took it from whoever
    // uploaded the file. `Content-Disposition: attachment` already stops a
    // browser rendering it, but this origin also serves the SSO'd console,
    // so the sniffing argument is not one worth leaving open.
    res.setHeader("x-content-type-options", "nosniff");

    await pipeline(Readable.fromWeb(outcome.body), res);
  } catch (err) {
    logError(slug, err);
    // Headers are already out once the body has begun, so the only honest
    // signal left is to destroy the connection — a truncated response that
    // ended in a clean 200 would look like a complete file.
    if (res.headersSent) res.destroy();
    else {
      res.status(502).json({ jsonrpc: "2.0", error: { code: -32603, message: errMessage(err) }, id: null });
    }
  }
}
