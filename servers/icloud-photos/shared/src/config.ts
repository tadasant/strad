/**
 * The environment this server runs on, and the error a human gets when part of
 * it is missing.
 *
 * TWO KINDS OF STATE. The Apple ID and its password are SECRETS a human seeds
 * once through strad's console (/ui/secrets); they are read from the
 * environment and never written anywhere. What a sign-in MINTS — Apple's
 * session and trust tokens and the iCloud cookies, which together read every
 * photo in the library — is written to strad's shared state bucket, sealed
 * under this server's own key. Neither is ever logged, echoed in an error or
 * returned by a tool.
 */
import {
  missingStateStoreEnv,
  namespacePrefix,
  parseStateKey,
  readStateStoreEnv,
  STATE_STORE_ENV,
  StateStoreConfigError,
} from "./state-store.js";

export const ENV = {
  /** The Apple ID's email address. A secret only in the sense of PII. */
  appleId: "ICLOUD_PHOTOS_APPLE_ID",
  /** The Apple ID's own password. NOT an app-specific password: those do not reach Photos. */
  password: "ICLOUD_PHOTOS_PASSWORD",
  /** 32 random bytes, base64 or hex. Seals the session. */
  encryptionKey: "ICLOUD_PHOTOS_STATE_ENCRYPTION_KEY",
  /** Optional. This account's folder in the shared bucket. Default `icloud-photos`. */
  prefix: "ICLOUD_PHOTOS_STATE_PREFIX",
  /**
   * Optional. The GATEWAY slug video download links are addressed to. Several
   * slugs share `path: /icloud-photos`, so this process cannot know one of
   * their names. Unset means no download links.
   */
  publicSlug: "ICLOUD_PHOTOS_PUBLIC_SLUG",
} as const;

/** Rendered onto every bundle component by strad's renderer. */
const STRAD_PUBLIC_URL = "STRAD_PUBLIC_URL";
const STRAD_INTERNAL_TOKEN = "STRAD_INTERNAL_TOKEN";

/** This server's top-level folder in the shared state bucket. */
export const STATE_ROOT = "icloud-photos";

export const REQUIRED_ENV_NAMES = [
  ENV.appleId,
  ENV.password,
  ENV.encryptionKey,
  STATE_STORE_ENV.bucket,
  STATE_STORE_ENV.clientEmail,
  STATE_STORE_ENV.privateKey,
] as const;

/** Where Apple is. Overridden only by tests, never by the environment. */
export interface AppleEndpoints {
  /** `https://idmsa.apple.com` */
  idmsa: string;
  /** `https://setup.icloud.com/setup/ws/1` */
  setup: string;
  /** `https://www.icloud.com` — sent as Origin and the OAuth redirect. */
  home: string;
}

export const APPLE_ENDPOINTS: AppleEndpoints = {
  idmsa: "https://idmsa.apple.com",
  setup: "https://setup.icloud.com/setup/ws/1",
  home: "https://www.icloud.com",
};

export interface ICloudPhotosConfig {
  appleId: string;
  password: string;
  encryptionKey: Buffer;
  bucket: string;
  clientEmail: string;
  privateKey: string;
  privateKeyVariable?: string;
  /** No leading or trailing slash. */
  prefix: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** What a download link is made of (`download-link.ts`). */
export interface DownloadLinkConfig {
  publicSlug: string;
  /** Origin of the public gateway, no trailing slash. */
  publicBaseUrl: string;
  internalToken: string;
}

/** Throws a ConfigError naming what is missing: a link minted without it would be dead. */
export function loadDownloadLink(env: NodeJS.ProcessEnv = process.env): DownloadLinkConfig {
  const publicBaseUrl = read(env, STRAD_PUBLIC_URL);
  const internalToken = read(env, STRAD_INTERNAL_TOKEN);
  const publicSlug = read(env, ENV.publicSlug);
  if (!publicBaseUrl || !internalToken || !publicSlug) {
    const missing = [
      ...(publicBaseUrl ? [] : [STRAD_PUBLIC_URL]),
      ...(internalToken ? [] : [STRAD_INTERNAL_TOKEN]),
      ...(publicSlug ? [] : [ENV.publicSlug]),
    ];
    throw new ConfigError(
      `This deployment cannot make video download links: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set. ` +
        `${ENV.publicSlug} is the gateway slug that serves this server, set in strad's config. See docs/servers/icloud-photos.`,
    );
  }
  return { publicBaseUrl: publicBaseUrl.replace(/\/+$/, ""), internalToken, publicSlug };
}

const HOW_TO_SET_THEM =
  `Set them in strad's console (/ui/secrets): ${ENV.appleId} and ` +
  `${ENV.password} (the Apple ID's own password — an app-specific password ` +
  `cannot reach iCloud Photos), ${ENV.encryptionKey} (32 random bytes, ` +
  `\`openssl rand -base64 32\`), and strad's shared state store, ` +
  `${STATE_STORE_ENV.bucket}, ${STATE_STORE_ENV.clientEmail} and ` +
  `${STATE_STORE_ENV.privateKey}. See docs/servers/icloud-photos.`;

const read = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const value = env[name];
  return value !== undefined && value.trim() !== "" ? value.trim() : undefined;
};

/** The required variables this environment lacks, in declaration order. */
export function missingCredentials(env: NodeJS.ProcessEnv = process.env): string[] {
  const missing: string[] = [];
  for (const name of [ENV.appleId, ENV.password, ENV.encryptionKey]) {
    if (!read(env, name)) missing.push(name);
  }
  missing.push(...missingStateStoreEnv(env));
  return missing;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ICloudPhotosConfig {
  const missing = missingCredentials(env);
  if (missing.length > 0) {
    throw new ConfigError(
      `iCloud Photos is not configured on this deployment: ${missing.join(", ")} ` +
        `${missing.length === 1 ? "is" : "are"} not set. ${HOW_TO_SET_THEM}`,
    );
  }
  try {
    const location = readStateStoreEnv(env);
    const prefix = namespacePrefix(env, { variable: ENV.prefix, root: STATE_ROOT });
    const encryptionKey = parseStateKey(read(env, ENV.encryptionKey)!, ENV.encryptionKey);
    // The password is NOT trimmed: a leading or trailing space is a character of it.
    const password = env[ENV.password]!;
    const appleId = read(env, ENV.appleId)!;
    if (!appleId.includes("@") && !/^\+?[0-9 ]+$/.test(appleId)) {
      throw new ConfigError(`${ENV.appleId} must be the Apple ID's email address (or phone number).`);
    }
    return {
      appleId,
      password,
      encryptionKey,
      bucket: location.bucket,
      clientEmail: location.clientEmail,
      privateKey: location.privateKey,
      privateKeyVariable: location.privateKeyVariable,
      prefix,
    };
  } catch (err) {
    if (err instanceof StateStoreConfigError) throw new ConfigError(err.message);
    throw err;
  }
}
