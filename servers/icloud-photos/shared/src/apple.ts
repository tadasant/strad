/**
 * Apple's identity service (`idmsa.apple.com/appleauth/auth`) and iCloud's
 * setup service (`setup.icloud.com/setup/ws/1`): sign in, answer a two-factor
 * code, trust the session, and turn a session token into iCloud cookies.
 *
 * This is iCloud.com's own web sign-in, as pyicloud and icloudpd reproduce it
 * (both MIT; neither is linked). Apple publishes no API for it, so every name
 * below — the widget key, the header set, the endpoints — is the browser's,
 * and Apple can change any of it. `HACKS.md` #183 is what that costs.
 *
 * TWO-FACTOR IS SMS ONLY. A browser asks a trusted device for a code over a
 * websocket "bridge" with its own signing protocol; this server does not
 * implement it. It asks Apple to text the code to the account's trusted phone
 * number instead (`PUT /verify/phone`), which Apple offers every account that
 * has one.
 */
import type { AppleEndpoints } from "./config.js";
import { USER_AGENT, type HttpClient, type HttpResponse } from "./http.js";
import { SrpClient, type SrpProtocol } from "./srp.js";

/** iCloud.com's widget key, a public constant of Apple's web client. */
export const WIDGET_KEY = "d39ba9916b7251055b22c7f910e2ea796ee65e98b2ddecea8f5dde8d9d1a815d";

/** The browser fingerprint header iCloud.com sends, as pyicloud sends it. */
const FD_CLIENT_INFO = JSON.stringify({ U: USER_AGENT, L: "en-US", Z: "GMT+00:00", V: "1.1", F: "" });

export const CLIENT_PARAMS = {
  clientBuildNumber: "2534Project66",
  clientMasteringNumber: "2534B22",
} as const;

/** Apple refused the sign-in itself. Not retryable without a human. */
export class AppleAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppleAuthError";
  }
}

/** Apple answered in a shape this server does not understand. */
export class AppleProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppleProtocolError";
  }
}

export interface TrustedPhone {
  id: number | string;
  nonFTEU?: boolean;
  /** Apple's masked form, e.g. "(•••) •••-••12". Safe to show. */
  masked?: string;
}

export interface AccountLoginData {
  dsid?: string;
  trusted: boolean;
  ckdatabasewsUrl?: string;
  termsUpdateNeeded: boolean;
  /** 2 for an account with two-factor authentication. */
  hsaVersion?: number;
}

export interface WebAccessState {
  /** Apple's name: iCloud Data Recovery Service disabled, i.e. Advanced Data Protection is on. */
  adp: boolean;
  /** Has a trusted device consented to this web session reading ADP data? */
  consented: boolean;
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

export class AppleClient {
  readonly authEndpoint: string;

  constructor(
    readonly http: HttpClient,
    private readonly endpoints: AppleEndpoints,
    readonly clientId: string,
  ) {
    this.authEndpoint = `${endpoints.idmsa}/appleauth/auth`;
  }

  private authHeaders(accept = "application/json, text/javascript"): Record<string, string> {
    const s = this.http.state;
    return {
      Accept: accept,
      "Content-Type": "application/json",
      Origin: this.endpoints.home,
      Referer: this.endpoints.idmsa,
      "X-Apple-FD-Client-Info": FD_CLIENT_INFO,
      "X-Apple-OAuth-Client-Id": WIDGET_KEY,
      "X-Apple-OAuth-Client-Type": "firstPartyAuth",
      "X-Apple-OAuth-Redirect-URI": this.endpoints.home,
      "X-Apple-OAuth-Require-Grant-Code": "true",
      "X-Apple-OAuth-Response-Mode": "web_message",
      "X-Apple-OAuth-Response-Type": "code",
      "X-Apple-OAuth-State": this.clientId,
      "X-Apple-Frame-Id": this.clientId,
      "X-Apple-Widget-Key": WIDGET_KEY,
      ...(s.scnt ? { scnt: s.scnt } : {}),
      ...(s.sessionId ? { "X-Apple-ID-Session-Id": s.sessionId } : {}),
      ...(s.authAttributes ? { "X-Apple-Auth-Attributes": s.authAttributes } : {}),
    };
  }

