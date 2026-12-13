/**
 * The login form, and the only two selectors that have to survive a redesign.
 *
 * Fetch's sign-in page is a React app with floating labels: the fields carry no
 * `placeholder` and no `autocomplete`, only `type`. Anything that identifies
 * them by placeholder text alone matches nothing, and a server that waits on
 * such a selector spends its whole login timeout waiting for an element that
 * exists a few characters away in the DOM.
 *
 * So the selectors here are UNIONS of every attribute the field has plausibly
 * carried, matched with a WAITING locator. A non-waiting probe (`page.$`) is the
 * trap this file exists to avoid: it returns null when the React tree has not
 * rendered yet, which on a slow container is most boots, and whatever the caller
 * does in that null branch becomes the real login path.
 */

/** The slice of Playwright's `Page` this module needs. */
export interface LoginPage {
  locator(selector: string): LoginLocator;
}

/** The slice of Playwright's `Locator` this module needs. */
export interface LoginLocator {
  first(): LoginLocator;
  waitFor(options: { state: 'visible'; timeout?: number }): Promise<void>;
  fill(value: string): Promise<void>;
}

/**
 * The email field. `input[type="email"]` is what Fetch serves; the rest are the
 * shapes it has served before and cost nothing to keep matching.
 */
export const EMAIL_FIELD_SELECTOR =
  'input[type="email"], input[name="email"], #email, input[placeholder*="email" i], input[autocomplete="email"]';

/** The password field, same reasoning. */
export const PASSWORD_FIELD_SELECTOR =
  'input[type="password"], input[name="password"], #password, input[placeholder*="password" i], input[autocomplete="current-password"]';

/**
 * Wait for a login field to be visible, then fill it.
 *
 * The wait is the point. `locator()` resolves at use, so this tolerates the SPA
 * rendering the form after navigation settles — and when it does time out, the
 * error names the whole union, which says "the form changed" rather than "the
 * one selector I happened to try is missing".
 */
export async function fillLoginField(
  page: LoginPage,
  selector: string,
  value: string,
  timeoutMs: number
): Promise<void> {
  const field = page.locator(selector).first();
  await field.waitFor({ state: 'visible', timeout: timeoutMs });
  await field.fill(value);
}

/**
 * Is this URL Fetch's sign-in page?
 *
 * A signed-out request for any portal page lands here: Fetch answers
 * `/claims/active` with `/login?redirect=…/claims/active`. That redirect is how a
 * session that EXPIRED shows up — the login at boot succeeded, hours later every
 * page is the login form, and a scrape that does not look at the URL reads the
 * form as "no claims" and "no Submit a claim button".
 */
export function isLoginUrl(url: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return false;
  }
  return /^\/(login|signin|sign-in|log-in)(\/|$)/.test(pathname);
}

/** The slice of Playwright's `Page` a failed-login description reads. */
export interface DescribablePage {
  url(): string;
  title(): Promise<string>;
  evaluate<R>(fn: () => R): Promise<R>;
}

/** How long one probe of a failing page may take before it is given up on. */
export const DESCRIBE_PROBE_MS = 3000;

/** A probe that cannot hang the error path: a stuck renderer answers `undefined`. */
async function bounded<T>(probe: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * What Fetch served when a login field did not appear, in one line: the URL
 * WITHOUT its query, the title, the start of the visible text, and the requests
 * that failed while the page loaded.
 *
 * "Timeout waiting for the email field" says only that something else was on
 * screen. Whether that something is a bot check, a maintenance page, an error
 * banner or a changed form is the whole diagnosis, and the bundle's stdout —
 * where a screenshot path would go — reaches nobody. So the answer travels in
 * the error the caller sees.
 *
 * Every probe is bounded by `probeMs`, so a page whose scripts spin cannot keep
 * the sign-in from failing. Every string in `secrets` is scrubbed from the
 * result: when the email step succeeded and the password step did not, a
 * two-step page can render the typed email as text.
 */
export async function describeLoginPage(
  page: DescribablePage,
  failedRequests: string[] = [],
  secrets: string[] = [],
  probeMs: number = DESCRIBE_PROBE_MS
): Promise<string> {
  const parts: string[] = [];
  try {
    const url = new URL(page.url());
    parts.push(`at ${url.origin}${url.pathname}`);
  } catch {
    parts.push('at an unreadable URL');
  }
  const title = await bounded(() => page.title(), probeMs);
  if (typeof title === 'string' && title.trim()) parts.push(`title "${title.trim().slice(0, 80)}"`);
  const text = await bounded(
    () => page.evaluate(() => document.body?.innerText ?? ''),
    probeMs
  );
  if (text === undefined) {
    parts.push('page did not answer');
  } else {
    const flat = String(text).replace(/\s+/g, ' ').trim();
    parts.push(flat ? `showing "${flat.slice(0, 240)}"` : 'showing no text');
  }
  if (failedRequests.length > 0) {
    parts.push(`failed requests: ${failedRequests.slice(0, 6).join(', ')}`);
  }
  let line = parts.join('; ');
  for (const secret of secrets) {
    if (secret) line = line.split(secret).join('[redacted]');
  }
  return line;
}

/** The response slice `failedRequestRecorder` reads. */
export interface ObservedResponse {
  status(): number;
  url(): string;
}

/** The request slice `failedRequestRecorder` reads for a request that never got a response. */
export interface ObservedRequest {
  url(): string;
}

const FETCH_HOST = /(^|\.)fetchpet\.com$/i;

/**
 * Collect the requests that failed while the login page loaded, never with a
 * query string:
 *  - a 4xx/5xx from Fetch's own hosts, as `403 api.fetchpet.com/path`;
 *  - a request that got NO response — blocked, reset, refused — as
 *    `ERR api.fetchpet.com/path`, or `ERR challenges.example.com` (host only) for
 *    anyone else's host. That is how a WAF or bot wall usually shows up, and the
 *    challenge or auth host is often not Fetch's.
 * A third party's 4xx is left out: analytics 403s on every load and says
 * nothing about the login.
 */
export function failedRequestRecorder(): {
  failed: string[];
  onResponse: (response: ObservedResponse) => void;
  onRequestFailed: (request: ObservedRequest) => void;
} {
  const failed: string[] = [];
  const onResponse = (response: ObservedResponse) => {
    try {
      const status = response.status();
      if (status < 400 || failed.length >= 12) return;
      const url = new URL(response.url());
      if (!FETCH_HOST.test(url.hostname)) return;
      failed.push(`${status} ${url.hostname}${url.pathname}`);
    } catch {
      // an unreadable response is not evidence of anything
    }
  };
  const onRequestFailed = (request: ObservedRequest) => {
    try {
      if (failed.length >= 12) return;
      const url = new URL(request.url());
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      failed.push(
        FETCH_HOST.test(url.hostname) ? `ERR ${url.hostname}${url.pathname}` : `ERR ${url.hostname}`
      );
    } catch {
      // as above
    }
  };
  return { failed, onResponse, onRequestFailed };
}
