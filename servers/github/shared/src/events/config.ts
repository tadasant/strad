/**
 * What the GitHub events ingest needs from the environment.
 *
 * ABSENT IS THE USUAL STATE. A mount whose own slug was not given
 * `GITHUB_EVENTS_STATE_ENCRYPTION_KEY` lists no event types, advertises no
 * extension and never polls GitHub.
 *
 * PER MOUNT. The names in {@link GITHUB_EVENTS_OWN_ENV_NAMES} are read under
 * the mount's own slug only (the bundle host's `ownNameOnly`), so one slug's
 * switch never starts an ingest on another. `STRAD_STATE_GCS_*` is the
 * deployment's shared state store and is read the ordinary way.
 *
 * THE APP'S WEBHOOK IS A SECOND SWITCH: `GITHUB_APP_WEBHOOK_SECRET`. Without
 * it the ingest polls, and every request to the inbound route is refused.
 *
 * Nothing here is logged or returned except variable NAMES and the malformed
 * value of a variable that is not a secret.
 */
import { readVar, type EnvLike } from "../config.js";
import {
  missingStateStoreEnv,
  namespacePrefix,
  parseStateKey,
  readStateStoreEnv,
  STATE_STORE_ENV,
  StateStoreConfigError,
} from "./state-store.js";

export const GITHUB_EVENTS_ENV = {
  /** 32 random bytes, base64 or hex. Seals the buffer, and switches the ingest on. */
  encryptionKey: "GITHUB_EVENTS_STATE_ENCRYPTION_KEY",
  /** Optional. This mount's folder in the shared state bucket. Default `github-events/<slug>`. */
  prefix: "GITHUB_EVENTS_STATE_PREFIX",
  /** Optional. Days an event is kept. Default 7. */
  retentionDays: "GITHUB_EVENTS_RETENTION_DAYS",
  /** Optional. The App's webhook secret. Switches the inbound webhook on. */
  signingSecret: "GITHUB_APP_WEBHOOK_SECRET",
  /** Optional. Comma-separated `https` URL prefixes whose deliveries carry the Access token below. */
  webhookAccessPrefixes: "GITHUB_EVENTS_WEBHOOK_ACCESS_PREFIXES",
  webhookAccessClientId: "ZIMMER_APPROVAL_CF_ACCESS_CLIENT_ID",
  webhookAccessClientSecret: "ZIMMER_APPROVAL_CF_ACCESS_CLIENT_SECRET",
} as const;

export const GITHUB_EVENTS_OWN_ENV_NAMES: readonly string[] = [
  GITHUB_EVENTS_ENV.encryptionKey,
  GITHUB_EVENTS_ENV.prefix,
  GITHUB_EVENTS_ENV.retentionDays,
  GITHUB_EVENTS_ENV.signingSecret,
  GITHUB_EVENTS_ENV.webhookAccessPrefixes,
];

export const STATE_ROOT = "github-events";
export const DEFAULT_RETENTION_DAYS = 7;
const MAX_RETENTION_DAYS = 30;
/** Shorter than this is not a secret anyone should sign with. */
const MIN_SIGNING_SECRET_CHARS = 16;

export interface WebhookAccess {
  prefixes: { host: string; path: string }[];
  headers: Record<string, string>;
}

export interface GitHubEventsConfig {
  encryptionKey: Buffer;
  bucket: string;
  clientEmail: string;
  privateKey: string;
  prefix: string;
  retentionDays: number;
  /** Null: polling only, and the inbound route refuses everything. */
  signingSecret: string | null;
  signingSecretProblem: string | null;
  webhookAccess: WebhookAccess | null;
  webhookAccessProblem: string | null;
}

export class GitHubEventsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubEventsConfigError";
  }
}

export function eventsRequested(env: EnvLike): boolean {
  return readVar(env, GITHUB_EVENTS_ENV.encryptionKey) !== undefined;
}

export function missingEventsEnv(env: EnvLike): string[] {
  return [...(eventsRequested(env) ? [] : [GITHUB_EVENTS_ENV.encryptionKey]), ...missingStateStoreEnv(env)];
}

export function notConfiguredMessage(missing: readonly string[]): string {
  return (
    `GitHub events are not configured on this mount: ${missing.join(", ")} ` +
    `${missing.length === 1 ? "is" : "are"} not set. ${GITHUB_EVENTS_ENV.encryptionKey}, this slug's own, seals ` +
    `the event buffer, which is kept in strad's shared state store (${STATE_STORE_ENV.bucket}, ` +
    `${STATE_STORE_ENV.clientEmail}, ${STATE_STORE_ENV.privateKey}). Every GitHub tool works without them.`
  );
}

