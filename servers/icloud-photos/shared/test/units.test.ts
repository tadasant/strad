import { describe, expect, it } from "vitest";

import { loadConfig, missingCredentials } from "../src/config.js";
import { CookieJar } from "../src/http.js";
import { redact, registerSecret } from "../src/logging.js";
import { CloudKitError, decodeText, pairRecords } from "../src/photos.js";
import { isAppleMediaUrl, isJpeg } from "../src/service.js";
import { g, modPow, N, SrpClient, toBigInt, toBytes } from "../src/srp.js";
import { localTime, parseSince, parseToolGroups } from "../src/tools.js";

describe("SRP against an independent implementation", () => {
  // Expected values computed with Python's hashlib following pysrp's
  // `rfc5054_enable()` + `no_username_in_x()` arithmetic line by line — not
  // with this repo's code — so a shared mistake cannot pass both sides.
  const a = toBigInt(Buffer.from("11".repeat(32), "hex"));
  const B = toBytes(modPow(g, 987654321n, N));
  const input = { password: "pässwörd 1", salt: Buffer.from(Array.from({ length: 16 }, (_, i) => i + 1)), B, iterations: 1000 };

  it("s2k", () => {
    const r = new SrpClient("tadas@example.com", a).respond({ ...input, protocol: "s2k" });
    expect(r.m1).toBe("ZEKXHKuMdaChgIqobUcwsELMk4up6BwyDQEBgqft/5Q=");
    expect(r.m2).toBe("FKOHTna1/GY0TmrMJbLTEVPAJN+EK95vr6wEEHNvhls=");
  });

  it("s2k_fo", () => {
    const r = new SrpClient("tadas@example.com", a).respond({ ...input, protocol: "s2k_fo" });
    expect(r.m1).toBe("6tkh4JFOb9UAXMBkep6oA4u9eDVxHQeOoQx+u94T44w=");
    expect(r.m2).toBe("zytFfA6zy+5IIrjYbPAS4I6HHChHmo/PwKQfFIm/eL8=");
  });

  it("refuses a degenerate B", () => {
    expect(() => new SrpClient("x", a).respond({ ...input, B: toBytes(N), protocol: "s2k" })).toThrow(/invalid/);
  });
});

describe("cookie jar", () => {
  it("scopes Domain cookies to the domain and host-only cookies to the host", () => {
    const jar = new CookieJar();
    jar.store("setup.icloud.com", "X-APPLE-WEBAUTH-TOKEN=v1; Domain=.icloud.com; Path=/; Secure");
    jar.store("idmsa.apple.com", "aasp=a1; Path=/");
    expect(jar.header("p01-ckdatabasews.icloud.com")).toBe("X-APPLE-WEBAUTH-TOKEN=v1");
    expect(jar.header("cvws.icloud-content.com")).toBeUndefined();
    expect(jar.header("idmsa.apple.com")).toBe("aasp=a1");
    expect(jar.header("other.apple.com")).toBeUndefined();
  });

  it("refuses a Domain the host does not belong to, replaces, and expires", () => {
    const jar = new CookieJar();
    jar.store("evil.example", "X=1; Domain=.icloud.com");
    expect(jar.header("setup.icloud.com")).toBeUndefined();
    jar.store("setup.icloud.com", "T=1; Domain=icloud.com");
    jar.store("setup.icloud.com", "T=2; Domain=icloud.com");
    expect(jar.header("x.icloud.com")).toBe("T=2");
    jar.store("setup.icloud.com", "T=; Domain=icloud.com; Max-Age=0");
    expect(jar.header("x.icloud.com")).toBeUndefined();
    jar.store("setup.icloud.com", "U=1; Domain=icloud.com; Max-Age=10", 1_000);
    expect(jar.header("x.icloud.com", 5_000)).toBe("U=1");
    expect(jar.header("x.icloud.com", 20_000)).toBeUndefined();
    expect(jar.snapshot(20_000)).toEqual([]);
  });
});

describe("records", () => {
  it("decodes base64 names and leaves plain strings alone", () => {
    expect(decodeText(Buffer.from("IMG_0001.HEIC").toString("base64"))).toBe("IMG_0001.HEIC");
    expect(decodeText(Buffer.from("Reçus 🧾").toString("base64"))).toBe("Reçus 🧾");
    expect(decodeText("IMG_0001.HEIC")).toBe("IMG_0001.HEIC");
    expect(decodeText(undefined)).toBeUndefined();
  });

  it("pairs assets with masters and drops orphans", () => {
    const items = pairRecords([
      { recordName: "A1", recordType: "CPLAsset", fields: { masterRef: { value: { recordName: "M1" } } } },
      { recordName: "M1", recordType: "CPLMaster", fields: {} },
      { recordName: "A2", recordType: "CPLAsset", fields: { masterRef: { value: { recordName: "M9" } } } },
      { recordName: "R", recordType: "CPLContainerRelation", fields: {} },
    ]);
    expect(items.map((i) => [i.id, i.masterId])).toEqual([["A1", "M1"]]);
  });
});

