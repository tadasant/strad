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

/**
 * What Fetch served when the login form did not appear, in one line: the URL
 * WITHOUT its query, the title, the start of the visible text, and the requests
 * to Fetch's own hosts that failed while the page loaded.
 *
 * "Timeout waiting for the email field" says only that something else was on
 * screen. Whether that something is a bot check, a maintenance page, an error
 * banner or a changed form is the whole diagnosis, and the bundle's stdout —
 * where a screenshot path would go — reaches nobody. So the answer travels in
 * the error the caller sees. Nothing here is a credential: the form had not
 * been filled, and visible text never includes an input's value.
 */
export async function describeLoginPage(
  page: DescribablePage,
  failedRequests: string[] = []
): Promise<string> {
  const parts: string[] = [];
  try {
    const url = new URL(page.url());
    parts.push(`at ${url.origin}${url.pathname}`);
  } catch {
    parts.push('at an unreadable URL');
  }
  try {
    const title = (await page.title()).trim();
    if (title) parts.push(`title "${title.slice(0, 80)}"`);
  } catch {
    // a page that cannot answer has nothing to add
  }
  try {
    const text = await page.evaluate(() => document.body?.innerText ?? '');
    const flat = String(text).replace(/\s+/g, ' ').trim();
    parts.push(flat ? `showing "${flat.slice(0, 240)}"` : 'showing no text');
  } catch {
    // as above
  }
  if (failedRequests.length > 0) {
    parts.push(`failed requests: ${failedRequests.slice(0, 6).join(', ')}`);
  }
  return parts.join('; ');
}

/** The response slice `failedRequestRecorder` reads. */
export interface ObservedResponse {
  status(): number;
  url(): string;
}

/**
 * Collect the failed responses (status >= 400) from Fetch's own hosts, as
 * `403 api.fetchpet.com/path` — host and path, never a query string.
 */
export function failedRequestRecorder(): {
  failed: string[];
  onResponse: (response: ObservedResponse) => void;
} {
  const failed: string[] = [];
  const onResponse = (response: ObservedResponse) => {
    try {
      const status = response.status();
      if (status < 400 || failed.length >= 12) return;
      const url = new URL(response.url());
      if (!/(^|\.)fetchpet\.com$/i.test(url.hostname)) return;
      failed.push(`${status} ${url.hostname}${url.pathname}`);
    } catch {
      // an unreadable response is not evidence of anything
    }
  };
  return { failed, onResponse };
}
