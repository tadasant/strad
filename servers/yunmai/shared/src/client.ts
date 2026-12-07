/**
 * The Yunmai cloud, spoken the way the YUNMAI Android app (com.yunmai.scaleen,
 * 3.10) speaks it. Yunmai documents none of this; every name below was read out
 * of that app's own code, and `README.md` says where.
 *
 * SIGNING IN
 *   1. GET  intaccount …/user/prelogin.json  → `data.pubKey`, a base64 RSA public key.
 *   2. POST intaccount …/user/login.d        (form) `userName` base64, `password`
 *      RSA/ECB/PKCS1 under that key and base64, `loginType` 2 for an email
 *      address or 1 for a phone number, `regionId` 0, `versionCode` 3.
 *      → `data.userinfo`: `userId`, `accessToken`, `refreshToken`.
 *
 * EVERY CALL carries what the app's interceptor adds: an `accessToken` header,
 * and `userId`, `code`, `lang` and `signVersion=3` beside its own parameters.
 * `code` is the current minute's epoch milliseconds divided by 100,000 and
 * multiplied by 100 — a timestamp, not a secret. The app's native request
 * signature (`ClientConfigJNI.getSignValue`) is attached only to requests
 * marked `Issign`/`IssignV1`, and neither sign-in nor the weight list is.
 *
 * A TOKEN EXPIRES. `result.code` 131 or 132 means the access token is no
 * longer good: the client refreshes it (POST intaccount …/auth/token.d with the
 * refresh token), and if the refresh is refused (133) or fails, signs in
 * again, once. A second rejection is an error.
 *
 * NOTHING HERE WRITES. The only POSTs are the sign-in and the token refresh.
 */

import { constants, createHash, createPublicKey, publicEncrypt } from "node:crypto";

import type { YunmaiConfig } from "./config.js";

export const ACCOUNT_BASE = "https://intaccount.iyunmai.com/api/android/";
export const DATA_BASE = "https://intdata.iyunmai.com/api/android/";
export const USER_AGENT = "yunmai_android";
export const REQUEST_TIMEOUT_MS = 20_000;

/** How long a refused sign-in is remembered: no account is signed in to on every call with a wrong password. */
export const SIGN_IN_BACKOFF_MS = 5 * 60_000;

/** Yunmai's `result.code`s this client acts on. Anything else non-zero is an error. */
export const RESULT = { ok: 0, wrongCredentials: 107, tokenInvalid: 131, tokenExpired: 132, refreshRejected: 133 } as const;

/** Yunmai answered, and said no. `code` is its `result.code`. */
export class YunmaiApiError extends Error {
  constructor(
    readonly code: number | null,
    message: string,
  ) {
    super(message);
    this.name = "YunmaiApiError";
  }
}

interface Envelope {
  result?: { code?: number; msg?: string; msgen?: string; msgcn?: string };
  data?: unknown;
}

/** The app's `code`: this minute's epoch ms, /100,000, ×100. */
export function requestCode(now: number): string {
  return String(Math.floor(Math.floor(now / 60_000) * 60_000 / 100_000) * 100);
}

