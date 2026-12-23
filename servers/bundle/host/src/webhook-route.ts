/**
 * `POST /<mount>/webhook`: a provider's own webhook, passed on by core from
 * `/mcp-webhook/<slug>`. Its own module because nothing in `index.ts`, which
 * boots the whole bundle on import, can be reached by a test.
 *
 * Behind the internal token like every other route here, which says that CORE
 * sent this and nothing about who sent it to core. The mount gets the body as
 * raw bytes, because that is what the provider signed, and its answer is the
 * only check there is.
 */
import express, { type Request, type RequestHandler, type Response } from "express";

import { logError } from "./log.js";

export interface WebhookRequest {
  /** Exactly the bytes that were sent. */
  body: Buffer;
  header: (name: string) => string | undefined;
}

export interface WebhookOutcome {
  status: number;
  body: Record<string, unknown>;
}

/** Core's own bound (`src/http/inbound-webhook.ts`), and a little: core refuses first. */
const MAX_BODY_BYTES = 3 * 1024 * 1024;

const rawBody = express.raw({ type: () => true, limit: MAX_BODY_BYTES, inflate: false });

/** The handlers, after `requireInternalToken`. */
export function webhookHandlers(
  slug: string,
  receive: (request: WebhookRequest) => WebhookOutcome,
): RequestHandler[] {
  return [
    rawBody,
    (req: Request, res: Response) => {
      let outcome: WebhookOutcome;
      try {
        outcome = receive({
          body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
          header: (name) => req.get(name),
        });
      } catch (err) {
        logError(slug, err);
        outcome = { status: 500, body: { error: "webhook_failed" } };
      }
      res.setHeader("cache-control", "no-store");
      res.status(outcome.status).json(outcome.body);
    },
  ];
}
