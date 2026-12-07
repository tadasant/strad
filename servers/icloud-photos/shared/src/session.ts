/**
 * The session's life: one Apple sign-in, shared by every CloudKit container
 * this tree reads (Photos and Notes).
 *
 * A HUMAN SIGNS IN ONCE; EVERYTHING AFTER IS SILENT. `startLogin` signs in
 * with the seeded password (SRP: the password itself never leaves) and, when
 * Apple wants a second factor, has it text a code to the account's trusted
 * phone. `submitCode` answers it and asks Apple to TRUST the session, which
 * mints a trust token Apple honours for about two months. From then on:
 *
 *   1. the iCloud cookies serve reads directly;
 *   2. when they lapse, the session token buys new ones (`accountLogin`);
 *   3. when that lapses, a fresh SRP sign-in presenting the trust token gets a
 *      new session token WITHOUT a code — at most once per ten minutes.
 *
 * Only when Apple refuses the trust token too does a read stop, with
 * `reauthRequired` recorded in the session so every instance stops asking
 * Apple (and nobody's phone is texted) until a human runs `start_login`.
 *
 * The Photos mount and the Notes mount each build one of these, over the SAME
 * sealed object (same key, same prefix), so a sign-in on either serves both.
 */
import { randomUUID } from "node:crypto";

import { AppleAuthError, AppleClient, type AccountLoginData } from "./apple.js";
import { CloudKitDatabase, CloudKitError, type Container } from "./cloudkit.js";
import { APPLE_ENDPOINTS, type AppleEndpoints, type ICloudPhotosConfig } from "./config.js";
import { AdpError, ArgError, BusyError, LoginStepError, NotSignedInError, ReauthRequiredError } from "./errors.js";
import { HttpClient, type FetchLike } from "./http.js";
import { logInfo, logWarning, redact, registerSecret } from "./logging.js";
import { SessionStore, type LoginRecord, type SessionRecord } from "./session-store.js";
import type { BlobStore } from "./state-store.js";

/** How long Apple's SMS challenge is worth answering. */
export const LOGIN_TTL_MS = 15 * 60_000;
export const MAX_CODE_ATTEMPTS = 3;
/** A session checked this recently is used without a check. */
export const VALIDATE_EVERY_MS = 10 * 60_000;
/** Silent re-sign-ins (with the trust token) are at most this frequent, across instances. */
export const SILENT_SIGNIN_EVERY_MS = 10 * 60_000;

export interface SessionOptions {
  config: ICloudPhotosConfig;
  blobs: BlobStore;
  /** Tests only. */
  endpoints?: AppleEndpoints;
  fetch?: FetchLike;
  now?: () => number;
}

export interface StatusReport {
  configured: true;
  apple_id: string;
  state: "signed_in" | "not_signed_in" | "code_sent" | "reauth_required" | "signed_in_as_other_apple_id";
  trusted_at?: string;
  trust_expires_around?: string;
  last_ok_at?: string;
  login_pending?: { phone?: string; started_at: string; expires_at: string };
  reauth_reason?: string;
  checked?: { ok: boolean; advanced_data_protection?: boolean; web_access_consented?: boolean; error?: string };
  next_step?: string;
}

interface Ready {
  record: SessionRecord;
  generation: string;
  http: HttpClient;
  apple: AppleClient;
  loadedAt: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const TRUST_DAYS = 60;

export class ICloudSession {
  private readonly store: SessionStore;
  private readonly endpoints: AppleEndpoints;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private ready: Ready | undefined;
  private readying: Promise<Ready> | undefined;
  private readonly keysRequestedAt = new Map<string, number>();

  constructor(private readonly options: SessionOptions) {
    this.store = new SessionStore(options.blobs, options.config.encryptionKey, options.config.prefix);
    this.endpoints = options.endpoints ?? APPLE_ENDPOINTS;
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
    registerSecret(options.config.password);
  }

