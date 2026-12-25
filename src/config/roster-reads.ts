import {
  ParameterStoreError,
  UnreadablePayloadError,
} from "../secrets/parameters/index.ts";
import {
  ServiceAccountAuthError,
  UnusableTokenError,
} from "../secrets/parameters/service-account.ts";
import { event } from "../telemetry/index.ts";
import { MalformedOverlay } from "./overlay.ts";

/**
 * When a roster that could not be read is a fault, and what is said about why.
 *
 * `strad.config_reload_failed` ships at ERROR and pages. A running core that
 * misses ONE read keeps serving the roster it holds and asks again within a
 * minute, so on its own that miss is nothing to act on (strad#739). A store
 * that stays unreadable is: a console edit made in another process never
 * arrives. The first miss cannot tell the two apart. Time can.
 *
 * So a miss is HELD, as an Info record, until the run of misses is
 * `ROSTER_MISSES` long and `ROSTER_GRACE_MS` old. Then the same record goes out
 * at the same severity, and again on every miss until a read succeeds.
 *
 * Three things are never held:
 *
 *   - a payload that was read and does not parse. It is the same bytes on the
 *     next poll;
 *   - a run of misses when two others were held inside the flap window. A store that is
 *     always back within the grace is not healthy, and must not stay quiet;
 *   - a run that began at BOOT. Core is then serving the checked-in roster
 *     without the stored changes, so servers somebody added are gone and ones
 *     somebody removed are back. `readOverlayAtBoot` reports that itself, and
 *     every later miss is reported too until one read succeeds.
 */
export const ROSTER_MISSES = 3;
export const ROSTER_GRACE_MS = 90_000;
/** The longest wait before a missed read is tried again, whatever `pollSeconds` is. */
export const ROSTER_RETRY_MS = 60_000;

/**
 * One stray miss was recorded in thirty days, so three in one day is a pattern.
 * The window stretches with a long `pollSeconds`: two runs are at least one
 * interval apart, so a fixed day could never hold three of them.
 */
const FLAP_ALLOWANCE = 2;
export const ROSTER_FLAP_WINDOW_MS = 86_400_000;
const FLAP_WINDOW_POLLS = 4;

/**
 * Why a read failed, in words this module wrote.
 *
 * Never the exception's text: a store client's message can quote a stored value.
 */
export type ReadFailureCause =
  /** A deadline this end set ran out, or the far end answered `408`. */
  | "timeout"
  /** The store, or the token endpoint in front of it, answered with `status`. */
  | "http_status"
  /** The connection failed before an answer was complete. */
  | "no_answer"
  /** The payload was read, and it is not a roster. */
  | "unparseable"
  /** Anything else, a token endpoint's `2xx` with no usable token included. */
  | "other";

export interface ReadFailure {
  cause: ReadFailureCause;
  status?: number;
}

export function readFailure(err: unknown): ReadFailure {
  // Before the status: `UnreadablePayloadError` carries a `502` nobody sent.
  if (err instanceof MalformedOverlay || err instanceof UnreadablePayloadError)
    return { cause: "unparseable" };
  if (err instanceof UnusableTokenError) return { cause: "other" };
  if (
    err instanceof ParameterStoreError ||
    err instanceof ServiceAccountAuthError
  ) {
    // `408` is how a token exchange that ran out its own deadline is spelled.
    return {
      cause: err.status === 408 ? "timeout" : "http_status",
      status: err.status,
    };
  }
  // By name: `AbortSignal.timeout` rejects with a `DOMException`.
  if (err instanceof Error && err.name === "TimeoutError")
    return { cause: "timeout" };
  // How `fetch` reports a connection that failed. A `TypeError` with no `cause`
  // is a bug in this program instead.
  if (err instanceof TypeError && err.cause !== undefined)
    return { cause: "no_answer" };
  return { cause: "other" };
}

interface Run {
  since: number;
  misses: number;
  /** Reported at ERROR already, so every further miss is too. */
  paged: boolean;
}

export class RosterReads {
  private run: Run | undefined;
  /** When each recent run that was held began. */
  private held: number[] = [];

  private readonly flapWindowMs: number;

  /** `unreadAtBoot`: the boot read failed, and has been reported. */
  constructor(pollMs: number, unreadAtBoot = false) {
    this.flapWindowMs = Math.max(
      ROSTER_FLAP_WINDOW_MS,
      FLAP_WINDOW_POLLS * pollMs,
    );
    if (unreadAtBoot) this.run = { since: Date.now(), misses: 1, paged: true };
  }

  /** The last read failed, so the next should not wait a long `pollSeconds`. */
  get unread(): boolean {
    return this.run !== undefined;
  }

  answered(): void {
    if (!this.run) return;
    event({
      evt: "strad.config_read_recovered",
      misses: this.run.misses,
      after_ms: Date.now() - this.run.since,
    });
    this.run = undefined;
  }

  failed(err: unknown): void {
    const why = readFailure(err);
    const now = Date.now();
    if (!this.run) {
      this.run = { since: now, misses: 0, paged: false };
      // Counted only when it is held: a run that reports at once is not one of
      // the quiet ones the allowance is about.
      if (why.cause === "unparseable" || !this.mayHold(now))
        this.run.paged = true;
    }
    const run = this.run;
    run.misses += 1;
    if (
      why.cause === "unparseable" ||
      (run.misses >= ROSTER_MISSES && now - run.since >= ROSTER_GRACE_MS)
    )
      run.paged = true;

    const detail = { ...why, misses: run.misses, since_ms: now - run.since };
    if (run.paged)
      event({
        evt: "strad.config_reload_failed",
        reason: "unreadable",
        ...detail,
      });
    else event({ evt: "strad.config_read_missed", ...detail });
  }

  private mayHold(at: number): boolean {
    this.held = this.held.filter((t) => at - t < this.flapWindowMs);
    if (this.held.length >= FLAP_ALLOWANCE) return false;
    this.held.push(at);
    return true;
  }
}
