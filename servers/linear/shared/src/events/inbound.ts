/**
 * Linear's own webhook, as it arrives: is this request really from Linear, and
 * is it about something that can be an event.
 *
 * THE SIGNATURE IS THE ONLY CREDENTIAL. Core serves the route with no strad
 * token, because Linear has none, so everything here fails closed: no signing
 * secret configured, no signature, or a wrong one is a refusal, and nothing of
 * the body is parsed before the signature over its raw bytes has checked out.
 *
 * A refusal is a 403, never a 401: on this hop a 401 is the bundle refusing
 * CORE's internal token, and a stranger's request must not look like that.
 *
 * A DELIVERY SAYS THAT SOMETHING CHANGED, NEVER WHAT. It starts a read of
 * Linear (`ingest.ts`), and the read makes the events. So a repeated, late or
 * replayed delivery costs one read, an event has one id and one shape whichever
 * way it was heard about, and no text in a delivery reaches a trigger.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** Linear's own advice: refuse a delivery sent more than a minute from now. */
export const MAX_SKEW_MS = 60_000;

export interface InboundRequest {
  /** The body exactly as received. */
  body: Buffer;
  /** The `Linear-Signature` header. */
  signature: string | undefined;
}

export interface InboundAnswer {
  status: number;
  body: { ok: true; relevant: boolean } | { error: string };
  /** True when the delivery is about a comment or an issue. */
  relevant: boolean;
}

const refuse = (status: number, error: string): InboundAnswer => ({ status, body: { error }, relevant: false });

export function signatureMatches(secret: string, body: Buffer, signature: string | undefined): boolean {
  if (signature === undefined || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  return timingSafeEqual(createHmac("sha256", secret).update(body).digest(), Buffer.from(signature, "hex"));
}

export function checkInbound(secret: string | null, request: InboundRequest, now: number): InboundAnswer {
  if (secret === null || secret === "") return refuse(404, "This server takes no Linear webhook.");
  if (!signatureMatches(secret, request.body, request.signature)) return refuse(403, "Bad signature.");
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(request.body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    payload = parsed as Record<string, unknown>;
  } catch {
    return refuse(400, "The body is not a JSON object.");
  }
  const sent = payload.webhookTimestamp;
  if (typeof sent !== "number" || !(Math.abs(now - sent) <= MAX_SKEW_MS)) return refuse(403, "Stale delivery.");
  const relevant = payload.type === "Comment" || payload.type === "Issue";
  return { status: 200, body: { ok: true, relevant }, relevant };
}
