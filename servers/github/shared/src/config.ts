/**
 * What this server runs on: a GitHub App's id and private key, and the
 * repositories it may be used for.
 *
 * THE REPOSITORY LIST IS THE BOUNDARY. An App can be installed on more than a
 * slug should see, so a repository that is not in {@link ENV.repos} is refused
 * here before any request, and each token is minted for one listed repository
 * and three read permissions (`auth.ts`).
 *
 * ABSENT IS A SUPPORTED STATE. The tools still list; every call then fails
 * naming the variables that are missing.
 */
import { createPrivateKey, type KeyObject } from "node:crypto";
import { ConfigError, InputError } from "./errors.js";

export { ConfigError };
export type EnvLike = Readonly<Record<string, string | undefined>>;

export const ENV = {
  /** The App's id, or its client id: GitHub takes either as a JWT's issuer. */
  appId: "GITHUB_APP_ID",
  /** The App's private key: PEM, PEM with `\n` escapes, or base64 of the PEM. */
  privateKey: "GITHUB_APP_PRIVATE_KEY",
  /** Comma-separated `owner/name`. */
  repos: "GITHUB_APP_REPOS",
} as const;

/** The two variables that are an App. Per-slug discovery keys on both. */
export const GITHUB_ENV_NAMES: readonly string[] = [ENV.appId, ENV.privateKey];

export const API_ORIGIN = "https://api.github.com";
/** Each one costs three conditional requests per read. */
export const MAX_REPOS = 100;

export interface Repo {
  owner: string;
  name: string;
  /** `owner/name`, spelled as configured. */
  fullName: string;
  /** Lowercase `fullName`: GitHub's names are case-insensitive. */
  key: string;
}

export interface GitHubConfig {
  appId: string;
  privateKey: KeyObject;
  /** The key as it was given and as PEM, for the scrubber. */
  privateKeyTexts: string[];
  repos: ReadonlyMap<string, Repo>;
}

export function readVar(env: EnvLike, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

export function missingCredentials(env: EnvLike): string[] {
  return Object.values(ENV).filter((name) => readVar(env, name) === undefined);
}

/** Both halves go into a URL path, so nothing that could leave the path is a name. */
const REPO = /^([A-Za-z0-9][A-Za-z0-9_-]{0,99})\/([A-Za-z0-9._-]{1,100})$/;

export function parseRepo(raw: string): Repo | null {
  const m = REPO.exec(raw);
  if (!m || m[2] === "." || m[2] === "..") return null;
  return { owner: m[1]!, name: m[2]!, fullName: raw, key: raw.toLowerCase() };
}

export function parseRepos(raw: string): Map<string, Repo> {
  const repos = new Map<string, Repo>();
  for (const entry of raw.split(/[\s,]+/).filter((s) => s !== "")) {
    const repo = parseRepo(entry);
    if (!repo) throw new ConfigError(`${ENV.repos} holds "${entry}", which is not an owner/name. No wildcards.`);
    if (!repos.has(repo.key)) repos.set(repo.key, repo);
  }
  if (repos.size === 0) throw new ConfigError(`${ENV.repos} names no repository.`);
  if (repos.size > MAX_REPOS) {
    throw new ConfigError(`${ENV.repos} names ${repos.size} repositories; at most ${MAX_REPOS} can be watched.`);
  }
  return repos;
}

function toPem(raw: string): string {
  const unescaped = raw.replace(/\\n/g, "\n");
  return unescaped.includes("-----BEGIN") ? unescaped : Buffer.from(raw, "base64").toString("utf8");
}

export function parsePrivateKey(raw: string): KeyObject {
  const pem = toPem(raw);
  let key: KeyObject | null = null;
  try {
    key = createPrivateKey(pem);
  } catch {
    // The parser's message can quote its input.
  }
  if (key?.asymmetricKeyType !== "rsa") {
    throw new ConfigError(
      `${ENV.privateKey} is not an RSA private key. It is the .pem file GitHub gives when you generate a key on ` +
        "the App's settings page, whole, or base64 of that file.",
    );
  }
  return key;
}

export function loadConfig(env: EnvLike): GitHubConfig {
  const missing = missingCredentials(env);
  if (missing.length > 0) {
    throw new ConfigError(
      `GitHub is not configured: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set. ` +
        `${ENV.appId} and ${ENV.privateKey} are a GitHub App's id and private key, from the App's settings page, ` +
        `and ${ENV.repos} is the comma-separated owner/name list it may be used for. The values go into this ` +
        "deployment's secrets, never into a tool call.",
    );
  }
  const appId = readVar(env, ENV.appId)!;
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(appId)) {
    throw new ConfigError(`${ENV.appId}="${appId}" is not a GitHub App id, like 123456, or a client id.`);
  }
  const privateKeyText = readVar(env, ENV.privateKey)!;
  return {
    appId,
    privateKey: parsePrivateKey(privateKeyText),
    privateKeyTexts: [privateKeyText, toPem(privateKeyText).trim()],
    repos: parseRepos(readVar(env, ENV.repos)!),
  };
}

/** The configured repository `raw` names, or a refusal that lists the ones there are. */
export function configuredRepo(repos: ReadonlyMap<string, Repo>, raw: string): Repo {
  const repo = repos.get(raw.toLowerCase());
  if (repo) return repo;
  const all = [...repos.values()].map((r) => r.fullName);
  throw new InputError(
    `"${raw.slice(0, 200)}" is not a repository this server is configured for. It has: ${all.slice(0, 30).join(", ")}` +
      `${all.length > 30 ? `, and ${all.length - 30} more` : ""}. ${ENV.repos} is the list.`,
  );
}
