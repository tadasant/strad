import express, {
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import type { StradConfig } from "../config/schema.ts";
import type { Registry } from "../gateway/registry.ts";
import { asyncRoute, jsonFailure } from "./async-route.ts";
import { param } from "./param.ts";

/**
 * `POST /mcp-webhook/<slug>` — a provider's own webhook, handed to the mount
 * that understands it.
 *
 * A supplementary image is internal-only, so a provider that can only push over
 * HTTP (Linear, a GitHub App) has to be received here. This is core's whole part in it: find
 * the slug, bound the body, pass the exact bytes and the signature headers on.
 *
 * NO STRAD TOKEN, BY DESIGN. The provider has none to send. The signature over
 * the raw body is the credential, only the mount holds the secret that checks
 * it, and the mount refuses everything when it has no secret. Core checks
 * nothing and says so here rather than pretending to.
 *
 * SO THE ROUTE IS OPT-IN, PER SLUG. A slug without `inboundWebhook: true` in
 * the checked-in config is a 404 before its body is read, and a runtime write
 * cannot set the field (`src/config/overlay.ts`). Nothing else on a mount can be
 * reached this way: the path core asks for is always `<mount>/webhook`.
 */
export const INBOUND_WEBHOOK_ROUTE = "/mcp-webhook/:slug";

/** An issue with a long description, before and after an edit, is well inside this. */
export const MAX_WEBHOOK_BYTES = 2 * 1024 * 1024;

/**
 * Shorter than the 5 seconds Linear waits. Past that it has given up and will
 * send the delivery again, so an answer would reach nobody.
 */
export const WEBHOOK_TIMEOUT_MS = 4_500;

/**
 * The headers a mount may see, besides the content type. A provider's signature
 * header, and what GitHub says about a delivery only in headers, are added by name: passing everything on would hand a stranger's
 * `authorization` and `x-strad-slug` to a hop that trusts both.
 */
export const WEBHOOK_HEADERS = [
  "linear-signature",
  "x-hub-signature-256",
  "x-github-event",
  "x-github-delivery",
] as const;

const readBody = express.raw({
  type: () => true,
  limit: MAX_WEBHOOK_BYTES,
  // The signature covers the bytes as sent. A compressed body is a 415.
  inflate: false,
});

export function inboundWebhookHandler(opts: {
  config: StradConfig;
  registry: Registry;
}): RequestHandler {
  const open = new Set(
    opts.config.servers
      .filter((s) => s.kind === "supplementary-image" && s.inboundWebhook)
      .map((s) => s.slug),
  );
  return asyncRoute(
    async (req, res) => {
      const slug = param(req, "slug");
      const adapter = open.has(slug) ? opts.registry.get(slug) : undefined;
      if (adapter?.kind !== "supplementary-image" || !adapter.postRaw) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const refused = await bodyRefusal(req, res);
      if (refused !== null) {
        res.setHeader("connection", "close");
        res.status(refused).json({ error: "unreadable_body" });
        return;
      }
      await adapter.postRaw("/webhook", req, res, {
        // A request with no body leaves no bytes behind.
        body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        forwardHeaders: WEBHOOK_HEADERS,
        timeoutMs: WEBHOOK_TIMEOUT_MS,
      });
    },
    // A fixed body: the caller is anyone at all, and an upstream's message is
    // about strad's private network. A failure is a 502, so the provider retries.
    jsonFailure("mcp_webhook", { error: "webhook_not_delivered" }, 502),
  );
}

/** Reads the body onto `req.body`. The status to refuse with, or null. */
function bodyRefusal(req: Request, res: Response): Promise<number | null> {
  return new Promise((resolve) => {
    readBody(req, res, (err?: unknown) => {
      if (!err) return resolve(null);
      const status = (err as { status?: unknown }).status;
      resolve(typeof status === "number" ? status : 400);
    });
  });
}
