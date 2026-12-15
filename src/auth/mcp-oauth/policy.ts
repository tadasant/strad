import type { StradConfig } from "../../config/schema.ts";
import { entitledServers } from "../../gateway/entitlements.ts";
import { clientFingerprint } from "./clients.ts";
import { MCP_SCOPE } from "./metadata.ts";

/**
 * Who may hold a grant from strad's authorization server, and what it reaches.
 *
 * ## Two inputs narrow a grant, and neither can widen it
 *
 *   1. The CLIENT's ceiling: `auth.mcpOAuth.clients[]` for a listed client,
 *      the global `auth.mcpOAuth.roles` for any other. Roles, then an optional
 *      slug allowlist intersected with what those roles reach.
 *   2. The GRANT's slug set: what the client asked for as `slug:<name>` scopes
 *      and the human pinned it to on the consent screen. Sealed into the code,
 *      the refresh token and the access token. Absent means "the whole
 *      ceiling" — the `mcp` scope, and every grant minted before slug scopes
 *      existed.
 *
 * Both are applied at verification time, so a token reaches at most
 * `entitledServers(ceiling roles) ∩ client servers ∩ grant slugs`, with the
 * first two read from the CURRENT config. `Principal.slugs` carries the
 * intersection of the last two to `entitledServers`, which intersects it with
 * the first.
 *
 * ## Defaults change nothing
 *
 * With `clients: []` and `allowUnlistedClients: true` every client resolves to
 * the global roles and TTL, no `Principal.slugs` is set, and every token —
 * including one minted before this file existed — verifies to exactly the
 * principal it always did.
 */

/** The scope prefix that names one slug. */
export const SLUG_SCOPE_PREFIX = "slug:";

/** What one client may be granted, resolved from the current config. */
export interface ClientPolicy {
  /** True when an `auth.mcpOAuth.clients[]` entry matched. */
  listed: boolean;
  /** The operator's display name for a listed client. */
  name?: string;
  /** The role ceiling. */
  roles: string[];
  /** The operator's slug allowlist, when the entry has one. */
  servers?: string[];
  accessTokenTtlMs: number;
  /**
   * The config requires `private_key_jwt` of this client, whatever its
   * document says. Only a listed client can have it.
   */
  requiresPrivateKeyJwt?: boolean;
  /**
   * The entry carries `redirectUris`: a pre-registered public client, whose
   * id and redirect URIs are the operator's rather than a document's or a
   * registration's.
   */
  preRegistered?: boolean;
  /** The config's pin for this client's keys. Wins over the document's. */
  jwksUri?: string;
  /**
   * The refresh-token lifetime of a record-backed grant, from its creation, or
   * null for none. Unused while `grants` is off.
   */
  refreshTokenTtlMs: number | null;
  /**
   * RFC 8693 token exchange for this client, or absent when it may not use
   * the grant. Only a listed client can have it.
   */
  tokenExchange?: TokenExchangePolicy;
}

/**
 * A PRE-REGISTERED public client (`clients[]` with `redirectUris`): what
 * `/oauth/authorize` needs in place of a sealed registration or a fetched
 * document.
 */
export interface PreRegisteredClient {
  uris: string[];
  name?: string;
}

/** A client's token-exchange bounds, resolved from its config entry. */
export interface TokenExchangePolicy {
  /** A child's lifetime when the request names none. */
  defaultTtlMs: number;
  /** The most a request may ask for. */
  maxTtlMs: number;
  /** Live children one grant may hold at once. */
  maxLiveChildren: number;
}

/**
 * The per-client view of `auth.mcpOAuth`, resolved once at boot.
 *
 * Indexed by both the client id and its fingerprint, because the token
 * endpoint and `/oauth/authorize` hold the id while an access token holds only
 * `cid` — and the access token is where the policy must still apply.
 */
export class ClientPolicies {
  private readonly byId = new Map<string, ClientPolicy>();
  private readonly byCid = new Map<string, ClientPolicy>();
  private readonly preRegisteredById = new Map<string, PreRegisteredClient>();
  private readonly fallback: ClientPolicy;
  readonly allowUnlisted: boolean;
  readonly dynamicRegistration: boolean;
  readonly advertiseSlugScopes: boolean;
  /**
   * Is `private_key_jwt` accepted from documents and advertised? The explicit
   * `auth.mcpOAuth.privateKeyJwt`, else whether any entry requires it.
   */
  readonly privateKeyJwt: boolean;
  /**
   * Does any client hold the token-exchange grant? Decides whether the
   * metadata advertises it and whether the token endpoint dispatches it.
   */
  readonly tokenExchange: boolean;

