/**
 * `POST /<mount>/upload/:token` for a mount that takes the body as a STREAM:
 * one presented link, one answer. Its own module because nothing in `index.ts`,
 * which boots the whole bundle on import, can be reached by a test.
 *
 * It sits beside the buffered upload route rather than replacing it. That one
 * reads up to 100MB before the mount sees the token; this one hands over the
 * headers and an unread body, so a mount that holds files in memory can refuse
 * a bad link or an oversized file without keeping a byte.
 */
import type { Request, Response } from "express";

import { logError } from "./log.js";

/** What the mount is given: enough to refuse before reading. */
export interface UploadRequest {
  contentLength?: number;
  body: AsyncIterable<Uint8Array>;
}

export interface UploadOutcome {
  status: number;
  body: Record<string, unknown>;
}

/** How much of a refused body is read and thrown away so the refusal can be delivered. */
export const MAX_DISCARD_BYTES = 100 * 1024 * 1024;

/** Ask the mount, then answer. Never rejects. */
export async function serveUpload(
  slug: string,
  receive: (request: UploadRequest) => Promise<UploadOutcome>,
  req: Request,
  res: Response,
): Promise<void> {
  // A caller that hangs up mid-upload errors the request stream. The mount sees
  // it through the iterator; this keeps it from being an uncaught event once
  // nothing is iterating.
  req.on("error", () => {});
  let outcome: UploadOutcome;
  try {
    const declared = Number(req.headers["content-length"]);
    outcome = await receive({
      ...(req.headers["content-length"] !== undefined && Number.isSafeInteger(declared)
        ? { contentLength: declared }
        : {}),
      // A refusal stops the iteration, and by default that destroys the request
      // and with it the socket the refusal has to travel back on.
      body: req.iterator({ destroyOnReturn: false }) as AsyncIterable<Uint8Array>,
    });
  } catch (err) {
    logError(slug, err);
    outcome = { status: 500, body: { error: "The upload failed. Run the same command again." } };
  }
  const drained = await discard(req);
  if (res.destroyed || res.headersSent) return;
  if (!drained) res.setHeader("connection", "close");
  res.setHeader("cache-control", "no-store");
  res.status(outcome.status).json(outcome.body);
}

/**
 * Read what is left of the body and drop it.
 *
 * Core pipes the caller's body into this request, and an answer that arrives
 * while it is still writing reaches core as a broken pipe: the caller would get
 * a 502 instead of the sentence that says what was wrong. Bounded, so a body
 * nobody wants cannot be sent forever. False when it was cut off.
 */
function discard(req: Request): Promise<boolean> {
  if (req.readableEnded || req.destroyed) return Promise.resolve(true);
  return new Promise((resolve) => {
    let seen = 0;
    const done = (drained: boolean) => (): void => {
      req.off("data", count);
      resolve(drained);
    };
    const count = (chunk: Buffer): void => {
      seen += chunk.length;
      if (seen > MAX_DISCARD_BYTES) {
        req.pause();
        done(false)();
      }
    };
    req.once("end", done(true));
    req.once("close", done(true));
    req.on("data", count);
    req.resume();
  });
}
