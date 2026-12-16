/**
 * A fake Apple, as a `fetch`: the identity service with the SERVER half of
 * SRP-6a (it holds only a verifier, never the password), the setup service,
 * CloudKit's Photos database, and the signed-media host. Every request is
 * logged so a test can assert what was — and was not — sent.
 *
 * Hosts: idmsa.test, setup.icloud.test, p01-ckdatabasews.icloud.test (the
 * iCloud cookies are `Domain=.icloud.test`, so the jar's domain matching is
 * exercised), and cvws.icloud-content.com for media, so the real host
 * allow-list applies.
 */
import { randomBytes } from "node:crypto";

import { computeX, derivePassword, g, hNxorG, k, modPow, N, pad, sha256, toBigInt, toBytes } from "../src/srp.js";

export const ENDPOINTS = {
  idmsa: "https://idmsa.test",
  setup: "https://setup.icloud.test/setup/ws/1",
  home: "https://www.icloud.test",
};
const CKDB = "https://p01-ckdatabasews.icloud.test:443";
const NOTES_BASE = "/database/1/com.apple.notes/production/private";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

export interface FakeFolder {
  id: string;
  name?: string;
  parentId?: string;
  /** The folder is the root of a CloudKit share. */
  shared?: boolean;
}

export interface FakeNote {
  id: string;
  title: string;
  snippet?: string;
  folder: string;
  createdAt: number;
  modifiedAt: number;
  /** CloudKit's `TextDataEncrypted` value: base64 of gzipped protobuf (see note-proto.ts). */
  body?: string;
  pinned?: boolean;
  locked?: boolean;
  attachments?: string[];
  /** Leave the ModificationDate field off: the record's own `modified` is the time. */
  noModificationDate?: boolean;
  /** Shared with other people: the record carries a `share`. */
  shared?: boolean;
  /** Raw extra fields, as CloudKit would return them. */
  extraFields?: Record<string, { value: unknown; type: string }>;
}
const MEDIA = "https://cvws.icloud-content.com";

export interface FakePhoto {
  asset: string;
  master: string;
  takenAt: number;
  addedAt: number;
  filename: string;
  itemType?: string;
  hidden?: boolean;
  deleted?: boolean;
  favorite?: boolean;
  albums?: string[];
  live?: boolean;
  edited?: boolean;
  /** Declared rendition sizes; default small. */
  mediumSize?: number;
  /** Serve this instead of a JPEG for the medium rendition. */
  mediumBytes?: Buffer;
  timeZoneOffset?: number;
  /** A video's length as CloudKit stores it on the asset: MILLISECONDS. */
  durationMs?: number;
  /** Apple made no medium rendition (a screenshot can carry only a thumb). */
  noMedium?: boolean;
  /** The original's UTI and bytes; default a HEIC the server must never download. */
  originalType?: string;
  originalBytes?: Buffer;
  /** The video files Apple keeps beside the original, on the master. */
  videos?: Array<"Small" | "Med" | "Full">;
  /** The same on the asset: the owner edited the video. */
  editedVideos?: Array<"Small" | "Med" | "Full">;
  /** CloudKit leaves the original's `size` out. */
  originalSizeUnknown?: boolean;
}

export interface LoggedRequest {
  method: string;
  url: string;
  host: string;
  path: string;
  body: string;
  headers: Record<string, string>;
}

export const JPEG = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag, "utf8")]);

/** What the media host serves for a video file: told apart by name. */
export const MOVIE = (name: string) => Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypqt  "), Buffer.from(name, "utf8")]);

export class FakeApple {
  /** Answer every media request with this status. */
  mediaStatus = 200;
  /** Refuse the connection, or cut the body off part-way. */
  mediaFault?: "network" | "cut";
  /** Where Apple's signed links point. */
  mediaBase = MEDIA;
  readonly appleId = "tadas@example.com";
  password = "correct horse battery staple";
  readonly salt = randomBytes(16);
  readonly iterations = 1000;
  protocol: "s2k" | "s2k_fo" = "s2k";
  readonly log: LoggedRequest[] = [];
  /** Every ORIGINAL the server downloaded: a HEIC or a movie must never be one. */
  readonly originalDownloads: string[] = [];

  photos: FakePhoto[] = [];
  albums: Array<{ id: string; name: string; type: number; deleted?: boolean; parentId?: string }> = [];

