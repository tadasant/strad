import { withDeadline } from "../util/deadline.ts";
import type { ServerAdapter } from "./adapters/types.ts";
import type { Registry } from "./registry.ts";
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
 * So the record is HELD, for as long as this process lives, and only on evidence: the failure is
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

/**
 * How many waits one slug gets in `FLAP_WINDOW_MS`. Two deploys can land
 * minutes apart; a component going away a third time is not being deployed, and
 * a crash loop that is always back within the grace must not stay quiet.
 */
const FLAP_ALLOWANCE = 2;
const FLAP_WINDOW_MS = 1_800_000;

/** JSON-RPC codes the SDK raises itself: the connection closed, no answer came. */
const NO_ANSWER_CODES = new Set([-32000, -32001]);

export interface EventsOutageReport {
  /** The exportable shape of the failure (`listFailureDetail` and the retry's). */
  describe: (err: unknown) => Record<string, unknown>;
  log: (event: Record<string, unknown>) => void;
  /** Is the component hosting `slug` answering nothing at all right now? */
  componentDown?: (slug: string) => Promise<boolean>;
  /** One attempt's deadline, the one the request path uses. */
  attemptMs: number;
}

/**
 * The waits in progress, by SLUG, for the life of the process.
 *
 * By slug and not by adapter because a roster change replaces every adapter,
 * and a new one has no handshake with a dead bundle: `events/list` skips it
 * quietly, so nobody would start the wait over. `use` hands over the registry
 * that is current; a slug it no longer mounts has nothing left to report.
 */
export class EventsOutages {
  private registry: Pick<Registry, "get"> | undefined;
  private readonly state = new Map<string, "waiting" | "paged">();
  /** When each slug's recent waits began. */
  private readonly starts = new Map<string, number[]>();

  constructor(
    private readonly timing: { graceMs?: number; retryMs?: number } = {},
  ) {}

  use(registry: Pick<Registry, "get">): void {
    this.registry = registry;
  }

  /** An `events/list` answered: an outage that has already paged is over. */
  answered(slug: string): void {
    if (this.state.get(slug) === "paged") this.state.delete(slug);
  }

  /**
   * Report one failed `events/list`: now, or once it has outlasted a rollout.
   *
   * Resolves when the verdict is in, which may be minutes later. A request does
   * not wait for it.
   */
  async failed(
    slug: string,
    kind: ServerAdapter["kind"],
    err: unknown,
    report: EventsOutageReport,
  ): Promise<void> {
    const { describe, log } = report;
    const fail = (e: unknown) =>
      log({ evt: "mcp.events_list_failed", slug, ...describe(e) });

    // An answer is a fault whatever else is going on, a wait included.
    if (
      !report.componentDown ||
      kind !== "supplementary-image" ||
      answered(describe(err)) ||
      this.state.get(slug) === "paged"
    )
      return fail(err);
    // Being waited out already, and reported once by that.
    if (this.state.has(slug)) return;

    const startedAt = Date.now();
    this.state.set(slug, "waiting");
    const down = await report.componentDown(slug).catch(() => false);
    if (!down || !this.allowed(slug, startedAt)) {
      this.state.delete(slug);
      return fail(err);
    }
    log({ evt: "mcp.events_list_unreachable", slug, ...describe(err) });

    let last = err;
    while (
      Date.now() - startedAt <
      (this.timing.graceMs ?? EVENTS_OUTAGE_GRACE_MS)
    ) {
      await pause(this.timing.retryMs ?? EVENTS_OUTAGE_RETRY_MS);
      const adapter = this.registry?.get(slug);
      if (!adapter?.listEvents) {
        this.state.delete(slug);
        return;
      }
      try {
        await withDeadline(
          () => adapter.listEvents!(),
          report.attemptMs,
          "events/list",
        );
      } catch (e) {
        last = e;
        if (!(e instanceof ServerUnconfiguredError)) {
          if (!answered(describe(e))) continue;
          // It is up again, and refusing: a fault like any other.
          this.state.delete(slug);
          return fail(e);
        }
      }
      this.state.delete(slug);
      log({
        evt: "mcp.events_list_recovered",
        slug,
        after_ms: Date.now() - startedAt,
      });
      return;
    }
    // Every later failure is reported at once until a listing answers.
    this.state.set(slug, "paged");
    fail(last);
  }

  /** Count this wait, and say whether the slug has one left. */
  private allowed(slug: string, at: number): boolean {
    const recent = (this.starts.get(slug) ?? []).filter(
      (start) => at - start < FLAP_WINDOW_MS,
    );
    if (recent.length < FLAP_ALLOWANCE) recent.push(at);
    else return false;
    this.starts.set(slug, recent);
    return true;
  }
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