  constructor(settings: StradConfig["auth"]["mcpOAuth"]) {
    const defaultTtlMs = settings.accessTokenTtlSeconds * 1000;
    const refreshSeconds = settings.grants.refreshTokenTtlSeconds;
    const defaultRefreshMs =
      refreshSeconds === undefined ? null : refreshSeconds * 1000;
    this.fallback = {
      listed: false,
      roles: settings.roles,
      accessTokenTtlMs: defaultTtlMs,
      refreshTokenTtlMs: defaultRefreshMs,
    };
    this.allowUnlisted = settings.allowUnlistedClients;
    this.dynamicRegistration = settings.dynamicRegistration;
    this.advertiseSlugScopes = settings.advertiseSlugScopes;
    this.privateKeyJwt =
      settings.privateKeyJwt ??
      settings.clients.some(
        (c) => c.tokenEndpointAuthMethod === "private_key_jwt",
      );
    // Records are what a child is recorded under; the schema refuses the
    // block without them, and this keeps a lenient boot from serving it.
    this.tokenExchange =
      settings.grants.enabled &&
      settings.clients.some(
        (c) =>
          c.tokenExchange !== undefined &&
          c.tokenEndpointAuthMethod === "private_key_jwt",
      );
    for (const entry of settings.clients) {
      const policy: ClientPolicy = {
        listed: true,
        ...(entry.name ? { name: entry.name } : {}),
        roles: entry.roles ?? settings.roles,
        ...(entry.servers ? { servers: entry.servers } : {}),
        accessTokenTtlMs:
          (entry.accessTokenTtlSeconds ?? settings.accessTokenTtlSeconds) *
          1000,
        ...(entry.tokenEndpointAuthMethod === "private_key_jwt"
          ? { requiresPrivateKeyJwt: true }
          : {}),
        ...(entry.jwksUri ? { jwksUri: entry.jwksUri } : {}),
        ...(entry.redirectUris ? { preRegistered: true } : {}),
        // Absent inherits; `null` is this client's own "no deadline".
        refreshTokenTtlMs:
          entry.refreshTokenTtlSeconds === undefined
            ? defaultRefreshMs
            : entry.refreshTokenTtlSeconds === null
              ? null
              : entry.refreshTokenTtlSeconds * 1000,
        ...(entry.tokenExchange
          ? {
              tokenExchange: {
                defaultTtlMs: entry.tokenExchange.childTokenTtlSeconds * 1000,
                maxTtlMs:
                  (entry.tokenExchange.maxChildTokenTtlSeconds ??
                    entry.tokenExchange.childTokenTtlSeconds) * 1000,
                maxLiveChildren: entry.tokenExchange.maxLiveChildren,
              },
            }
          : {}),
      };
      this.byId.set(entry.clientId, policy);
      this.byCid.set(clientFingerprint(entry.clientId), policy);
      if (entry.redirectUris) {
        this.preRegisteredById.set(entry.clientId, {
          uris: [...entry.redirectUris],
          ...(entry.name ? { name: entry.name } : {}),
        });
      }
    }
  }

  /**
   * The pre-registered client with this exact id, or null. Read before a
   * sealed registration, so a configured id always means the configured
   * client. Empty unless some entry carries `redirectUris`.
   */
  preRegistered(clientId: string): PreRegisteredClient | null {
    return this.preRegisteredById.get(clientId) ?? null;
  }

  /** The policy for a client id, or null when this client may not hold a grant. */
  forClient(clientId: string): ClientPolicy | null {
    return (
      this.byId.get(clientId) ?? (this.allowUnlisted ? this.fallback : null)
    );
  }

  /** The same, from the `cid` fingerprint sealed into a grant. */
  forFingerprint(cid: string): ClientPolicy | null {
    return this.byCid.get(cid) ?? (this.allowUnlisted ? this.fallback : null);
  }

  /** Every ceiling a grant could have: the fallback (when open) and each entry. */
  all(): ClientPolicy[] {
    return [
      ...(this.allowUnlisted ? [this.fallback] : []),
      ...this.byId.values(),
    ];
  }
}

/** The slugs a client's ceiling reaches today, sorted. */
export function ceilingSlugs(policy: ClientPolicy, cfg: StradConfig): string[] {
  return [
    ...entitledServers(
      {
        kind: "mcp-oauth",
        id: "ceiling",
        label: "ceiling",
        roles: policy.roles,
        ...(policy.servers ? { slugs: policy.servers } : {}),
      },
      cfg,
    ),
  ].sort();
}

/**
 * The slug narrowing a principal carries: the grant's slugs intersected with
 * the client's allowlist. Undefined when neither narrows — which is the case
 * for every grant under a default config.
 */
export function principalSlugs(
  policy: ClientPolicy,
  grantSlugs: readonly string[] | undefined,
): string[] | undefined {
  if (!policy.servers && !grantSlugs) return undefined;
  if (!policy.servers) return [...(grantSlugs ?? [])];
  if (!grantSlugs) return [...policy.servers];
  const allowed = new Set(policy.servers);
  return grantSlugs.filter((s) => allowed.has(s));
}

/**
 * Read a `scope` parameter.
 *
 * Space-delimited (RFC 6749 §3.3). `slug:<name>` tokens are collected; `mcp`
 * and anything else are ignored, so a client that sends a scope it invented
 * still gets a connection — the same tolerance this server always had. The
 * answer is `null` when no slug was named, which means "no narrowing asked
 * for", and is the only answer a client that knows nothing of slug scopes
 * ever gets.
 */
export function requestedSlugs(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  const out: string[] = [];
  for (const token of raw.split(" ")) {
    if (!token.startsWith(SLUG_SCOPE_PREFIX)) continue;
    const slug = token.slice(SLUG_SCOPE_PREFIX.length);
    if (slug !== "" && !out.includes(slug)) out.push(slug);
  }
  return out.length > 0 ? out : null;
}

/**
 * The `scope` a token response reports: `mcp` for an unnarrowed grant,
 * otherwise one `slug:` token per slug, in a stable order.
 */
export function scopeString(slugs: readonly string[] | undefined): string {
  if (!slugs) return MCP_SCOPE;
  return [...slugs]
    .sort()
    .map((s) => `${SLUG_SCOPE_PREFIX}${s}`)
    .join(" ");
}

/** The scopes the metadata documents advertise. */
export function advertisedScopes(
  policies: ClientPolicies,
  cfg: StradConfig,
): string[] {
  if (!policies.advertiseSlugScopes) return [MCP_SCOPE];
  const slugs = new Set<string>();
  for (const policy of policies.all()) {
    for (const slug of ceilingSlugs(policy, cfg)) slugs.add(slug);
  }
  return [
    MCP_SCOPE,
    ...[...slugs].sort().map((s) => `${SLUG_SCOPE_PREFIX}${s}`),
  ];
}