  /** Every SMS "sent": the code. */
  readonly texts: string[] = [];
  /** Answer a correct code with 409 + securityCode.valid, as Apple sometimes does. */
  acceptWith409 = false;
  /** Make a trust token stop working. */
  revokedTrust = new Set<string>();
  adp = false;
  adpConsented = true;
  pcsGranted = false;
  /** Answer signin/complete with a 500. */
  failSignInWith500 = false;
  /** Answer 2sv/trust with a 500. */
  failTrust = false;
  /** The album index keeps hidden items (Apple's excludes only deleted ones). */
  hiddenInAlbums = false;
  /** Count of enableDeviceConsentForPCS requests (each is a prompt on the owner's devices). */
  consentPrompts = 0;
  /** The `Origin` of every cookie-carrying CloudKit request, in order (undefined when absent). */
  ckdbOrigins: Array<string | undefined> = [];
  /** The one Origin CloudKit accepts a cookie request from. A test moves it to make Apple refuse ours. */
  ckdbAllowedOrigin = ENDPOINTS.home;
  /** The `appName` of every requestPCS, in order. */
  readonly pcsApps: string[] = [];
  /** Count of signin/complete requests. */
  signIns = 0;

  private srp = new Map<string, { A: bigint; b: bigint; B: bigint; accountName: string }>();
  private sessionTokens = new Map<string, { trusted: boolean }>();
  private trustTokens = new Set<string>();
  private webauth = new Set<string>();
  private pendingCode: string | undefined;
  private counter = 0;

  constructor() {}

  private get verifier(): bigint {
    return modPow(g, computeX(this.salt, derivePassword(this.password, this.salt, this.iterations, this.protocol)), N);
  }

  /** Every iCloud cookie stops working (they lapse within hours on the real thing). */
  expireCookies(): void {
    this.webauth.clear();
  }

  /** Session tokens lapse too: only a trust-token SRP gets a new one. */
  expireSessionTokens(): void {
    this.sessionTokens.clear();
    this.webauth.clear();
  }

  revokeAllTrust(): void {
    for (const t of this.trustTokens) this.revokedTrust.add(t);
    this.expireSessionTokens();
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const headers: Record<string, string> = {};
    new Headers(init.headers as HeadersInit).forEach((v, key) => (headers[key] = v));
    const body = typeof init.body === "string" ? init.body : "";
    this.log.push({ method: init.method ?? "GET", url, host: u.hostname, path: u.pathname, body, headers });
    if (u.hostname === "idmsa.test") return this.idmsa(u, init.method ?? "GET", headers, body);
    if (u.hostname === "setup.icloud.test") return this.setup(u, headers, body);
    if (u.hostname === "p01-ckdatabasews.icloud.test") return this.ckdb(u, headers, body);
    if (u.hostname === "cvws.icloud-content.com") return this.media(u, headers);
    throw new TypeError(`fetch failed: unknown host ${u.hostname}`);
  };

  // ---- identity -----------------------------------------------------------

