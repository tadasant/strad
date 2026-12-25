import type { StradConfig } from "../config/schema.ts";
import { event } from "../telemetry/index.ts";
import type { TokenRefreshError } from "./adapters/oauth-refresh.ts";

/**
 * When a failed `oauthRefresh:` exchange is a fault.
 *
 * `strad.upstream_token_refresh_failed` ships at ERROR and pages. A token
 * endpoint that did not answer ONCE is a moment: the minter asks again five
 * seconds later, and the one on record healed in twelve (strad#739). One that
 * goes on not answering is an outage, and the first failure cannot tell them
 * apart.
 *
 * So the first `unavailable` is an Info record, and the ERROR follows if no
 * exchange has succeeded `graceMs` later. The clock runs here and not on the
 * next failure, because nothing may ask again: a persisting outage has to page
 * even if no caller comes. It only REPORTS, and never retries. A second
 * exchange of a refresh token that rotates on use can cost the whole grant, so
 * the minter alone decides when one is sent.
 *
 * Said at once: every other reason (`refused` is a dead grant, and time does not
 * heal it), anything after an outage has paged until an exchange succeeds, and
 * an outage on a slug that has had two waited out in a day.
 */

/** Two rounds of the reachability probe, which asks once a minute. */
export const REFRESH_OUTAGE_GRACE_MS = 120_000;

/** One stray failure was recorded in thirty days, over every slug. */
const FLAP_ALLOWANCE = 2;
export const REFRESH_FLAP_WINDOW_MS = 86_400_000;

interface Outage {
  since: number;
  last: TokenRefreshError;
  /** Pending until it pages. Undefined once it has. */
  timer?: NodeJS.Timeout;
}

/**
 * The outages in progress, by SLUG, for the life of the process. A roster change
 * replaces every minter, and must neither lose an outage nor report one the new
 * minter has already got past.
 *
 * The old minter can still have an exchange out when that happens, and its
 * failure arrives late. It opens no outage if the slug has had a token since the
 * exchange was sent, or mints none any more: nothing would ever end that outage.
 */
export class RefreshOutages {
  private readonly current = new Map<string, Outage>();
  /** How many exchanges have succeeded, by slug. */
  private readonly successes = new Map<string, number>();
  /** The slugs that mint, once a config is being served. */
  private minting: ReadonlySet<string> | undefined;
  /** When each slug's recent waits began. */
  private readonly starts = new Map<string, number[]>();

  constructor(private readonly graceMs = REFRESH_OUTAGE_GRACE_MS) {}

  /**
   * The config now SERVED, so called once a rebuild has taken and not before: a
   * rebuild that fails leaves the old roster minting. An outage on a slug that
   * mints nothing any more has nothing left to report.
   */
  serving(config: StradConfig): void {
    this.minting = new Set(
      config.servers
        .filter((s) => s.enabled && s.kind === "remote-http" && s.oauthRefresh)
        .map((s) => s.slug),
    );
    for (const slug of [...this.current.keys()])
      if (!this.minting.has(slug)) this.end(slug);
  }

  /** An exchange is about to be sent. What `failed` is told about it later. */
  asking(slug: string): number {
    return this.successes.get(slug) ?? 0;
  }

  /** An exchange succeeded, which `strad.upstream_token_refreshed` records. */
  succeeded(slug: string): void {
    this.successes.set(slug, this.asking(slug) + 1);
    this.end(slug);
  }

  private end(slug: string): void {
    clearTimeout(this.current.get(slug)?.timer);
    this.current.delete(slug);
  }

  /** `asked` is what `asking` answered when this exchange was sent. */
  failed(err: TokenRefreshError, asked: number): void {
    const { slug } = err;
    const now = Date.now();
    if (err.failure !== "unavailable") {
      // The endpoint is answering, so this is what there is to say about it.
      this.end(slug);
      report(err);
      return;
    }
    if (asked !== this.asking(slug) || this.minting?.has(slug) === false) {
      trace(err);
      return;
    }
    const known = this.current.get(slug);
    if (known) {
      known.last = err;
      if (!known.timer) report(err, now - known.since);
      return;
    }

    const outage: Outage = { since: now, last: err };
    this.current.set(slug, outage);
    if (!this.mayWait(slug, now)) {
      report(err);
      return;
    }
    trace(err);
    outage.timer = setTimeout(() => {
      outage.timer = undefined;
      report(outage.last, Date.now() - outage.since);
    }, this.graceMs);
    outage.timer.unref();
  }

  private mayWait(slug: string, at: number): boolean {
    const recent = (this.starts.get(slug) ?? []).filter(
      (t) => at - t < REFRESH_FLAP_WINDOW_MS,
    );
    const allowed = recent.length < FLAP_ALLOWANCE;
    if (allowed) recent.push(at);
    this.starts.set(slug, recent);
    return allowed;
  }
}

function detail(err: TokenRefreshError): Record<string, unknown> {
  return {
    ...(err.noAnswer ? { cause: err.noAnswer } : {}),
    ...(err.status !== undefined ? { status: err.status } : {}),
  };
}

/** The Info record: a failure that is not a fault, or not yet. */
function trace(err: TokenRefreshError): void {
  event({
    evt: "strad.upstream_token_refresh_unavailable",
    slug: err.slug,
    ...detail(err),
  });
}

function report(err: TokenRefreshError, sinceMs?: number): void {
  event({
    evt: "strad.upstream_token_refresh_failed",
    slug: err.slug,
    reason: err.failure,
    ...detail(err),
    ...(sinceMs !== undefined ? { since_ms: sinceMs } : {}),
  });
}