  private setupHeaders(): Record<string, string> {
    return {
      Accept: "application/json",
      Origin: this.endpoints.home,
      Referer: `${this.endpoints.home}/`,
    };
  }

  setupUrl(path: string, dsid?: string): string {
    const q = new URLSearchParams({ ...CLIENT_PARAMS, clientId: this.clientId, ...(dsid ? { dsid } : {}) });
    return `${this.endpoints.setup}/${path}?${q.toString()}`;
  }

  /**
   * SRP. Resolves `"signed_in"` when Apple accepted the password and the
   * trust token (no code needed), `"two_factor"` when it wants a code.
   */
  async signIn(appleId: string, password: string): Promise<"signed_in" | "two_factor"> {
    const q = new URLSearchParams({
      frame_id: this.clientId,
      skVersion: "7",
      iframeid: this.clientId,
      client_id: WIDGET_KEY,
      response_type: "code",
      redirect_uri: this.endpoints.home,
      response_mode: "web_message",
      state: this.clientId,
      authVersion: "latest",
    });
    const authorize = await this.http.request("GET", `${this.authEndpoint}/authorize/signin?${q}`, {
      headers: this.authHeaders("text/html"),
      what: "the sign-in page",
    });
    if (authorize.status >= 500) throw new AppleProtocolError(`Apple's sign-in page answered ${authorize.status}.`);

    const srp = new SrpClient(appleId);
    const init = await this.http.request("POST", `${this.authEndpoint}/signin/init`, {
      json: { a: srp.publicA, accountName: appleId, protocols: ["s2k", "s2k_fo"] },
      headers: this.authHeaders(),
      what: "the sign-in (init)",
    });
    if (init.status !== 200) throw this.signInRefusal(init, "init");
    const body = asRecord(init.json);
    const salt = typeof body?.salt === "string" ? Buffer.from(body.salt, "base64") : undefined;
    const B = typeof body?.b === "string" ? Buffer.from(body.b, "base64") : undefined;
    const iterations = typeof body?.iteration === "number" ? body.iteration : undefined;
    const protocol = body?.protocol;
    if (!salt || !B || !iterations || (protocol !== "s2k" && protocol !== "s2k_fo") || body?.c === undefined) {
      throw new AppleProtocolError("Apple's sign-in challenge was missing a field this server needs (salt, b, c, iteration, protocol).");
    }
    const { m1, m2 } = srp.respond({ password, salt, B, iterations, protocol: protocol as SrpProtocol });
    const trust = this.http.state.trustToken;
    const complete = await this.http.request("POST", `${this.authEndpoint}/signin/complete?isRememberMeEnabled=true`, {
      json: { accountName: appleId, c: body.c, m1, m2, rememberMe: true, trustTokens: trust ? [trust] : [] },
      headers: this.authHeaders(),
      what: "the sign-in (complete)",
    });
    if (complete.status === 200) return "signed_in";
    if (complete.status === 409) return "two_factor";
    throw this.signInRefusal(complete, "complete");
  }

  private signInRefusal(res: HttpResponse, step: string): Error {
    if (res.status === 401 || res.status === 400) {
      return new AppleAuthError(
        "Apple refused the Apple ID or password. Check ICLOUD_PHOTOS_APPLE_ID and ICLOUD_PHOTOS_PASSWORD in strad's console " +
          "(the Apple ID's own password — an app-specific password cannot sign in to iCloud.com).",
      );
    }
    if (res.status === 403) {
      return new AppleAuthError(
        "Apple refused the sign-in (403): the account may be locked, or Apple wants it signed in on iCloud.com in a browser first. " +
          "Sign in at https://www.icloud.com once, then try again.",
      );
    }
    if (res.status === 412) {
      return new AppleAuthError(
        "Apple wants the account repaired before a web sign-in (412), usually new terms or a security step. " +
          "Sign in at https://www.icloud.com in a browser, accept what it asks, then try again.",
      );
    }
    if (res.status >= 500) return new AppleProtocolError(`Apple's sign-in (${step}) answered ${res.status}; transient, retry later.`);
    return new AppleProtocolError(`Apple's sign-in (${step}) answered ${res.status}.`);
  }