  private idmsa(u: URL, method: string, h: Record<string, string>, body: string): Response {
    const p = u.pathname;
    if (p === "/appleauth/auth/authorize/signin") {
      return reply(200, "<html></html>", { "set-cookie": ["aasp=AASP1; Domain=idmsa.test; Path=/; Secure"] });
    }
    if (p === "/appleauth/auth/signin/init") {
      const j = JSON.parse(body) as { a: string; accountName: string };
      if (j.accountName !== this.appleId) return json(401, { serviceErrors: [{ code: "-20101" }] });
      const A = toBigInt(Buffer.from(j.a, "base64"));
      const b = toBigInt(randomBytes(32));
      const B = (k * this.verifier + modPow(g, b, N)) % N;
      const c = `c-${++this.counter}`;
      this.srp.set(c, { A, b, B, accountName: j.accountName });
      return json(200, {
        iteration: this.iterations,
        salt: this.salt.toString("base64"),
        protocol: this.protocol,
        b: toBytes(B).toString("base64"),
        c,
      });
    }
    if (p === "/appleauth/auth/signin/complete") {
      this.signIns++;
      if (this.failSignInWith500) return json(503, {});
      const j = JSON.parse(body) as { accountName: string; c: string; m1: string; m2: string; trustTokens: string[] };
      const s = this.srp.get(j.c);
      if (!s) return json(400, {});
      this.srp.delete(j.c);
      const v = this.verifier;
      const uu = toBigInt(sha256(pad(toBytes(s.A)), pad(toBytes(s.B))));
      const S = modPow((s.A * modPow(v, uu, N)) % N, s.b, N);
      const K = sha256(toBytes(S));
      const M1 = sha256(hNxorG(), sha256(Buffer.from(s.accountName, "utf8")), this.salt, toBytes(s.A), toBytes(s.B), K);
      const M2 = sha256(toBytes(s.A), M1, K);
      if (j.m1 !== M1.toString("base64") || j.m2 !== M2.toString("base64")) {
        return json(401, { serviceErrors: [{ code: "-20101", message: "Your Apple ID or password was incorrect." }] });
      }
      const trusted = (j.trustTokens ?? []).some((t) => this.trustTokens.has(t) && !this.revokedTrust.has(t));
      const token = `sess-${++this.counter}-${"x".repeat(8)}`;
      this.sessionTokens.set(token, { trusted });
      const common = {
        scnt: `scnt-${this.counter}`,
        "x-apple-id-session-id": `sid-${this.counter}`,
        "x-apple-session-token": token,
        "x-apple-id-account-country": "USA",
      };
      if (trusted) return json(200, { authType: "hsa2" }, common);
      return json(409, { authType: "hsa2" }, common);
    }
    if (p === "/appleauth/auth" && method === "GET") {
      if (!h.scnt) return json(401, {});
      return json(200, {
        trustedPhoneNumbers: [{ id: 1, numberWithDialCode: "+1 (•••) •••-••12", pushMode: "sms", nonFTEU: false }],
        mode: "sms",
      });
    }
    if (p === "/appleauth/auth/verify/phone" && method === "PUT") {
      const code = String(100000 + Math.floor(Math.random() * 900000));
      this.pendingCode = code;
      this.texts.push(code);
      return json(200, { trustedPhoneNumber: { id: 1 } });
    }
    if (p === "/appleauth/auth/verify/phone/securitycode") {
      const j = JSON.parse(body) as { securityCode: { code: string } };
      if (this.pendingCode && j.securityCode.code === this.pendingCode) {
        this.pendingCode = undefined;
        return this.acceptWith409 ? json(409, { securityCode: { valid: true } }) : json(204, "");
      }
      return json(400, { securityCode: { valid: false }, serviceErrors: [{ code: "-21669" }] });
    }
    if (p === "/appleauth/auth/2sv/trust") {
      if (this.failTrust) return json(500, {});
      const trust = `trust-${++this.counter}-${"y".repeat(8)}`;
      this.trustTokens.add(trust);
      const token = `sess-trusted-${this.counter}`;
      this.sessionTokens.set(token, { trusted: true });
      return json(204, "", { "x-apple-session-token": token, "x-apple-twosv-trust-token": trust });
    }
    return json(404, {});
  }

  // ---- setup --------------------------------------------------------------

  private loginData(trusted: boolean) {
    return {
      dsInfo: { dsid: "123456789", hsaVersion: 2 },
      hsaTrustedBrowser: trusted,
      webservices: { ckdatabasews: { url: CKDB, status: "active" } },
    };
  }

  private cookieOk(h: Record<string, string>): boolean {
    const m = /X-APPLE-WEBAUTH-TOKEN=([^;]+)/.exec(h.cookie ?? "");
    return !!m && this.webauth.has(m[1]!);
  }

  private setup(u: URL, h: Record<string, string>, body: string): Response {
    const p = u.pathname.replace("/setup/ws/1", "");
    if (p === "/accountLogin") {
      const j = JSON.parse(body) as { dsWebAuthToken: string };
      const s = this.sessionTokens.get(j.dsWebAuthToken);
      if (!s) return json(421, { error: "Invalid token" });
      const cookie = `webauth-${++this.counter}`;
      this.webauth.add(cookie);
      return json(200, this.loginData(s.trusted), {
        "set-cookie": [
          `X-APPLE-WEBAUTH-TOKEN=${cookie}; Domain=.icloud.test; Path=/; Secure; HttpOnly`,
          `X-APPLE-WEBAUTH-USER="v=1:s=0:d=123456789"; Domain=.icloud.test; Path=/; Secure`,
        ],
      });
    }
    if (p === "/validate") {
      if (!this.cookieOk(h)) return json(421, { error: "Missing X-APPLE-WEBAUTH-TOKEN cookie" });
      return json(200, this.loginData(true));
    }
    if (!this.cookieOk(h)) return json(421, {});
    if (p === "/requestWebAccessState") return json(200, { isICDRSDisabled: this.adp, isDeviceConsentedForPCS: this.adpConsented });
    if (p === "/enableDeviceConsentForPCS") this.consentPrompts++;
    if (p === "/enableDeviceConsentForPCS") return json(200, { isDeviceConsentNotificationSent: true });
    if (p === "/requestPCS") {
      this.pcsApps.push(String((JSON.parse(body || "{}") as { appName?: string }).appName));
      if (this.adp && this.adpConsented) {
        this.pcsGranted = true;
        return json(200, { status: "success", message: "" });
      }
      return json(200, { status: "failure", message: "Requested the device to upload cookies." });
    }
    return json(404, {});
  }

