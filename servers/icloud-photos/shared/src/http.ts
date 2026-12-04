/**
 * A browser-shaped HTTP client: a cookie jar, and the handful of Apple
 * response headers a sign-in carries forward from one request to the next.
 *
 * iCloud's web services authenticate by cookie (`X-APPLE-WEBAUTH-*` on
 * `.icloud.com`) and Apple's identity service by headers it hands back
 * (`scnt`, `X-Apple-ID-Session-Id`, `X-Apple-Session-Token`, the trust token).
 * Both are captured here and both are the account: whoever holds them reads
 * the library. They live in memory and in the sealed session object, nowhere
 * else.
 */

export interface StoredCookie {
  name: string;
  value: string;
  /** Lower-case, no leading dot. */
  domain: string;
  /** Set without a Domain attribute: sent to exactly this host. */
  hostOnly: boolean;
  /** Epoch ms; absent for a session cookie. */
  expires?: number;
}

/** What the identity service hands back in headers, by our name for it. */
export interface AppleHeaderState {
  accountCountry?: string;
  sessionId?: string;
  authAttributes?: string;
  sessionToken?: string;
  trustToken?: string;
  scnt?: string;
}

const HEADER_STATE: Record<string, keyof AppleHeaderState> = {
  "x-apple-id-account-country": "accountCountry",
  "x-apple-id-session-id": "sessionId",
  "x-apple-auth-attributes": "authAttributes",
  "x-apple-session-token": "sessionToken",
  "x-apple-twosv-trust-token": "trustToken",
  scnt: "scnt",
};

export const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3.1 Safari/605.1.15";

/** A request to Apple did not complete: no answer, or not in time. */
export class AppleUnreachableError extends Error {
  constructor(what: string, cause: unknown) {
    super(`Apple did not answer ${what} (a network error or a 30-second timeout). This is transient; retry the call.`, {
      cause,
    });
    this.name = "AppleUnreachableError";
  }
}

export interface HttpResponse {
  status: number;
  headers: Headers;
  /** Parsed JSON when the body was JSON, else undefined. */
  json?: unknown;
  text: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export const REQUEST_TIMEOUT_MS = 30_000;

export class CookieJar {
  private cookies: StoredCookie[];

  constructor(initial: StoredCookie[] = []) {
    this.cookies = initial.map((c) => ({ ...c }));
  }

  /** A copy, without anything already expired. */
  snapshot(now = Date.now()): StoredCookie[] {
    return this.cookies.filter((c) => c.expires === undefined || c.expires > now).map((c) => ({ ...c }));
  }

  get(name: string): string | undefined {
    return this.cookies.find((c) => c.name === name)?.value;
  }

  header(host: string, now = Date.now()): string | undefined {
    const h = host.toLowerCase();
    const matching = this.cookies.filter(
      (c) =>
        (c.expires === undefined || c.expires > now) &&
        (c.hostOnly ? h === c.domain : h === c.domain || h.endsWith(`.${c.domain}`)),
    );
    return matching.length > 0 ? matching.map((c) => `${c.name}=${c.value}`).join("; ") : undefined;
  }

  /** Apply one `Set-Cookie` header received from `host`. */
  store(host: string, setCookie: string, now = Date.now()): void {
    const [pair, ...attrs] = setCookie.split(";");
    const eq = pair?.indexOf("=") ?? -1;
    if (!pair || eq <= 0) return;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    let domain = host.toLowerCase();
    let hostOnly = true;
    let expires: number | undefined;
    let maxAge: number | undefined;
    for (const attr of attrs) {
      const [rawKey, ...rest] = attr.split("=");
      const key = rawKey?.trim().toLowerCase();
      const val = rest.join("=").trim();
      if (key === "domain" && val) {
        const d = val.replace(/^\./, "").toLowerCase();
        // A host may only set a cookie for itself or a parent domain; a
        // browser drops any other cookie whole, and so does this jar.
        if (domain !== d && !domain.endsWith(`.${d}`)) return;
        domain = d;
        hostOnly = false;
      } else if (key === "expires" && val) {
        const t = Date.parse(val);
        if (!Number.isNaN(t)) expires = t;
      } else if (key === "max-age" && val) {
        const n = Number(val);
        if (Number.isFinite(n)) maxAge = n;
      }
    }
    if (maxAge !== undefined) expires = now + maxAge * 1000;
    this.cookies = this.cookies.filter((c) => !(c.name === name && c.domain === domain));
    if (value === "" || (expires !== undefined && expires <= now)) return;
    this.cookies.push({ name, value, domain, hostOnly, ...(expires !== undefined ? { expires } : {}) });
  }
}

export class HttpClient {
  readonly jar: CookieJar;
  readonly state: AppleHeaderState;

  constructor(
    private readonly fetchImpl: FetchLike,
    initial: { cookies?: StoredCookie[]; state?: AppleHeaderState } = {},
  ) {
    this.jar = new CookieJar(initial.cookies);
    this.state = { ...initial.state };
  }

  async request(
    method: string,
    url: string,
    options: { json?: unknown; body?: string; headers?: Record<string, string>; what: string },
  ): Promise<HttpResponse> {
    const target = new URL(url);
    const headers: Record<string, string> = { "User-Agent": USER_AGENT, ...options.headers };
    const cookie = this.jar.header(target.hostname);
    if (cookie) headers.Cookie = cookie;
    let body: string | undefined = options.body;
    if (options.json !== undefined) {
      body = JSON.stringify(options.json);
      headers["Content-Type"] ??= "application/json";
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new AppleUnreachableError(options.what, err);
    }
    for (const sc of res.headers.getSetCookie()) this.jar.store(target.hostname, sc);
    for (const [header, key] of Object.entries(HEADER_STATE)) {
      const v = res.headers.get(header);
      if (v) this.state[key] = v;
    }
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw new AppleUnreachableError(options.what, err);
    }
    let json: unknown;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    return { status: res.status, headers: res.headers, json, text };
  }
}