  private get config(): ICloudPhotosConfig {
    return this.options.config;
  }

  /** The configured Apple ID: what a Notes write derives its fixed replica id from. */
  get appleId(): string {
    return this.config.appleId;
  }

  // ---- status -------------------------------------------------------------

  async status(check: boolean): Promise<StatusReport> {
    const [session, login] = await Promise.all([this.store.loadSession(), this.store.loadLogin()]);
    const report: StatusReport = { configured: true, apple_id: maskAppleId(this.config.appleId), state: "not_signed_in" };
    const s = session?.value;
    if (s && s.appleId !== this.config.appleId) {
      report.state = "signed_in_as_other_apple_id";
      report.next_step = "The stored session is for a different Apple ID than ICLOUD_PHOTOS_APPLE_ID. A human signs in again with start_login (admin slug).";
    } else if (s?.reauthRequired) {
      report.state = "reauth_required";
      report.reauth_reason = s.reauthRequired.reason;
    } else if (s) {
      report.state = "signed_in";
    }
    if (s?.trustedAt) {
      report.trusted_at = s.trustedAt;
      report.trust_expires_around = iso(Date.parse(s.trustedAt) + TRUST_DAYS * 86_400_000);
    }
    if (s?.lastOkAt) report.last_ok_at = s.lastOkAt;
    const l = login?.value;
    if (l && l.appleId === this.config.appleId) {
      const started = Date.parse(l.startedAt);
      if (this.now() - started < LOGIN_TTL_MS) {
        if (report.state !== "signed_in") report.state = "code_sent";
        report.login_pending = {
          ...(l.phone.masked ? { phone: l.phone.masked } : {}),
          started_at: l.startedAt,
          expires_at: iso(started + LOGIN_TTL_MS),
        };
      }
    }
    if (check && report.state === "signed_in") {
      try {
        const ready = await this.ensureReady(true);
        const access = await ready.apple.webAccessState(ready.record.dsid);
        report.checked = { ok: true, advanced_data_protection: access.adp, web_access_consented: access.consented };
      } catch (err) {
        report.checked = { ok: false, error: redact(err instanceof Error ? err.message : String(err)) };
        if (err instanceof ReauthRequiredError) report.state = "reauth_required";
      }
    }
    report.next_step ??=
      report.state === "signed_in"
        ? undefined
        : report.state === "code_sent"
          ? "Apple texted a code to the trusted phone. A human calls submit_login_code with it (admin slug)."
          : "A human signs in with start_login (admin slug), then submit_login_code with the code Apple texts.";
    if (report.next_step === undefined) delete report.next_step;
    return report;
  }

  // ---- sign-in ------------------------------------------------------------