  // ---- CloudKit -----------------------------------------------------------

  /**
   * Apple's `…ByAssetDate` order, read off the live library: rank 0 is the
   * NEWEST item and the rank counts up into the past.
   */
  private static newestFirst(items: FakePhoto[]): FakePhoto[] {
    return [...items].sort((a, b) => b.takenAt - a.takenAt);
  }

  /** `CPLAssetAndMasterByAddedDate`: hidden and deleted items are in it, newest ADDED rank 0. */
  private byAdded(): FakePhoto[] {
    return [...this.photos].sort((a, b) => b.addedAt - a.addedAt);
  }

  private visible(): FakePhoto[] {
    return FakeApple.newestFirst(this.photos.filter((p) => !p.hidden && !p.deleted));
  }

  private records(p: FakePhoto, desired?: string[]): unknown[] {
    const media = (name: string, size = 1000) => ({
      value: { downloadURL: `${this.mediaBase}/B/${name}/\${f}?o=signed`, size, fileChecksum: "x" },
    });
    const videoFiles = (owner: string, sizes: Array<"Small" | "Med" | "Full"> = []) =>
      Object.fromEntries(
        sizes.flatMap((s) => [
          [`resVid${s}Res`, media(`${owner}-vid${s}`, MOVIE(`${owner}-vid${s}`).length)],
          [`resVid${s}FileType`, { value: "public.mpeg-4" }],
          [`resVid${s}Width`, { value: { Small: 640, Med: 1280, Full: 1920 }[s] }],
          [`resVid${s}Height`, { value: { Small: 360, Med: 720, Full: 1080 }[s] }],
        ]),
      );
    const master = {
      recordName: p.master,
      recordType: "CPLMaster",
      fields: {
        filenameEnc: { value: Buffer.from(p.filename, "utf8").toString("base64"), type: "ENCRYPTED_BYTES" },
        itemType: { value: p.itemType ?? "public.heic" },
        resOriginalWidth: { value: 4032 },
        resOriginalHeight: { value: 3024 },
        resJPEGThumbRes: media(`${p.master}-thumb`),
        resJPEGThumbWidth: { value: 360 },
        resJPEGThumbHeight: { value: 270 },
        resJPEGThumbFileType: { value: "public.jpeg" },
        ...(p.noMedium
          ? {}
          : {
              resJPEGMedRes: media(`${p.master}-medium`, p.mediumSize ?? 2000),
              resJPEGMedWidth: { value: 2048 },
              resJPEGMedHeight: { value: 1536 },
              resJPEGMedFileType: { value: "public.jpeg" },
            }),
        resOriginalRes: p.originalSizeUnknown
          ? { value: { downloadURL: `${MEDIA}/B/${p.master}-original/\${f}?o=signed`, fileChecksum: "x" } }
          : media(`${p.master}-original`, p.originalBytes?.length ?? 3000),
        resOriginalFileType: { value: p.originalType ?? "public.heic" },
        ...(p.live
          ? { resOriginalVidComplRes: media(`${p.master}-vidCompl`), resOriginalVidComplFileType: { value: "com.apple.quicktime-movie" } }
          : {}),
        ...videoFiles(p.master, p.videos),
      },
    };
    const asset = {
      recordName: p.asset,
      recordType: "CPLAsset",
      fields: {
        masterRef: { value: { recordName: p.master, action: "DELETE_SELF" }, type: "REFERENCE" },
        assetDate: { value: p.takenAt },
        addedDate: { value: p.addedAt },
        ...(p.durationMs !== undefined ? { duration: { value: p.durationMs } } : {}),
        ...(p.timeZoneOffset !== undefined ? { timeZoneOffset: { value: p.timeZoneOffset } } : {}),
        isFavorite: { value: p.favorite ? 1 : 0 },
        isHidden: { value: p.hidden ? 1 : 0 },
        isDeleted: { value: p.deleted ? 1 : 0 },
        ...(p.edited
          ? {
              ...videoFiles(p.asset, p.editedVideos),
              resJPEGMedRes: media(`${p.asset}-edited-medium`),
              resJPEGMedWidth: { value: 1024 },
              resJPEGMedHeight: { value: 768 },
              resJPEGMedFileType: { value: "public.jpeg" },
            }
          : {}),
      },
    };
    // CloudKit returns only the fields asked for: a field the server forgets to
    // ask for is a field it does not get.
    if (!desired) return [asset, master];
    const pick = <T extends { fields: object }>(r: T): T => ({
      ...r,
      fields: Object.fromEntries(Object.entries(r.fields).filter(([key]) => desired.includes(key))),
    });
    return [pick(asset), pick(master)];
  }

