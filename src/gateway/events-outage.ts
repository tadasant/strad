import { withDeadline } from "../util/deadline.ts";
import type { ServerAdapter } from "./adapters/types.ts";
import { ServerUnconfiguredError } from "./unconfigured.ts";

/**
 * When a failed `events/list` is a fault, and when it is a bundle being
 * replaced.
 *
 * A deploy replaces a bundle component, and for some tens of seconds nothing
 * answers at its address. An `events/list` caught in that window fails exactly
 * as one on a dead bundle does, and `mcp.events_list_failed` ships at ERROR
 * and pages (strad#736). The first seconds cannot tell the two apart. Time can.
 *
 * So the record is HELD, never dropped, and only on evidence: the failure is
 * one where nothing answered, the slug lives in a component strad deploys, and
 * that component is not answering anything else either. Then the listing is
 * asked again until it answers, or `graceMs` is spent and the same record goes
 * out at the same severity. The clock runs here rather than on the next
 * caller, so an outage pages even if nobody asks again.
 *
 * Everything else is a fault at once: an answer of any kind (an HTTP status, a
 * JSON-RPC error), any other kind of server, and a listing that hangs on a
 * component that is up.
 */

/**
 * Longer than a component replacement: the two on record took 20 and 28
 * seconds from the failure to the recovery (`HACKS.md` #206).
 */
export const EVENTS_OUTAGE_GRACE_MS = 120_000;
export const EVENTS_OUTAGE_RETRY_MS = 10_000;

/** JSON-RPC codes the SDK raises itself: the connection closed, no answer came. */
const NO_ANSWER_CODES = new Set([-32000, -32001]);

export interface EventsOutageOptions {
  /** The exportable shape of the failure (`listFailureDetail` and the retry's). */
  describe: (err: unknown) => Record<string, unknown>;
  log: (event: Record<string, unknown>) => void;
  /** Is the component hosting `slug` answering nothing at all right now? */
  componentDown?: (slug: string) => Promise<boolean>;
  /** One attempt's deadline, the one the request path uses. */
  attemptMs: number;
  graceMs?: number;
  retryMs?: number;
}

/** The outage each adapter is in, across requests. Gone with the adapter. */
const outages = new WeakMap<ServerAdapter, { paged: boolean }>();

/** An `events/list` answered: an outage that has already paged is over. */
export function eventsListAnswered(adapter: ServerAdapter): void {
  if (outages.get(adapter)?.paged) outages.delete(adapter);
}

/**
 * Report one failed `events/list`: now, or once it has outlasted a rollout.
 *
 * Resolves when the verdict is in, which may be minutes later. A request does
 * not wait for it.
 */
export async function reportEventsListFailure(
  slug: string,
  adapter: ServerAdapter,
  err: unknown,
  opts: EventsOutageOptions,
): Promise<void> {
  const fail = (e: unknown) =>
    opts.log({ evt: "mcp.events_list_failed", slug, ...opts.describe(e) });

  const running = outages.get(adapter);
  // Being watched already: that watch reports it, once.
  if (running && !running.paged) return;
  if (
    running ||
    !opts.componentDown ||
    adapter.kind !== "supplementary-image" ||
    answered(opts.describe(err))
  )
    return fail(err);

  const outage = { paged: false };
  outages.set(adapter, outage);
  const startedAt = Date.now();
  const down = await opts.componentDown(slug).catch(() => false);
  if (!down) {
    outages.delete(adapter);
    return fail(err);
  }
  opts.log({
    evt: "mcp.events_list_unreachable",
    slug,
    ...opts.describe(err),
  });

  const graceMs = opts.graceMs ?? EVENTS_OUTAGE_GRACE_MS;
  let last = err;
  while (Date.now() - startedAt < graceMs) {
    await pause(opts.retryMs ?? EVENTS_OUTAGE_RETRY_MS);
    try {
      await withDeadline(
        () => adapter.listEvents!(),
        opts.attemptMs,
        "events/list",
      );
    } catch (e) {
      last = e;
      const detail = opts.describe(e);
      // A roster change or a shutdown closed this adapter. Its replacement is
      // asked by the next request, and starts a watch of its own.
      if (detail.retry === "closed") {
        outages.delete(adapter);
        return;
      }
      if (!(e instanceof ServerUnconfiguredError)) {
        if (!answered(detail)) continue;
        // It is up again, and refusing: a fault like any other.
        outages.delete(adapter);
        return fail(e);
      }
    }
    outages.delete(adapter);
    opts.log({
      evt: "mcp.events_list_recovered",
      slug,
      after_ms: Date.now() - startedAt,
    });
    return;
  }
  // Every later failure is reported at once until a listing answers.
  outage.paged = true;
  fail(last);
}

/** Did the server ANSWER, whatever it said? */
function answered(detail: Record<string, unknown>): boolean {
  if (detail.status !== undefined) return true;
  return (
    typeof detail.rpc_code === "number" && !NO_ANSWER_CODES.has(detail.rpc_code)
  );
}

/** Unref'd: a watch is never a reason for the process to stay alive. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}