  async startLogin(force: boolean): Promise<{ state: "signed_in" | "code_sent"; phone?: string; expires_at?: string; note?: string }> {
    const pending = await this.store.loadLogin();
    if (
      pending &&
      !force &&
      pending.value.appleId === this.config.appleId &&
      this.now() - Date.parse(pending.value.startedAt) < LOGIN_TTL_MS
    ) {
      throw new LoginStepError(
        `A code was already texted at ${pending.value.startedAt}${pending.value.phone.masked ? ` to ${pending.value.phone.masked}` : ""}. ` +
          "Answer it with submit_login_code, or call start_login with force: true to ask Apple for a new one.",
      );
    }
    const existing = await this.store.loadSession();
    const trustToken = existing?.value.appleId === this.config.appleId ? existing.value.headers.trustToken : undefined;
    const clientId = randomUUID().toLowerCase();
    const http = new HttpClient(this.fetchImpl, { state: trustToken ? { trustToken } : {} });
    const apple = new AppleClient(http, this.endpoints, clientId);
    const outcome = await apple.signIn(this.config.appleId, this.config.password);
    if (outcome === "signed_in") {
      const record = await this.finishSignIn(apple, clientId, existing?.value.trustedAt);
      await this.store.deleteLogin();
      return {
        state: "signed_in",
        note:
          "Apple accepted the stored trust without a code. " +
          (record.trustedAt ? `Trusted since ${record.trustedAt}.` : ""),
      };
    }
    const phones = await apple.trustedPhones();
    const phone = phones[0];
    if (!phone) {
      throw new LoginStepError(
        "Apple wants a two-factor code but offered no trusted phone number to text it to. This server only supports SMS codes: " +
          "add a trusted phone number to the Apple ID (Settings → [name] → Sign-In & Security → Two-Factor Authentication).",
      );
    }
    await apple.requestSmsCode(phone);
    const startedAt = iso(this.now());
    await this.store.saveLogin({
      v: 1,
      appleId: this.config.appleId,
      clientId,
      cookies: http.jar.snapshot(this.now()),
      headers: { ...http.state },
      phone,
      startedAt,
      attempts: 0,
    });
    logInfo("sign-in started; Apple texted a code");
    return {
      state: "code_sent",
      ...(phone.masked ? { phone: phone.masked } : {}),
      expires_at: iso(Date.parse(startedAt) + LOGIN_TTL_MS),
    };
  }