/** `data` is sometimes an object and sometimes a JSON string holding one. */
function dataObject(data: unknown): Record<string, unknown> {
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return data && typeof data === "object" ? (data as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return v === undefined || v === null ? "" : String(v);
}

export interface Session {
  userId: string;
  accessToken: string;
  refreshToken: string;
}

export interface YunmaiClient {
  /** The weigh-in rows since `startTime` (epoch seconds), as Yunmai sends them. */
  listWeightRows(startTime: number): Promise<Record<string, unknown>[]>;
}

export interface ClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

/**
 * One account's session, shared by every call this process makes: a token is
 * reused until Yunmai refuses it, and two calls that both need a sign-in share
 * one. Keyed on the credentials, so a changed password signs in afresh.
 */
const sessions = new Map<string, { session?: Session; pending?: Promise<Session>; refused?: { at: number; error: YunmaiApiError } }>();

/** For tests: forget every session. */
export function resetSessions(): void {
  sessions.clear();
}

export function createClient(config: YunmaiConfig, options: ClientOptions = {}): YunmaiClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  // A digest, so the process does not hold the password a second time as a map key.
  const key = createHash("sha256").update(`${config.loginType}\0${config.username}\0${config.password}`).digest("hex");
  const slot = sessions.get(key) ?? {};
  sessions.set(key, slot);

  async function request(url: string, init: RequestInit = {}): Promise<Envelope> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...init,
        headers: { "User-Agent": USER_AGENT, ...(init.headers as Record<string, string> | undefined) },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const why = err instanceof Error && err.name === "TimeoutError" ? `no answer in ${timeoutMs / 1000}s` : err instanceof Error ? err.message : String(err);
      throw new YunmaiApiError(null, `Yunmai could not be reached (${new URL(url).host}): ${why}.`);
    }
    const text = await response.text();
    if (!response.ok) throw new YunmaiApiError(null, `Yunmai answered HTTP ${response.status} for ${new URL(url).pathname}.`);
    try {
      return JSON.parse(text) as Envelope;
    } catch {
      throw new YunmaiApiError(null, `Yunmai answered ${new URL(url).pathname} with something that is not JSON: ${text.slice(0, 120)}`);
    }
  }

  const codeOf = (e: Envelope) => (typeof e.result?.code === "number" ? e.result.code : null);
  const messageOf = (e: Envelope) => e.result?.msg || e.result?.msgen || e.result?.msgcn || "no message";

  function common(userId?: string): Record<string, string> {
    return { ...(userId ? { userId } : {}), code: requestCode(now()), lang: "2", signVersion: "3" };
  }

  async function signIn(): Promise<Session> {
    const pre = await request(`${ACCOUNT_BASE}user/prelogin.json?${new URLSearchParams({ versionCode: "3", ...common() })}`);
    const pubKey = str(dataObject(pre.data).pubKey);
    if (codeOf(pre) !== RESULT.ok || !pubKey) {
      throw new YunmaiApiError(codeOf(pre), `Yunmai's sign-in step 1 (prelogin) gave no key: ${messageOf(pre)}.`);
    }
    let password: string;
    try {
      const key = createPublicKey({ key: Buffer.from(pubKey, "base64"), format: "der", type: "spki" });
      password = publicEncrypt({ key, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(config.password)).toString("base64");
    } catch (err) {
      throw new YunmaiApiError(null, `Yunmai's sign-in key could not be used: ${err instanceof Error ? err.message : String(err)}.`);
    }
    const body = new URLSearchParams({
      versionCode: "3",
      loginType: String(config.loginType),
      regionId: "0",
      userName: Buffer.from(config.username).toString("base64"),
      password,
      ...common(),
    });
    const res = await request(`${ACCOUNT_BASE}user/login.d`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (codeOf(res) !== RESULT.ok) {
      const hint =
        codeOf(res) === RESULT.wrongCredentials
          ? " Check YUNMAI_USERNAME and YUNMAI_PASSWORD against what the app signs in with; an account made through Google, Apple or Facebook has no password until one is set in the app."
          : "";
      const refused = new YunmaiApiError(codeOf(res), `Yunmai refused the sign-in: ${messageOf(res)} (code ${codeOf(res)}).${hint}`);
      if (codeOf(res) === RESULT.wrongCredentials) slot.refused = { at: now(), error: refused };
      throw refused;
    }
    const user = dataObject(dataObject(res.data).userinfo);
    const session = { userId: str(user.userId), accessToken: str(user.accessToken), refreshToken: str(user.refreshToken) };
    if (!session.userId || !session.accessToken) {
      throw new YunmaiApiError(null, "Yunmai accepted the sign-in but sent no user id or access token.");
    }
    return session;
  }

  /** The session, signing in only when there is none and none is on its way. */
  function current(): Promise<Session> {
    if (slot.session) return Promise.resolve(slot.session);
    if (slot.refused && now() - slot.refused.at < SIGN_IN_BACKOFF_MS) {
      const e = slot.refused.error;
      return Promise.reject(new YunmaiApiError(e.code, `${e.message} Not retried for ${SIGN_IN_BACKOFF_MS / 60_000} minutes after a refusal.`));
    }
    slot.pending ??= signIn()
      .then((s) => (slot.session = s))
      .finally(() => (slot.pending = undefined));
    return slot.pending;
  }

  /** A fresh access token from the refresh token; null when Yunmai will not give one. */
  async function refresh(session: Session): Promise<Session | null> {
    if (!session.refreshToken) return null;
    try {
      const res = await request(`${ACCOUNT_BASE}auth/token.d`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        // The app's TokenInterceptor#e sends exactly these three, with `code` as raw epoch ms.
        body: new URLSearchParams({ refreshToken: session.refreshToken, code: String(now()), signVersion: "3" }),
      });
      const data = dataObject(res.data);
      const token = str(data.accessToken);
      if (codeOf(res) !== RESULT.ok || !token) return null;
      // Keep a rotated refresh token if Yunmai sends one; the app reads only the access token.
      return { ...session, accessToken: token, refreshToken: str(data.refreshToken) || session.refreshToken };
    } catch {
      return null;
    }
  }

  /** A GET with the session's token; refreshes, then signs in again, on an expired token. */
  async function get(base: string, path: string, params: Record<string, string>): Promise<Envelope> {
    const send = (s: Session) =>
      request(`${base}${path}?${new URLSearchParams({ ...params, ...common(s.userId) })}`, { headers: { accessToken: s.accessToken } });
    const expired = (e: Envelope) => codeOf(e) === RESULT.tokenInvalid || codeOf(e) === RESULT.tokenExpired;

    let session = await current();
    let res = await send(session);
    if (!expired(res)) return res;
    const refreshed = await refresh(session);
    if (refreshed) {
      slot.session = session = refreshed;
      res = await send(session);
      if (!expired(res)) return res;
    }
    // The refresh was refused, or its token was too: sign in again, once.
    if (slot.session === session) slot.session = undefined;
    session = await current();
    res = await send(session);
    if (expired(res)) {
      slot.session = undefined;
      throw new YunmaiApiError(codeOf(res), `Yunmai refused a token it had just issued: ${messageOf(res)}.`);
    }
    return res;
  }

  return {
    async listWeightRows(startTime) {
      const session = await current();
      const res = await get(DATA_BASE, "scale/list.json", {
        startTime: String(Math.max(0, Math.floor(startTime))),
        userid: session.userId,
        versionCode: "2",
      });
      if (codeOf(res) !== RESULT.ok) {
        throw new YunmaiApiError(codeOf(res), `Yunmai would not list weigh-ins: ${messageOf(res)} (code ${codeOf(res)}).`);
      }
      const rows = dataObject(res.data).rows;
      return Array.isArray(rows) ? rows.filter((r): r is Record<string, unknown> => !!r && typeof r === "object") : [];
    },
  };
}