  private ckdb(u: URL, h: Record<string, string>, body: string): Response {
    // Apple's order, as CloudKit answers it: no cookies at all is a 401; a
    // cookie request is then checked for iCloud.com's Origin BEFORE its cookies.
    // All three 421 wordings were read off a live ckdatabasews host, with junk
    // cookies for the last.
    if (!/X-APPLE-WEBAUTH-/.test(h.cookie ?? "")) {
      return json(401, { reason: "no auth method found", serverErrorCode: "AUTHENTICATION_FAILED" });
    }
    this.ckdbOrigins.push(h.origin);
    if (h.origin === undefined) return json(421, { reason: "Missing validate token", error: 1 });
    if (h.origin !== this.ckdbAllowedOrigin) return json(421, { reason: "Invalid or missing Origin header", error: 1 });
    if (!this.cookieOk(h)) return json(421, { reason: "Invalid global session", error: 2 });
    if (u.pathname.startsWith(NOTES_BASE)) return this.notesDb(u.pathname.slice(NOTES_BASE.length), body);
    const base = "/database/1/com.apple.photos.cloud/production/private";
    const p = u.pathname.replace(base, "");
    if (this.adp && !this.pcsGranted) {
      const refused = { records: [{ serverErrorCode: "ZONE_NOT_FOUND", reason: "Private db access disabled for this account." }] };
      return json(200, p.endsWith("/batch") ? { batch: [refused] } : refused);
    }
    const j = JSON.parse(body) as Record<string, any>;
    if (p === "/internal/records/query/batch") {
      const id: string = j.batch[0].query.filterBy.fieldValue.value[0];
      const count = id.startsWith("CPLContainerRelationNotDeletedByAssetDate:")
        ? this.photos.filter((x) => !x.deleted && (this.hiddenInAlbums || !x.hidden) && x.albums?.includes(id.split(":")[1]!)).length
        : id === "CPLAssetByAddedDate"
          ? this.photos.length
          : this.visible().length;
      return json(200, { batch: [{ records: [{ recordName: "count", recordType: "HyperionIndexCountLookup", fields: { itemCount: { value: count } } }] }] });
    }
    if (p === "/records/query") {
      const type: string = j.query.recordType;
      if (type === "CPLAlbumByPositionLive") {
        // One level at a time, as Apple's index answers it.
        const parentFilter = (j.query.filterBy as any[] | undefined)?.find((f) => f.fieldName === "parentId");
        const level = this.albums.filter((a) => (parentFilter ? a.parentId === parentFilter.fieldValue.value : !a.parentId));
        return json(200, {
          records: level.map((a) => ({
            recordName: a.id,
            recordType: "CPLAlbum",
            fields: {
              albumNameEnc: { value: Buffer.from(a.name, "utf8").toString("base64") },
              albumType: { value: a.type },
              isDeleted: { value: a.deleted ?? false },
              ...(a.parentId ? { parentId: { value: a.parentId } } : {}),
            },
          })),
        });
      }
      const filters: any[] = j.query.filterBy;
      const start: number = filters.find((f) => f.fieldName === "startRank").fieldValue.value;
      const direction: string = filters.find((f) => f.fieldName === "direction").fieldValue.value;
      const parent = filters.find((f) => f.fieldName === "parentId")?.fieldValue.value as string | undefined;
      const perItem = parent ? 3 : 2;
      const inAlbum = FakeApple.newestFirst(this.photos.filter((x) => !x.deleted && (this.hiddenInAlbums || !x.hidden)));
      const byAdded = type === "CPLAssetAndMasterByAddedDate";
      const items = parent ? inAlbum.filter((x) => x.albums?.includes(parent)) : byAdded ? this.byAdded() : this.visible();
      const n = Math.floor(j.resultsLimit / perItem);
      const out: unknown[] = [];
      // ASCENDING walks up the ranks (into the past), DESCENDING down them.
      const step = direction === "DESCENDING" ? -1 : 1;
      for (let i = 0, r = start; i < n && r >= 0 && r < items.length; i++, r += step) {
        const item = items[r];
        if (!item) continue;
        if (parent) out.push({ recordName: `rel-${item.asset}`, recordType: "CPLContainerRelation", fields: {} });
        out.push(...this.records(item, j.desiredKeys));
      }
      return json(200, { records: out, syncToken: "s" });
    }
    if (p === "/records/lookup") {
      const out: unknown[] = [];
      for (const { recordName } of j.records as Array<{ recordName: string }>) {
        const ph = this.photos.find((x) => x.asset === recordName || x.master === recordName);
        if (!ph) {
          out.push({ recordName, serverErrorCode: "NOT_FOUND", reason: "Record not found" });
          continue;
        }
        const [asset, master] = this.records(ph, j.desiredKeys);
        out.push(ph.asset === recordName ? asset : master);
      }
      return json(200, { records: out });
    }
    return json(404, {});
  }