function asConfigError<T>(f: () => T): T {
  try {
    return f();
  } catch (err) {
    if (err instanceof StateStoreConfigError) throw new GitHubEventsConfigError(err.message);
    throw err;
  }
}

/** `slug` names the default folder, so two mounts that serve events never share a buffer. */
export function loadEventsConfig(env: EnvLike, slug: string): GitHubEventsConfig {
  const missing = missingEventsEnv(env);
  if (missing.length > 0) throw new GitHubEventsConfigError(notConfiguredMessage(missing));

  let retentionDays = DEFAULT_RETENTION_DAYS;
  const rawDays = readVar(env, GITHUB_EVENTS_ENV.retentionDays);
  if (rawDays !== undefined) {
    retentionDays = Number(rawDays);
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > MAX_RETENTION_DAYS) {
      throw new GitHubEventsConfigError(
        `${GITHUB_EVENTS_ENV.retentionDays}="${rawDays}" must be a whole number between 1 and ${MAX_RETENTION_DAYS}.`,
      );
    }
  }
  const prefixed =
    readVar(env, GITHUB_EVENTS_ENV.prefix) === undefined
      ? { ...env, [GITHUB_EVENTS_ENV.prefix]: `${STATE_ROOT}/${slug}` }
      : env;
  const prefix = asConfigError(() =>
    namespacePrefix(prefixed, { variable: GITHUB_EVENTS_ENV.prefix, root: STATE_ROOT }),
  );
  const store = asConfigError(() => readStateStoreEnv(env));
  const encryptionKey = asConfigError(() =>
    parseStateKey(readVar(env, GITHUB_EVENTS_ENV.encryptionKey)!, GITHUB_EVENTS_ENV.encryptionKey),
  );

  let signingSecret = readVar(env, GITHUB_EVENTS_ENV.signingSecret) ?? null;
  let signingSecretProblem: string | null = null;
  if (signingSecret !== null && signingSecret.length < MIN_SIGNING_SECRET_CHARS) {
    signingSecret = null;
    signingSecretProblem =
      `${GITHUB_EVENTS_ENV.signingSecret} is shorter than ${MIN_SIGNING_SECRET_CHARS} characters, so it is not used. ` +
      "The App's webhook is refused, and GitHub is polled instead. Make one with `openssl rand -hex 32`.";
  }

  let webhookAccess: WebhookAccess | null = null;
  let webhookAccessProblem: string | null = null;
  try {
    webhookAccess = readWebhookAccess(env);
  } catch (err) {
    webhookAccessProblem = err instanceof Error ? err.message : String(err);
  }
  return {
    encryptionKey,
    bucket: store.bucket,
    clientEmail: store.clientEmail,
    privateKey: store.privateKey,
    prefix,
    retentionDays,
    signingSecret,
    signingSecretProblem,
    webhookAccess,
    webhookAccessProblem,
  };
}

/**
 * The Cloudflare Access service token for callback URLs behind Access, and the
 * URL prefixes it may be sent to: a host AND a path, over https on the default
 * port. All three variables or none: the rule the other event sources keep.
 */
export function readWebhookAccess(env: EnvLike): WebhookAccess | null {
  const prefixes = readVar(env, GITHUB_EVENTS_ENV.webhookAccessPrefixes);
  if (prefixes === undefined) return null;
  const id = readVar(env, GITHUB_EVENTS_ENV.webhookAccessClientId);
  const secret = readVar(env, GITHUB_EVENTS_ENV.webhookAccessClientSecret);
  if (id === undefined || secret === undefined) {
    const missing = [
      ...(id === undefined ? [GITHUB_EVENTS_ENV.webhookAccessClientId] : []),
      ...(secret === undefined ? [GITHUB_EVENTS_ENV.webhookAccessClientSecret] : []),
    ];
    throw new GitHubEventsConfigError(
      `Webhook Access headers need all three variables; ${missing.join(", ")} ` +
        `${missing.length === 1 ? "is" : "are"} not set.`,
    );
  }
  const list = prefixes
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .map((raw) => {
      let url: URL | undefined;
      try {
        url = new URL(raw);
      } catch {
        url = undefined;
      }
      const ok =
        url !== undefined &&
        url.protocol === "https:" &&
        (url.port === "" || url.port === "443") &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        url.pathname.length > 1 &&
        url.pathname.endsWith("/") &&
        url.href === raw.replace(/:443\//, "/");
      if (!ok) {
        throw new GitHubEventsConfigError(
          `${GITHUB_EVENTS_ENV.webhookAccessPrefixes} must be https URL prefixes with a path ending in "/", ` +
            `comma-separated (https://zimmer.example.com/webhooks/mcp_events/); "${raw}" is not one.`,
        );
      }
      return { host: url!.hostname.toLowerCase(), path: url!.pathname };
    });
  return { prefixes: list, headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } };
}
