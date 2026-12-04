/**
 * The two objects this server keeps in strad's shared state bucket, each
 * sealed (AES-256-GCM, its name as associated data) under
 * `ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY`:
 *
 *   {prefix}/session.sealed   the signed-in session: cookies, session and
 *                             trust tokens, the account's dsid and Photos host
 *   {prefix}/login.sealed     a sign-in waiting for its SMS code
 *
 * Both live in the bucket rather than in memory because the bundle runs more
 * than one instance: a code asked for on one container must be answerable on
 * whichever one the next call lands on, and a session one container signed in
 * must serve them all.
 *
 * Neither holds the password. Together with the key, the session object IS
 * the photo library: it is never logged, echoed or returned.
 */
import type { AppleHeaderState, StoredCookie } from "./http.js";
import type { TrustedPhone } from "./apple.js";
import { open, PreconditionFailed, seal, type BlobStore, type SealFormat } from "./state-store.js";
import { ENV } from "./config.js";

export const SEAL_FORMAT: SealFormat = {
  magic: "ICP1",
  what: "a sealed iCloud Photos session",
  keyVariable: ENV.encryptionKey,
  recovery: "Sign in again with start_login (admin slug); it replaces the object.",
};

export interface SessionRecord {
  v: 1;
  /** Which Apple ID this session is. A changed ICLOUD_PHOTOS_APPLE_ID ignores it. */
  appleId: string;
  clientId: string;
  cookies: StoredCookie[];
  headers: AppleHeaderState;
  dsid?: string;
  ckdatabasewsUrl?: string;
  /** ISO. When a human last completed a code. Apple's trust lasts about two months from here. */
  trustedAt?: string;
  /** ISO. The last SRP sign-in (with or without a code). */
  signedInAt?: string;
  /** ISO. When the session last passed a check or served a read. */
  lastOkAt?: string;
  /** ISO. The last silent sign-in ATTEMPT, claimed before it runs; the ten-minute budget counts from here. */
  silentSignInAt?: string;
  /** Set when Apple stopped honouring the trust: reads refuse until a human signs in. */
  reauthRequired?: { at: string; reason: string };
}

export interface LoginRecord {
  v: 1;
  appleId: string;
  clientId: string;
  cookies: StoredCookie[];
  headers: AppleHeaderState;
  phone: TrustedPhone;
  /** ISO. Apple's codes and challenges expire within minutes. */
  startedAt: string;
  attempts: number;
}

interface Loaded<T> {
  value: T;
  generation: string;
}

export class SessionStore {
  constructor(
    private readonly blobs: BlobStore,
    private readonly key: Buffer,
    private readonly prefix: string,
  ) {}

  get sessionName(): string {
    return `${this.prefix}/session.sealed`;
  }

  get loginName(): string {
    return `${this.prefix}/login.sealed`;
  }

  private async load<T>(name: string): Promise<Loaded<T> | null> {
    const read = await this.blobs.read(name);
    if (!read) return null;
    const plain = open(this.key, name, read.data, SEAL_FORMAT);
    return { value: JSON.parse(plain.toString("utf8")) as T, generation: read.generation };
  }

  private async save<T>(name: string, value: T, ifGeneration?: string | null): Promise<string> {
    return this.blobs.write(name, seal(this.key, name, Buffer.from(JSON.stringify(value), "utf8"), SEAL_FORMAT), ifGeneration);
  }

  loadSession(): Promise<Loaded<SessionRecord> | null> {
    return this.load<SessionRecord>(this.sessionName);
  }

  /**
   * Conditional on `ifGeneration` when given. Resolves the new generation, or
   * null when another instance wrote first — its copy is at least as fresh, so
   * the caller re-reads rather than overwriting it.
   */
  async saveSession(value: SessionRecord, ifGeneration?: string | null): Promise<string | null> {
    try {
      return await this.save(this.sessionName, value, ifGeneration);
    } catch (err) {
      if (err instanceof PreconditionFailed) return null;
      throw err;
    }
  }

  async deleteSession(): Promise<void> {
    await this.blobs.delete(this.sessionName);
  }

  loadLogin(): Promise<Loaded<LoginRecord> | null> {
    return this.load<LoginRecord>(this.loginName);
  }

  async saveLogin(value: LoginRecord): Promise<void> {
    await this.save(this.loginName, value);
  }

  async deleteLogin(): Promise<void> {
    await this.blobs.delete(this.loginName);
  }
}