  // ---- Notes: com.apple.notes, zone Notes ------------------------------------

  /** Every Notes record ever written, newest version last; a sync token is a version. */
  private noteLog: Array<{ version: number; record: Record<string, unknown> }> = [];
  private noteVersion = 0;
  /** The Notes requests, by path: a test asserts nothing writes. */
  readonly notesPaths: string[] = [];
  /** Answer a sync token with CHANGE_TOKEN_EXPIRED once. */
  expireNotesToken = false;
  /** The Notes zone is end-to-end encrypted (ADP) until `pcsGranted`. */
  notesAdp = false;
  /** Every `records/modify` operation, in order. */
  readonly noteWrites: Array<Record<string, any>> = [];
  /**
   * Called before an update or delete is applied, with the record's name: a
   * test edits the record here (as the Mac would) to make the write's tag stale.
   */
  beforeNoteWrite?: (recordName: string) => void;
  /** Called once a write has been applied (a test expires the session here). */
  afterNoteWrite?: (recordName: string) => void;
  /** Accept a write but store this instead (a server that mangles what it is sent). */
  mangleNoteWrite?: (record: Record<string, any>) => Record<string, any>;

  addFolder(f: FakeFolder): void {
    this.putNoteRecord({
      recordName: f.id,
      recordType: "Folder",
      ...(f.shared ? { share: { recordName: `share-${f.id}`, zoneID: { zoneName: "Notes" } } } : {}),
      fields: {
        ...(f.name !== undefined ? { TitleEncrypted: { value: b64(f.name), type: "ENCRYPTED_BYTES" } } : {}),
        ...(f.parentId ? { ParentFolder: { value: { recordName: f.parentId, action: "NONE" }, type: "REFERENCE" } } : {}),
      },
    });
  }

  addNote(n: FakeNote): void {
    this.putNoteRecord({
      recordName: n.id,
      recordType: "Note",
      ...(n.shared ? { share: { recordName: `share-${n.id}`, zoneID: { zoneName: "Notes" } } } : {}),
      created: { timestamp: n.createdAt },
      modified: { timestamp: n.modifiedAt },
      fields: {
        TitleEncrypted: { value: b64(n.title), type: "ENCRYPTED_BYTES" },
        ...(n.snippet !== undefined ? { SnippetEncrypted: { value: b64(n.snippet), type: "ENCRYPTED_BYTES" } } : {}),
        Folder: { value: { recordName: n.folder, action: "NONE" }, type: "REFERENCE" },
        CreationDate: { value: n.createdAt, type: "TIMESTAMP" },
        ...(n.noModificationDate ? {} : { ModificationDate: { value: n.modifiedAt, type: "TIMESTAMP" } }),
        ...(n.pinned ? { IsPinned: { value: 1, type: "INT64" } } : {}),
        ...(n.locked
          ? { CryptoInitializationVector: { value: "aXY=", type: "BYTES" }, CryptoWrappedKey: { value: "a2V5", type: "BYTES" } }
          : {}),
        ...(n.body !== undefined && !n.locked ? { TextDataEncrypted: { value: n.body, type: "ENCRYPTED_BYTES" } } : {}),
        ...(n.attachments
          ? { Attachments: { value: n.attachments.map((recordName) => ({ recordName, action: "NONE" })), type: "REFERENCE_LIST" } }
          : {}),
        ...(n.extraFields ?? {}),
      },
    });
  }