describe("arguments and presentation", () => {
  const now = Date.parse("2026-12-04T17:00:00Z");
  it("parses since as a duration or an ISO time", () => {
    expect(parseSince("30m", now)).toBe(now - 30 * 60_000);
    expect(parseSince("2h", now)).toBe(now - 2 * 3_600_000);
    expect(parseSince("3 days", now)).toBe(now - 3 * 86_400_000);
    expect(parseSince("2026-12-04T09:00:00Z", now)).toBe(Date.parse("2026-12-04T09:00:00Z"));
    expect(() => parseSince("soon", now)).toThrow(/ISO 8601/);
  });

  it("renders local time with the offset", () => {
    expect(localTime(now, -8 * 3600)).toBe("2026-12-04T09:00:00-08:00");
    expect(localTime(now, 5.5 * 3600)).toBe("2026-12-04T22:30:00+05:30");
  });

  it("tool groups fail closed to readonly", () => {
    expect(parseToolGroups(undefined)).toEqual(["readonly", "write", "destructive", "admin"]);
    expect(parseToolGroups("readonly,write")).toEqual(["readonly", "write"]);
    expect(parseToolGroups("admin")).toEqual(["admin"]);
    expect(parseToolGroups("nonsense")).toEqual(["readonly"]);
  });
});

describe("media", () => {
  it("fetches only from Apple's signed-content hosts over https", () => {
    expect(isAppleMediaUrl("https://cvws.icloud-content.com/B/x/IMG.HEIC?o=1")).toBe(true);
    expect(isAppleMediaUrl("http://cvws.icloud-content.com/B/x")).toBe(false);
    expect(isAppleMediaUrl("https://icloud-content.com.evil.example/B/x")).toBe(false);
    expect(isAppleMediaUrl("https://169.254.169.254/latest")).toBe(false);
    expect(isAppleMediaUrl("not a url")).toBe(false);
  });

  it("recognises a JPEG by its magic", () => {
    expect(isJpeg(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0]))).toBe(true);
    expect(isJpeg(Buffer.from("ftypheic"))).toBe(false);
  });
});

describe("config and redaction", () => {
  const full = {
    ICLOUD_PHOTOS_APPLE_ID: "tadas@example.com",
    ICLOUD_PHOTOS_PASSWORD: " spaced pw ",
    ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    STRAD_STATE_GCS_BUCKET: "b",
    STRAD_STATE_GCS_CLIENT_EMAIL: "e@x.iam.gserviceaccount.com",
    STRAD_STATE_GCS_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n",
  };

  it("loads, keeps the password verbatim, and confines the prefix", () => {
    const c = loadConfig(full);
    expect(c.password).toBe(" spaced pw ");
    expect(c.prefix).toBe("icloud-photos");
    expect(loadConfig({ ...full, ICLOUD_PHOTOS_STATE_PREFIX: "icloud-photos/prod" }).prefix).toBe("icloud-photos/prod");
    expect(() => loadConfig({ ...full, ICLOUD_PHOTOS_STATE_PREFIX: "whatsapp" })).toThrow(/outside this server's folder/);
    expect(missingCredentials({})).toEqual([
      "ICLOUD_PHOTOS_APPLE_ID",
      "ICLOUD_PHOTOS_PASSWORD",
      "ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY",
      "STRAD_STATE_GCS_BUCKET",
      "STRAD_STATE_GCS_CLIENT_EMAIL",
      "STRAD_STATE_GCS_PRIVATE_KEY",
    ]);
  });

  it("redacts registered literals, long tokens and media links", () => {
    registerSecret("hunter2pw");
    expect(redact("bad hunter2pw here")).toBe("bad [redacted] here");
    expect(redact(`token ${"a".repeat(50)}`)).toBe("token [redacted]");
    expect(redact("see https://cvws.icloud-content.com/B/abc?o=1 now")).toBe("see [redacted] now");
  });
});

describe("CloudKit's 421s", () => {
  it("tells an Origin refusal from a dead session", () => {
    const missing = new CloudKitError(421, undefined, "iCloud Photos answered 421: Missing validate token");
    const foreign = new CloudKitError(421, undefined, "iCloud Photos answered 421: Invalid or missing Origin header");
    const dead = new CloudKitError(421, undefined, "iCloud Photos answered 421: Invalid global session");
    expect([missing.isOriginRefusal, missing.isAuth]).toEqual([true, false]);
    expect([foreign.isOriginRefusal, foreign.isAuth]).toEqual([true, false]);
    expect([dead.isOriginRefusal, dead.isAuth]).toEqual([false, true]);
    const noCookie = new CloudKitError(401, "AUTHENTICATION_FAILED", "iCloud Photos answered 401 AUTHENTICATION_FAILED: no auth method found");
    expect([noCookie.isOriginRefusal, noCookie.isAuth]).toEqual([false, true]);
  });
});