  /** The trusted phone numbers Apple offers for a code, after a 409. */
  async trustedPhones(): Promise<TrustedPhone[]> {
    const res = await this.http.request("GET", this.authEndpoint, {
      headers: this.authHeaders("application/json"),
      what: "the two-factor options",
    });
    const body = asRecord(res.json);
    if (!body) throw new AppleProtocolError(`Apple's two-factor options answered ${res.status} without JSON.`);
    const phones: TrustedPhone[] = [];
    const add = (v: unknown) => {
      const r = asRecord(v);
      if (!r || (typeof r.id !== "number" && typeof r.id !== "string")) return;
      if (phones.some((p) => p.id === r.id)) return;
      phones.push({
        id: r.id,
        ...(typeof r.nonFTEU === "boolean" ? { nonFTEU: r.nonFTEU } : {}),
        ...(typeof r.numberWithDialCode === "string"
          ? { masked: r.numberWithDialCode }
          : typeof r.obfuscatedNumber === "string"
            ? { masked: r.obfuscatedNumber }
            : {}),
      });
    };
    add(body.trustedPhoneNumber);
    if (Array.isArray(body.trustedPhoneNumbers)) body.trustedPhoneNumbers.forEach(add);
    const verification = asRecord(body.phoneNumberVerification);
    if (verification) {
      add(verification.trustedPhoneNumber);
      if (Array.isArray(verification.trustedPhoneNumbers)) verification.trustedPhoneNumbers.forEach(add);
    }
    return phones;
  }

  private phonePayload(phone: TrustedPhone): Record<string, unknown> {
    return { id: phone.id, ...(phone.nonFTEU !== undefined ? { nonFTEU: phone.nonFTEU } : {}) };
  }

  /** Ask Apple to text a six-digit code to `phone`. */
  async requestSmsCode(phone: TrustedPhone): Promise<void> {
    const res = await this.http.request("PUT", `${this.authEndpoint}/verify/phone`, {
      json: { phoneNumber: this.phonePayload(phone), mode: "sms" },
      headers: this.authHeaders("application/json"),
      what: "the request for an SMS code",
    });
    if (res.status === 200 || res.status === 202 || res.status === 204) return;
    if (res.status === 423 || res.status === 429) {
      throw new AppleAuthError("Apple is refusing to send more codes for now (too many requests). Wait an hour and try again.");
    }
    throw new AppleProtocolError(`Apple answered ${res.status} to the request for an SMS code.`);
  }

  /** Answer the code. Resolves false when Apple says the code is wrong. */
  async verifySmsCode(phone: TrustedPhone, code: string): Promise<boolean> {
    const res = await this.http.request("POST", `${this.authEndpoint}/verify/phone/securitycode`, {
      json: { phoneNumber: this.phonePayload(phone), securityCode: { code }, mode: "sms" },
      headers: this.authHeaders("application/json"),
      what: "the code check",
    });
    if (res.status === 200 || res.status === 204) return true;
    // Apple accepts a code and still answers 409 (or 412 with a repair session);
    // the body's `securityCode.valid` is the real verdict.
    const valid = asRecord(asRecord(res.json)?.securityCode)?.valid === true;
    if ((res.status === 409 || res.status === 412) && valid) return true;
    if (res.status === 400 || res.status === 401 || res.status === 409) return false;
    throw new AppleProtocolError(`Apple answered ${res.status} to the code check.`);
  }

  /** Ask Apple to trust this session, which mints the long-lived trust token. */
  async trustSession(): Promise<void> {
    const res = await this.http.request("GET", `${this.authEndpoint}/2sv/trust`, {
      headers: this.authHeaders(),
      what: "the session trust",
    });
    if (res.status >= 400) throw new AppleProtocolError(`Apple answered ${res.status} when asked to trust the session.`);
  }