  addAttachment(a: { id: string; uti: string; title?: string; altText?: string; url?: string }): void {
    this.putNoteRecord({
      recordName: a.id,
      recordType: "Attachment",
      fields: {
        UTI: { value: a.uti, type: "STRING" },
        ...(a.title ? { TitleEncrypted: { value: b64(a.title), type: "ENCRYPTED_BYTES" } } : {}),
        ...(a.altText ? { AltTextEncrypted: { value: b64(a.altText), type: "ENCRYPTED_BYTES" } } : {}),
        ...(a.url ? { URLStringEncrypted: { value: b64(a.url), type: "ENCRYPTED_BYTES" } } : {}),
      },
    });
  }

  /** The latest stored state of a Notes record (a test inspects what a write left). */
  noteRecord(recordName: string): Record<string, any> | undefined {
    const e = this.noteState(0).find((x) => x.record.recordName === recordName);
    return e && !e.record.deleted ? (e.record as Record<string, any>) : undefined;
  }

  /** Change fields of a stored record, as another device would: a new version, a new tag. */
  editNoteRecord(recordName: string, fields: Record<string, unknown>): void {
    const r = this.noteRecord(recordName)!;
    this.putNoteRecord({ ...r, fields: { ...r.fields, ...fields } });
  }

  deleteNoteRecord(recordName: string): void {
    this.noteLog.push({ version: ++this.noteVersion, record: { recordName, deleted: true } });
  }

  private putNoteRecord(record: Record<string, unknown>): void {
    this.noteLog.push({ version: ++this.noteVersion, record });
  }

  /** The latest state of every record, or the change log after `since`. */
  private noteState(since: number): Array<{ version: number; record: Record<string, unknown> }> {
    const latest = new Map<string, { version: number; record: Record<string, unknown> }>();
    for (const e of this.noteLog) if (e.version > since) latest.set(e.record.recordName as string, e);
    return [...latest.values()].sort((a, b) => a.version - b.version);
  }

  private notesDb(p: string, body: string): Response {
    this.notesPaths.push(p);
    const j = JSON.parse(body) as Record<string, any>;
    if (this.notesAdp && !this.pcsGranted) {
      return json(200, { records: [{ serverErrorCode: "ZONE_NOT_FOUND", reason: "Private db access disabled for this account." }] });
    }
    const pick = (record: Record<string, unknown>, keys: string[] | undefined) => {
      if (!keys || record.deleted) return record;
      const fields = (record.fields ?? {}) as Record<string, unknown>;
      return { ...record, fields: Object.fromEntries(Object.entries(fields).filter(([k]) => keys.includes(k))) };
    };
    if (p === "/changes/zone") {
      const zone = j.zones[0];
      if (zone.zoneID.zoneName !== "Notes") return json(200, { zones: [{ zoneID: zone.zoneID, serverErrorCode: "ZONE_NOT_FOUND" }] });
      let since = 0;
      if (zone.syncToken) {
        if (this.expireNotesToken) {
          this.expireNotesToken = false;
          return json(200, { zones: [{ zoneID: zone.zoneID, serverErrorCode: "CHANGE_TOKEN_EXPIRED", reason: "token expired" }] });
        }
        since = Number(String(zone.syncToken).replace("v", ""));
      }
      const changes = this.noteState(since);
      // A first walk never reports deletions: there is nothing to delete yet.
      const visible = since === 0 ? changes.filter((e) => !e.record.deleted) : changes;
      const page = visible.slice(0, j.resultsLimit);
      return json(200, {
        zones: [
          {
            zoneID: zone.zoneID,
            records: page.map((e) => pick(e.record, zone.desiredKeys)),
            // Mid-walk, the token is the last version on the page; at the end, the zone's current one.
            syncToken: `v${page.length < visible.length ? page[page.length - 1]!.version : this.noteVersion}`,
            moreComing: page.length < visible.length,
          },
        ],
      });
    }
    if (p === "/records/lookup") {
      const state = new Map(this.noteState(0).map((e) => [e.record.recordName as string, e]));
      return json(200, {
        records: (j.records as Array<{ recordName: string }>).map(({ recordName }) => {
          const e = state.get(recordName);
          if (!e || e.record.deleted) return { recordName, serverErrorCode: "NOT_FOUND", reason: "Record not found" };
          return { ...pick(e.record, j.desiredKeys), recordChangeTag: `t${e.version}` };
        }),
      });
    }
    if (p === "/records/modify") {
      if (j.zoneID?.zoneName !== "Notes") return json(400, { serverErrorCode: "BAD_REQUEST", reason: "zone" });
      const records = (j.operations as Array<Record<string, any>>).map((op) => {
        this.noteWrites.push(op);
        const rec = op.record as Record<string, any>;
        const name = rec.recordName as string;
        if (op.operationType !== "create") this.beforeNoteWrite?.(name);
        const current = this.noteState(0).find((e) => e.record.recordName === name && !e.record.deleted);
        const fail = (code: string, reason: string) => ({ recordName: name, serverErrorCode: code, reason });
        if (op.operationType === "create") {
          if (current) return fail("CONFLICT", "record already exists");
          for (const [k, v] of Object.entries(rec.fields ?? {})) {
            if (!(v as any)?.type) return fail("BAD_REQUEST", `field ${k} has no type`);
          }
          const stored = { recordName: name, recordType: rec.recordType, fields: rec.fields };
          this.putNoteRecord(this.mangleNoteWrite ? this.mangleNoteWrite(stored) : stored);
        } else if (op.operationType === "update" || op.operationType === "delete") {
          if (!current) return fail("NOT_FOUND", "Record not found");
          if (rec.recordChangeTag !== `t${current.version}`) return fail("CONFLICT", "oplock error");
          if (op.operationType === "delete") this.deleteNoteRecord(name);
          else {
            const stored = { ...current.record, fields: { ...(current.record.fields as object), ...rec.fields } };
            this.putNoteRecord(this.mangleNoteWrite ? this.mangleNoteWrite(stored) : stored);
          }
        } else return fail("BAD_REQUEST", `operation ${String(op.operationType)}`);
        this.afterNoteWrite?.(name);
        const after = this.noteState(0).find((e) => e.record.recordName === name);
        return op.operationType === "delete"
          ? { recordName: name, deleted: true }
          : { ...after!.record, recordChangeTag: `t${after!.version}` };
      });
      return json(200, { records });
    }
    return json(404, {});
  }