  async submitCode(code: string): Promise<{ state: "signed_in"; trusted_at: string; trust_expires_around: string; note?: string }> {
    const trimmed = code.replace(/\s+/g, "");
    if (!/^\d{6}$/.test(trimmed)) throw new ArgError("`code` must be the six digits Apple texted.");
    const pending = await this.store.loadLogin();
    if (!pending || pending.value.appleId !== this.config.appleId) {
      throw new LoginStepError("No sign-in is waiting for a code. Start one with start_login.");
    }
    const l: LoginRecord = pending.value;
    if (this.now() - Date.parse(l.startedAt) >= LOGIN_TTL_MS) {
      await this.store.deleteLogin();
      throw new LoginStepError("That sign-in expired (codes are good for 15 minutes here). Start again with start_login.");
    }
    const http = new HttpClient(this.fetchImpl, { cookies: l.cookies, state: l.headers });
    const apple = new AppleClient(http, this.endpoints, l.clientId);
    const accepted = await apple.verifySmsCode(l.phone, trimmed);
    if (!accepted) {
      const attempts = l.attempts + 1;
      if (attempts >= MAX_CODE_ATTEMPTS) {
        await this.store.deleteLogin();
        throw new LoginStepError("Apple refused the code three times. Start again with start_login for a new one.");
      }
      await this.store.saveLogin({ ...l, attempts, cookies: http.jar.snapshot(this.now()), headers: { ...http.state } });
      throw new LoginStepError(`Apple refused that code. ${MAX_CODE_ATTEMPTS - attempts} attempt(s) left on this one.`);
    }
    const trustedAt = iso(this.now());
    let record: SessionRecord;
    try {
      await apple.trustSession();
      record = await this.finishSignIn(apple, l.clientId, trustedAt);
    } catch (err) {
      // Apple has spent the code: answering it again would only burn an attempt.
      await this.store.deleteLogin();
      throw new LoginStepError(
        `Apple accepted the code but the sign-in did not complete (${err instanceof Error ? err.message : String(err)}). ` +
          "Start again with start_login.",
      );
    }
    await this.store.deleteLogin();
    logInfo("sign-in complete; session trusted");
    let note: string | undefined;
    try {
      const access = await apple.webAccessState(record.dsid);
      if (access.adp && !access.consented) {
        const sent = await apple.requestDeviceConsent(record.dsid);
        note =
          "Advanced Data Protection is on. " +
          (sent
            ? "Apple sent an approval prompt to the account's devices: approve it, then call get_status with check: true."
            : "Apple did not send an approval prompt; turn on Settings → [name] → iCloud → Access iCloud Data on the Web.");
      } else if (access.adp) {
        note = "Advanced Data Protection is on and this session is approved.";
      }
    } catch (err) {
      logWarning(`web-access check after sign-in failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return {
      state: "signed_in",
      trusted_at: record.trustedAt ?? trustedAt,
      trust_expires_around: iso(Date.parse(record.trustedAt ?? trustedAt) + TRUST_DAYS * 86_400_000),
      ...(note ? { note } : {}),
    };
  }

  async logout(): Promise<{ signed_out: true }> {
    await Promise.all([this.store.deleteSession(), this.store.deleteLogin()]);
    this.ready = undefined;
    return { signed_out: true };
  }

  /** accountLogin, then write the session. */
  private async finishSignIn(apple: AppleClient, clientId: string, trustedAt: string | undefined): Promise<SessionRecord> {
    const data = await this.accountLogin(apple);
    if (!data.trusted) {
      throw new LoginStepError("Apple signed in but did not trust the session, so it would ask for a code again within hours. Start again with start_login.");
    }
    const nowIso = iso(this.now());
    const record: SessionRecord = {
      v: 1,
      appleId: this.config.appleId,
      clientId,
      cookies: apple.http.jar.snapshot(this.now()),
      headers: { ...apple.http.state },
      ...(data.dsid ? { dsid: data.dsid } : {}),
      ...(data.ckdatabasewsUrl ? { ckdatabasewsUrl: data.ckdatabasewsUrl } : {}),
      ...(trustedAt ? { trustedAt } : {}),
      signedInAt: nowIso,
      lastOkAt: nowIso,
    };
    await this.store.saveSession(record);
    this.ready = undefined;
    return record;
  }

  private async accountLogin(apple: AppleClient): Promise<AccountLoginData> {
    const data = await apple.accountLogin();
    if (data.termsUpdateNeeded) {
      throw new AppleAuthError(
        "Apple wants new iCloud terms accepted before a web sign-in. Sign in at https://www.icloud.com in a browser, accept them, then try again.",
      );
    }
    if (!data.ckdatabasewsUrl) {
      throw new AppleAuthError("iCloud did not offer a CloudKit host (ckdatabasews) for this account, so nothing in iCloud can be read.");
    }
    return data;
  }

  // ---- a ready session ----------------------------------------------------

  private async ensureReady(forceCheck = false): Promise<Ready> {
    const cached = this.ready;
    if (cached && !forceCheck && this.now() - cached.loadedAt < 60_000) return cached;
    // A forced check never shares an unforced load already in flight: that one
    // may skip the revive the caller needs.
    if (forceCheck) return this.loadReady(true);
    if (!this.readying) {
      this.readying = this.loadReady(false).finally(() => {
        this.readying = undefined;
      });
    }
    return this.readying;
  }

  /** The checks every loaded session passes before it is used. */
  private usable(record: SessionRecord): SessionRecord {
    if (record.appleId !== this.config.appleId) {
      throw new NotSignedInError(
        "The stored session is for a different Apple ID than ICLOUD_PHOTOS_APPLE_ID. A human signs in again with start_login (admin slug).",
      );
    }
    if (record.reauthRequired) {
      throw new ReauthRequiredError(
        `Apple ended the trusted session (${record.reauthRequired.reason}, at ${record.reauthRequired.at}). ` +
          "A human signs in again: start_login, then submit_login_code with the code Apple texts.",
      );
    }
    return record;
  }

  private async loadReady(forceCheck: boolean): Promise<Ready> {
    const loaded = await this.store.loadSession();
    if (!loaded) {
      throw new NotSignedInError(
        "iCloud is not signed in. A human runs start_login on the admin slug, then submit_login_code with the code Apple texts.",
      );
    }
    let record = this.usable(loaded.value);
    let generation = loaded.generation;
    const http = new HttpClient(this.fetchImpl, { cookies: record.cookies, state: record.headers });
    const apple = new AppleClient(http, this.endpoints, record.clientId);
    const stale = !record.lastOkAt || this.now() - Date.parse(record.lastOkAt) > VALIDATE_EVERY_MS;
    if (forceCheck || stale || !record.ckdatabasewsUrl) {
      const revived = await this.revive(apple, record, generation);
      const { generation: afterStamp, ...refreshed } = revived;
      generation = afterStamp;
      const next: SessionRecord = {
        ...record,
        ...refreshed,
        cookies: http.jar.snapshot(this.now()),
        headers: { ...http.state },
        lastOkAt: iso(this.now()),
      };
      const written = await this.store.saveSession(next, generation);
      if (written === null) {
        // Another instance wrote a fresher session first: use its copy.
        this.ready = undefined;
        const again = await this.store.loadSession();
        if (!again) throw new NotSignedInError("iCloud was signed out while this call ran.");
        return this.build(this.usable(again.value), again.generation);
      }
      record = next;
      generation = written;
    }
    return this.build(record, generation, http, apple);
  }

  private build(record: SessionRecord, generation: string, http?: HttpClient, apple?: AppleClient): Ready {
    const h = http ?? new HttpClient(this.fetchImpl, { cookies: record.cookies, state: record.headers });
    const a = apple ?? new AppleClient(h, this.endpoints, record.clientId);
    if (!record.ckdatabasewsUrl) throw new NotSignedInError("The stored session has no CloudKit host. Sign in again with start_login.");
    const ready: Ready = {
      record,
      generation,
      http: h,
      apple: a,
      loadedAt: this.now(),
    };
    this.ready = ready;
    return ready;
  }

  /**
   * Bring the cookies back to life, cheapest first: are they still good; does
   * the session token buy new ones; does a code-free SRP with the trust token.
   * Resolves the fields to update and the generation to write them against.
   *
   * THE SILENT SIGN-IN IS CLAIMED BEFORE IT RUNS. `silentSignInAt` is written,
   * conditional on the generation this process read, before Apple is sent the
   * password: an instance that loses that race does not sign in, and a sign-in
   * that FAILS still counts against the ten-minute budget. A refused password
   * records `reauthRequired`, so a stale password is tried once — never in a
   * loop that would get the Apple ID locked.
   */
  private async revive(
    apple: AppleClient,
    record: SessionRecord,
    generation: string,
  ): Promise<Partial<SessionRecord> & { generation: string }> {
    const valid = await apple.validate();
    if (valid?.trusted && valid.ckdatabasewsUrl) {
      return { ckdatabasewsUrl: valid.ckdatabasewsUrl, ...(valid.dsid ? { dsid: valid.dsid } : {}), generation };
    }
    try {
      const data = await this.accountLogin(apple);
      if (data.trusted) return { ckdatabasewsUrl: data.ckdatabasewsUrl!, ...(data.dsid ? { dsid: data.dsid } : {}), generation };
    } catch (err) {
      if (!(err instanceof AppleAuthError)) throw err;
    }
    const last = record.silentSignInAt ?? record.signedInAt;
    if (last && this.now() - Date.parse(last) < SILENT_SIGNIN_EVERY_MS) {
      throw new ReauthRequiredError(
        "iCloud refused the session and a silent sign-in already ran in the last ten minutes. Retry later; if it persists, " +
          "a human signs in again with start_login (admin slug).",
      );
    }
    const stamped: SessionRecord = { ...record, silentSignInAt: iso(this.now()) };
    const claimed = await this.store.saveSession(stamped, generation);
    if (claimed === null) {
      this.ready = undefined;
      throw new BusyError("Another instance is refreshing the iCloud session right now. Retry the call in a few seconds.");
    }
    logInfo("session lapsed; signing in again with the trust token");
    let outcome: "signed_in" | "two_factor";
    try {
      outcome = await apple.signIn(this.config.appleId, this.config.password);
    } catch (err) {
      if (err instanceof AppleAuthError) {
        await this.stopReads(stamped, claimed, `Apple refused the silent sign-in: ${err.message}`);
      }
      throw err;
    }
    if (outcome === "two_factor") {
      const reason = "Apple asked for a new two-factor code";
      await this.stopReads(stamped, claimed, reason);
      throw new ReauthRequiredError(
        `${reason}: the trusted session has ended (Apple's trust lasts about two months). ` +
          "A human signs in again: start_login, then submit_login_code with the code Apple texts.",
      );
    }
    const data = await this.accountLogin(apple);
    return {
      ckdatabasewsUrl: data.ckdatabasewsUrl!,
      ...(data.dsid ? { dsid: data.dsid } : {}),
      signedInAt: iso(this.now()),
      generation: claimed,
    };
  }

  /** Record `reauthRequired` — only over the copy this process claimed, never over a newer sign-in or a logout. */
  private async stopReads(record: SessionRecord, generation: string, reason: string): Promise<void> {
    await this.store.saveSession({ ...record, reauthRequired: { at: iso(this.now()), reason } }, generation);
    this.ready = undefined;
  }
  /**
   * Run a read against one container; on an auth failure, revive once and
   * retry; on an Advanced Data Protection refusal, ask for this session's keys
   * to that app once and retry.
   */
  async withDatabase<T>(container: Container, run: (db: CloudKitDatabase) => Promise<T>): Promise<T> {
    const open = (r: Ready) =>
      new CloudKitDatabase(r.http, r.record.ckdatabasewsUrl!, container, r.record.clientId, r.record.dsid, this.endpoints.home);
    let ready = await this.ensureReady();
    try {
      return await run(open(ready));
    } catch (err) {
      if (!(err instanceof CloudKitError)) throw err;
      if (err.isAuth || err.isOriginRefusal) {
        // An Origin refusal is revived too: Apple's "Missing validate token"
        // may also name a lapsed validate cookie, and a revive that `validate`
        // answers costs one request and texts nobody.
        this.ready = undefined;
        ready = await this.ensureReady(true);
        try {
          return await run(open(ready));
        } catch (again) {
          if (again instanceof CloudKitError && again.isOriginRefusal) {
            // The session just revived and Apple still refuses the request's
            // shape: the headers are at fault, not the sign-in.
            throw new CloudKitError(
              again.status,
              again.code,
              `${again.message}. The session was re-checked and is fine; CloudKit refused this server's request headers ` +
                "(its Origin), so signing in again will not help. This is a fault in this server.",
            );
          }
          throw again;
        }
      }
      if (err.isAdp) {
        // A read never prompts the owner's devices: that is submit_login_code's
        // job. It may ask Apple for this session's keys to the app, at most
        // once a minute per process and app, which sends no prompt.
        const last = this.keysRequestedAt.get(container.pcsApp) ?? -Infinity;
        if (this.now() - last >= 60_000) {
          this.keysRequestedAt.set(container.pcsApp, this.now());
          const keys = await ready.apple.requestAppKeys(container.pcsApp, ready.record.dsid);
          if (keys.ok) return run(open(ready));
        }
        throw new AdpError(
          `${container.label} is end-to-end encrypted on this account (Advanced Data Protection) and this web session has no keys for it. ` +
            "Turn on Settings → [name] → iCloud → Access iCloud Data on the Web, then a human signs in again with start_login and " +
            "submit_login_code (admin slug) and approves the prompt Apple sends to the account's devices.",
        );
      }
      throw err;
    }
  }
}

/** "t•••@example.com": enough to tell which account, not the address. */
export function maskAppleId(id: string): string {
  const at = id.indexOf("@");
  if (at > 0) return `${id[0]}•••${id.slice(at)}`;
  return id.length > 2 ? `•••${id.slice(-2)}` : "•••";
}
