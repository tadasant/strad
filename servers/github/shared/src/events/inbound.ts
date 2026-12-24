/**
 * The App's own webhook, as it arrives: is this request really from GitHub, and
 * is it about something that can be an event.
 *
 * THE SIGNATURE IS THE ONLY CREDENTIAL. Core serves the route with no strad
 * token, because GitHub has none, so everything here fails closed: no secret
 * configured, no signature, or a wrong one is a refusal, and nothing of the
 * body is parsed before the signature over its raw bytes has checked out.
 *
 * A refusal is a 403, never a 401: on this hop a 401 is the bundle refusing
 * CORE's internal token, and a stranger's request must not look like that.
 *
 * A DELIVERY SAYS WHERE SOMETHING CHANGED, NEVER WHAT. It starts a read of that
 * one repository (`ingest.ts`), and the read makes the events. So an event has
 * one id and one shape whichever way it was heard about, and no text in a
 * delivery reaches a trigger. GitHub signs no timestamp, so an old delivery can
 * be replayed by whoever holds one, and that is all a replay can do.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface InboundRequest {
  /** The body exactly as received. */
  body: Buffer;
  /** `X-Hub-Signature-256`. */
  signature: string | undefined;
  /** `X-GitHub-Event`. */
  event: string | undefined;
  /** `X-GitHub-Delivery`. The same on a redelivery. */
  delivery: string | undefined;
}

export interface InboundAnswer {
  status: number;
  body: { ok: true; relevant: boolean; duplicate?: true } | { error: string };
}

export interface CheckedInbound {
  answer: InboundAnswer;
  /** The configured repository to read, when the delivery is about something that can be an event. */
  repo: string | null;
}

/** The deliveries that can be an event. Everything else is accepted and does nothing. */
const RELEVANT: Record<string, readonly string[]> = {
  issues: ["closed", "reopened"],
  issue_comment: ["created"],
  pull_request: ["closed"],
  pull_request_review_comment: ["created"],
};

const refuse = (status: number, error: string): CheckedInbound => ({
  answer: { status, body: { error } },
  repo: null,
});

export function signatureMatches(secret: string, body: Buffer, signature: string | undefined): boolean {
  const hex = /^sha256=([0-9a-f]{64})$/i.exec(signature ?? "")?.[1];
  if (hex === undefined) return false;
  return timingSafeEqual(createHmac("sha256", secret).update(body).digest(), Buffer.from(hex, "hex"));
}

export function checkInbound(
  secret: string | null,
  request: InboundRequest,
  configured: { has(repo: string): boolean },
): CheckedInbound {
  if (secret === null || secret === "") return refuse(404, "This server takes no GitHub webhook.");
  if (!signatureMatches(secret, request.body, request.signature)) return refuse(403, "Bad signature.");
  if (!request.event || !request.delivery) return refuse(400, "X-GitHub-Event and X-GitHub-Delivery are required.");
  let payload: { action?: unknown; repository?: { full_name?: unknown } | null };
  try {
    const parsed: unknown = JSON.parse(request.body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    payload = parsed as typeof payload;
  } catch {
    return refuse(400, "The body is not a JSON object. Set the App's webhook content type to application/json.");
  }
  const name = payload.repository?.full_name;
  const repo = typeof name === "string" ? name.toLowerCase() : null;
  const kind = Object.hasOwn(RELEVANT, request.event) ? RELEVANT[request.event]! : [];
  // The App may be installed on more than is configured. That is not GitHub's
  // mistake, so it is a 200, and it starts nothing.
  const relevant = kind.includes(String(payload.action)) && repo !== null && configured.has(repo);
  return { answer: { status: 200, body: { ok: true, relevant } }, repo: relevant ? repo : null };
}
