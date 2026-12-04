/**
 * The client half of Apple's SRP-6a sign-in (`/appleauth/auth/signin/init` and
 * `/signin/complete`), with native BigInt.
 *
 * Apple never receives the password. It receives `A`, and then a proof `M1`
 * that this side derived the same session key it did — from the password,
 * stretched with PBKDF2 under the salt and iteration count Apple returns.
 *
 * The arithmetic is pysrp's with `rfc5054_enable()` and `no_username_in_x()`,
 * which is what pyicloud and icloudpd sign in with (both MIT):
 *
 *   k  = H(N | PAD(g))                 u  = H(PAD(A) | PAD(B))
 *   x  = H(s | H(":" | P))             P  = PBKDF2-SHA256(p', s, iterations, 32)
 *   S  = (B - k·g^x)^(a + u·x) mod N   K  = H(S)
 *   M1 = H(H(N) xor H(PAD(g)) | H(I) | s | A | B | K)
 *   M2 = H(A | M1 | K)
 *
 * where `p'` is SHA-256(password) for protocol `s2k`, and its lowercase hex for
 * `s2k_fo`. Every number is hashed big-endian with no leading zero bytes unless
 * PAD says otherwise; that matters, and the tests run a server half against it.
 */
import { createHash, pbkdf2Sync, randomBytes } from "node:crypto";

/** RFC 5054's 2048-bit group. */
export const N = BigInt(
  "0xAC6BDB41324A9A9BF166DE5E1389582FAF72B6651987EE07FC3192943DB56050A37329CBB4A099ED8193E0757767A13DD52312AB4B03310DCD7F48A9DA04FD50E8083969EDB767B0CF6095179A163AB3661A05FBD5FAAAE82918A9962F0B93B855F97993EC975EEAA80D740ADBF4FF747359D041D5C33EA71D281E446B14773BCA97B43A23FB801676BD207A436C6481F1D2B9078717461A5B9D32E688F87748544523B524B0D57D5EA77A2775D2ECFA032CFBDBF52FB3786160279004E57AE6AF874E7303CE53299CCC041C7BC308D82A5698F3A8D0C38271AE35F8E9DBFBB694B5C803D89F7AE435DE236D525F54759B65E372FCD68EF20FA7111F9E4AFF73",
);
export const g = 2n;
const N_BYTES = 256;

export type SrpProtocol = "s2k" | "s2k_fo";

export const sha256 = (...parts: Buffer[]): Buffer => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

/** Big-endian, minimal length (pysrp's `long_to_bytes`). */
export function toBytes(n: bigint): Buffer {
  if (n === 0n) return Buffer.alloc(0);
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  return Buffer.from(hex, "hex");
}

export function toBigInt(b: Buffer): bigint {
  return b.length === 0 ? 0n : BigInt(`0x${b.toString("hex")}`);
}

export function pad(b: Buffer, width = N_BYTES): Buffer {
  return b.length >= width ? b : Buffer.concat([Buffer.alloc(width - b.length), b]);
}

export function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

export const k = toBigInt(sha256(toBytes(N), pad(toBytes(g))));

/** The stretched password `P` that stands in for the password in `x`. */
export function derivePassword(password: string, salt: Buffer, iterations: number, protocol: SrpProtocol): Buffer {
  const digest = createHash("sha256").update(password, "utf8").digest();
  const input = protocol === "s2k_fo" ? Buffer.from(digest.toString("hex"), "utf8") : digest;
  return pbkdf2Sync(input, salt, iterations, 32, "sha256");
}

export function computeX(salt: Buffer, derived: Buffer): bigint {
  return toBigInt(sha256(salt, sha256(Buffer.from(":", "utf8"), derived)));
}

export function hNxorG(): Buffer {
  const hN = sha256(toBytes(N));
  const hG = sha256(pad(toBytes(g)));
  const out = Buffer.alloc(hN.length);
  for (let i = 0; i < hN.length; i++) out[i] = hN[i]! ^ hG[i]!;
  return out;
}

export class SrpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SrpError";
  }
}

/** One sign-in attempt. `a` is injectable so a test can be deterministic. */
export class SrpClient {
  private readonly a: bigint;
  readonly A: bigint;

  constructor(
    private readonly accountName: string,
    a?: bigint,
  ) {
    this.a = a ?? toBigInt(randomBytes(N_BYTES));
    this.A = modPow(g, this.a, N);
  }

  /** `A`, base64, for `signin/init`. */
  get publicA(): string {
    return toBytes(this.A).toString("base64");
  }

  /** `m1` and `m2`, base64, for `signin/complete`. */
  respond(input: {
    password: string;
    salt: Buffer;
    B: Buffer;
    iterations: number;
    protocol: SrpProtocol;
  }): { m1: string; m2: string } {
    const B = toBigInt(input.B);
    if (B % N === 0n) throw new SrpError("Apple's SRP challenge was invalid (B mod N is zero).");
    const u = toBigInt(sha256(pad(toBytes(this.A)), pad(toBytes(B))));
    if (u === 0n) throw new SrpError("Apple's SRP challenge was invalid (u is zero).");
    const x = computeX(input.salt, derivePassword(input.password, input.salt, input.iterations, input.protocol));
    const v = modPow(g, x, N);
    const base = (((B - k * v) % N) + N) % N;
    const S = modPow(base, this.a + u * x, N);
    const K = sha256(toBytes(S));
    const M1 = sha256(
      hNxorG(),
      sha256(Buffer.from(this.accountName, "utf8")),
      input.salt,
      toBytes(this.A),
      toBytes(B),
      K,
    );
    const M2 = sha256(toBytes(this.A), M1, K);
    return { m1: M1.toString("base64"), m2: M2.toString("base64") };
  }
}