  private media(u: URL, h: Record<string, string>): Response {
    if (h.cookie) return json(400, { error: "media requests carry no cookies" });
    const m = /^\/B\/([^/]+)\/([^/]+)$/.exec(u.pathname);
    if (!m || u.searchParams.get("o") !== "signed" || m[2].includes("%7Bf%7D")) return json(403, {});
    const name = m[1]!;
    if (this.mediaFault === "network") throw new TypeError("fetch failed");
    if (this.mediaFault === "cut") {
      const start = new Uint8Array([0, 0, 0, 0x14]);
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (sent) c.error(new TypeError("terminated"));
            else c.enqueue(start);
            sent = true;
          },
        }),
      );
    }
    if (this.mediaStatus !== 200) return json(this.mediaStatus, {});
    if (/-vid(Small|Med|Full|Compl)$/.test(name)) {
      const movie = MOVIE(name);
      return reply(200, movie, { "content-type": "video/mp4", "content-length": String(movie.length) });
    }
    const ph = this.photos.find((x) => name.startsWith(`${x.master}-`) || name.startsWith(`${x.asset}-`));
    if (name.endsWith("-medium") && ph?.mediumBytes) return reply(200, ph.mediumBytes, {});
    if (name.endsWith("-original")) this.originalDownloads.push(name);
    if (name.endsWith("-original") && ph?.originalBytes) return reply(200, ph.originalBytes, {});
    return reply(200, JPEG(name), { "content-type": "image/jpeg" });
  }
}

function reply(status: number, body: string | Buffer, headers: Record<string, string | string[]>): Response {
  const h = new Headers();
  for (const [key, v] of Object.entries(headers)) for (const one of Array.isArray(v) ? v : [v]) h.append(key, one);
  const noBody = status === 204 || status === 304;
  return new Response(noBody ? null : body, { status, headers: h });
}

function json(status: number, body: unknown, headers: Record<string, string | string[]> = {}): Response {
  return reply(status, typeof body === "string" ? body : JSON.stringify(body), { "content-type": "application/json", ...headers });
}

export function photo(n: number, base: number, extra: Partial<FakePhoto> = {}): FakePhoto {
  return {
    asset: `ASSET-${n}`,
    master: `MASTER-${n}`,
    takenAt: base + n * 60_000,
    addedAt: base + n * 60_000 + 30_000,
    filename: `IMG_${1000 + n}.HEIC`,
    ...extra,
  };
}
