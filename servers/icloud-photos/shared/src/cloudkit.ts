/**
 * CloudKit Web Services, the part every container shares: one database
 * (`/database/1/{container}/production/private`) reached with the iCloud
 * cookies a sign-in minted, and the error CloudKit answers with.
 *
 * ONE SIGN-IN READS EVERY CONTAINER. The cookies `accountLogin` sets on
 * `.icloud.com` are the web session itself, not a grant to one app, and
 * `ckdatabasews` is one host for all of them. So the Photos reads
 * (`com.apple.photos.cloud`) and the Notes reads (`com.apple.notes`) run on
 * the same sealed session, and a human signs in once for both.
 */
import { CLIENT_PARAMS } from "./apple.js";
import type { HttpClient } from "./http.js";

/** A CloudKit container this tree reads, and how its errors name it. */
export interface Container {
  /** `com.apple.photos.cloud`, `com.apple.notes`. */
  id: string;
  /** "iCloud Photos", "iCloud Notes": the start of every error it answers. */
  label: string;
  /** The `appName` Apple's `requestPCS` takes for this app's keys under Advanced Data Protection. */
  pcsApp: string;
}

export const PHOTOS_CONTAINER: Container = { id: "com.apple.photos.cloud", label: "iCloud Photos", pcsApp: "photos" };
export const NOTES_CONTAINER: Container = { id: "com.apple.notes", label: "iCloud Notes", pcsApp: "notes" };

/** CloudKit answered with an error. `code` is its `serverErrorCode`. */
export class CloudKitError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "CloudKitError";
  }

  /**
   * CloudKit refused the request's ORIGIN, not the session: a cookie request
   * with no `Origin` is `421 Missing validate token`, one from any origin but
   * iCloud.com's is `421 Invalid or missing Origin header`. Apple answers both
   * before it reads the cookies, so a good session gets them too. The read
   * still revives once (the first wording may also name a lapsed validate
   * cookie) and blames the headers only if the revived session is refused too.
   */
  get isOriginRefusal(): boolean {
    return this.status === 421 && /missing validate token|missing origin header/i.test(this.message);
  }

  /** The cookie session is no longer accepted. */
  get isAuth(): boolean {
    if (this.isOriginRefusal) return false;
    return this.status === 401 || this.status === 421 || this.code === "AUTHENTICATION_FAILED" || this.code === "AUTHENTICATION_REQUIRED";
  }

  /** The data is end-to-end encrypted and this web session has no keys for it. */
  get isAdp(): boolean {
    return this.code === "ZONE_NOT_FOUND" || /private db access disabled/i.test(this.message);
  }
}

export type Fields = Record<string, { value?: unknown; type?: string } | undefined>;

export interface CkRecord {
  recordName?: string;
  recordType?: string;
  fields?: Fields;
  /** CloudKit's own bookkeeping: epoch ms of the record's creation and last change. */
  created?: { timestamp?: number };
  modified?: { timestamp?: number };
  /** Set on a record `changes/zone` reports as deleted. */
  deleted?: boolean;
  /** CloudKit's optimistic-concurrency token: an update names the version it edits. */
  recordChangeTag?: string;
  /** Present on a record shared with other people. */
  share?: unknown;
  serverErrorCode?: string;
  reason?: string;
}

export const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

export const fieldValue = (fields: Fields | undefined, name: string): unknown => fields?.[name]?.value;
export const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** One container's private database. Sends only what its caller asks; nothing here knows a record type. */
export class CloudKitDatabase {
  readonly endpoint: string;

  constructor(
    private readonly http: HttpClient,
    ckdatabasewsUrl: string,
    readonly container: Container,
    private readonly clientId: string,
    private readonly dsid: string | undefined,
    /** iCloud.com's origin. CloudKit refuses a cookie request without it (`isOriginRefusal`). */
    private readonly origin: string,
  ) {
    this.endpoint = `${ckdatabasewsUrl.replace(/\/+$/, "")}/database/1/${container.id}/production/private`;
  }

  private url(path: string): string {
    const q = new URLSearchParams({
      ...CLIENT_PARAMS,
      clientId: this.clientId,
      ...(this.dsid ? { dsid: this.dsid } : {}),
      remapEnums: "true",
      getCurrentSyncToken: "true",
    });
    return `${this.endpoint}/${path}?${q}`;
  }

  async post(path: string, body: unknown, what: string): Promise<Record<string, unknown>> {
    const res = await this.http.request("POST", this.url(path), {
      body: JSON.stringify(body),
      headers: { "Content-Type": "text/plain", Accept: "application/json", Origin: this.origin, Referer: `${this.origin}/` },
      what,
    });
    const json = asRecord(res.json);
    const label = this.container.label;
    if (res.status !== 200 || !json) {
      const code = typeof json?.serverErrorCode === "string" ? json.serverErrorCode : undefined;
      const reason = typeof json?.reason === "string" ? json.reason : `HTTP ${res.status}`;
      throw new CloudKitError(res.status, code, `${label} answered ${res.status}${code ? ` ${code}` : ""}: ${reason}`);
    }
    return json;
  }

  /**
   * A lookup's records. A name CloudKit does not know (`NOT_FOUND`) is left
   * out; any other record-level error with no record type — Advanced Data
   * Protection's refusal, an auth failure — is the whole answer's error, so the
   * caller's revive and key request see it rather than a "not found".
   */
  lookedUp(json: Record<string, unknown>): CkRecord[] {
    const records = Array.isArray(json.records) ? (json.records as CkRecord[]) : [];
    const failed = records.find((r) => r.serverErrorCode && r.serverErrorCode !== "NOT_FOUND" && !r.recordType);
    if (failed) {
      throw new CloudKitError(200, failed.serverErrorCode, `${this.container.label} answered ${failed.serverErrorCode}: ${failed.reason ?? ""}`);
    }
    return records.filter((r) => r.recordType && !r.serverErrorCode);
  }

  /** The records of an answer; a record-level error with no record type is the whole answer's error. */
  recordsOf(json: Record<string, unknown>): CkRecord[] {
    const records = Array.isArray(json.records) ? (json.records as CkRecord[]) : [];
    const failed = records.find((r) => r.serverErrorCode && !r.recordType);
    if (failed) {
      throw new CloudKitError(200, failed.serverErrorCode, `${this.container.label} answered ${failed.serverErrorCode}: ${failed.reason ?? ""}`);
    }
    return records;
  }
}