  /** Session token → iCloud cookies and the service map. */
  async accountLogin(): Promise<AccountLoginData> {
    const s = this.http.state;
    if (!s.sessionToken) throw new AppleProtocolError("No session token to log in to iCloud with.");
    const res = await this.http.request("POST", this.setupUrl("accountLogin"), {
      json: {
        accountCountryCode: s.accountCountry,
        dsWebAuthToken: s.sessionToken,
        extended_login: true,
        trustToken: s.trustToken ?? "",
      },
      headers: this.setupHeaders(),
      what: "the iCloud login",
    });
    if (res.status === 401 || res.status === 403 || res.status === 421) {
      throw new AppleAuthError(`iCloud refused the session token (${res.status}).`);
    }
    if (res.status !== 200) throw new AppleProtocolError(`iCloud's login answered ${res.status}.`);
    return parseLoginData(res.json);
  }

  /** Is the cookie session still good? Resolves null when it is not. */
  async validate(): Promise<AccountLoginData | null> {
    if (!this.http.jar.get("X-APPLE-WEBAUTH-TOKEN")) return null;
    const res = await this.http.request("POST", this.setupUrl("validate"), {
      body: "null",
      headers: this.setupHeaders(),
      what: "the session check",
    });
    if (res.status === 200) return parseLoginData(res.json);
    if (res.status === 401 || res.status === 403 || res.status === 421 || res.status === 450) return null;
    throw new AppleProtocolError(`iCloud's session check answered ${res.status}.`);
  }

  async webAccessState(dsid?: string): Promise<WebAccessState> {
    const res = await this.http.request("POST", this.setupUrl("requestWebAccessState", dsid), {
      headers: this.setupHeaders(),
      what: "the web-access check",
    });
    const body = asRecord(res.json);
    if (res.status !== 200 || !body) throw new AppleProtocolError(`iCloud's web-access check answered ${res.status}.`);
    return { adp: body.isICDRSDisabled === true, consented: body.isDeviceConsentedForPCS !== false };
  }

  /** Under ADP: ask a trusted device to approve this web session. Resolves whether a prompt was sent. */
  async requestDeviceConsent(dsid?: string): Promise<boolean> {
    const res = await this.http.request("POST", this.setupUrl("enableDeviceConsentForPCS", dsid), {
      headers: this.setupHeaders(),
      what: "the device-consent request",
    });
    return asRecord(res.json)?.isDeviceConsentNotificationSent === true;
  }

  /** Under ADP: fetch this session's keys to one app (`photos`, `notes`). Resolves Apple's status message. */
  async requestAppKeys(appName: string, dsid?: string): Promise<{ ok: boolean; message: string }> {
    const res = await this.http.request("POST", this.setupUrl("requestPCS", dsid), {
      json: { appName, derivedFromUserAction: true },
      headers: this.setupHeaders(),
      what: `the ${appName} key request`,
    });
    const body = asRecord(res.json);
    return {
      ok: body?.status === "success",
      message: typeof body?.message === "string" ? body.message : `HTTP ${res.status}`,
    };
  }
}

export function parseLoginData(json: unknown): AccountLoginData {
  const body = asRecord(json);
  if (!body) throw new AppleProtocolError("iCloud's login answered without JSON.");
  const dsInfo = asRecord(body.dsInfo);
  const dsidRaw = dsInfo?.dsid;
  const ck = asRecord(asRecord(body.webservices)?.ckdatabasews);
  return {
    ...(typeof dsidRaw === "string" || typeof dsidRaw === "number" ? { dsid: String(dsidRaw) } : {}),
    trusted: body.hsaTrustedBrowser === true,
    ...(typeof ck?.url === "string" ? { ckdatabasewsUrl: ck.url } : {}),
    termsUpdateNeeded: body.termsUpdateNeeded === true,
    ...(typeof dsInfo?.hsaVersion === "number" ? { hsaVersion: dsInfo.hsaVersion } : {}),
  };
}
