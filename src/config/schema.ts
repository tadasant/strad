import {
  isUpstreamAuthorizeParam,
  RESERVED_AUTHORIZE_PARAMS,
  UPSTREAM_AUTHORIZE_PARAM_MAX,
  UPSTREAM_AUTHORIZE_PARAMS,
} from "../connectors/oauth-flow.ts";
import { z } from "zod";
import { jwksUriProblem } from "../auth/mcp-oauth/cimd.ts";
import {
  PRE_REGISTERED_CLIENT_ID,
  redirectUriProblem,
} from "../auth/mcp-oauth/clients.ts";
import {
  MAX_VARIABLE_LENGTH,
  isEnvName,
  secretRefsIn,
  validateVariableName,
} from "./env-name.ts";
import {
  confirmationHeaderProblem,
  elicitationPrefixProblem,
} from "../gateway/elicitation.ts";
import { depositNameRefusal } from "../secrets/deposit-names.ts";
import { isDepositVariable } from "../secrets/deposit-wire.ts";
import { bearerToken } from "../secrets/presence.ts";
import {
  BUNDLE_BOOT_ENV_KEYS,
  CORE_BOOT_ENV_KEYS,
} from "../secrets/provider/hydrate.ts";
import { RESOLVER_ENV } from "../secrets/parameters/resolver.ts";
import { refsIn } from "../secrets/provider/resolve.ts";
import { normaliseNamespace } from "../secrets/parameters/namespace.ts";
import { parameterId } from "../secrets/parameters/wire.ts";
import {
  INSTANCE_PATH_PREFIX,
  INSTANCE_TREES,
  instancePath,
  isInstancePath,
  parseInstancePath,
} from "../secrets/param-route.ts";

/**
 * The strad configuration interface.
 *
 * This file is the contract between the OSS core and whoever is deploying it.
 * Attaching an MCP server to a strad deployment is ONE entry in `servers`.
 *
 * The core ships with ZERO servers. Everything below is opt-in.
 */

/**
 * A server's identity: in tool names (`<slug>__<tool>`), in `?servers=`, in its
 * parameter namespace — and, since the renderer names a supplementary server's
 * variables after it, on the container itself.
 *
 * DASHES MAY NOT DOUBLE UP, and may not lead or trail. That is not tidiness; it
 * is what makes the box name of a variable unambiguous. `slugEnvPrefix` uppercases
 * the slug and turns `-` into `_`, then joins to the variable name with `__`, so a
 * slug carrying `--` would put the separator INSIDE the prefix: `a--b` + `C` and
 * `a` + `B__C` become the same variable, and one server's credential silently
 * becomes another's. A trailing `-` does the same against a variable name that
 * starts with `_`. Neither shape has ever appeared in a strad config; forbidding
 * them is what lets src/secrets/env-prefix.ts promise injectivity rather than hope
 * for it.
 */
/**
 * The slug alphabet, as a SOURCE string rather than only a compiled regex.
 *
 * The console's connector form puts it in an HTML `pattern=` attribute, and a
 * second hand-written spelling of it there would drift from this one silently —
 * the form would accept what the schema refuses, or refuse what it accepts, and
 * the human would find out on Save. Unanchored, because `pattern=` anchors on
 * its own, and free of a character-class hyphen, because the browser compiles
 * `pattern=` with the `v` flag and an unescaped `-` inside a class is a syntax
 * error there — one that makes the browser drop the attribute silently rather
 * than complain.
 */
export const SLUG_PATTERN = "[a-z0-9]+(-[a-z0-9]+)*";

export const SLUG = z
  .string()
  .max(63, "slug must be at most 63 characters")
  .regex(
    new RegExp(`^${SLUG_PATTERN}$`),
    "slug must be lowercase alphanumeric with single dashes between segments " +
      "(no leading, trailing or doubled dash — a doubled dash would make two " +
      "different servers' environment variables collide on the container)",
  );

/**
 * A refresh-token lifetime for a record-backed OAuth grant, in seconds: five
 * minutes to a year. The floor matches the access token's; below it a grant
 * would expire before its first access token did.
 */
const REFRESH_TTL = z.number().int().min(300).max(31_536_000);

/**
 * A reference to a secret value.
 *
 * `${FOO}` resolves against the secret bag returned by `loadSecrets()`
 * (see src/secrets). A bare string is used literally — fine for non-secret
 * values, but never put a real credential in the config file.
 */
const SecretRef = z.string();

const HeaderMap = z.record(z.string(), SecretRef).prefault({});

/** Roles a principal can hold. A role grants access to a set of servers. */
export const Role = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, "role must be lowercase alphanumeric");

// ---------------------------------------------------------------------------
// Servers — the four kinds
// ---------------------------------------------------------------------------

/**
 * Which tools of this server the gateway will expose and invoke.
 *
 * This is where CAPABILITY lives. It used to live in the container (a
 * `*_ENABLED_TOOLGROUPS` env var built a process with no write tools in it),
 * which meant a read-only and a read-write variant of one upstream could never
 * share a container — each variant cost its own billed component. Here, one
 * container runs the upstream at FULL capability and the gateway decides what a
 * given slug may do, so `gmail-ro` and `gmail-rw` are two entries pointing at
 * the same container.
 *
 *   - slug: gmail-ro
 *     tools:
 *       allow: [list_email_conversations, get_email_conversation, ...]
 *
 * `allow` is exhaustive (a tool must be on it). `deny` subtracts, and wins over
 * `allow`. Omit `tools:` entirely for "every tool this server offers".
 *
 * Enforced on tools/call, not just tools/list — see gateway/toolPolicy.ts.
 */
export const ToolPolicySchema = z
  .object({
    allow: z.array(z.string().min(1)).min(1).optional(),
    deny: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict()
  .refine((p) => p.allow !== undefined || p.deny !== undefined, {
    message:
      "tools: must set `allow` and/or `deny` (omit `tools:` for no restriction)",
  });

/**
 * The names of the three variables one Google connector owns.
 *
 * ## THE RULE IS "NAME WHAT THE SERVER'S OWN TREE READS"
 *
 * Not "leave them alone". Each upstream decides for itself what its OAuth
 * variables are called, and these three have to be those names or the credential
 * lands on the container under a name nothing looks for — a clean render, a
 * clean deploy, and a mount that fails every call. `google-sheets` reads
 * `GOOGLE_SHEETS_OAUTH_*`; `gmail` reads `GMAIL_OAUTH_CLIENT_ID`,
 * `GMAIL_OAUTH_CLIENT_SECRET` and `GMAIL_OAUTH_REFRESH_TOKEN`, so a gmail
 * connector sets all three explicitly.
 *
 * The DEFAULTS are the Sheets set because Sheets was the first server to consume
 * them, and they stay that way because moving them would silently re-point every
 * connector that relies on them. They are a historical default, not a
 * recommendation.
 *
 * They are VARIABLE NAMES, never paths. Core composes
 * `/strad/{env}/mcp/{slug}/{kind}/{VARIABLE}` from the slug, one of the two
 * KINDS, and these strings — and from nothing else, so there is no spelling of
 * one that addresses another server's namespace or another deployment. That is
 * the same fence `paramsWritable:` stands behind, and it is why the console's
 * callback can take a slug from sealed state and still never let a browser
 * choose a target.
 *
 * They are defaulted only on the `google` variant. A `generic` connector must
 * name all three: a Linear credential silently landing in
 * `GOOGLE_SHEETS_OAUTH_REFRESH_TOKEN` is a wrong answer that renders, deploys
 * and looks right.
 */
const OAUTH_DEFAULTS = {
  clientIdVariable: "GOOGLE_SHEETS_OAUTH_CLIENT_ID",
  clientSecretVariable: "GOOGLE_SHEETS_OAUTH_CLIENT_SECRET",
  refreshTokenVariable: "GOOGLE_SHEETS_OAUTH_REFRESH_TOKEN",
} as const;

/**
 * `oauth:` — this server authenticates as a PERSON, and strad's console is where
 * that person consents.
 *
 * A refresh token is not a credential an operator can seed from a terminal
 * without first handing it to something: the OAuth Playground shows it on a web
 * page, a local script prints it to a shell, and either way the value has been
 * somewhere before it reaches the store. This block is what lets the whole
 * exchange happen inside strad instead — the console redirects to Google, Google
 * returns to the console, and the refresh token goes from the token endpoint
 * straight into the parameter store without ever being rendered, returned or
 * logged.
 *
 *   - slug: google-sheets-personal-ro
 *     kind: supplementary-image
 *     ...
 *     oauth:
 *       provider: google
 *       account: personal@example.com
 *       scopes:
 *         - https://www.googleapis.com/auth/spreadsheets.readonly
 *
 * ## THE SLUG FIXES THE ACCOUNT AND THE SCOPE
 *
 * Everything the flow needs is here, and the browser supplies none of it. The
 * expected email, the exact scopes, and the variable the token lands in are read
 * out of this block on the way OUT (to build the consent URL) and again on the
 * way BACK (to validate what Google returned). A callback carries an
 * authorization code and an opaque state and nothing else that is trusted, so
 * there is no request a human can craft that installs one account's token into
 * another account's slug, or a read-write consent into a `-ro` slug.
 *
 * ## THE TOKEN IS NEVER A `${NAME}`, AND THAT IS THE DEPLOY-ORDERING ANSWER
 *
 * `render-spec` exits 1 on the first `${NAME}` it cannot resolve, and it renders
 * the WHOLE app spec — so one slug declaring `${GOOGLE_SHEETS_OAUTH_REFRESH_TOKEN}`
 * before that token exists fails every other server's deploy too. But the token
 * cannot exist until a human completes the console flow, and the human cannot
 * reach the console flow until the slug is deployed. That is a cycle, and this
 * block breaks it: the three variables are INJECTED from this server's own
 * namespace by the renderer (src/deploy/appspec.ts), each one only if the store
 * holds it. An unconnected slug deploys with two variables and no third, mounts,
 * lists its tools, and reports itself degraded — which is exactly the state the
 * Google Sheets server is built to survive.
 *
 * Writing the same names into `env:` as `${NAME}` refs would put the cycle back,
 * so the `superRefine` below refuses it by name.
 */
/**
 * The three variable names, shared by both variants.
 *
 * A factory rather than a spread constant because the DEFAULTS differ: Google
 * gets the Sheets set (the first server that consumed them, and the reason they
 * exist), and a generic provider gets none.
 */
function connectorVariableFields(defaults: {
  clientIdVariable?: string;
  clientSecretVariable?: string;
  refreshTokenVariable?: string;
}) {
  const named = (fallback: string | undefined) =>
    fallback === undefined
      ? z.string().min(1)
      : z.string().min(1).default(fallback);
  return {
    /** The variable holding the OAuth client id, in THIS slug's own namespace. */
    clientIdVariable: named(defaults.clientIdVariable),
    /** The variable holding the OAuth client secret, in THIS slug's own namespace. */
    clientSecretVariable: named(defaults.clientSecretVariable),
    /**
     * The variable the consent flow WRITES, under this slug's `oauth` kind.
     * Created on connect, rotated on reconnect.
     */
    refreshTokenVariable: named(defaults.refreshTokenVariable),
  };
}

const GoogleConnector = z.object({
  provider: z.literal("google"),
  /**
   * The Google account this slug is pinned to, e.g. `personal@example.com`.
   *
   * Checked against the verified `email` claim on the ID token Google returns,
   * NOT against whichever account the browser happened to be signed into. A
   * mismatch is refused and its token is never written, because a slug is one
   * account by construction: the refresh token IS the account, and installing
   * the wrong one gives an agent entitled to `personal` a view of `tadasant`.
   */
  account: z.string().email(),
  /**
   * The exact authorization scopes to request. At least one.
   *
   * Requested verbatim, and checked against what Google says it GRANTED before
   * anything is written — a consent screen where the human unticked a box comes
   * back with a narrower `scope` than was asked for, and storing that token
   * would leave a slug that looks connected and fails on its first real call.
   *
   * strad adds `openid` and `email` itself. Those are the minimum needed to
   * learn WHICH account consented, they are not capability, and leaving them to
   * the config would mean a slug could be configured unable to prove its own
   * identity.
   */
  scopes: z.array(z.string().min(1)).min(1),
  ...connectorVariableFields(OAUTH_DEFAULTS),
});

/**
 * `provider: generic` — plain RFC 6749 authorization code + PKCE, against
 * endpoints the config names.
 *
 * ## What it does NOT do, said first
 *
 * There is no identity proof and therefore no `account:`. OpenID Connect is what
 * makes Google's account pinning possible, and a provider that does not issue an
 * ID token gives strad nothing to check a consent against. A generic connector
 * stores whatever account the human was signed in as at the provider, and the
 * console says so above the button rather than implying a check it cannot make.
 * If that matters for a given provider, the answer is a first-class variant like
 * `google`, not a field here.
 *
 * There is also no refresh. The durable credential is stored and injected; see
 * `oauthRefresh:` for the upstream that mints bearers from one.
 *
 *   - slug: linear-ro
 *     kind: supplementary-image
 *     ...
 *     oauth:
 *       provider: generic
 *       label: Linear
 *       authorizeUrl: https://linear.app/oauth/authorize
 *       tokenUrl: https://api.linear.app/oauth/token
 *       scopes: [read]
 *       clientIdVariable: LINEAR_OAUTH_CLIENT_ID
 *       clientSecretVariable: LINEAR_OAUTH_CLIENT_SECRET
 *       refreshTokenVariable: LINEAR_OAUTH_TOKEN
 */
const GenericConnector = z.object({
  provider: z.literal("generic"),
  /**
   * What the console calls this provider above the button, e.g. `Linear`.
   * Defaults to the authorize URL's host, which is always something a human
   * recognises and never something strad has to be told twice.
   */
  label: z.string().min(1).optional(),
  /**
   * The provider's authorization endpoint — where the human's browser is sent.
   *
   * Required, and https-only (checked in the `superRefine`). strad appends
   * `client_id`, `redirect_uri`, `response_type=code`, `scope`, `state` and the
   * PKCE `code_challenge`; anything else the provider needs goes in
   * `authorizeParams:`.
   */
  authorizeUrl: z.string().url(),
  /**
   * The provider's token endpoint — where the authorization code is exchanged,
   * server to server. Required, https-only.
   */
  tokenUrl: z.string().url(),
  /**
   * The scopes to request, space-delimited per RFC 6749 §3.3. May be empty: a
   * provider whose tokens carry a fixed grant has nothing to ask for.
   *
   * Every one of them is checked against what the token response says it
   * GRANTED — but only when the response says anything at all. A provider that
   * omits `scope` is taken at its word, because the alternative is refusing
   * every consent from a spec-compliant provider that exercises its right to
   * leave the field out.
   */
  scopes: z.array(z.string().min(1)).default([]),
  /**
   * Extra query parameters for the authorization URL — the escape hatch for the
   * one thing every provider spells differently: how to ask for offline access.
   * `access_type: offline` for Google-shaped providers, `duration: permanent`
   * for Reddit, `prompt: consent` to force a fresh grant.
   *
   * The parameters strad sets itself cannot be overridden here; the
   * `superRefine` refuses each by name. That is not tidiness — `redirect_uri`
   * and `code_challenge` are the two controls that keep an authorization code
   * from leaving the building, and a config key that could rewrite either would
   * make them advisory.
   */
  authorizeParams: z.record(z.string(), z.string()).prefault({}),
  /**
   * How the client credentials reach the token endpoint: `post` puts them in the
   * form body (RFC 6749 §2.3.1's second option, what most providers document),
   * `basic` puts them in an `Authorization: Basic` header (the first option,
   * which the RFC says a server MUST support and several require).
   *
   * There is no "try one then the other". A failed exchange burns the
   * authorization code — it is single-use at the provider — so a retry with the
   * other method exchanges a code that is already spent and reports the wrong
   * cause.
   */
  clientAuth: z.enum(["post", "basic"]).default("post"),
  /**
   * WHICH FIELD OF THE TOKEN RESPONSE IS THE DURABLE CREDENTIAL.
   *
   * `refresh_token` is the usual answer and the default. `access_token` is for
   * the providers whose access tokens simply do not expire and which issue no
   * refresh token at all (Slack bot tokens, Linear, Notion) — for those,
   * demanding a `refresh_token` would refuse every correct consent they can
   * produce.
   *
   * It is declared rather than sniffed. "Take the refresh token if there is one,
   * else the access token" would store an hour-long credential the moment a
   * provider changed its mind, and the symptom would be a slug that worked all
   * afternoon and was dead by morning.
   */
  credential: z
    .enum(["refresh_token", "access_token"])
    .default("refresh_token"),
  ...connectorVariableFields({}),
});

/**
 * `oauth.provider`: which consent flow strad drives, and therefore which fields
 * the block carries.
 *
 * Two, and they are not two spellings of one thing. `google` is an
 * IMPLEMENTATION — strad knows Google's endpoints, asks for an ID token, and
 * refuses a consent that came back from the wrong account. `generic` is a
 * DECLARATION — the config names the endpoints, and strad runs plain RFC 6749
 * authorization-code-with-PKCE against them, proving nothing about who consented
 * because there is nothing standard to prove it with.
 *
 * DISCRIMINATED, rather than one object with optional halves, and that is the
 * whole answer to the failure this block is most exposed to. Zod STRIPS an
 * unknown key, so an optional `authorizeUrl:` misspelled once would render
 * clean, deploy clean, and send a human to `accounts.google.com` for a
 * credential they asked Linear for. Under a discriminated union the field is
 * REQUIRED on the variant that has it, so the same typo is a
 * missing-required-field error at parse time, on the config gate, before
 * anything is written.
 */
const OAuthConnector = z.discriminatedUnion("provider", [
  GoogleConnector,
  GenericConnector,
]);

/**
 * ONE parameter store the SSO console can browse: a GCP project, the namespaces
 * it manages, and the admin credential that reaches it.
 *
 * PER-STORE CREDENTIALS ARE THE POINT. Two stores on one page is two projects,
 * and one identity granted on both is a strictly larger blast radius than the
 * two identities it replaces — a leaked key for project A would become a leaked
 * key for project B. `adminKeyVar` is required on every entry for that reason,
 * and there is no way to say "use the same service account for all of these".
 *
 * WHAT THAT IS AND IS NOT. Naming one `adminKeyVar` twice is REFUSED, and so is
 * an `adminKeyVar` whose `${REF}` any server's `env:` carries. Two different
 * names resolving to one `${REF}` is the same collapse and is only WARNED
 * about, because it is sometimes correct — one service account on
 * `strad-secrets-prod` and `strad-secrets-staging` is two projects in one
 * system. The `superRefine` below says why the `mcpStores:` twin goes the other
 * way, and `sharedConsoleAdminCredential` in src/deploy/appspec.ts emits it.
 *
 * PER-STORE BOUNDS, likewise. `namespacesStrict` and `reveal` live HERE and not
 * on the page, because a page-level union is a bound that does not bind: a
 * union namespace list checked against whichever project happens to be selected
 * would wave through a namespace belonging to a sibling store, and a page-level
 * reveal flag would either offer reveal on a production store or withhold it
 * from a staging one.
 */
const ConsoleStore = z.object({
  /**
   * The GCP project id. Also the store's ADDRESS: the console selects with
   * `?project=<id>`, so it must be unique within one server's list.
   */
  project: z.string().min(1),
  /** What the picker calls it. Defaults to the project id. */
  label: z.string().min(1).optional(),
  /** Parameter Manager location. `global` unless this store overrides it. */
  location: z.string().min(1).optional(),
  /**
   * The canonical-path prefixes this store manages. The first is the default
   * namespace for new parameters, and the whole list seeds the picker.
   *
   * At least one is required, for the same reason the MCP half refuses to mount
   * without one (servers/secrets/shared/src/config.ts): an empty prefix matches
   * every parameter the credential can see.
   *
   * Two stores on one server may not declare OVERLAPPING prefixes — the
   * `superRefine` below refuses it, because a path both could claim is a write
   * whose project depends on declaration order, and `storeForPath` would refuse
   * it at request time rather than at config time.
   */
  namespaces: z.array(z.string().min(1)).min(1),
  /**
   * The `consoleEnv:` KEY holding this store's admin service-account key JSON.
   *
   * A NAME, not a `${REF}` — see `consoleStores:` on the supplementary server
   * for why the credential travels by the existing console-only scope instead of
   * a second route of its own.
   */
  adminKeyVar: z.string().min(1),
  /**
   * Make `namespaces` a hard LIMIT on this store rather than a set of
   * suggestions. Off by default, matching `SECRETS_NAMESPACES_STRICT`.
   *
   * It bounds CREATE and not rotate/note/delete — those address an existing
   * parameter by its canonical path, and the store the console reads them out of
   * is already the fence. That asymmetry is the pre-existing behaviour of the
   * single-store flag and is preserved verbatim.
   */
  namespacesStrict: z.boolean().default(false),
  /**
   * Whether the console OFFERS reveal for this store. Off by default.
   *
   * Not the boundary — IAM is (src/secrets/parameters/capabilities.ts). This
   * decides what the UI offers; the credential decides what is possible, and
   * both must say yes.
   */
  reveal: z.boolean().default(false),
});

/**
 * ONE parameter store the `/mcp` server can address: a GCP project, the
 * namespaces it manages, and the VIEWER credential that reaches it.
 *
 * The agent-facing twin of `ConsoleStore` above, and it is deliberately a
 * separate type rather than the same one wearing a different name. The two
 * differ on the only thing that matters about them:
 *
 *   - a console store names an `adminKeyVar`, a `consoleEnv:` key, resolved onto
 *     CORE alone. It can add, rotate, reveal and delete.
 *   - an mcp store names a `viewerKeyVar`, an `env:` key, baked onto the BUNDLE.
 *     What it can do is whatever IAM granted that key — and on production, that
 *     is a viewer that cannot dereference a secret.
 *
 * There is no `reveal`, because there is nothing to offer: `/mcp` has no UI, and
 * whether a secret value can be read is decided by a probe against THIS store's
 * project (servers/secrets/shared/src/capabilities.ts) rather than by a flag.
 * And there is no `namespacesStrict`, because the MCP half has no lax mode to
 * turn off: `storeForPath` refuses every path no store's namespace claims,
 * always, and `loadConfig` refuses a configuration in which two stores could
 * claim one path. The console's per-store `namespacesStrict` exists because its
 * namespaces are otherwise a set of suggestions on a free-text field; here they
 * ARE the binding.
 *
 * There is no `location` either, and that one is an ABSENCE rather than a
 * decision: the MCP tree addresses `locations/global` as a constant
 * (parameter-manager.ts, write-client.ts). A console store on another location
 * therefore has no MCP twin, and pointing an entry here at one would report
 * "has no value yet" for every parameter in it — a wrong answer rather than a
 * refusal. Give `/mcp` a location before giving it such a store.
 */
const McpStore = z.object({
  /**
   * The GCP project id, and the store's ADDRESS. It is what a refusal names and
   * what `list_managed_namespaces` reports capabilities under, so it must be
   * unique within one server's list.
   */
  project: z.string().min(1),
  /** What a human reading a tool result calls it. Defaults to the project id. */
  label: z.string().min(1).optional(),
  /**
   * The canonical-path prefixes THIS store manages.
   *
   * They are what BINDS a parameter path to a project, a credential and a
   * capability, so two stores on one server may not declare overlapping
   * prefixes — the `superRefine` below refuses it, and the server refuses it
   * again at boot.
   */
  namespaces: z.array(z.string().min(1)).min(1),
  /**
   * The `env:` KEY holding this store's VIEWER service-account key JSON.
   *
   * A NAME, not a `${REF}`, for the reason `adminKeyVar` is one: the credential
   * travels by the scope that already exists for it, so there is one place to
   * get the scoping right rather than two. `env:` is the scope that lands on the
   * bundle, which is the component that answers `/mcp`.
   *
   * NEVER AN ADMIN KEY, and that is not a convention here — it is a consequence.
   * `viewerKeyVar` must be a key of this server's own `env:`, and the
   * `consoleStores:` rules above already refuse an `adminKeyVar` whose key OR
   * whose `${REF}` appears in any server's `env:` under any name. So a console
   * admin credential cannot be reached through this field without failing one of
   * those first.
   */
  viewerKeyVar: z.string().min(1),
});

/**
 * ONE store a custody deposit may write into, by NAME — a store that is not
 * this strad's own slug namespace. See `src/http/deposit.ts`.
 *
 *   depositStores:
 *     - name: zimmer-production
 *       format: parameter          # strad's parameter envelope
 *       project: zimmer-secrets-prod
 *       prefixes: ["/zimmer/production/secrets/static/"]
 *     - name: deploy-workflow
 *       format: secret-manager     # a plain Secret Manager secret
 *       project: my-deploy-secrets
 *       keyVar: DEPLOY_DEPOSIT_SERVICE_ACCOUNT_KEY_JSON
 *       prefixes: ["app-"]
 *       labels: { app: my-app }
 *       replace: true
 *
 * Any `deposit:` caller may create in a declared store, unless its own
 * `deposit.stores:` lists others or its `deposit.into:` narrows it (a
 * narrowed caller reaches stores only by listing them). A REPLACE needs the
 * store named in the caller's `deposit.stores:` as well as `replace: true`
 * here: an overwrite takes consent on both sides. A store with no entry here
 * (the CI store, say) is not depositable by any spelling.
 *
 * TWO FORMATS, chosen by how the store's READER reads it, not by taste:
 *
 *   - `parameter` writes what strad's console writes: a secret parameter in
 *     Parameter Manager, its value in Secret Manager, base64url-enveloped, with
 *     the per-parameter `secretAccessor` grant — the format Zimmer's resolver
 *     reads `zimmer-secrets-*` in. The project must be one of this server's
 *     `consoleStores:`, and the write goes through that entry's admin client
 *     (`adminKeyVar`); every prefix must sit inside that entry's namespaces.
 *   - `secret-manager` writes a plain Secret Manager secret, the bytes as
 *     they are, for a reader that accesses Secret Manager directly (a deploy
 *     workflow over OIDC). Its credential is its OWN `keyVar`, a `consoleEnv:`
 *     key, and never a console admin key: it is meant to be a deposit-only
 *     identity holding `secretmanager.secrets.get`, `secrets.create`,
 *     `versions.list` and `versions.add`, and nothing that reads a value. Never
 *     on a project the config fronts as a parameter store
 *     (`parameterStoreProjects`), and never a prefix `isStradOwnedTarget`
 *     matches.
 *
 * `prefixes` bind what may be written: a target is a prefix plus ONE final
 * segment. For `parameter` a prefix is a path ending in `/` and the segment an
 * environment-variable name; for `secret-manager` it is the start of a secret
 * id. Nothing under `/strad/` is a deposit store — strad's own namespaces go
 * through the slug route and its refusals, on the deployment that owns them.
 *
 * `replace: true` is the only deposit that can write over an existing value,
 * and then only when the request asks for it. Off by default.
 */
const DepositStore = z
  .object({
    /** What the caller names. The slug alphabet; unique across the config. */
    name: SLUG,
    /** Who reads it, for a refusal or a receipt. */
    title: z.string().min(1).optional(),
    format: z.enum(["parameter", "secret-manager"]),
    /** The GCP project id. */
    project: z.string().min(1),
    prefixes: z.array(z.string().min(1)).min(1),
    /** `secret-manager` only, and required there: a `consoleEnv:` key. */
    keyVar: z.string().min(1).optional(),
    /** `secret-manager` only: labels set on a secret the deposit CREATES. */
    labels: z.record(z.string().min(1), z.string()).prefault({}),
    replace: z.boolean().default(false),
  })
  .strict();

/**
 * One FLOW-THROUGH grant: a hosted server calling ANOTHER slug through core.
 *
 *   - slug: housing-search-2026
 *     kind: supplementary-image
 *     reaches:
 *       - slug: google-sheets-tadas-tadasant-rw
 *         tools: [get_sheet_values, update_sheet_values]
 *         pin:
 *           spreadsheet_id: "1HHgyj_..."
 *
 *   - slug: google-sheets-tadas-tadasant-rw
 *     reachableFrom: [housing-search-2026]
 *
 * The server calls `POST {STRAD_CORE_URL}/_strad/reach/{its slug}/mcp` with its
 * component's own internal token, and gets an MCP session over exactly the
 * tools named here — no new credential anywhere, because the target's
 * credential never leaves the target's container. See src/http/reach.ts.
 *
 * LEAST PRIVILEGE, in four places, all of them checked-in config:
 *
 *   - `tools:` is an exhaustive allow list, never "every tool", and each entry
 *     must also pass the target's OWN `tools:` policy, so a grant can never
 *     exceed what the target slug serves to anyone.
 *   - `pin:` fixes named arguments to exact values on every call — the one
 *     spreadsheet a grant may touch, say. A call that omits a pinned argument
 *     or sends another value is refused before it reaches the target.
 *   - Both sides consent: the target's `reachableFrom:` must name the source.
 *   - No chains: a target that itself `reaches:` something is refused, so a
 *     grant is one hop and its reach is readable off two entries.
 *
 * Neither field may be written at runtime (src/config/overlay.ts); a grant is a
 * deploy, reviewed like `entitlements:`. The cross-entry rules are checked by
 * `npm run config:check`, not at boot: a runtime REMOVAL of either slug must
 * stay possible, and it would leave the other half dangling. The route only
 * ever serves a grant both halves still agree on (`activeGrants`).
 */
export const ReachGrant = z
  .object({
    /** The target slug. */
    slug: SLUG,
    /** The target's tools this grant may list and call. Exhaustive. */
    tools: z.array(z.string().min(1)).min(1),
    /** Arguments fixed to exact values on every call. */
    pin: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .prefault({}),
  })
  .strict();

const ServerBase = z.object({
  /** Stable identifier. Tools are namespaced `<slug>__<tool>`. */
  slug: SLUG,
  /** Human label shown in the UI / errors. Defaults to the slug. */
  title: z.string().optional(),
  description: z.string().optional(),
  /** Roles permitted to use this server. Empty = nobody (fail closed). */
  entitlements: z.array(Role).default([]),
  /** Set false to keep the entry but stop serving it. */
  enabled: z.boolean().default(true),
  /** Capability: the tools this slug may list AND call. Omit for all of them. */
  tools: ToolPolicySchema.optional(),
  /**
   * The hosted servers allowed to call THIS slug through core — the target's
   * half of a {@link ReachGrant}. Naming a source here grants it nothing on its
   * own; the source's `reaches:` must name this slug too.
   */
  reachableFrom: z.array(SLUG).default([]),
  /** Per-request upstream timeout in ms. The MCP SDK defaults to 60s at
   *  every hop, which silently kills long tool calls; make it explicit. */
  timeoutMs: z.number().int().positive().default(120_000),
  /**
   * This server authenticates as a person, and the console runs the consent.
   * Omit it for every server that does not. See {@link OAuthConnector}.
   */
  oauth: OAuthConnector.optional(),
  /**
   * `${NAME}`s this server may deploy WITHOUT, staying inactive until they land.
   *
   *   - slug: apify
   *     kind: remote-http
   *     url: https://mcp.apify.com/mcp
   *     headers:
   *       Authorization: "Bearer ${APIFY_TOKEN}"
   *     mayBeUnseeded: [APIFY_TOKEN]
   *
   * It does NOT mean "this server works without the value" — it means the
   * DEPLOY may proceed without it. Adding a slug whose credential nobody has
   * seeded yet used to red the whole deploy (`scripts/render-spec.ts` exits 1 on
   * the first `${NAME}` held in neither namespace), so onboarding a server
   * carried a human gate: seed the secret before the PR merges, or take the
   * fleet's deploy down with it. Named here, that name warns instead, this slug
   * alone comes up `unconfigured` (see gateway/unconfigured.ts), and every other
   * server deploys normally.
   *
   * PER NAME, and not a flag on the server, because the flag would give away the
   * thing the gate is for. `mayBeUnseeded: true` beside a typo'd
   * `${APIFY_TOKN}` degrades forever in silence; a LIST names the credential a
   * human decided to defer, so the typo is a name nobody listed and still fails
   * the deploy loudly. The deploy gate also rejects an entry this server
   * references nowhere — a waiver for a name that is not used is itself the typo
   * (see src/deploy/unseeded.ts).
   *
   * A name is only waived when EVERY enabled server referencing it waives it.
   * One server deferring a token another server needs to boot is not a deferral.
   *
   * HOW FAST IT ACTIVATES depends on where the value is read, and the two are
   * not close:
   *   - a `url:`, `headers:` or builtin `options:` ref under
   *     `gcp-parameter-store` is resolved on the request path, so seeding the
   *     value activates the slug within `gateway.secrets.negativeTtlSeconds`
   *     (shared namespace) or `ttlSeconds` (the server's own) — no redeploy.
   *   - a `supplementary-image`'s `env:` is baked onto a container strad does
   *     not run, and under the `env` provider so is everything else. Those need
   *     a redeploy after seeding — not a PR, but not a TTL either.
   */
  mayBeUnseeded: z.array(z.string().min(1)).default([]),
});

/**
 * `oauthRefresh.discoveryProxy:` — read the upstream's OAuth metadata through a
 * third-party unblocking proxy, for an upstream whose firewall refuses this
 * deployment's cloud egress on its discovery documents only.
 *
 *     oauthRefresh:
 *       ...
 *       discoveryProxy:
 *         via: brightdata
 *         apiKeyFrom: strad-fetch
 *
 * It covers the console Connect's metadata GETs and NOTHING else: the
 * protected-resource document and the authorization server's. Those are
 * public and carry no credential. The MCP probe, the client registration, the
 * code exchange and every refresh still go out from strad directly — a code or
 * a refresh token through a third party is a credential handed to it — and
 * Connect checks the token endpoint answers strad before anyone signs in.
 *
 * It is a workaround for the upstream's bot protection, and it sends the
 * upstream's metadata URLs to the proxy. Opt in per slug, deliberately.
 * See src/connectors/discovery-proxy.ts.
 */
const DiscoveryProxySchema = z.object({
  /** The proxy. BrightData's Web Unlocker request API is the one strad speaks. */
  via: z.literal("brightdata"),
  /**
   * The slug whose own namespace holds `BRIGHTDATA_API_KEY` — `strad-fetch`,
   * which already escalates to BrightData, so one key serves both. Defaults to
   * this server. The console reads it with its admin credential at Connect
   * time; no running server is handed it.
   */
  apiKeyFrom: z.string().min(1).optional(),
  /** The Web Unlocker zone. strad-fetch's own is the default. */
  zone: z.string().min(1).default("mcp_server_unlocker"),
});

/**
 * `oauthRefresh.registration:` — the client identity Connect registers with, for
 * an upstream that only registers clients it recognises.
 *
 *     oauthRefresh:
 *       tokenUrl: ${FIGMA_TOKEN_URL}
 *       clientId: ${FIGMA_CLIENT_ID}
 *       clientSecret: ${FIGMA_CLIENT_SECRET}
 *       clientAuth: post
 *       refreshToken: ${FIGMA_REFRESH_TOKEN}
 *       resource: https://mcp.figma.com/mcp
 *       registration:
 *         clientName: Claude Code (strad)
 *
 * Without it strad registers as `strad (<env>) <slug>`. Figma's registration
 * endpoint answers that with a 403: it registers a client only when its
 * `client_name` starts with the name of an MCP client on Figma's list, and strad
 * is not on it. `clientName` is the whole override — the redirect URI, the
 * grant types and everything else strad sends stay strad's own.
 *
 * It also lets Connect REGISTER a confidential client. Without this block a
 * server that declares `clientSecret:` must have its client seeded by hand; with
 * it, and `clientSecret:` as one `${NAME}`, Connect registers with
 * `client_secret_<clientAuth>` and writes the secret it is issued beside the
 * client id. Figma issues one to every client it registers and refuses a
 * refresh without it. See src/connectors/upstream.ts.
 *
 * Opt in per slug. It is an identity claim made to a third party, and it does
 * nothing for an upstream that registers anyone.
 */
const RegistrationSchema = z.object({
  /**
   * The RFC 7591 `client_name`. A literal: the consent screen shows it, and the
   * Connect page shows it before anyone clicks.
   */
  clientName: z
    .string()
    .min(1)
    .max(200)
    .refine((v) => secretRefsIn(v).length === 0, {
      message: "registration.clientName must be a literal, not a ${NAME}",
    }),
});

/**
 * `oauthRefresh:` — this upstream takes short-lived OAuth access tokens, and
 * strad holds the refresh token that mints them.
 *
 *   - slug: granola
 *     kind: remote-http
 *     url: https://mcp.granola.ai/mcp
 *     oauthRefresh:
 *       tokenUrl: https://mcp-auth.granola.ai/oauth2/token
 *       clientId: ${GRANOLA_CLIENT_ID}
 *       refreshToken: ${GRANOLA_REFRESH_TOKEN}
 *       resource: https://mcp.granola.ai/mcp
 *
 * strad sends `Authorization: Bearer <access token>` itself, minting a new one
 * before the old one expires or when the upstream answers 401. A provider that
 * rotates refresh tokens on use has the new one written back to the parameter
 * store through core's admin credential, so a restart reads the live one. See
 * src/gateway/adapters/oauth-refresh.ts.
 *
 * Every field is resolved per operation like `url:` and `headers:`, through the
 * server's own namespace first. `refreshToken` and `clientSecret` must each be
 * exactly one `${NAME}` — a literal is a credential committed to the config, and
 * the write-back needs a NAME to write to. The `superRefine` below enforces it.
 */
const OAuthRefreshSchema = z.object({
  /** The token endpoint. https, or http to a loopback host. May be a `${NAME}`. */
  tokenUrl: z.string().min(1),
  /** The OAuth client id. A literal, or a `${NAME}`. */
  clientId: z.string().min(1),
  /** The client secret, for a confidential client. Omit for a public (PKCE) one. */
  clientSecret: z.string().min(1).optional(),
  /**
   * How a client secret is sent: `basic` (HTTP Basic, RFC 6749's default) or
   * `post` (in the form body). Ignored without a `clientSecret` — a public
   * client sends its `client_id` in the body either way.
   */
  clientAuth: z.enum(["basic", "post"]).default("basic"),
  /** The refresh token, as exactly one `${NAME}`. */
  refreshToken: z.string().min(1),
  /** `scope`, sent on every refresh. Omit to keep what was granted. */
  scope: z.string().min(1).optional(),
  /**
   * RFC 8707 `resource`, sent on every refresh. An MCP-spec authorization
   * server expects it and binds the token to it: set it to the server's `url`.
   * Omit for a provider that does not know the parameter.
   */
  resource: z.string().min(1).optional(),
  /** Read Connect's metadata through a proxy. See {@link DiscoveryProxySchema}. */
  discoveryProxy: DiscoveryProxySchema.optional(),
  /** How Connect registers its client. See {@link RegistrationSchema}. */
  registration: RegistrationSchema.optional(),
  /**
   * Extra query parameters for Connect's authorization URL, for a server that
   * takes "issue a refresh token" as a parameter rather than as the
   * `offline_access` scope. Google's is `access_type: offline` with
   * `prompt: consent`; without both, a consent there ends in
   * `no_refresh_token`.
   *
   * Literals: the console does not resolve references, and every value is in a
   * browser's address bar. The `superRefine` refuses a `${NAME}`, and every
   * parameter that is not in `UPSTREAM_AUTHORIZE_PARAMS`. The token requests
   * are untouched.
   *
   * Optional with no default: the parsed block is one of the terms a Connect
   * transaction binds (`upstreamConfigTerms`), and a block that does not
   * declare this has the terms it would have without it.
   */
  authorizeParams: z.record(z.string(), z.string()).optional(),
});

/**
 * kind: remote-http
 *
 * Proxy an MCP server that already exists somewhere on the internet.
 * strad holds the credential and forwards over Streamable HTTP.
 *
 *   - slug: granola
 *     kind: remote-http
 *     url: https://mcp.granola.ai/mcp
 *     headers:
 *       Authorization: "Bearer ${GRANOLA_TOKEN}"
 *
 * A static bearer is the simple case. An upstream whose access tokens expire
 * takes `oauthRefresh:` instead — see {@link OAuthRefreshSchema}.
 */
const RemoteHttpServer = ServerBase.extend({
  kind: z.literal("remote-http"),
  url: z.string().url(),
  headers: HeaderMap,
  oauthRefresh: OAuthRefreshSchema.optional(),
});

/**
 * kind: local-tunnel
 *
 * Proxy an MCP server running on a machine a HUMAN owns — a laptop, a desktop —
 * reached over a tunnel that machine dials out to (Cloudflare, ngrok, Tailscale
 * Funnel). On the wire it is Streamable HTTP, exactly like `remote-http`.
 *
 *   - slug: anki
 *     kind: local-tunnel
 *     url: https://anki.example.trycloudflare.com/
 *
 * WHY IT IS ITS OWN KIND, when the transport is identical to remote-http.
 *
 * Because the two differ on the only question anything downstream asks about a
 * failure: WHOSE PROBLEM IS IT? A `remote-http` that stops answering is a third
 * party's outage — rare, unplanned, worth a look. A `local-tunnel` that stops
 * answering is a laptop that got closed, which is the NORMAL STATE of this kind
 * and the entire point of it: reachable while the machine is up, cleanly gone
 * while it is not.
 *
 * Encoding that as a flag on remote-http would leave every consumer — the
 * reachability monitor, `/healthz`, the deploy gate, the console — unable to
 * tell a broken vendor from a closed lid. As its own `kind` the distinction is
 * carried, once, to all of them.
 *
 * The behavioural consequences live in three places:
 *   - `connectTimeoutMs` below: a bounded handshake, so an offline machine is a
 *     seconds-long failure rather than a minute-long hang.
 *   - gateway/adapters/http.ts: an offline machine is reported as such, in
 *     strad's own words, rather than as a generic upstream fault.
 *   - gateway/mcpServer.ts: an offline machine does not fail a `?servers=`
 *     listing that also named servers which ARE up.
 */
const LocalTunnelServer = ServerBase.extend({
  kind: z.literal("local-tunnel"),
  /** The tunnel's public URL. The machine dials out; strad never dials in. */
  url: z.string().url(),
  headers: HeaderMap,
  /**
   * How long to wait for the machine to complete an MCP handshake.
   *
   * SEPARATE from `timeoutMs`, and much shorter, because they bound different
   * things. `timeoutMs` is how long a tool may take to RUN once the machine has
   * answered — and for this kind of server that can be genuinely long (driving a
   * browser, taking a screenshot). This is how long to wait to find out whether
   * anyone is home at all, which should be fast whatever the answer.
   *
   * A listing on this kind is not given `timeoutMs` either. When one goes
   * unanswered, strad asks whether anyone is home again, under this same bound
   * (`LOCAL_LISTING_MS` in gateway/adapters/http.ts).
   *
   * Without it the handshake inherits the MCP SDK's 60s default and a closed
   * laptop costs a full minute per request. Five seconds is comfortably more
   * than a tunnel's round trip and comfortably less than a human's patience.
   */
  connectTimeoutMs: z.number().int().positive().default(5_000),
  /**
   * How to bring this machine back — the answer to the only question an
   * unreachable local-tunnel raises.
   *
   * When the machine is not answering, strad replaces this slug's tools with a
   * single `troubleshoot_host` tool (see gateway/troubleshoot.ts) and hands
   * whatever is here to whoever calls it. It is also appended to the error a
   * real tool call raises while the machine is down.
   *
   *   recovery:
   *     machine: "Tadas's MacBook"
   *     commands:
   *       - "launchctl kickstart -k gui/$(id -u)/com.cloudflare.cloudflared"
   *     notes: "Anki itself must be open — the MCP server lives inside the app."
   *
   * OPTIONAL, and the surface exists without it: strad falls back to generic
   * guidance built from what it knows (the slug, the tunnel hostname) plus a
   * link to the docs. It will not GUESS a command — a tunnel name inferred from
   * a hostname is right often enough to be trusted and wrong often enough to
   * waste an afternoon — so an entry with no `commands:` gets an honest generic
   * answer rather than a confident wrong one.
   *
   * WHAT NOT TO PUT HERE: this text is returned to every client entitled to the
   * slug. It is for commands and machine names, not for credentials, internal
   * hostnames, or anything a `${REF}` would be the right home for. Nothing here
   * is secret-resolved, deliberately — a `${NAME}` written in this block reaches
   * a caller verbatim as those six characters, not as a value.
   */
  recovery: z
    .object({
      /** Whose machine it is, for a human reading a tool result. */
      machine: z.string().min(1).optional(),
      /** Exact commands to run ON THAT MACHINE, in order. */
      commands: z.array(z.string().min(1)).default([]),
      /** Anything else its owner needs to know (a GUI app to open, ...). */
      notes: z.string().min(1).optional(),
    })
    .prefault({}),
  /**
   * Let this machine DEPOSIT secrets into strad's store, write-only.
   *
   * For strad-hostd's custody server (docs/servers/hostd-custody.md): it
   * captures a credential in the owner's browser and posts it to
   * `POST /_strad/deposit/{slug}/{VARIABLE}`, so the value goes laptop → core
   * and never through a model. Present, the route accepts a bearer DERIVED
   * from this entry's own `Authorization: Bearer ${NAME}` key — an HMAC of it,
   * src/secrets/deposit-wire.ts — which is why the header must be exactly that
   * shape.
   *
   *   deposit: {}               # present is the consent; every list is optional
   *
   *   deposit:
   *     into: [granola, linear]   # optional; omitted, any slug
   *     paramsVariables:          # optional; exact pairs past into:
   *       ssh-example-staging: [SSH_PRIVATE_KEY]
   *     gatewayVariables: [STRAD_STATE_GCS_BUCKET]  # optional; omitted, any gateway name
   *     stores: [zimmer-production]                 # optional; omitted, any deposit store
   *
   * The block being PRESENT is the consent: it is what makes this machine a
   * deposit caller at all. Each list below only NARROWS what that caller may
   * name, and an omitted list narrows nothing. What a deposit can do is fixed
   * by the route (src/http/deposit.ts), not by this block: CREATE a secret
   * that does not already resolve, never overwrite one, never read one.
   *
   * The slug route creates a SECRET parameter at
   * `/strad/{env}/mcp/{slug}/static/{VARIABLE}` that does not already exist
   * under `static/` or `oauth/` and does not already resolve for the slug.
   * Never `oauth/`, never a plain parameter, never an overwrite, never a
   * read. `into:` narrows which slugs; `paramsVariables:` names exact
   * (slug, VARIABLE) pairs on `params: true` slugs that pass `into:` even
   * when it does not name their slug. It widens nothing for a caller with no
   * `into:`, which already reaches every slug. Each listed slug must be
   * `params: true` and each name one the route would accept.
   *
   * The gateway route, `POST /_strad/deposit/_gateway/{VARIABLE}`, creates
   * `/strad/{env}/gateway/static/{VARIABLE}`: the namespace every server's
   * `${NAME}` falls back to, where a bundle's `tailnet.authKey` and the state
   * store's `STRAD_STATE_GCS_*` names live. Any name the route does not
   * refuse (`gatewayDepositRefusal`, `gatewayDepositConflict`) — `STRAD_*`
   * names included; boot keys, capability switches and steering values
   * excluded. `gatewayVariables:`, present, narrows
   * it to exactly the names listed.
   *
   * The store route, `POST /_strad/deposit/_store/{store}/{target}`, writes
   * into a store OUTSIDE this strad's slug namespaces — another system's
   * parameter store, or a Secret Manager project — that some secrets server
   * declares in `depositStores:`, which says what may be written there and
   * with which credential. `stores:`, present, narrows it to the stores
   * listed, and each must be declared. It is the one deposit that can
   * replace a value, and only where the store's entry says `replace: true`.
   *
   * A caller `into:` narrows is a narrowed caller everywhere: it reaches the
   * gateway route only through `gatewayVariables:` and the store route only
   * through `stores:`. A REPLACE into a store needs the store named in
   * `stores:` whoever the caller is.
   *
   * Honoured from the CHECKED-IN config only: a runtime roster write may not
   * declare or change it (src/config/overlay.ts), and the route reads its
   * callers from the deploy's own document.
   */
  deposit: z
    .object({
      into: z.array(SLUG).min(1).optional(),
      paramsVariables: z
        .record(SLUG, z.array(z.string().min(1)).min(1))
        .optional(),
      gatewayVariables: z.array(z.string().min(1)).min(1).optional(),
      stores: z.array(SLUG).min(1).optional(),
    })
    .strict()
    .optional(),
});

/**
 * Names a process reads at boot as its own configuration or credentials: what
 * core and a bundle hydrate from the gateway namespace, and the resolver's own
 * bootstrap variables. A gateway deposit can never create one: an unset
 * `STRAD_TOKENS`, `CONSOLE_SESSION_SECRET` or `STRAD_OAUTH_KEY` created by a
 * depositor is a token, a console session or an OAuth grant of the
 * depositor's own minting.
 */
const GATEWAY_DEPOSIT_NEVER: ReadonlySet<string> = new Set<string>([
  ...CORE_BOOT_ENV_KEYS,
  ...BUNDLE_BOOT_ENV_KEYS,
  ...Object.values(RESOLVER_ENV),
]);

/**
 * Why `name` may never be deposited into the GATEWAY namespace, on any config,
 * or undefined when only `gatewayDepositConflict` can still refuse it.
 *
 * Shared by the schema, which refuses a `deposit.gatewayVariables:` entry that
 * fails it, and the route (src/http/deposit.ts), which asks it on every call.
 *
 *   - not an environment-variable name;
 *   - a boot key (`GATEWAY_DEPOSIT_NEVER`);
 *   - a process-control name other than a `STRAD_*` one, or a capability
 *     switch (`depositNameRefusal`). `STRAD_*` is the family the gateway
 *     namespace is FOR — the state store's three names, a bundle's tailnet
 *     key — and nothing loads this namespace wholesale: a `STRAD_*` parameter
 *     here is read where some `${NAME}` names it, or by name by the one reader
 *     that is meant to (core's grant store reads the state store's three).
 *     The strad names that steer a process are the boot keys above.
 */
export function gatewayDepositRefusal(name: string): string | undefined {
  if (!isDepositVariable(name) || validateVariableName(name) !== null)
    return "it is not an environment-variable name";
  if (GATEWAY_DEPOSIT_NEVER.has(name))
    return "it is a name core or a bundle reads for itself at boot";
  return depositNameRefusal(name, true);
}

/** A config key whose value decides WHERE something is sent. */
const STEERING_KEY = /(url|uri|endpoint)$|^resource$|^discoveryProxy$/i;

/**
 * Every `${NAME}` in one server entry whose value would steer rather than
 * authenticate, with why: a URL-shaped field anywhere in the entry (`url:`,
 * `oauthRefresh.tokenUrl`, `resource`, `discoveryProxy`, a builtin's
 * `options:` URLs), and an `env:` value whose KEY is a non-`STRAD_*`
 * process-control name or a capability switch. A deposit supplies a credential; one of these would
 * decide where a slug's traffic, refresh token or client secret goes, or what
 * the server may do. Shared by the slug route (for its target) and the
 * gateway route (for every server, since the gateway is every slug's
 * fallback). An `env:` value whose key merely LOOKS like an endpoint is not
 * recognised (limitations.md).
 */
export function steeringRefs(server: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const entry = (server ?? {}) as Record<string, unknown>;
  const slug = String(entry.slug);
  const walk = (node: unknown, key: string): void => {
    if (typeof node === "string") {
      if (STEERING_KEY.test(key))
        for (const name of secretRefsIn(node))
          if (!out.has(name))
            out.set(
              name,
              `it is part of server "${slug}"'s ${key}, which decides where its traffic goes`,
            );
    } else if (Array.isArray(node)) {
      node.forEach((n) => walk(n, key));
    } else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) walk(v, k);
    }
  };
  walk(entry, "");
  const env = entry.env;
  if (env && typeof env === "object")
    for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
      // `STRAD_*` keys pass: a stateful server's `STRAD_STATE_GCS_*` are the
      // state store's credentials, and the names the gateway exists to hold.
      if (typeof v !== "string" || depositNameRefusal(k, true) === undefined)
        continue;
      for (const name of secretRefsIn(v))
        if (!out.has(name))
          out.set(
            name,
            `it sets ${k} on server "${slug}", which is configuration, not a credential`,
          );
    }
  return out;
}

/**
 * Why `name` may not be deposited into the GATEWAY namespace under THIS
 * config, or undefined. The gateway namespace is every slug's `${NAME}`
 * fallback, so a new name there is read wherever the config names it:
 *
 *   - by a `local-tunnel` entry — a machine's key, which a deposit could use
 *     to mint a caller (or reach the machine), exactly as the slug route
 *     refuses a local-tunnel target;
 *   - as a steering value of any server (`steeringRefs`) — a URL, or an
 *     `env:` key that is configuration or a capability switch;
 *   - by the gateway's own config, anything outside `servers:` and
 *     `bundles:`.
 *
 * Not part of `gatewayDepositRefusal` because the schema also judges the
 * runtime-merged roster, and a console-added entry that happens to reference
 * the name must not invalidate the whole overlay. The route asks it of the
 * config that runs, and `config:check` asks it of the file.
 */
export function gatewayDepositConflict(
  cfg: Record<string, unknown>,
  name: string,
): string | undefined {
  const references = (node: unknown): boolean => {
    if (typeof node === "string") return secretRefsIn(node).includes(name);
    if (Array.isArray(node)) return node.some(references);
    if (node && typeof node === "object")
      return Object.values(node).some(references);
    return false;
  };
  const servers = Array.isArray(cfg.servers)
    ? (cfg.servers as Record<string, unknown>[])
    : [];
  for (const s of servers) {
    if (s?.kind === "local-tunnel" && references(s))
      return `server "${String(s.slug)}" is a local-tunnel machine that reads it; its keys are placed by a human, not deposited`;
    const steering = steeringRefs(s).get(name);
    if (steering) return steering;
  }
  for (const [key, value] of Object.entries(cfg))
    if (key !== "servers" && key !== "bundles" && references(value))
      return `the gateway's own ${key}: reads it`;
  return undefined;
}

/**
 * `config:check`'s findings for every `deposit.gatewayVariables:` entry the
 * route would refuse under this config. A problem there, not a schema error,
 * for the reason on `gatewayDepositConflict`.
 */
export function gatewayVariableConflicts(cfg: StradConfig): string[] {
  const out: string[] = [];
  for (const s of cfg.servers) {
    if (s.kind !== "local-tunnel" || !s.deposit?.gatewayVariables) continue;
    for (const name of s.deposit.gatewayVariables) {
      const why = gatewayDepositConflict(
        cfg as unknown as Record<string, unknown>,
        name,
      );
      if (why)
        out.push(
          `server "${s.slug}" lists ${name} in deposit.gatewayVariables, but ` +
            `the route refuses it: ${why}.`,
        );
    }
  }
  return out;
}

/**
 * A Secret Manager secret id prefix: the id alphabet, ending in a separator,
 * so a prefix names a family of ids (`app-`) and never most of a project (`a`).
 */
const SECRET_ID_PREFIX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,198}[-_]$/;

/**
 * Whether a parameter path or a secret id is strad's OWN, by its FOLDED form —
 * the id Parameter Manager and Secret Manager actually key on — so `/STRAD/`
 * or `strad-prod-…` cannot spell around a lexical `/strad/` check.
 */
export function isStradOwnedTarget(pathOrId: string): boolean {
  return pathOrId.startsWith("/")
    ? parameterId(`${pathOrId}x`).startsWith("strad-")
    : pathOrId.toLowerCase().startsWith("strad");
}

/**
 * Every GCP project the config fronts as a PARAMETER store: each console and
 * mcp store, and each `format: parameter` deposit store. A plain Secret
 * Manager deposit into one of these would write raw bytes beside — or as a
 * new version of — a secret a parameter's envelope points at.
 */
export function parameterStoreProjects(cfg: {
  servers: ServerConfig[];
}): Set<string> {
  const out = new Set<string>();
  for (const s of cfg.servers) {
    if (s.kind !== "supplementary-image") continue;
    for (const c of s.consoleStores) out.add(c.project);
    for (const m of s.mcpStores) out.add(m.project);
    for (const d of s.depositStores)
      if (d.format === "parameter") out.add(d.project);
    const declared = { ...s.env, ...s.consoleEnv };
    const single = declared.SECRETS_PROJECT_ID;
    if (single && !single.includes("${")) out.add(single);
  }
  return out;
}

/**
 * Every problem with the config's `depositStores:` entries and the callers'
 * `deposit.stores:` grants, as sentences. Empty means the deposit route will
 * find each named store exactly where the grant says. See `DepositStore`.
 */
export function depositStoreIssues(cfg: { servers: ServerConfig[] }): string[] {
  const out: string[] = [];
  const owners = new Map<string, string>();
  const parameterStores = parameterStoreProjects(cfg);
  for (const s of cfg.servers) {
    if (s.kind !== "supplementary-image" || s.depositStores.length === 0)
      continue;
    const adminKeyVars = new Set(s.consoleStores.map((c) => c.adminKeyVar));
    for (const store of s.depositStores) {
      const where = `server "${s.slug}" deposit store "${store.name}"`;
      const twin = owners.get(store.name);
      if (twin)
        out.push(
          `${where} reuses a name server "${twin}" already gives a deposit store. A caller names a store, so the name must be unique across the config.`,
        );
      owners.set(store.name, s.slug);

      if (store.format === "parameter") {
        const console = s.consoleStores.find(
          (c) => c.project === store.project,
        );
        if (!console) {
          out.push(
            `${where} is format: parameter on project "${store.project}", which is not one of this server's consoleStores:. A parameter deposit writes through that store's console admin client, so the store must be one.`,
          );
        }
        if (store.keyVar !== undefined)
          out.push(
            `${where} is format: parameter and names keyVar:. A parameter deposit uses its consoleStores: entry's adminKeyVar; keyVar is for format: secret-manager.`,
          );
        if (Object.keys(store.labels).length > 0)
          out.push(
            `${where} is format: parameter and declares labels:, which only format: secret-manager sets.`,
          );
        for (const prefix of store.prefixes) {
          if (!prefix.startsWith("/") || !prefix.endsWith("/")) {
            out.push(
              `${where} lists prefix "${prefix}". A parameter prefix is a path that starts and ends with "/", and a deposit adds one variable name to it.`,
            );
            continue;
          }
          if (isStradOwnedTarget(prefix))
            out.push(
              `${where} lists prefix "${prefix}", under /strad/. strad's own namespaces are deposited through the slug route, with its refusals, on the deployment that owns them — never as a deposit store.`,
            );
          if (
            console &&
            !console.namespaces.some((ns) =>
              normaliseNamespace(prefix).startsWith(normaliseNamespace(ns)),
            )
          )
            out.push(
              `${where} lists prefix "${prefix}", which none of store "${store.project}"'s consoleStores: namespaces covers.`,
            );
        }
      } else {
        if (store.keyVar === undefined) {
          out.push(
            `${where} is format: secret-manager and names no keyVar:. It needs its own deposit credential, a consoleEnv: key.`,
          );
        } else {
          if (!(store.keyVar in s.consoleEnv))
            out.push(
              `${where} names keyVar: ${store.keyVar}, which is not a key of this server's consoleEnv:. A deposit credential may only arrive by consoleEnv:, the one scope rendered onto core alone.`,
            );
          if (adminKeyVars.has(store.keyVar))
            out.push(
              `${where} names keyVar: ${store.keyVar}, a consoleStores: adminKeyVar. A Secret Manager deposit uses its own deposit-only credential, never a console admin key.`,
            );
          for (const other of cfg.servers)
            if (
              other.kind === "supplementary-image" &&
              other.enabled &&
              store.keyVar in other.env
            )
              out.push(
                `${where} names keyVar: ${store.keyVar}, and server "${other.slug}" declares that key under env:, which is baked onto a bundle. Rename one of them.`,
              );
        }
        if (parameterStores.has(store.project))
          out.push(
            `${where} is format: secret-manager on project "${store.project}", which this config fronts as a parameter store. Raw bytes there would land beside the secrets parameters point at; use format: parameter.`,
          );
        for (const prefix of store.prefixes) {
          if (!SECRET_ID_PREFIX.test(prefix))
            out.push(
              `${where} lists prefix "${prefix}". A Secret Manager prefix is the start of a secret id — letters, digits, "_" and "-" — and ends in "-" or "_", so it names a family of ids.`,
            );
          if (isStradOwnedTarget(prefix))
            out.push(
              `${where} lists prefix "${prefix}", which spells a strad-owned secret id. strad's own secrets are never a deposit store.`,
            );
        }
      }
    }
  }

  for (const s of cfg.servers) {
    if (s.kind !== "local-tunnel" || !s.deposit?.stores) continue;
    for (const name of s.deposit.stores)
      if (!owners.has(name))
        out.push(
          `server "${s.slug}" lists ${name} in deposit.stores, but no secrets server declares a depositStores: entry named ${name}.`,
        );
  }
  return out;
}

/**
 * The `${NAME}` a deposit caller's bearer key lives under — the reference in
 * its `Authorization: "Bearer ${NAME}"` header — or null when the header is
 * absent or any other shape. Header names fold case, as HTTP's do.
 */
export function depositKeyRef(headers: Record<string, string>): string | null {
  const entry = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === "authorization",
  );
  if (!entry) return null;
  const token = bearerToken(entry[1]);
  return token ? soleRefName(token) : null;
}

/**
 * kind: supplementary-image
 *
 * An MCP server that ships as its own container image, published separately
 * from strad. strad deploys it as its own App Platform component (its own
 * `bundle`) on the private network and proxies to it. Adding one is one entry:
 *
 *   - slug: good-eggs
 *     kind: supplementary-image
 *     image: ghcr.io/tadasant/strad-server-good-eggs:latest
 *     bundle: bundle-good-eggs
 *
 * The component is internal-only: it gets `internal_ports: [8080]` and NO
 * `http_port`, so App Platform never mints a public route for it. A provider's
 * webhook reaches a mount through core, and only on a slug that declares
 * `inboundWebhook: true`.
 */
const SupplementaryImageServer = ServerBase.extend({
  kind: z.literal("supplementary-image"),
  image: z.string().min(1),
  /**
   * Deployment group. A supplementary image owns its bundle — but several
   * servers backed by the SAME image may share one bundle, each on its own
   * `path` (e.g. bundle-google serves gmail, calendar and docs from one image).
   */
  bundle: SLUG,
  /** Path the image serves MCP on, inside the container. Must be unique among
   *  servers sharing a bundle. */
  path: z.string().startsWith("/").default("/mcp"),
  /** Env passed to the component. Values may be `${SECRET_REF}`. */
  env: z.record(z.string(), SecretRef).prefault({}),
  /**
   * Opt this server into PARAMETER RESOLUTION. When true, everything under
   * `/strad/{env}/mcp/{slug}/*` — both kinds, `oauth/` ahead of `static/` — in
   * the secrets system (non-secret values
   * from Parameter Manager, secret values from Secret Manager) is resolved and
   * injected as this server's environment — see src/secrets/parameters. For a
   * supplementary image that resolution happens at DEPLOY time (render-spec, with
   * the resolver credential, scoped onto the bundle); the container itself holds
   * no cloud credential. It is the modern alternative to hand-writing `${REF}`
   * entries in `env:`.
   */
  params: z.boolean().default(false),
  /**
   * This server has a tool that asks a human before it acts (gmail's
   * `send_email`), so core forwards the caller's confirmation channel to it on
   * every `tools/call`. Off by default: the channel's URL is a credential for
   * that session's prompts, and a mount that does not ask has no business
   * holding it. With it off, a confirmed tool on this slug refuses every call.
   * See src/gateway/elicitation.ts.
   */
  confirmations: z.boolean().default(false),
  /**
   * This slug's confirmed tools run WITHOUT a human: core tells the bundle so,
   * on every `tools/call`, and the bundle answers the tool's own prompt with
   * `accept` instead of asking anyone. The case is a mailbox that is the
   * agent's own (Zimmer's), where a confirmation would ask a human to approve
   * mail they are not sending as themselves. Off by default, and per SLUG: the
   * bundle is one process serving every mount, and only a call core made for
   * this slug carries the waiver.
   *
   * Exclusive with `confirmations: true`: a slug either forwards the caller's
   * channel or waives the human, and one declaring both is refused rather than
   * resolved. Core never forwards the caller's URL to a waived slug. Checked-in
   * config only (src/config/overlay.ts). See src/gateway/elicitation.ts.
   */
  skipConfirmations: z.boolean().default(false),
  /**
   * Open `POST /mcp-webhook/<slug>` on core, for a provider that can only push
   * over HTTP (Linear, a GitHub App). The component itself still gets no public route: core
   * passes the raw body and the provider's signature header to the mount, which
   * is the only thing that can check them. Off by default, because the route
   * takes no strad token. Checked-in config only (src/config/overlay.ts). See
   * src/http/inbound-webhook.ts.
   */
  inboundWebhook: z.boolean().default(false),
  /**
   * Headers the bundle sends on its approval requests (the POST and every
   * poll), for the edge in front of the approval URL rather than for the
   * approval service itself: a Cloudflare Access service token is the case.
   *
   *     confirmationHeaders:
   *       CF-Access-Client-Id: "${ZIMMER_CF_ACCESS_CLIENT_ID}"
   *       CF-Access-Client-Secret: "${ZIMMER_CF_ACCESS_CLIENT_SECRET}"
   *
   * Resolved by CORE, per call, out of this slug's own namespace before the
   * shared one, exactly like `headers:`, and forwarded with the channel. They
   * only ever go to a URL core held to `gateway.elicitation.allowedUrlPrefixes`.
   * A ref that cannot be resolved refuses the confirmed tool alone; the
   * slug's other tools are unaffected. Requires `confirmations: true`.
   */
  confirmationHeaders: HeaderMap,
  /**
   * Variables this server may WRITE BACK to its own managed parameter.
   *
   * The case is a credential that rotates ON USE — X's OAuth refresh tokens are
   * the shape: every refresh returns a new one and kills the previous. Without
   * this the process rotates in memory, the container restarts, and it comes
   * back holding a value the upstream invalidated. See src/secrets/param-route.ts
   * for the mechanism and src/http/params.ts for the routes.
   *
   * An ALLOWLIST BY NAME, never a blanket write: a server may rewrite only names
   * it already holds. Enforced in the `superRefine` below — it requires
   * `params: true` (the flag that injects the namespace this writes into) and a
   * legal environment-variable name, which is what confines the write to this
   * server's own `/{slug}/` namespace. A name is a variable, not a path: there
   * is no spelling of one that escapes the namespace, because core composes the
   * path from the slug and the name and never from a URL.
   *
   * WHICH KIND inside that namespace follows the same precedence as the read. A
   * name this server also declares on its `oauth:` connector is written to
   * `oauth/` when the store holds it there — the kind the console's consent
   * minted it under, and the one that outranks `static/` on the way back out —
   * and to `static/` when only a hand-seeded copy exists. Every other name is
   * written to `static/`. The request never says.
   */
  paramsWritable: z.array(z.string().min(1)).default([]),
  /**
   * Variables this server re-reads AT RUNTIME, so a rotation reaches the running
   * container without a redeploy.
   *
   * THE GAP THIS CLOSES. Three of strad's four credential paths already resolve
   * at runtime: a gateway `${NAME}` (within `gateway.secrets.ttlSeconds`), a
   * `builtin`'s `params:` (per tool call, gateway/registry.ts), and an unhosted
   * server's `${NAME}` (per request). A SUPPLEMENTARY image's `params:` is the
   * one that does not — `renderAppSpec` bakes it onto the component as a SECRET
   * env var, and process environment is fixed at spawn. Rotating the credential
   * behind such a slug therefore meant redeploying the fleet by hand.
   *
   * WHAT BOUNDS IT IS THIS LIST, and that is what keeps the deployment
   * auditable. Only a name written here can move under a running process, so the
   * rendered spec still names every variable this component may ever hold — a
   * parameter created under this slug that nobody listed here changes nothing
   * until the next deploy. What is no longer pinned by the spec is the VALUE.
   *
   * A listed name that is not seeded yet is included on purpose. It bakes no env
   * var (there is nothing to bake), and the first poll after somebody seeds it
   * is what puts it on the container — so "seed a credential after the deploy"
   * stops needing a redeploy too, not just "rotate one".
   *
   * AN ALLOWLIST BY NAME, exactly like `paramsWritable:` above, and for the same
   * structural reason: core composes the store path from the CONFIG's slug and
   * the CONFIG's own copy of this string, never from the URL a caller sent (see
   * src/http/params.ts). Requiring `params: true` is what makes this disclose
   * nothing new — that flag already bakes this entire namespace onto this
   * component, so the container holds these values already. It just holds STALE
   * ones.
   *
   * WHAT IT CANNOT DO. The refresh updates the container's environment; whether
   * the upstream server NOTICES is a property of that server. One that reads
   * `process.env` when it builds a client per request (strad-fetch) picks the
   * new value up on the next call. One that snapshots its credential at mount
   * and memoises a connection (telegram's MTProto session, a Grafana client)
   * does not, and keeps the boot value until the next restart. The bundle host
   * says so at boot rather than leaving it silent — see HACKS.md #71.
   */
  paramsRefresh: z.array(z.string().min(1)).default([]),
  /**
   * Env for the CORE gateway only — the human console's half of this server.
   * It is NOT injected into the server's container, and that asymmetry is the
   * whole point.
   *
   * `env:` above lands on the component that answers /mcp. Anything in it is a
   * credential the AGENT path holds. `consoleEnv:` lands on core, which serves
   * the SSO-gated human console and nothing an agent can reach.
   *
   * The `secrets` server is why this exists: its MCP container runs as a viewer
   * with `roles/secretmanager.viewer` (list/describe — no `versions.access`), so
   * no tool, no bug and no prompt injection can pull a secret VALUE through
   * /mcp, because the credential it would have to use cannot. The console needs
   * a second, stronger service account to add/reveal/delete values — and that
   * one must never reach the MCP container, or the IAM split is theatre.
   *
   * (A plain broadcast SECRET env var would NOT do: appspec.ts forwards every
   * SECRET-typed broadcast var to every component, supplementary images
   * included. `consoleEnv:` is the only scope that reaches core and stops.)
   */
  consoleEnv: z.record(z.string(), SecretRef).prefault({}),
  /**
   * The parameter STORES this server's console page can switch between.
   *
   * One console page, N GCP projects. Absent (the default) the page resolves a
   * SINGLE store the old way, out of `SECRETS_PROJECT_ID` / `SECRETS_NAMESPACES`
   * / `SECRETS_ADMIN_SERVICE_ACCOUNT_KEY_JSON` — so every config written before
   * this field keeps working unchanged. Present, it REPLACES that reading
   * entirely: the console renders a store picker and every list, create, rotate,
   * note, reveal and delete is scoped to the selected entry.
   *
   * WHY IT IS `console`-PREFIXED, and not merely `stores:`. This field is read by
   * the SSO console and by nothing else; `mcpStores:` below is the `/mcp` half,
   * and the two are separate because the credential each carries is separate —
   * an admin key that lands on core alone, and a viewer key that lands on the
   * bundle. A deployment may declare either, both, or neither, and their
   * namespace lists need not match: the console's may be wider.
   *
   * WHAT THE TWO SHARE IS ONE ENTITLEMENT. There is nowhere in strad to say
   * "role X may call list_parameters, but only for namespace Y": entitlements
   * name SLUGS (gateway/entitlements.ts) and the `tools:` policy names TOOL
   * NAMES (gateway/toolPolicy.ts). So a slug whose `mcpStores:` names several
   * projects IS one entitlement spanning all of them, and everyone entitled to
   * that slug reaches every store on it. That is a deliberate posture decision
   * and not an oversight — what it does NOT do is level the stores' capability,
   * because each store is probed and called with its own credential.
   *
   * WHY THE CREDENTIAL IS NAMED AND NOT INLINED. `adminKeyVar` names a
   * `consoleEnv:` KEY rather than carrying a `${REF}` of its own. `consoleEnv:`
   * is the one scope appspec.ts lands on core and stops (see `consoleEnvVars`),
   * and it is already what preflight, store-check, seed-scope and the secret
   * roster understand a console-only name to be. A second, parallel route for
   * store-ADMIN credentials would be a second thing to get the scoping right in
   * — and the failure mode of getting it wrong is an admin key on a bundle,
   * which is the whole IAM split. The `superRefine` below makes the indirection
   * load-bearing: an `adminKeyVar` MUST be a key of this server's `consoleEnv:`,
   * and MUST NOT be a key of any server's `env:`.
   */
  consoleStores: z.array(ConsoleStore).default([]),
  /**
   * The parameter STORES this server's `/mcp` half can address.
   *
   * One container, N GCP projects. Absent (the default) the secrets tree resolves
   * a SINGLE store the old way, out of `SECRETS_PROJECT_ID` / `SECRETS_NAMESPACES`
   * / `SECRETS_SERVICE_ACCOUNT_KEY_JSON` in its own `env:` — so every config
   * written before this field keeps working unchanged. Present, `renderAppSpec`
   * emits a `SECRETS_STORES` descriptor onto this server's bundle and the tree
   * reads THAT instead, entirely: a config that says what its stores are does
   * not also get an env-derived one under whichever `SECRETS_PROJECT_ID` was
   * left lying around. Declaring both is refused below rather than resolved.
   *
   * THE DESCRIPTOR CARRIES NO CREDENTIAL. It carries project ids, namespaces and
   * the NAME of the `env:` key each store's viewer credential arrives under, so
   * a rendered app spec is readable and a deploy diff shows which store gained
   * or lost a namespace. The keys themselves are ordinary `env:` refs.
   *
   * WHAT MAKES IT SAFE TO PUT SEVERAL PROJECTS BEHIND ONE MCP SERVER. A
   * capability is a property of ONE credential on ONE project, and the secrets
   * tree keys it that way: one `projects:testIamPermissions` probe per store,
   * memoised per project id, and every gate — `get_secret_value`, all three
   * writes, the delete — consults the capability of the store the requested PATH
   * resolves to. The tool LIST is the union across stores, because an MCP listing
   * is static per container and there is no way to offer a tool for one store and
   * withhold it for another; the enforcement is not. See
   * servers/secrets/shared/src/capabilities.ts.
   */
  mcpStores: z.array(McpStore).default([]),
  /**
   * Stores a custody deposit may write into by NAME, besides this strad's own
   * slug namespaces. See {@link DepositStore}. Checked-in config only.
   */
  depositStores: z.array(DepositStore).default([]),
  /**
   * Other slugs this server may call through core — flow-through. See
   * {@link ReachGrant}. Supplementary images only: the caller is identified by
   * its component's internal token, which only a hosted component holds.
   */
  reaches: z.array(ReachGrant).default([]),
  /** Headers strad sends when proxying to it (e.g. a shared internal token). */
  headers: HeaderMap,
});

/**
 * kind: builtin
 *
 * An MCP server compiled into a strad image — the escape hatch for private,
 * internal servers (tadasant-internal registers its own here). Builtins are
 * cheap: several colocate in one bundle component at $0 marginal cost.
 *
 *   - slug: hello
 *     kind: builtin
 *     module: "@tadasant/strad-server-hello"
 *     bundle: core           # run in the gateway process itself
 */
const BuiltinServer = ServerBase.extend({
  kind: z.literal("builtin"),
  /** Module specifier resolved at boot. Must default-export a BuiltinModule. */
  module: z.string().min(1),
  /**
   * Which component hosts it. `core` = in the gateway process (default).
   * Any other value = a bundle component running the strad image in bundle
   * mode; the gateway proxies to it over the private network.
   */
  bundle: SLUG.default("core"),
  /** Options handed to the builtin's factory. May contain `${SECRET_REF}`. */
  options: z.record(z.string(), z.unknown()).prefault({}),
  /**
   * Opt into PARAMETER RESOLUTION. When true, everything under
   * `/strad/{env}/mcp/{slug}/static/*` is resolved from the secrets system and
   * merged into this builtin's `options` at launch (see gateway/registry.ts). For
   * a `core` builtin this happens in-process, at runtime — the concrete
   * "resolve, then inject into the child" path. See src/secrets/parameters.
   */
  params: z.boolean().default(false),
});

export const ServerConfig = z.discriminatedUnion("kind", [
  RemoteHttpServer,
  LocalTunnelServer,
  SupplementaryImageServer,
  BuiltinServer,
]);

/**
 * The kinds strad runs no container for: somebody else's server, at a URL.
 *
 * `remote-http` is a third party's; `local-tunnel` is the operator's own
 * machine. Neither gets a component, a bundle, an image or a deploy-time env,
 * so every part of the deploy and console layer that asks "is this one of ours
 * to run?" asks it here rather than naming a kind — which is what keeps a fifth
 * kind from having to be added to a dozen scattered comparisons.
 */
const UNHOSTED_KINDS = ["remote-http", "local-tunnel"] as const;

export function isUnhosted(
  server: ServerConfig,
): server is Extract<ServerConfig, { kind: (typeof UNHOSTED_KINDS)[number] }> {
  return (UNHOSTED_KINDS as readonly string[]).includes(server.kind);
}

/**
 * Every field of an unhosted server that strad resolves a `${NAME}` from, in its
 * own process: the `url:`, each `headers:` value, and — for a `remote-http` that
 * mints its bearer — each `oauthRefresh:` field.
 *
 * NAMED FIELDS, not a walk of the whole object, so a `${...}`-looking string in
 * a `description` or a `recovery:` note cannot invent a requirement. One list,
 * so the deploy gate, the per-server namespace layer and the console roster
 * cannot disagree about which names a server reads.
 */
export function unhostedRefFields(
  server: Extract<ServerConfig, { kind: (typeof UNHOSTED_KINDS)[number] }>,
): string[] {
  const out = [server.url, ...Object.values(server.headers)];
  if (server.kind === "remote-http" && server.oauthRefresh) {
    const o = server.oauthRefresh;
    out.push(o.tokenUrl, o.clientId, o.refreshToken);
    for (const optional of [o.clientSecret, o.scope, o.resource]) {
      if (optional !== undefined) out.push(optional);
    }
  }
  return out;
}

/**
 * An https URL, or an http one to a loopback host. The runtime twin is
 * `tokenUrlAllowed` in src/gateway/adapters/oauth-refresh.ts, which also covers
 * a `tokenUrl` that only resolves at request time.
 */
function loopbackOrHttps(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  return (
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  );
}

/**
 * The NAME in a value that is exactly one `${NAME}` and nothing else, or null.
 *
 * What `oauthRefresh.refreshToken` must be: the write-back composes a store path
 * from this name, and a value with anything around the reference — or no
 * reference at all — has no single name to write a rotated token back to.
 */
export function soleRefName(value: string): string | null {
  const names = secretRefsIn(value);
  return names.length === 1 && value === `\${${names[0]}}` ? names[0]! : null;
}

// ---------------------------------------------------------------------------
// Bundles — deployment groups
// ---------------------------------------------------------------------------

/**
 * TAILNET EGRESS for one bundle component: a userspace `tailscaled` in the
 * container, joined as a tagged, pre-authorized, ephemeral node, reached by the
 * `ssh` tree for a host that resolves into Tailscale's ranges and by nothing
 * else (docs/operate/tailnet). Rendered onto THIS component only — never the
 * broadcast — and only onto a `strad-bundle` image, the one that ships
 * `tailscaled`.
 *
 * `authKey` is a `${NAME}` reference and never a literal: it is a credential,
 * resolved at render the way a supplementary server's `env:` is. Use a
 * Tailscale OAuth client secret scoped to `auth_keys` for exactly `tags`, so a
 * redeploy mints its own ephemeral node and nothing long-lived ever sits on a
 * device. `enabled: false` is the rollback: the component renders without the
 * key and the container is what it was before the block existed.
 */
const BundleTailnet = z.object({
  enabled: z.boolean().default(true),
  authKey: z
    .string()
    .regex(
      /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/,
      "tailnet.authKey must be a single ${NAME} reference to the stored credential, never the key itself",
    ),
  /**
   * The ACL tags the node joins with. Required, and at least one, because an
   * untagged node carries the access of whoever minted its key.
   */
  tags: z
    .array(
      z
        .string()
        .regex(
          /^tag:[a-z0-9][a-z0-9-]*$/,
          "a tailnet tag is tag:<lowercase-name>",
        ),
    )
    .min(1),
  /** The node's tailnet name. Defaults to `strad-<gateway.env>-<bundle>`. */
  hostname: z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9-]{0,62}$/,
      "a tailnet hostname is lowercase letters, digits and dashes",
    )
    .optional(),
});

/**
 * A bundle is one App Platform component.
 *
 * `core` is implicit: the public gateway. Every other bundle is internal-only
 * and reached over the private network via ${bundle-name.PRIVATE_URL}.
 *
 * Rules (enforced below):
 *   - a bundle holding a `supplementary-image` server holds ONLY supplementary
 *     images, and they must all be the SAME image
 *   - `builtin` servers may share a bundle freely (that's the $0-marginal win)
 *
 * Two servers in one bundle MAY share a `path`. That is the capability-variant
 * case and it is the point of the whole design: `gmail-ro` and `gmail-rw` are
 * the same upstream at the same path in the same container, differing only in
 * their `tools:` policy, which the GATEWAY enforces. (Before capability moved to
 * the gateway, they could not even share a container — each needed its own
 * `*_ENABLED_TOOLGROUPS` value, and a component's env is the union of its
 * servers' env maps. That constraint is what made the fleet cost 12 bundles for
 * its 26 slugs. The staging fleet is 28 slugs in ONE bundle; the two other
 * non-core slugs are the `echo` builtin and the `deepwiki` remote-http, which
 * need no container of their own. A 29th supplementary slug, `zimmer-secrets`,
 * has its own bundle — for a reason capability cannot cause: it fronts a second
 * parameter store, and a store is `process.env`.)
 *
 * Sizing: a bundle that hosts a browser server runs a real Chromium (~1.06s per
 * launch, ~545MB peak RSS) and CPU — not RAM — is what binds it, because 1 vCPU
 * serialises page rendering. Co-locating everything in one bundle means that box
 * also runs `op` and 20 other upstream servers (which the config names as 28 slugs), so
 * size it up, not down.
 */
const BundleConfig = z.object({
  name: SLUG,
  /**
   * An App Platform compute plan, e.g. `apps-s-1vcpu-2gb`.
   *
   * A plain string HERE and a closed set at the deploy gate
   * (`src/deploy/instance-size.ts`), which is the same split as the strict
   * config parse and for the same reason: this parse runs at BOOT, in every
   * container, and the config versions independently of the image, so a schema
   * that rejected a plan it had not heard of would make an older image refuse
   * the config a newer one wrote. Nothing at runtime reads this field — only
   * the renderer does — and a field with no runtime meaning must not be able to
   * stop a container from starting.
   *
   * `check-config` and `render-spec` are strict about it, so a name
   * DigitalOcean does not sell fails on the pull request that writes it rather
   * than at `doctl apps update`, weeks later, after the merge.
   */
  instanceSizeSlug: z.string().default("apps-s-1vcpu-1gb"),
  instanceCount: z.number().int().positive().default(1),
  /**
   * Render an App Platform `liveness_health_check` on `GET /healthz`, which
   * RESTARTS the component after about three minutes of failed probes.
   *
   * Unset means "on for this repo's bundle image" (a repository named
   * `strad-bundle`), whose host answers 503 once its event loop has been
   * saturated for a minute (tadasant/strad#458). Any other image is off unless
   * this says `true`: a liveness check against an image with no `/healthz`
   * restarts it in a loop. `false` turns it off for a `strad-bundle` image.
   */
  liveness: z.boolean().optional(),
  /** Tailnet egress for this component. See `BundleTailnet` above. */
  tailnet: BundleTailnet.optional(),
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/**
 * The console session's two clocks, when `auth.google.session` does not set
 * them.
 *
 * 48 hours sliding, because renewal happens past the HALF-way mark: a cookie is
 * re-issued by any request in the second 24 hours of its window, so a human who
 * comes back every working day stays signed in, and a weekend away does not. 24 hours would not do it — a session renewed at 9am would go
 * unrenewed through a 9-to-6 day and be dead the next morning, which is the
 * daily bounce #46 exists to end.
 *
 * 7 days absolute, because it is the ceiling on the case renewal makes worse: a
 * stolen cookie the thief keeps using. Stateless sessions cannot be revoked one
 * at a time, so this number is how long that thief keeps the console unless
 * somebody rotates the signing key, which signs everyone out. A week means one
 * Google redirect a week for an active human — a redirect against a live Google
 * session, not a password.
 */
export const CONSOLE_SESSION_DEFAULTS = {
  slidingTtlSeconds: 48 * 60 * 60,
  absoluteTtlSeconds: 7 * 24 * 60 * 60,
} as const;
/** A minute: shorter is a unit mistake — a few hours written as seconds. */
const MIN_CONSOLE_SESSION_SECONDS = 60;
/** 30 days. Neither clock may be set past it. */
const MAX_CONSOLE_SESSION_SECONDS = 30 * 24 * 60 * 60;

/**
 * A door's sign-in allowlist (`src/auth/email-allowlist.ts`). At least one
 * address: an empty list would admit nobody, which is a lockout rather than a
 * policy, so it is refused here instead of being honoured at the door.
 */
const EMAIL_ALLOWLIST = z
  .array(z.string().trim().email().max(320))
  .min(1, "an empty allowlist admits nobody; leave the field unset instead");

/**
 * strad is on the open internet. There is no network perimeter — no tailnet,
 * no VPN, no IP allowlist. Auth is the ONLY gate. Two doors:
 *
 *   /mcp      — machines and interactive MCP clients. A static system token, or
 *               an access token strad's own authorization server issued
 *               (`mcpOAuth`, below). Never unauthenticated, never
 *               dev-bypassable, and never a console session — which of those
 *               two credentials it takes is enforced in code, not config.
 *   /console  — humans. Google OAuth (Workspace `hd` claim), with a dev bypass
 *               that itself still requires ADMIN_BOOTSTRAP_TOKEN, and — outside
 *               prod — a single-use login token either one can mint for an
 *               automated actor.
 */
const AuthConfig = z.object({
  google: z
    .object({
      enabled: z.boolean().default(false),
      /**
       * Google Workspace hosted domain. Verified against the `hd` claim on the
       * ID token — NOT the email suffix. A personal Google account can set its
       * email to `someone@tadasant.com`; only `hd` proves Workspace membership.
       */
      hostedDomain: z.string().min(1),
      /**
       * Optional: the only accounts the console admits. Checked after the `hd`
       * test, at sign-in AND on every request, so removing an address ends that
       * person's sessions at their next click. Unset, every verified member of
       * `hostedDomain` is admitted, as before. `src/auth/email-allowlist.ts`.
       */
      allowedEmails: EMAIL_ALLOWLIST.optional(),
      /** Roles granted to any admitted member of `hostedDomain`. */
      roles: z.array(Role).default([]),
      /**
       * How long a Google sign-in keeps the console open. Two clocks, both read
       * from THIS config on every request rather than from the cookie, so
       * tightening either one takes effect for sessions already issued
       * (src/auth/session.ts):
       *
       *   slidingTtlSeconds  — each session cookie's own lifetime. Once more than
       *                        half of it has run, the next request through the
       *                        console gate re-issues the cookie with a fresh
       *                        one. An active human is not signed out; a cookie
       *                        nobody uses dies this long after its last renewal.
       *   absoluteTtlSeconds — the cap, counted from the Google sign-in itself,
       *                        which renewal never moves. Past it the session is
       *                        refused however recently it was renewed, so a
       *                        stolen cookie that keeps being used still dies.
       *
       * Both bounded to 30 days, because a cap that config can raise without
       * limit is not a cap. Equal values give a fixed session with no sliding.
       */
      session: z
        .object({
          slidingTtlSeconds: z
            .number()
            .int()
            .min(MIN_CONSOLE_SESSION_SECONDS)
            .max(MAX_CONSOLE_SESSION_SECONDS)
            .default(CONSOLE_SESSION_DEFAULTS.slidingTtlSeconds),
          absoluteTtlSeconds: z
            .number()
            .int()
            .min(MIN_CONSOLE_SESSION_SECONDS)
            .max(MAX_CONSOLE_SESSION_SECONDS)
            .default(CONSOLE_SESSION_DEFAULTS.absoluteTtlSeconds),
        })
        .refine((s) => s.absoluteTtlSeconds >= s.slidingTtlSeconds, {
          message:
            "absoluteTtlSeconds must be at least slidingTtlSeconds (the cap " +
            `defaults to ${CONSOLE_SESSION_DEFAULTS.absoluteTtlSeconds}, 7 days, ` +
            "when unset): the cap is what bounds a renewing session, and a cap " +
            "shorter than one cookie is a sliding window nobody can use",
          path: ["absoluteTtlSeconds"],
        })
        .prefault(CONSOLE_SESSION_DEFAULTS),
    })
    .optional(),

  staticTokens: z
    .object({
      enabled: z.boolean().default(true),
      /**
       * Where token records live.
       *
       *   `env`              a JSON array in the STRAD_TOKENS environment
       *                      variable, read ONCE at boot. Minting or revoking is
       *                      an edit to the secret and a redeploy.
       *   `parameter-store`  the SAME JSON array, in the SAME variable, as a
       *                      parameter at `/strad/{env}/gateway/static/STRAD_TOKENS`
       *                      — read on the request path and written by the
       *                      console at `/tokens`. Mint and revoke take effect on
       *                      a running gateway.
       *
       * The migration is this flip and nothing else: one name, one payload
       * shape, and a deployment whose parameter does not exist yet has it seeded
       * from what the gateway is already serving at the first mint. See
       * `src/auth/token-admin.ts` and `docs/operate/secrets.md`.
       */
      store: z.enum(["env", "parameter-store"]).default("env"),
    })
    .prefault({ enabled: true, store: "env" }),

  /**
   * strad's OWN OAuth 2.1 authorization server, in front of `/mcp`.
   *
   * This is what lets an interactive MCP client — claude.ai's custom-connector
   * dialog is the one it was built for — be handed a URL and nothing else, and
   * arrive at a working connection through a sign-in rather than through a
   * token somebody pasted out of band. strad issues the tokens; Google
   * authenticates the human behind them.
   *
   * It is ADDITIVE. `staticTokens` is untouched by it: `/mcp` accepts either
   * credential, and a machine client holding a long-lived
   * `strad_<env>_<pubid>_<secret>` is unaffected whether this is on or off.
   *
   * Enabling it is not enough on its own, for the same reason `auth.google` is
   * not (see `resolveMcpOAuth` in src/auth/mcp-oauth/index.ts): the Google
   * OAuth client and a signing key must also exist, and a half-configured
   * deployment says so at boot rather than redirecting a human into a flow that
   * cannot finish.
   */
  mcpOAuth: z
    .object({
      enabled: z.boolean().default(false),
      /**
       * The Google Workspace domain a token holder must belong to, verified
       * against the ID token's `hd` claim AND the email suffix — on every
       * authorization and on every refresh.
       *
       * Optional, and it falls back to `auth.google.hostedDomain`: the two
       * doors of one deployment answer to one Workspace, and making this
       * mandatory would be asking an operator to write the same string twice.
       * Set it only to point `/mcp` at a different Workspace from the console's.
       * A deployment that enables this with neither is refused by the
       * superRefine below — the alternative is a gateway that would accept the
       * first Google account to arrive.
       */
      hostedDomain: z.string().min(1).optional(),
      /**
       * Optional: the only accounts that may hold an `/mcp` grant. Checked
       * after the domain test, at authorization, at every refresh, and on
       * every `/mcp` request, so removing an address ends tokens already
       * issued to it at their next use.
       *
       * Deliberately NOT defaulted from `auth.google.allowedEmails`, for the
       * same reason `roles` is not: the console's door and `/mcp`'s are
       * separate decisions, and agents' seat accounts may need the second
       * without the first. Unset, every verified member of the domain is
       * admitted, as before.
       */
      allowedEmails: EMAIL_ALLOWLIST.optional(),
      /**
       * Roles granted to a verified member of the domain.
       *
       * Deliberately NOT defaulted from `auth.google.roles`. That grant is the
       * console's, and an OAuth login at `/mcp` inheriting it would mean
       * enabling this flag silently widened what `/mcp` hands out. `[]` is the
       * fail-closed default: the flow completes, the token verifies, and every
       * `?servers=` gets the ordinary 424. Boot warns when it is empty.
       */
      roles: z.array(Role).default([]),
      /**
       * Access-token lifetime, seconds. One hour is the conventional default
       * and what an MCP client expects to refresh against.
       *
       * The floor is five minutes because an access token is verified with no
       * lookup: it cannot be revoked before it expires, so a short life IS the
       * revocation window. The ceiling is a day because the same sentence read
       * the other way is a reason not to let one run long.
       */
      accessTokenTtlSeconds: z
        .number()
        .int()
        .min(300)
        .max(86_400)
        .default(3600),
      /**
       * Per-client policy, keyed by the exact `client_id` — a client id
       * metadata document URL, since a dynamically registered client's id is a
       * sealed blob nobody can write down in advance — or, for an entry that
       * carries `redirectUris`, a PRE-REGISTERED public client's plain id.
       *
       * A listed client's grants are bounded by ITS entry instead of the
       * defaults above:
       *
       *   roles                 — the role ceiling. Defaults to
       *                           `auth.mcpOAuth.roles`.
       *   servers               — optional slug allowlist, intersected with
       *                           what those roles reach. Absent = no extra
       *                           narrowing.
       *   accessTokenTtlSeconds — optional, same bounds as the global one.
       *   tokenEndpointAuthMethod — `private_key_jwt` makes this client
       *                           CONFIDENTIAL whatever its document says: every
       *                           token and revocation call must carry a valid
       *                           RFC 7523 assertion, so a document tampered to
       *                           say `none` cannot downgrade it to public.
       *   jwksUri               — optional PIN for that client's keys. Set, the
       *                           document's `jwks`/`jwks_uri` are ignored, so a
       *                           tampered document cannot swap the keys either.
       *                           Only with `tokenEndpointAuthMethod`.
       *   redirectUris          — makes the entry a PRE-REGISTERED PUBLIC
       *                           client: `clientId` is a plain id the client
       *                           sends as is (`strad-ios`, not a URL), no
       *                           document is fetched and nothing registers,
       *                           and these are its redirect URIs, matched
       *                           exactly. The rules are registration's
       *                           (`redirectUriProblem`): https, loopback http,
       *                           or a private-use scheme. Public only — PKCE,
       *                           no `tokenEndpointAuthMethod`, `jwksUri` or
       *                           `tokenExchange`. It is how a native app keeps
       *                           a fixed identity once `dynamicRegistration`
       *                           is off.
       *
       * An entry REPLACES the defaults, so its `roles` may be wider than the
       * global ones as well as narrower. Applied at every verification and
       * every refresh, like the global roles, so a deploy that narrows an
       * entry narrows tokens already issued. Empty (the default) changes nothing about any grant.
       * `src/auth/mcp-oauth/policy.ts` is the one reader.
       */
      clients: z
        .array(
          z.object({
            clientId: z.string().min(1).max(2048),
            /** Display only, shown on the consent screen beside the client's own name. */
            name: z.string().min(1).max(200).optional(),
            roles: z.array(Role).optional(),
            servers: z.array(SLUG).optional(),
            accessTokenTtlSeconds: z
              .number()
              .int()
              .min(300)
              .max(86_400)
              .optional(),
            tokenEndpointAuthMethod: z.literal("private_key_jwt").optional(),
            jwksUri: z.string().min(1).max(2048).optional(),
            redirectUris: z
              .array(z.string().min(1).max(512))
              .min(1)
              .max(8)
              .optional(),
            /**
             * This client's refresh-token lifetime, overriding
             * `grants.refreshTokenTtlSeconds`. Only read for record-backed
             * grants (`grants.enabled`).
             *
             * Absent inherits the global value. `null` is NO DEADLINE for
             * this client, whatever the global value is, and is refused below
             * unless the entry sets `tokenEndpointAuthMethod:
             * private_key_jwt`: a refresh token that never expires is only
             * acceptable when it cannot be spent without the client's key.
             * A blank YAML value parses as `null` too.
             */
            refreshTokenTtlSeconds: REFRESH_TTL.nullable().optional(),
            /**
             * RFC 8693 TOKEN EXCHANGE for this client
             * (`src/http/oauth.ts`, `exchangeGrant`). Present = on; absent
             * (the default, and every entry that predates it) = the grant
             * type is unsupported for this client. On, the client may present
             * one of its own live record-backed access tokens as
             * `subject_token` and get a CHILD access token: a `slug:` subset
             * of its grant, no refresh token, recorded under the grant so it
             * dies with it and can be revoked on its own.
             *
             * Only for a confidential client (`tokenEndpointAuthMethod:
             * private_key_jwt`) on a deployment with grant records on — both
             * refused below otherwise.
             *
             *   childTokenTtlSeconds    — a child's lifetime when the request
             *                             names none. Default one hour.
             *   maxChildTokenTtlSeconds — the most a request's `expires_in`
             *                             may ask for. Default: the default.
             *   maxLiveChildren         — live children one grant may hold at
             *                             once. At the cap an exchange is
             *                             refused; nothing is evicted.
             *
             * A child never outlives its grant's own deadline.
             */
            tokenExchange: z
              .object({
                childTokenTtlSeconds: z
                  .number()
                  .int()
                  .min(300)
                  .max(86_400)
                  .default(3600),
                maxChildTokenTtlSeconds: z
                  .number()
                  .int()
                  .min(300)
                  .max(86_400)
                  .optional(),
                maxLiveChildren: z.number().int().min(1).max(2000).default(500),
              })
              .optional(),
          }),
        )
        .default([]),
      /**
       * Accept `private_key_jwt` client authentication (RFC 7523) from client
       * id metadata document clients: a document may then declare
       * `token_endpoint_auth_method: private_key_jwt` with `jwks_uri` or
       * `jwks`, and the metadata advertises the method. Unset, it is on
       * exactly when some `clients[]` entry requires the method, and off
       * otherwise — which is every deployment that predates it, and leaves
       * them byte-identical. `false` with such an entry is refused below.
       * `src/auth/mcp-oauth/client-auth.ts` is the verifier.
       */
      privateKeyJwt: z.boolean().optional(),
      /**
       * May a client NOT listed in `clients` complete a grant, refresh one, or
       * use an access token? `true` is the open default every deployment had
       * before `clients` existed. `false` closes the server to the list, and —
       * because it is read at verification — revokes an unlisted client's live
       * tokens within one access-token lifetime and its refresh tokens at once.
       */
      allowUnlistedClients: z.boolean().default(true),
      /**
       * RFC 7591 `POST /oauth/register`. Off answers `404` there and drops
       * `registration_endpoint` from the metadata document; clients already
       * registered keep working, subject to `allowUnlistedClients`.
       */
      dynamicRegistration: z.boolean().default(true),
      /**
       * Advertise one `slug:<name>` scope per slug an OAuth grant could reach
       * in `scopes_supported`. Off by default because both metadata documents
       * are unauthenticated, and the list is the gateway's roster.
       */
      advertiseSlugScopes: z.boolean().default(false),
      /**
       * Server-side GRANT RECORDS (`src/auth/mcp-oauth/grant-store.ts`). Off by
       * default, and off is exactly the stateless server every deployment had
       * before: sealed tokens, a refresh token that never expires and never
       * rotates, revocation at Google.
       *
       * On, every NEW grant gets a record. Its tokens carry a grant id and no
       * Google credential; its refresh token ROTATES on every use, and a spent
       * one presented again revokes the grant; `POST /oauth/revoke` revokes
       * one access token or one grant without touching any other; and the
       * console lists live grants at `/tokens/grants`.
       */
      grants: z
        .object({
          enabled: z.boolean().default(false),
          /**
           * Where records are kept. `gcs` is the shared state store, read
           * through the three deployment-wide `STRAD_STATE_GCS_*` names under
           * the folder `mcp-oauth/<gateway.env>`. `memory` keeps them in this
           * process only, so every record-backed client signs in again after
           * a restart — for development, never for a deployment people use.
           */
          store: z.enum(["gcs", "memory"]).default("gcs"),
          /**
           * Refresh-token lifetime, seconds, measured from the grant's
           * creation (rotation does not extend it). Absent means no deadline,
           * which is what a stateless grant has always had.
           *
           * It counts twice, and the EARLIER deadline wins (`grantDeadline`):
           * the value at consent is written into the record, and the current
           * value is applied at every refresh and every `/mcp` request. So
           * lowering it shortens grants already issued, and raising or
           * removing it never extends one past the deadline in its record.
           * Access tokens never outlive the result.
           */
          refreshTokenTtlSeconds: REFRESH_TTL.optional(),
          /**
           * How long after a rotation the PREVIOUS refresh token is still
           * honoured, for a client whose response was lost in flight. Inside
           * it the client gets the current generation again; after it the old
           * token is a replay and revokes the grant. `0` disables the grace.
           */
          refreshReuseGraceSeconds: z
            .number()
            .int()
            .min(0)
            .max(300)
            .default(30),
          /**
           * What happens to a STATELESS token minted without a record — every
           * token issued before this was turned on, including a connector's
           * non-expiring refresh token.
           *
           *   accept  — it keeps working as before (the default), except
           *             that revoking one through `/oauth/revoke` records the
           *             revocation here instead of revoking at Google — so
           *             its refresh consults the store, and answers 503
           *             while the store is unreachable.
           *   upgrade — its next refresh converts it into a record-backed
           *             grant, and from then on it rotates like one. The
           *             legacy token is then spent.
           *   refuse  — refused: its holder signs in again.
           */
          legacyTokens: z
            .enum(["accept", "upgrade", "refuse"])
            .default("accept"),
        })
        .prefault({
          enabled: false,
          store: "gcs",
          refreshReuseGraceSeconds: 30,
          legacyTokens: "accept",
        }),
    })
    .prefault({
      enabled: false,
      roles: [],
      accessTokenTtlSeconds: 3600,
      clients: [],
      allowUnlistedClients: true,
      dynamicRegistration: true,
      advertiseSlugScopes: false,
      grants: {
        enabled: false,
        store: "gcs",
        refreshReuseGraceSeconds: 30,
        legacyTokens: "accept",
      },
    }),

  /**
   * Console dev bypass: sign in to /console without Google OAuth, by presenting
   * ADMIN_BOOTSTRAP_TOKEN. For use until Google OAuth credentials exist.
   *
   * Three independent locks, all of which must be open (see src/auth/dev.ts):
   *   1. this flag
   *   2. ALLOW_DEV_AUTH=true
   *   3. NODE_ENV !== production, OR ALLOW_DEV_AUTH explicitly set anyway
   *   ...and ADMIN_BOOTSTRAP_TOKEN must be set and presented.
   *
   * It grants a console session and nothing else. It CANNOT authenticate /mcp.
   */
  consoleDevBypass: z
    .object({
      enabled: z.boolean().default(false),
      roles: z.array(Role).default([]),
    })
    .prefault({ enabled: false, roles: [] }),

  /**
   * Console token login: a standing console credential mints a short-lived,
   * single-use token, and an automated actor exchanges it for a 30-minute
   * console session that can view the console and not act through it
   * (src/auth/console-tokens.ts).
   *
   * Two locks: this flag, and a `gateway.env` in `TOKEN_LOGIN_ENVS` (`dev`,
   * `local`, `test`, `staging`). In production the three routes are never
   * mounted, whatever this says — there is no acknowledgement that turns them
   * on there.
   *
   * No `roles:` of its own, on purpose. A token's roles are its minter's (or a
   * subset the minter asks for), so enabling this grants nobody anything that a
   * standing credential did not already hold. It CANNOT authenticate /mcp.
   */
  consoleTokenLogin: z
    .object({
      enabled: z.boolean().default(false),
    })
    .prefault({ enabled: false }),
});

// ---------------------------------------------------------------------------
// Secrets — where `${NAME}` is read from, and when
// ---------------------------------------------------------------------------

/**
 * The deployment's secret posture. There is exactly ONE per deployment, on
 * purpose: two ways to manage secrets is the problem this block exists to end.
 *
 * `env` (the default) — `${NAME}` resolves from the process environment. Nothing
 * cloud-specific is involved, `npm run dev` works, and a deployment that injects
 * secrets as container env vars at deploy time keeps behaving exactly as it did.
 * This is the OSS default and it must stay that way: strad bakes in no vendor.
 *
 * `gcp-parameter-store` — `${NAME}` resolves AT RUNTIME from the parameter store
 * (see src/secrets/parameters), under `/strad/{env}/gateway/static/`. Adding or
 * rotating a secret in the store takes effect on the running gateway inside the
 * TTLs below, with no redeploy. The deploy renderer then bakes NO per-secret env
 * vars at all — only the single bootstrap credential the container needs to
 * reach the store.
 *
 * Timings are honest, not aspirational (see src/secrets/provider/store.ts).
 * A change that TELLS the gateway lands at once: a write through strad's own
 * console, a write through the `secrets` MCP server (its write tools call
 * `refresh_gateway`), and the console's "Re-read the store" button. A change
 * written straight into the store some other way — a hand `gcloud` seed —
 * lands within `ttlSeconds` (a rotation) or `negativeTtlSeconds` (a newly
 * ADDED name).
 *
 * The defaults are a DAY and an HOUR, and that is the design rather than a
 * compromise. A process holds ONE reading of the whole store
 * (src/secrets/parameters/gcp.ts) and re-reads it only when that reading has
 * aged past `ttlSeconds`, when a write or a refresh drops it, or when a
 * `${NAME}` it does not hold is asked for. Every read of the store is billed
 * per parameter, secrets change a few times a month, and the production bill
 * for re-reading them once a minute was the largest line on the account. With
 * the refresh paths in place the TTL is only the backstop for a writer that
 * did not say anything, so it is paid once a day. The trade: a value seeded
 * outside those paths waits up to a day, or a button press, instead of a
 * minute.
 */
const SecretsConfig = z
  .object({
    provider: z.enum(["env", "gcp-parameter-store"]).default("env"),
    /**
     * How long one reading of the store is reused, per process. Bounds how long
     * a ROTATION that nobody announced can go unnoticed — one made outside the
     * console, the `secrets` MCP server and the "Re-read the store" button.
     * A day by default, which is also the maximum.
     *
     * Also the age the console's and `/api/secrets/readiness`'s store
     * DIAGNOSIS may carry: it is answered from the same reading, and prints how
     * old that reading is. See src/secrets/store-diagnostics.ts.
     */
    ttlSeconds: z.number().int().positive().max(86_400).default(86_400),
    /**
     * Minimum interval between re-reads triggered by a MISS. Bounds how long a
     * newly ADDED secret nobody announced can go unnoticed, and stops an
     * unknown `${REF}` on a hot path — or a slug deployed ahead of its
     * credential — from re-reading the store once per request. An hour by
     * default: a miss that persists (a name only the environment holds, behind
     * `envFallback`) costs at most one enumeration an hour.
     */
    negativeTtlSeconds: z.number().int().positive().max(86_400).default(3600),
    /**
     * Keep the process environment as a FALLBACK behind the store.
     *
     * True (the default) makes the migration off deploy-time baking reversible
     * and non-atomic: a name not yet moved into the store still resolves. Set it
     * false once the move is complete to make "the store is the only source"
     * enforceable rather than merely intended.
     */
    envFallback: z.boolean().default(true),
    /**
     * How often a supplementary component re-reads the parameters its servers
     * listed under `paramsRefresh:`. Seconds.
     *
     * Deliberately NOT `ttlSeconds`. That one bounds a cache in front of a read
     * the gateway was going to do anyway, so a short value costs nothing when
     * nothing asks. This one drives a POLL, and a poll's cost is paid whether or
     * not anybody is using the credential: one store read per listed variable
     * per component per interval, forever. The floor is what keeps a config
     * typo (`5`) from turning three variables into a permanent 2000-reads-an-
     * hour load on a store that has already 429'd a deploy three times.
     *
     * It has no effect at all unless some server sets `paramsRefresh:`, which no
     * server does by default.
     */
    paramRefreshSeconds: z.number().int().min(30).max(86_400).default(300),
  })
  .prefault({
    provider: "env",
    ttlSeconds: 86_400,
    negativeTtlSeconds: 3600,
    envFallback: true,
    paramRefreshSeconds: 300,
  });

/**
 * Where a server entry a human added through the console is KEPT.
 *
 * The checked-in document stays the base. This block adds a second, mutable
 * layer on top of it: an OVERLAY of server entries — upserts keyed by slug and
 * removals naming one — held in the parameter store under
 * `/strad/{env}/gateway/config/`, read at boot and re-read on the interval
 * below. Disabled (the default), strad behaves exactly as it did: one document,
 * one source, changed by a deploy.
 *
 * The asymmetry with `secrets:` above is deliberate and worth stating. A secret
 * is a VALUE the config points at, so the store can serve it to any component.
 * A server entry is the config itself, and only ONE component routes the kinds
 * that can be added without a deploy — `remote-http` and `local-tunnel` are
 * mounted by core and by nothing else (src/gateway/registry.ts). So the overlay
 * is a core-only concern, the process that writes it is the process that serves
 * it, and a write is visible to the writer at once.
 *
 * Validation moves with the data. The boot path stays lenient — a rollback must
 * not become an outage, the same argument src/config/strict.ts makes — and the
 * WRITE path is strict: a merged document that does not satisfy this schema,
 * including every cross-field rule below, is refused before it is stored. The
 * config never becomes invalid, so nothing downstream has to cope with one.
 */
const ConfigStoreConfig = z
  .object({
    /**
     * Off by default. On, core reads the overlay at boot, serves the merged
     * roster, and exposes the console's connector editor.
     *
     * It needs `secrets.provider: gcp-parameter-store` — the overlay lives in
     * the same store, reached with the same credentials. Declaring it under the
     * `env` provider is a config error rather than a silent no-op (see the
     * superRefine below): a deployment that thinks its console writes are
     * durable and finds out otherwise is the failure this refuses to ship.
     */
    enabled: z.boolean().default(false),
    /**
     * How often core re-reads the overlay, in seconds.
     *
     * The process that WROTE a change reloads at once and does not wait for
     * this. The poll is what carries a change to the other instances of core,
     * when there is more than one, and what picks up an edit made by a second
     * console process. Two store reads per interval per instance — at the
     * default, 2,880 a day, which is more than the secret reads a day's
     * `ttlSeconds` costs; it is only paid with `enabled: true`, and the floor
     * is what keeps a typo from multiplying it.
     */
    pollSeconds: z.number().int().min(10).max(86_400).default(60),
  })
  .prefault({ enabled: false, pollSeconds: 60 });

/**
 * Where a caller's confirmation channel may point.
 *
 * A tool that needs a human's yes (gmail's `send_email`) asks at the URL the
 * CALLER names in its `X-Elicitation-Url` header, and the bundle fetches that
 * URL. So the URL must start with one of these prefixes: the approval route of
 * a service you trust, not merely its host, so a caller cannot aim the fetch at
 * some other path there. Each is an `https` URL whose path ends in `/` (plain
 * `http` only for a loopback host), with no query, fragment or userinfo.
 * Empty, the default, accepts none, and every confirmed tool refuses. The
 * rule itself is `elicitationPrefixProblem` in src/gateway/elicitation.ts.
 *
 *   gateway:
 *     elicitation:
 *       allowedUrlPrefixes:
 *         - https://zimmer.tadasant.com/api/v1/elicitations/session/
 */
const ElicitationConfig = z
  .object({
    allowedUrlPrefixes: z
      .array(
        z.string().superRefine((value, ctx) => {
          const problem = elicitationPrefixProblem(value);
          if (problem)
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
        }),
      )
      .default([]),
  })
  .prefault({ allowedUrlPrefixes: [] });

/**
 * An opt-in check that a request came through the edge proxy in front of the
 * gateway, rather than straight to the platform's own ingress.
 *
 * The edge adds `header`, carrying the value of the core boot key
 * `STRAD_ORIGIN_SECRET`, and strips any copy a client sent. Absent, nothing is
 * checked. With `enforce: false` a request without a matching header is served
 * and counted (`strad.gateway.origin_auth`), so a cutover can be watched before
 * it is enforced; with `enforce: true` it is refused with a 403. `/healthz` and
 * the `/_strad/` routes core's own components call over the private network are
 * never checked. See src/http/origin-auth.ts.
 */
const OriginAuthConfig = z.object({
  /** The request header the edge sets. An `x-` name; matched case-insensitively. */
  header: z
    .string()
    .regex(
      /^x-[a-z0-9-]+$/i,
      "gateway.originAuth.header must be an x- header name (letters, digits, hyphens)",
    )
    .default("x-strad-origin-auth"),
  /** Refuse a request without the header (403). False counts and logs only. */
  enforce: z.boolean().default(false),
});

// ---------------------------------------------------------------------------
// Root
// ---------------------------------------------------------------------------

export const StradConfig = z
  .object({
    version: z.literal(1),

    gateway: z
      .object({
        name: z.string().default("strad"),
        /** Public base URL. Used for OAuth redirects and authorize_url hints. */
        publicUrl: z.string().url().optional(),
        /** staging | prod | dev — also the middle segment of static tokens. */
        env: z.string().default("dev"),
        /**
         * The App Platform compute plan for the `core` component. The same
         * field, with the same default and the same split between a lenient boot
         * parse and a strict deploy gate, as `bundles[].instanceSizeSlug`. There
         * is no instance count beside it: core runs as exactly one replica.
         */
        instanceSizeSlug: z.string().default("apps-s-1vcpu-1gb"),
        secrets: SecretsConfig,
        configStore: ConfigStoreConfig,
        elicitation: ElicitationConfig,
        originAuth: OriginAuthConfig.optional(),
        /**
         * Whether the rendered App Platform spec declares the `publicUrl` host
         * as the app's custom domain. False for a gateway behind a CDN or edge
         * proxy that owns the hostname: the platform must not hold a domain
         * whose DNS points somewhere else. See scripts/render-spec.ts.
         */
        attachDomain: z.boolean().default(true),
      })
      .prefault({
        attachDomain: true,
        name: "strad",
        env: "dev",
        secrets: {},
        configStore: {},
        elicitation: {},
      }),

    auth: AuthConfig,

    /** Role definitions. `servers: ["*"]` means every configured server. */
    roles: z
      .record(
        Role,
        z.object({
          servers: z.array(z.string()).default([]),
        }),
      )
      .prefault({}),

    bundles: z.array(BundleConfig).default([]),

    /** The core ships empty. This is the one place you attach servers. */
    servers: z.array(ServerConfig).default([]),
  })
  .superRefine((cfg, ctx) => {
    const seen = new Set<string>();
    for (const s of cfg.servers) {
      if (seen.has(s.slug)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate server slug: ${s.slug}`,
          path: ["servers"],
        });
      }
      seen.add(s.slug);
    }

    // A DEPOSIT CALLER'S BEARER IS DERIVED FROM ITS OWN SLUG KEY, so the key
    // has to be one strad can name: exactly `Authorization: Bearer ${NAME}`. A
    // literal key would be a credential in the config file, and a header that
    // only CONTAINS a reference cannot be told apart from a second credential.
    for (const s of cfg.servers) {
      if (s.kind !== "local-tunnel" || !s.deposit) continue;
      if (depositKeyRef(s.headers) === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `server "${s.slug}" declares deposit: but its headers carry no ` +
            '`Authorization: "Bearer ${NAME}"`. The deposit bearer is derived ' +
            "from that key, so it must be exactly one reference after Bearer.",
          path: ["servers"],
        });
      }
    }

    // A `deposit.paramsVariables:` PAIR NAMES A `params: true` SLUG AND A NAME
    // THE ROUTE WOULD WRITE. On any other slug the entry grants nothing the
    // route does not already allow, and a process-control name is refused at
    // the route regardless — either way the config would claim a grant that
    // is not there.
    //
    // A listed slug that is ABSENT is not an error: the route grants nothing
    // for it (src/http/deposit.ts reads the target from the running config),
    // and this refinement also runs over the runtime-merged roster, where a
    // roster removal of the slug must not invalidate the whole overlay.
    for (const s of cfg.servers) {
      if (s.kind !== "local-tunnel" || !s.deposit?.paramsVariables) continue;
      for (const [target, names] of Object.entries(s.deposit.paramsVariables)) {
        const t = cfg.servers.find((o) => o.slug === target);
        if (t && (!("params" in t) || t.params !== true)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" lists ${target} in deposit.paramsVariables, ` +
              `but ${target} is not params: true. ` +
              "The list exists only for params: true slugs; any other slug is governed by deposit.into alone.",
            path: ["servers"],
          });
        }
        for (const name of names) {
          const shaped =
            isDepositVariable(name) && validateVariableName(name) === null;
          const why = !shaped
            ? "it is not an environment-variable name"
            : depositNameRefusal(name, false);
          if (why)
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                `server "${s.slug}" lists ${target}/${name} in deposit.paramsVariables, ` +
                `which the deposit route refuses: ${why}.`,
              path: ["servers"],
            });
        }
      }
    }

    // DEPOSIT STORES: what a named store may be, and who may name it. One
    // function so the route's tests and this parse share every sentence.
    for (const message of depositStoreIssues(cfg))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message,
        path: ["servers"],
      });

    // A `deposit.gatewayVariables:` NAME IS ONE THE ROUTE WOULD ACCEPT. The
    // list only narrows, so an entry the route refuses on every config is a
    // config that claims a grant it does not have.
    for (const s of cfg.servers) {
      if (s.kind !== "local-tunnel" || !s.deposit?.gatewayVariables) continue;
      for (const name of s.deposit.gatewayVariables) {
        const why = gatewayDepositRefusal(name);
        if (why)
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" lists ${name} in deposit.gatewayVariables, ` +
              `which the deposit route refuses: ${why}.`,
            path: ["servers"],
          });
      }
    }

    // A SLUG ASKS ITS CALLER'S HUMAN OR NOBODY, NEVER BOTH.
    //
    // CONFIRMATION HEADERS GO WITH A CONFIRMATION CHANNEL, AND ONLY ADD.
    //
    // On a slug that forwards no channel they would be resolved by nothing and
    // sent nowhere, which reads as a configured edge credential that is not.
    // And the bundle owns `content-type` and the framing of its own requests,
    // so a name it would have to drop or obey is refused here instead.
    for (const s of cfg.servers) {
      if (s.kind !== "supplementary-image") continue;
      if (s.confirmations && s.skipConfirmations) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `server "${s.slug}" declares both confirmations: true and ` +
            "skipConfirmations: true. A slug either asks the caller's human " +
            "or asks nobody; pick one.",
          path: ["servers"],
        });
      }
      // Slugs on one (bundle, path) are one mount and one mailbox, so a waiver
      // there would be an ungated door beside a gated one.
      const gatedSibling = s.skipConfirmations
        ? cfg.servers.find(
            (o) =>
              o.kind === "supplementary-image" &&
              o.slug !== s.slug &&
              o.bundle === s.bundle &&
              o.path === s.path &&
              o.confirmations,
          )
        : undefined;
      if (gatedSibling) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `server "${s.slug}" declares skipConfirmations: true on ` +
            `${s.bundle}${s.path}, where "${gatedSibling.slug}" declares ` +
            "confirmations: true. They are one mount and one mailbox, so the " +
            "waiver would be an ungated door beside a gated one.",
          path: ["servers"],
        });
      }
      const names = Object.keys(s.confirmationHeaders);
      if (names.length > 0 && !s.confirmations) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `server "${s.slug}" declares confirmationHeaders but not ` +
            "confirmations: true, so nothing would ever send them.",
          path: ["servers"],
        });
      }
      for (const name of names) {
        const problem = confirmationHeaderProblem(name);
        if (problem) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `server "${s.slug}" confirmationHeaders "${name}": ${problem}`,
            path: ["servers"],
          });
        }
      }
    }

    // AN ALLOWLISTED ADDRESS MUST BE ONE ITS DOOR CAN ADMIT.
    //
    // Each door checks `hd` before the allowlist, so an address outside the
    // door's domain can never sign in. Listing one is a typo, and a typo here
    // is the lockout the empty-list rule exists to prevent, arriving silently.
    const doors: [string, string[] | undefined, string | undefined][] = [
      ["google", cfg.auth.google?.allowedEmails, cfg.auth.google?.hostedDomain],
      [
        "mcpOAuth",
        cfg.auth.mcpOAuth.allowedEmails,
        cfg.auth.mcpOAuth.hostedDomain ?? cfg.auth.google?.hostedDomain,
      ],
    ];
    for (const [door, list, domain] of doors) {
      if (!list || !domain) continue;
      const suffix = `@${domain.toLowerCase()}`;
      list.forEach((email, i) => {
        if (!email.toLowerCase().endsWith(suffix)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `auth.${door}.allowedEmails "${email}" is not an address in ` +
              `${domain}, the domain this door checks first, so it could ` +
              `never sign in`,
            path: ["auth", door, "allowedEmails", i],
          });
        }
      });
    }

    // THE OAUTH DOMAIN CONSTRAINT MUST NAME A DOMAIN.
    //
    // `auth.mcpOAuth.hostedDomain` falls back to `auth.google.hostedDomain`, so
    // most deployments write it once. A deployment that enables the flow and
    // declares NEITHER has no domain to enforce, and a flow with no domain to
    // enforce admits the first Google account that arrives at it. Refusing here
    // is the difference between a config error at `npm run config:check` and a
    // gateway that hands `/mcp` to the internet.
    if (
      cfg.auth.mcpOAuth.enabled &&
      cfg.auth.mcpOAuth.hostedDomain === undefined &&
      cfg.auth.google?.hostedDomain === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "auth.mcpOAuth.enabled is true but no hosted domain is declared. " +
          "Set auth.mcpOAuth.hostedDomain, or auth.google.hostedDomain, to the " +
          "Google Workspace domain whose members may hold a token for /mcp.",
        path: ["auth", "mcpOAuth", "hostedDomain"],
      });
    }

    // A ROLE NAMED THERE MUST EXIST, on the same reasoning as a server's
    // entitlements below: an OAuth login carrying a role no `roles:` block
    // defines is a sign-in that completes and then gets a 424 for every slug,
    // with nothing anywhere saying why.
    for (const role of cfg.auth.mcpOAuth.roles) {
      if (!cfg.roles[role]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `auth.mcpOAuth.roles grants unknown role "${role}"`,
          path: ["auth", "mcpOAuth", "roles"],
        });
      }
    }

    // A PER-CLIENT ENTRY is checked the same way, plus two things only it can
    // get wrong: a duplicate key (which entry wins would be an accident of
    // order) and a key that is not a metadata-document URL (a dynamically
    // registered client's id is minted at registration and cannot be listed,
    // so such an entry would match nothing, silently).
    if (
      cfg.auth.mcpOAuth.privateKeyJwt === true &&
      cfg.gateway.publicUrl === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "auth.mcpOAuth.privateKeyJwt needs gateway.publicUrl: an assertion's " +
          "aud is checked against the declared origin, never one taken from " +
          "the request.",
        path: ["auth", "mcpOAuth", "privateKeyJwt"],
      });
    }
    const seenClients = new Set<string>();
    cfg.auth.mcpOAuth.clients.forEach((client, i) => {
      const at = ["auth", "mcpOAuth", "clients", i];
      if (seenClients.has(client.clientId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `auth.mcpOAuth.clients lists "${client.clientId}" twice`,
          path: [...at, "clientId"],
        });
      }
      seenClients.add(client.clientId);
      let url: URL | null = null;
      try {
        url = new URL(client.clientId);
      } catch {
        url = null;
      }
      if (client.redirectUris !== undefined) {
        // A pre-registered public client: a plain id, never a URL — a URL is
        // a metadata document and is fetched (`isMetadataClientId`), so a
        // listed URL with its own redirect URIs would mean two things.
        if (!PRE_REGISTERED_CLIENT_ID.test(client.clientId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `auth.mcpOAuth.clients[${i}].clientId: an entry with redirectUris ` +
              "is a pre-registered client, and its id is a plain name — letters, " +
              "digits, '.', '_' and '-', at most 128 characters, no URL.",
            path: [...at, "clientId"],
          });
        }
        client.redirectUris.forEach((uri, j) => {
          if (client.redirectUris?.indexOf(uri) !== j) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `auth.mcpOAuth.clients[${i}].redirectUris lists "${uri}" twice`,
              path: [...at, "redirectUris", j],
            });
          }
          const problem = redirectUriProblem(uri);
          if (problem) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `auth.mcpOAuth.clients[${i}].redirectUris[${j}]: ${problem}`,
              path: [...at, "redirectUris", j],
            });
          }
        });
        for (const key of [
          "tokenEndpointAuthMethod",
          "jwksUri",
          "tokenExchange",
        ] as const) {
          if (client[key] !== undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                `auth.mcpOAuth.clients[${i}].${key}: an entry with redirectUris ` +
                "is a PUBLIC pre-registered client (PKCE, no client secret or " +
                "keys). A confidential client is listed by its metadata document.",
              path: [...at, key],
            });
          }
        }
      } else if (!url || url.protocol !== "https:" || url.pathname === "/") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `auth.mcpOAuth.clients[${i}].clientId must be a client id metadata ` +
            "document URL (https, with a path), or the entry must carry " +
            "redirectUris to pre-register a public client under a plain id. A " +
            "dynamically registered client's id is minted at registration and " +
            "cannot be listed.",
          path: [...at, "clientId"],
        });
      }
      for (const role of client.roles ?? []) {
        if (!cfg.roles[role]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `auth.mcpOAuth.clients[${i}].roles grants unknown role "${role}"`,
            path: [...at, "roles"],
          });
        }
      }
      if (client.jwksUri !== undefined) {
        if (client.tokenEndpointAuthMethod !== "private_key_jwt") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `auth.mcpOAuth.clients[${i}].jwksUri pins keys for a client that ` +
              "does not authenticate with them: set tokenEndpointAuthMethod: " +
              "private_key_jwt as well.",
            path: [...at, "jwksUri"],
          });
        }
        const problem = jwksUriProblem(client.jwksUri);
        if (problem) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `auth.mcpOAuth.clients[${i}].jwksUri: ${problem}`,
            path: [...at, "jwksUri"],
          });
        }
      }
      if (
        client.tokenEndpointAuthMethod === "private_key_jwt" &&
        cfg.gateway.publicUrl === undefined
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `auth.mcpOAuth.clients[${i}] requires private_key_jwt, which needs ` +
            "gateway.publicUrl: an assertion's aud is checked against the " +
            "declared origin, never one taken from the request.",
          path: [...at, "tokenEndpointAuthMethod"],
        });
      }
      if (
        client.tokenEndpointAuthMethod === "private_key_jwt" &&
        cfg.auth.mcpOAuth.privateKeyJwt === false
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `auth.mcpOAuth.clients[${i}] requires private_key_jwt but ` +
            "auth.mcpOAuth.privateKeyJwt is false.",
          path: [...at, "tokenEndpointAuthMethod"],
        });
      }
      if (
        client.refreshTokenTtlSeconds === null &&
        client.tokenEndpointAuthMethod !== "private_key_jwt"
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `auth.mcpOAuth.clients[${i}].refreshTokenTtlSeconds: null (no ` +
            "deadline) is for a confidential client only: set " +
            "tokenEndpointAuthMethod: private_key_jwt, so a stolen refresh " +
            "token that never expires cannot be spent without the client's " +
            "key. Otherwise give a number of seconds, or leave it out to " +
            "inherit auth.mcpOAuth.grants.refreshTokenTtlSeconds.",
          path: [...at, "refreshTokenTtlSeconds"],
        });
      }
      if (client.tokenExchange !== undefined) {
        const tx = client.tokenExchange;
        if (client.tokenEndpointAuthMethod !== "private_key_jwt") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `auth.mcpOAuth.clients[${i}].tokenExchange is for a confidential ` +
              "client only: set tokenEndpointAuthMethod: private_key_jwt, so a " +
              "stolen subject token cannot be exchanged without the client's key.",
            path: [...at, "tokenExchange"],
          });
        }
        if (!cfg.auth.mcpOAuth.grants.enabled) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `auth.mcpOAuth.clients[${i}].tokenExchange needs ` +
              "auth.mcpOAuth.grants.enabled: a child token is recorded under " +
              "its grant, which is what lets it be revoked and die with it.",
            path: [...at, "tokenExchange"],
          });
        }
        if (
          tx.maxChildTokenTtlSeconds !== undefined &&
          tx.maxChildTokenTtlSeconds < tx.childTokenTtlSeconds
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `auth.mcpOAuth.clients[${i}].tokenExchange.maxChildTokenTtlSeconds ` +
              "is below childTokenTtlSeconds.",
            path: [...at, "tokenExchange", "maxChildTokenTtlSeconds"],
          });
        }
      }
      // `servers` naming a slug the roster does not have is NOT refused, for
      // the reason a role's `servers` is not: a runtime roster write may
      // remove a slug, and a merged config must not turn invalid over it. An
      // unknown slug grants nothing (`entitledServers`).
    });

    // A TOKEN STORE STRAD CANNOT READ IS A GATEWAY WITH NO DOOR.
    //
    // `auth.staticTokens.store: parameter-store` files the records at
    // `/strad/{env}/gateway/static/STRAD_TOKENS` and reads them through the
    // runtime secret provider. Under `gateway.secrets.provider: env` that
    // provider IS `process.env`, so the flip would change nothing about the
    // read and everything about the write: the console would offer mint and
    // revoke forms backed by a store that does not exist. Refused here rather
    // than at the first click, because `npm run config:check` runs in CI and the
    // first click does not.
    if (
      cfg.auth.staticTokens.store === "parameter-store" &&
      cfg.gateway.secrets.provider !== "gcp-parameter-store"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'auth.staticTokens.store is "parameter-store" but ' +
          `gateway.secrets.provider is "${cfg.gateway.secrets.provider}". The ` +
          "records are a parameter, so there has to be a parameter store to " +
          'read and write them in. Set the provider to "gcp-parameter-store", ' +
          'or leave the token store as "env".',
        path: ["auth", "staticTokens", "store"],
      });
    }

    // Every referenced role must be defined, or entitlement checks silently
    // deny forever and the operator has no idea why.
    for (const s of cfg.servers) {
      for (const role of s.entitlements) {
        if (!cfg.roles[role]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `server "${s.slug}" grants unknown role "${role}"`,
            path: ["servers"],
          });
        }
      }
    }

    // PARAMS-WRITABLE, AND PARAMS-REFRESH.
    //
    // Two allowlists, one rule set, because they fence the same thing: core
    // composes a parameter path out of the server's slug and the CONFIG's own
    // copy of one of these strings (src/http/params.ts), never out of the URL a
    // caller sent. A name that is not a legal variable would compose a path
    // pointing somewhere else entirely, so what may appear in either list is
    // checked here rather than at the route. It is the SAME rule the console
    // applies when a human creates a parameter (`validateVariableName`), because
    // both come from src/config/env-name.ts — a zero-import module, so this file
    // pays nothing for importing it and the two gates cannot drift apart.
    //
    // WHICH KIND a name is addressed through is not checked here. `kindsOf`
    // (src/http/params.ts) makes `oauth/` a candidate, ahead of `static/`, for a
    // variable the server also declares on its `oauth:` connector, and `static/`
    // the only candidate for every other name; the route takes the highest one
    // the store holds. A name may therefore appear on both lists — that is how a
    // credential the console consented to can rotate on use and survive a
    // restart.
    //
    // `params: true` is REQUIRED for both, and not merely for tidiness. That
    // flag is what injects `/strad/{env}/mcp/{slug}/` — both kinds, layered —
    // onto this component in the first place. Without it `paramsWritable:` would
    // write a namespace the server does not read — a credential going nowhere,
    // the silent no-op src/deploy/server-namespaces.ts exists to stop shipping —
    // and `paramsRefresh:` would re-read a namespace nothing injected, which is
    // the same no-op arrived at from the other end. It is also what makes the
    // read side disclose nothing: the value is already baked on this component,
    // and the refresh only replaces a stale copy of it.
    for (const s of cfg.servers) {
      if (s.kind !== "supplementary-image") continue;
      const lists = [
        { field: "paramsWritable", verb: "write", entries: s.paramsWritable },
        { field: "paramsRefresh", verb: "re-read", entries: s.paramsRefresh },
      ].filter((l) => l.entries.length > 0);

      for (const { field, verb, entries } of lists) {
        if (!s.params) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" sets ${field}: but not params: true. ` +
              `${field} names variables in this server's own ` +
              `/strad/{env}/mcp/${s.slug}/ namespace, and params: true is ` +
              `what makes that namespace this server's environment. Without it ` +
              `the server would ${verb} values nothing injects.`,
            path: ["servers"],
          });
        }
        const seenVars = new Map<string, string>();
        for (const variable of entries) {
          // The same two rules `validateVariableName` applies when a human
          // creates a parameter in the console, from the same module. The length
          // cap is Parameter Manager's, and a name past it addresses a parameter
          // that cannot exist.
          if (!isEnvName(variable) || variable.length > MAX_VARIABLE_LENGTH) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                `server "${s.slug}" lists "${variable}" under ${field}:, ` +
                `which is not a legal environment variable name (letters, digits ` +
                `and underscores; not starting with a digit; at most 200 ` +
                `characters). A ${field} entry is a VARIABLE, not a path — ` +
                `it addresses /strad/{env}/mcp/${s.slug}/{kind}/{VARIABLE} and ` +
                `nothing else.`,
              path: ["servers"],
            });
          }
          // DUPLICATES ARE COMPARED CASE-INSENSITIVELY, because `parameterId`
          // folds case before it hashes: `X_TOKEN` and `x_token` name ONE
          // resource in the store but two different environment variables in the
          // container. Listing both is a config where one name works and its twin
          // 404s forever, which is the least diagnosable outcome available here.
          const fold = variable.toLowerCase();
          const first = seenVars.get(fold);
          if (first !== undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                first === variable
                  ? `server "${s.slug}" lists "${variable}" twice under ${field}:`
                  : `server "${s.slug}" lists both "${first}" and "${variable}" ` +
                    `under ${field}:. A parameter path folds case, so those ` +
                    `are ONE parameter under two variable names — one of them ` +
                    `would resolve and the other would never be found.`,
              path: ["servers"],
            });
          }
          seenVars.set(fold, variable);
        }
      }
    }

    // ONE WRITER PER MOUNT.
    //
    // Servers that share a bundle AND a path are one mount in one process: the
    // capability-variant case, two slugs and one upstream, told apart only by the
    // gateway's `tools:` policy. Whatever that mount writes back, it writes once,
    // under ONE slug's namespace — so exactly one of the twins may claim it.
    //
    // The credential this exists for rotates on use (X's refresh token is spent
    // by every refresh). Two claims on it are two namespaces holding two copies
    // of a single-use value: the mount rotates one, and the other goes stale
    // while it still looks seeded. A consent given on the twin that does NOT own
    // it — an `oauth:` connector naming the same variable — writes a fresh grant
    // into a namespace the mount never reads, and the console calls it
    // connected. Either way two chains of the one credential exist, and the
    // first time both are spent the slower one is dead. The twin that only
    // widens the tool surface declares none of it and rides the owner's.
    //
    // Instance paths are excluded: an instance is its own slug's namespace by
    // construction, and writes nothing back (checked below).
    const mounts = new Map<
      string,
      Extract<ServerConfig, { kind: "supplementary-image" }>[]
    >();
    for (const s of cfg.servers) {
      if (s.kind !== "supplementary-image" || isInstancePath(s.path)) continue;
      const key = `${s.bundle}\u0000${s.path}`;
      mounts.set(key, [...(mounts.get(key) ?? []), s]);
    }
    for (const twins of mounts.values()) {
      if (twins.length < 2) continue;
      const writer = new Map<string, string>();
      for (const s of twins) {
        for (const variable of s.paramsWritable) {
          const fold = variable.toLowerCase();
          const owner = writer.get(fold);
          if (owner !== undefined && owner !== s.slug) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                `servers "${owner}" and "${s.slug}" both list "${variable}" under ` +
                `paramsWritable:, and they share bundle "${s.bundle}" and path ` +
                `"${s.path}" — one mount, one process, one copy of that ` +
                `credential. Exactly one of them may own a written-back variable: ` +
                `the slug the mount writes back under (for /x-twitter, ` +
                `"x-twitter"). Drop it from the other, which uses the owner's ` +
                `through the shared mount.`,
              path: ["servers"],
            });
          }
          writer.set(fold, s.slug);
        }
      }
      for (const s of twins) {
        if (!s.oauth) continue;
        const variable = s.oauth.refreshTokenVariable;
        const fold = variable.toLowerCase();
        const owner = writer.get(fold);
        if (owner === undefined || owner === s.slug) continue;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `server "${s.slug}" declares an oauth: connector whose ` +
            `refreshTokenVariable is "${variable}", which "${owner}" — on the ` +
            `same bundle and path — writes back under paramsWritable:. A consent ` +
            `on "${s.slug}" would mint a second copy of that credential into ` +
            `/strad/{env}/mcp/${s.slug}/oauth/, which the shared mount never ` +
            `reads. Consent on "${owner}" (widen its oauth.scopes if this twin ` +
            `needs more) and remove the connector from "${s.slug}".`,
          path: ["servers"],
        });
      }
    }

    // STORE-SERVED INSTANCES.
    //
    // A supplementary server on `/_instance/{tree}/{slug}` is credentialed from
    // its own namespace at REQUEST time — core serves it, the bundle host builds
    // the instance from it, nothing is rendered onto the container (see
    // src/secrets/param-route.ts). Five rules, and each one is what keeps an
    // accepted entry from being a mount that is routed and not served:
    //
    //   - the path must parse, or the host has no tree to build;
    //   - it must name the entry's OWN slug, or it would read another slug's
    //     namespace — the path is the only thing that selects one;
    //   - `params: true`, because an instance's environment IS that namespace and
    //     the config should say so in the field that already means it;
    //   - none of the fields that deliver through the render, which an instance
    //     never receives;
    //   - the store provider, because the env provider has no namespace to serve.
    for (const s of cfg.servers) {
      if (s.kind !== "supplementary-image" || !isInstancePath(s.path)) continue;
      const issue = (message: string): void =>
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `server "${s.slug}" ${message}`,
          path: ["servers"],
        });

      const parsed = parseInstancePath(s.path);
      if (!parsed) {
        issue(
          `serves path "${s.path}", which is under ${INSTANCE_PATH_PREFIX}/ but is ` +
            `not an instance path. It must be ${INSTANCE_PATH_PREFIX}/{tree}/{its own ` +
            `slug}, where {tree} is one of: ${INSTANCE_TREES.join(", ")}.`,
        );
        continue;
      }
      if (parsed.slug !== s.slug) {
        issue(
          `serves the instance path "${s.path}", which names the slug ` +
            `"${parsed.slug}". An instance is credentialed from the namespace of the ` +
            `slug its path names, so that must be its own: ` +
            `path: ${instancePath(parsed.tree, s.slug)}.`,
        );
      }
      if (!s.params) {
        issue(
          `serves an instance path but does not set params: true. An instance's ` +
            `whole environment is its own /strad/{env}/mcp/${s.slug}/ namespace, ` +
            `served when the bundle asks rather than baked at render — params: true ` +
            `is how the config says that.`,
        );
      }
      const delivered = [
        Object.keys(s.env).length > 0 ? "env:" : null,
        s.paramsWritable.length > 0 ? "paramsWritable:" : null,
        s.paramsRefresh.length > 0 ? "paramsRefresh:" : null,
        Object.keys(s.consoleEnv).length > 0 ? "consoleEnv:" : null,
        s.consoleStores.length > 0 ? "consoleStores:" : null,
        s.mcpStores.length > 0 ? "mcpStores:" : null,
      ].filter((f): f is string => f !== null);
      if (delivered.length > 0) {
        issue(
          `serves an instance path and declares ${delivered.join(", ")}. Nothing ` +
            `about an instance is rendered onto its container: env: and consoleEnv: ` +
            `would be baked where no instance reads them, paramsRefresh: repeats ` +
            `what every sync already does (it re-reads the whole namespace), no ` +
            `instance tree writes a credential back, and the store declarations ` +
            `belong to the secrets server. Seed the values under this slug's own ` +
            `namespace instead.`,
        );
      }
      if (cfg.gateway.secrets.provider !== "gcp-parameter-store") {
        issue(
          `serves an instance path, which needs gateway.secrets.provider: ` +
            `gcp-parameter-store — an instance's credentials are read from the ` +
            `store when the bundle asks, and the env provider has no per-slug ` +
            `namespace to read them from.`,
        );
      }
    }

    // OAUTH REFRESH on a remote-http server.
    //
    // Four rules. The first two keep a credential out of the config and give
    // the write-back a name to write to. The third keeps two principals off one
    // header. The fourth keeps one refresh token in one minter: a provider that
    // rotates on use kills the token each exchange spends, so two servers
    // sharing one would each invalidate the other's on every refresh.
    const refreshOwners = new Map<string, string>();
    for (const s of cfg.servers) {
      if (s.kind !== "remote-http" || !s.oauthRefresh) continue;
      const o = s.oauthRefresh;
      const issue = (message: string): void =>
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `server "${s.slug}" ${message}`,
          path: ["servers"],
        });

      const variable = soleRefName(o.refreshToken);
      if (variable === null) {
        issue(
          `sets oauthRefresh.refreshToken to something other than exactly one ` +
            `\${NAME}. A refresh token is a credential: it lives in the store ` +
            `and is referenced, e.g. refreshToken: "\${GRANOLA_REFRESH_TOKEN}". ` +
            `The reference is also the name a rotated token is written back to.`,
        );
      }
      if (
        o.clientSecret !== undefined &&
        soleRefName(o.clientSecret) === null
      ) {
        issue(
          `sets oauthRefresh.clientSecret to something other than exactly one ` +
            `\${NAME}. A client secret is a credential: reference it from the ` +
            `store rather than writing it into the config.`,
        );
      }
      if (
        Object.keys(s.headers).some((h) => h.toLowerCase() === "authorization")
      ) {
        issue(
          `declares both oauthRefresh: and an Authorization header. With ` +
            `oauthRefresh: strad sends the minted access token as the bearer; ` +
            `delete the header.`,
        );
      }
      if (refsIn(o.tokenUrl).length === 0 && !loopbackOrHttps(o.tokenUrl)) {
        issue(
          `sets oauthRefresh.tokenUrl to "${o.tokenUrl}". It must be an https ` +
            `URL (plain http is allowed only for a loopback host): the refresh ` +
            `token travels in the request body.`,
        );
      }
      for (const [key, value] of Object.entries(o.authorizeParams ?? {})) {
        if (!isUpstreamAuthorizeParam(key)) {
          issue(
            `sets oauthRefresh.authorizeParams.${key}. Connect sends only ` +
              `${UPSTREAM_AUTHORIZE_PARAMS.join(", ")} from a config: the ` +
              `parameters that ask for a refresh token or suggest an account. ` +
              `Any other could change the terms of the grant or where the ` +
              `code goes. Delete this key.`,
          );
        } else if (secretRefsIn(value).length > 0) {
          issue(
            `sets oauthRefresh.authorizeParams.${key} from a \${NAME}. The ` +
              `value travels in a browser's address bar, so it must be a ` +
              `literal.`,
          );
        } else if (value.length > UPSTREAM_AUTHORIZE_PARAM_MAX) {
          issue(
            `sets oauthRefresh.authorizeParams.${key} to a value longer than ` +
              `${UPSTREAM_AUTHORIZE_PARAM_MAX} characters.`,
          );
        }
      }
      const keyFrom = o.discoveryProxy?.apiKeyFrom;
      if (
        keyFrom !== undefined &&
        !cfg.servers.some((other) => other.slug === keyFrom)
      ) {
        issue(
          `sets oauthRefresh.discoveryProxy.apiKeyFrom to "${keyFrom}", which ` +
            `is not a configured server. It names the slug whose own ` +
            `namespace holds BRIGHTDATA_API_KEY.`,
        );
      }
      if (variable !== null && s.enabled) {
        const owner = refreshOwners.get(variable);
        if (owner !== undefined) {
          issue(
            `and server "${owner}" both mint from \${${variable}}. One refresh ` +
              `token belongs to one server: a provider that rotates on use ` +
              `invalidates the token each refresh spends, so the two would ` +
              `revoke each other's. Give each its own name.`,
          );
        } else {
          refreshOwners.set(variable, s.slug);
        }
      }
    }

    // OAUTH CONNECTORS.
    //
    // Three rules, and the third is the one that keeps a fleet deployable.
    //
    // The variable names are checked the same way `paramsWritable:` entries are,
    // and for the same reason: core composes a store path out of the slug and
    // these strings, so a name that is not a legal variable composes a path
    // pointing somewhere else. The case-insensitive distinctness check is
    // `parameterId`'s doing — a path folds case before it hashes, so
    // `..._CLIENT_ID` and `..._client_id` are ONE parameter under two variable
    // names, and a connector that wrote its token over its own client id would
    // be unrecoverable from the console that caused it.
    //
    // The third rule refuses the deploy-ordering trap. See {@link OAuthConnector}:
    // the connector's variables are injected by the renderer, never referenced,
    // and a `${NAME}` written by hand puts a whole-fleet render failure back in
    // front of a token that cannot exist until after the deploy.
    for (const s of cfg.servers) {
      const oauth = s.oauth;
      if (!oauth) continue;

      // ONLY A KIND THE RENDERER INJECTS FOR.
      //
      // `oauth:` lives on ServerBase so the type stays one shape, but only a
      // supplementary image's environment is built by `renderAppSpec`, which is
      // what puts the three variables on a container. On any other kind the
      // console would run a real consent, write a real refresh token, and
      // nothing would ever read it — a credential minted into a drawer.
      if (s.kind !== "supplementary-image") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `server "${s.slug}" declares oauth: on kind "${s.kind}". A ` +
            `connector's variables are injected onto a container by the app-spec ` +
            `renderer, and only a supplementary-image has one — the consent would ` +
            `succeed and the credential would reach nothing.`,
          path: ["servers"],
        });
      }

      // IT MUST BE THE ONLY SERVER ON ITS OWN PATH, and the path must be its own
      // slug. This is not tidiness; it is what makes the credential deliverable.
      //
      // The bundle host mounts a per-slug instance only at `/<slug>`, and a
      // connector's variables are emitted under the per-slug name ALONE (see
      // src/deploy/appspec.ts). A connector on any other path would have its
      // variables baked onto the box under a name nothing reads, and — because
      // the host falls back to bare names — would come up holding whatever a
      // sibling was seeded. Refusing here is what makes that unrepresentable
      // rather than merely unlikely.
      //
      // A store-served instance on its OWN instance path meets the same bar by a
      // different route: nothing is baked, and the host reads the slug's own
      // namespace — `oauth/` ahead of `static/` — which is where the consent
      // writes. The instance rules above refuse an instance path naming another
      // slug, so accepting the shape here accepts nothing wider.
      if (
        s.kind === "supplementary-image" &&
        s.path !== `/${s.slug}` &&
        parseInstancePath(s.path)?.slug !== s.slug
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `server "${s.slug}" declares oauth: but serves path "${s.path}". A ` +
            `connector's credential is delivered under this slug's own variable ` +
            `names, and the bundle host reads those only for the server that is ` +
            `alone on path: /${s.slug}, or for a store-served instance on its own ` +
            `${INSTANCE_PATH_PREFIX}/{tree}/${s.slug}. Set path: /${s.slug}, or ` +
            `the instance path.`,
          path: ["servers"],
        });
      }

      // THE ENDPOINTS A GENERIC CONNECTOR NAMES.
      //
      // https, or http to a loopback host, checked with the SAME predicate
      // `oauthRefresh.tokenUrl` uses — an authorization code and a client secret
      // travel over these, so a plain-http endpoint on a real host would put both
      // on the wire. `loopbackOrHttps` is reused rather than re-expressed because
      // two spellings of one rule is how one of them ends up weaker.
      if (oauth.provider === "generic") {
        for (const field of ["authorizeUrl", "tokenUrl"] as const) {
          if (loopbackOrHttps(oauth[field])) continue;
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" sets oauth.${field} to "${oauth[field]}". It ` +
              `must be an https URL (plain http is allowed only for a loopback ` +
              `host): an authorization code and a client secret travel over it.`,
            path: ["servers"],
          });
        }

        // THE PARAMETERS STRAD OWNS ARE NOT CONFIGURABLE.
        //
        // `redirect_uri` and `code_challenge` are the two controls that keep an
        // authorization code from leaving the building, and `client_id`, `scope`
        // and `state` are the terms a human is shown before consenting. A config
        // key that could rewrite any of them would make the whole "the browser
        // supplies nothing" story advisory. The builder skips a reserved key
        // anyway; this is what makes the attempt LOUD rather than ignored.
        for (const key of Object.keys(oauth.authorizeParams)) {
          if (!(RESERVED_AUTHORIZE_PARAMS as readonly string[]).includes(key))
            continue;
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" sets oauth.authorizeParams.${key}, which is ` +
              `one of the authorization parameters strad composes itself ` +
              `(${RESERVED_AUTHORIZE_PARAMS.join(", ")}). They carry the terms ` +
              `of the grant and the PKCE challenge; a config cannot rewrite ` +
              `them. Delete this key.`,
            path: ["servers"],
          });
        }
      }

      const named: { field: string; variable: string }[] = [
        { field: "clientIdVariable", variable: oauth.clientIdVariable },
        { field: "clientSecretVariable", variable: oauth.clientSecretVariable },
        { field: "refreshTokenVariable", variable: oauth.refreshTokenVariable },
      ];

      for (const { field, variable } of named) {
        if (!isEnvName(variable) || variable.length > MAX_VARIABLE_LENGTH) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" sets oauth.${field} to "${variable}", which ` +
              `is not a legal environment variable name (letters, digits and ` +
              `underscores; not starting with a digit; at most 200 ` +
              `characters). It addresses /strad/{env}/mcp/${s.slug}/{kind}/` +
              `{VARIABLE} and nothing else.`,
            path: ["servers"],
          });
        }
      }

      // A connector variable may also be a `paramsWritable:` or `paramsRefresh:`
      // entry. The route addresses such a name through `oauth/` when the store
      // holds it there and `static/` otherwise (`kindsOf` in
      // src/http/params.ts), which is the precedence every layered read
      // applies — so the two mechanisms address one parameter, and a consented
      // credential that rotates on use survives a restart.

      const claimed = new Map<string, string>();
      for (const { field, variable } of named) {
        const fold = variable.toLowerCase();
        const first = claimed.get(fold);
        if (first !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" points oauth.${field} and oauth.${first} at ` +
              `the same parameter ("${variable}"). A parameter path folds case, ` +
              `so two spellings of one name are ONE stored value — connecting ` +
              `would overwrite one of this connector's own inputs.`,
            path: ["servers"],
          });
        }
        claimed.set(fold, field);
      }

      // strad requests `openid` and `email` itself; see GoogleConnector.scopes.
      // Listing one here is not wrong so much as a claim about capability that
      // the identity scopes do not make, and the deploy gate is where a config
      // gets told.
      //
      // GOOGLE'S RULE, AND ONLY GOOGLE'S. A generic provider gets no identity
      // scopes added — strad has no standard proof to ask one for — so `profile`
      // there is an ordinary capability scope whose name happens to collide, and
      // refusing it would refuse a correct config.
      const IDENTITY = new Set(
        oauth.provider === "google" ? ["openid", "email", "profile"] : [],
      );
      const seenScopes = new Set<string>();
      for (const scope of oauth.scopes) {
        if (IDENTITY.has(scope)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" lists the identity scope "${scope}" under ` +
              `oauth.scopes:. strad requests openid and email itself, to learn ` +
              `WHICH account consented; oauth.scopes: is for capability.`,
            path: ["servers"],
          });
        }
        if (seenScopes.has(scope)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `server "${s.slug}" lists the scope "${scope}" twice under oauth.scopes:`,
            path: ["servers"],
          });
        }
        seenScopes.add(scope);
      }

      // Every field this server resolves a `${NAME}` from. A reference to the
      // connector's own target is the deploy-ordering trap; a reference to its
      // client id or secret is merely redundant, and silently competes with the
      // injection for the same box name, so both are refused.
      const referenced = new Set<string>();
      const scan = (raw: string): void => {
        for (const name of secretRefsIn(raw)) referenced.add(name);
      };
      if (s.kind === "supplementary-image") {
        for (const value of Object.values(s.env)) scan(value);
        // `consoleEnv:` too. Its names are resolved from the DEPLOY ENVIRONMENT
        // rather than from the store (see scripts/render-spec.ts), so a
        // `${REFRESH_TOKEN}` written here reintroduces the whole-fleet render
        // failure this rule exists to prevent, by a quieter door.
        for (const value of Object.values(s.consoleEnv)) scan(value);
      }
      if (isUnhosted(s)) {
        for (const value of unhostedRefFields(s)) scan(value);
      } else if (s.kind === "builtin") {
        for (const value of Object.values(s.options)) {
          if (typeof value === "string") scan(value);
        }
      } else {
        for (const value of Object.values(s.headers)) scan(value);
        for (const value of Object.values(s.confirmationHeaders)) scan(value);
      }
      for (const { field, variable } of named) {
        if (!referenced.has(variable)) continue;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `server "${s.slug}" references \${${variable}} in its config AND ` +
            `names it under oauth.${field}. A connector's variables are ` +
            `INJECTED from /strad/{env}/mcp/${s.slug}/{oauth,static}/, not referenced` +
            (field === "refreshTokenVariable"
              ? `: the refresh token does not exist until a human completes the ` +
                `console consent flow, and render-spec exits 1 on the first ` +
                `unresolvable \${NAME} — so this one reference would fail every ` +
                `server's deploy until the very thing it is waiting for arrives.`
              : `. Delete the reference; the injection already puts it on the ` +
                `container.`),
          path: ["servers"],
        });
      }
    }

    // CONSOLE STORES: the credential may only travel by `consoleEnv:`.
    //
    // This is the rule that keeps a multi-store console from becoming a way to
    // put a store-ADMIN key somewhere an agent can reach. `consoleStores:` names
    // its credential rather than carrying it, and the name it may use is fenced
    // on both sides:
    //
    //   - it MUST be a key of this server's `consoleEnv:`, which appspec.ts
    //     resolves onto the CORE component alone (`consoleEnvVars`). That is the
    //     only scope in strad that reaches core and stops.
    //   - it MUST NOT be a key of ANY server's `env:`, because `env:` is baked
    //     onto a bundle — the component that answers /mcp. A name in both places
    //     is a console admin key on an agent-reachable container, which is the
    //     entire IAM split of the secrets server undone by one line of YAML.
    //
    // Neither is checkable at runtime from inside the console (by then the value
    // is just a string in an environment), so it is checked here, where
    // `scripts/check-config.ts` runs it over every config in the repo.
    const envKeyOwners = new Map<string, string>();
    // The same fence, by REF rather than by name. `consoleEnv:` carries
    // `${SECRETS_ADMIN_KEY_JSON}` and `env:` could carry the same ref under a
    // DIFFERENT key — `GOOGLE_APPLICATION_CREDENTIALS_JSON`, say — which a
    // name-only check waves through while `renderAppSpec` happily bakes the
    // resolved admin key onto that server's bundle. The key name is the
    // variable; the ref is the credential, and it is the credential this rule
    // is about.
    const envRefOwners = new Map<string, string>();
    for (const s of cfg.servers) {
      if (!s.enabled) continue;
      if (s.kind !== "supplementary-image") continue;
      for (const [key, value] of Object.entries(s.env)) {
        if (!envKeyOwners.has(key)) envKeyOwners.set(key, s.slug);
        for (const ref of refsIn(value)) {
          if (!envRefOwners.has(ref)) envRefOwners.set(ref, s.slug);
        }
      }
    }
    for (const s of cfg.servers) {
      if (s.kind !== "supplementary-image") continue;
      if (s.consoleStores.length === 0) continue;

      const seen = new Set<string>();
      const seenAdminKeyVar = new Map<string, string>();
      /** `ns` is normalised for comparison; `written` is what to quote back. */
      const claimed: { ns: string; written: string; project: string }[] = [];
      for (const store of s.consoleStores) {
        // The `?project=` selector addresses a store by its project id. Two
        // entries with the same id is one store the page can never reach, and
        // which of them a write lands in would depend on declaration order.
        if (seen.has(store.project)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" declares the project "${store.project}" twice ` +
              `under consoleStores:. The console selects a store with ` +
              `?project=<id>, so the ids must be unique.`,
            path: ["servers"],
          });
        }
        seen.add(store.project);

        if (!(store.adminKeyVar in s.consoleEnv)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" store "${store.project}" names ` +
              `adminKeyVar: ${store.adminKeyVar}, but that key is not declared ` +
              `under this server's consoleEnv:. A store's admin credential may ` +
              `only arrive by consoleEnv:, which is the one scope rendered onto ` +
              `the core component alone.`,
            path: ["servers"],
          });
        }

        // ONE ADMIN KEY PER STORE, and this is what makes that inexpressible
        // rather than merely discouraged. Two entries naming one adminKeyVar is
        // one service account granted on two projects — a strictly larger blast
        // radius than the two identities it replaces, and the exact
        // simplification `consoleStores:` exists to refuse.
        const twin = seenAdminKeyVar.get(store.adminKeyVar);
        if (twin) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" stores "${twin}" and "${store.project}" both ` +
              `name adminKeyVar: ${store.adminKeyVar}, so one service account ` +
              `would reach both projects. Each store carries its OWN admin ` +
              `credential: give them separate consoleEnv: keys.`,
            path: ["servers"],
          });
        }
        seenAdminKeyVar.set(store.adminKeyVar, store.project);

        const envOwner = envKeyOwners.get(store.adminKeyVar);
        if (envOwner) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" store "${store.project}" names ` +
              `adminKeyVar: ${store.adminKeyVar}, and server "${envOwner}" ` +
              `declares that same key under env:. env: is baked onto a bundle — ` +
              `the component that answers /mcp — so the console's store-admin ` +
              `credential would reach an agent-facing container. Rename one of ` +
              `them.`,
            path: ["servers"],
          });
        }

        // And the same check by REF: a different `env:` KEY carrying the same
        // `${NAME}` puts the identical credential on the identical container.
        for (const ref of refsIn(s.consoleEnv[store.adminKeyVar] ?? "")) {
          const refOwner = envRefOwners.get(ref);
          if (!refOwner) continue;
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" store "${store.project}" resolves its admin ` +
              `credential from \${${ref}}, and server "${refOwner}" declares ` +
              `that same reference under env:. env: is baked onto a bundle — ` +
              `the component that answers /mcp — so the console's store-admin ` +
              `credential would reach an agent-facing container under a ` +
              `different variable name. Use a separate credential for one of ` +
              `them.`,
            path: ["servers"],
          });
        }

        // TWO STORES MAY NOT CLAIM ONE PATH — the console's version of the
        // `mcpStores:` rule below, refused here for the same reason and one
        // worse consequence. On `/mcp` an ambiguous path is a path whose
        // CAPABILITY depends on declaration order; on the console it is a
        // WRITE — create, rotate, delete — and the two candidate stores are two
        // different GCP projects holding two different credentials.
        //
        // `storeForPath` (src/http/params.ts) does refuse it at request time,
        // and that refusal is the reason this is not merely cosmetic: without
        // this rule the first symptom of an overlapping config is a console
        // write failing on a path a human just typed, in a deployment that
        // rendered, deployed and looked healthy. `namespacesStrict` does not
        // change it either way — it bounds CREATE within a store and says
        // nothing about which store a path selects.
        //
        // COMPARED AS `storeForPath` COMPARES THEM, i.e. normalised. A raw
        // prefix test on the written strings answers a different question:
        // `/strad/prod` and `/strad/production/` share a string prefix and
        // share no PATH, because the trailing slash is what ends a segment.
        // Refusing that pair would be this rule rejecting a config the console
        // resolves perfectly well — the failure mode a new hard error can least
        // afford. `storeForPath` normalises before it matches; so does this.
        //
        // THE `mcpStores:` VERSION BELOW COMPARES RAW, AND THAT IS CORRECT
        // THERE. Each mirrors its own runtime: the console normalises
        // (src/http/params.ts), and the secrets tree does not
        // (servers/secrets/shared/src/config.ts). The difference is
        // load-bearing — do not unify them.
        //
        // AND IT IS ONLY WITHIN ONE SERVER. `storeForPath` flattens every
        // enabled secrets slug's stores into one candidate list, so the same
        // ambiguity is reachable across two slugs; that half is a WARNING
        // (`crossServerNamespaceOverlap` in src/deploy/appspec.ts), because a
        // cross-slug overlap on a path nobody writes to could be sitting in a
        // config that works today.
        for (const ns of store.namespaces) {
          const here = normaliseNamespace(ns);
          for (const prior of claimed) {
            if (prior.project === store.project) continue;
            if (!here.startsWith(prior.ns) && !prior.ns.startsWith(here)) {
              continue;
            }
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                `server "${s.slug}": namespace "${ns}" ("${store.project}") and ` +
                `"${prior.written}" ("${prior.project}") overlap under consoleStores:, ` +
                `so a parameter path could address either store. The console ` +
                `refuses such a path at write time (storeForPath), so the first ` +
                `symptom would be a console write failing rather than a config ` +
                `error. Narrow one of them.`,
              path: ["servers"],
            });
          }
          claimed.push({ ns: here, written: ns, project: store.project });
        }
      }

      // AND THE SAME CHECK BY REF IS DELIBERATELY *NOT* HERE.
      //
      // Two `consoleEnv:` keys may carry one `${NAME}`, which is one service
      // account on two projects — the very thing the by-name rule above calls
      // "the exact simplification `consoleStores:` exists to refuse". The
      // `mcpStores:` half DOES refuse that by ref (`seenViewerRef` below), and
      // the difference between the two is a decision rather than an oversight:
      //
      //   - a shared VIEWER key collapses the per-store capability probe, so
      //     production's "you may not read a secret value" gets answered by
      //     staging's key. There is no correct form of it.
      //   - a shared ADMIN key costs blast radius, and blast radius is
      //     sometimes an acceptable price. One service account granted on
      //     `strad-secrets-prod` and `strad-secrets-staging` — two projects
      //     inside ONE system — is a shape production deliberately runs, and a
      //     ban here would refuse a config that is deployed today.
      //
      // So the console side REPORTS it instead, on the `onWarning` channel, and
      // lets a reviewer say "yes, both strad projects" or "no, that crosses a
      // system boundary": see `sharedConsoleAdminCredential` in
      // src/deploy/appspec.ts. Do not "fix" the inconsistency by promoting it to
      // an error here.
      //
      // That warning also spans the WHOLE deployment, where the by-name rule
      // above is per server — a bundle carries one secrets slug, so two stores
      // sharing a credential across the strad/Zimmer boundary arrive as two
      // slugs and no per-server rule can see them. And it skips DISABLED
      // servers, where this one does not: a name collision is wrong whether or
      // not the server is switched on today, while the renderer that carries
      // the warning has no disabled server to render.
    }

    // MCP STORES: the credential may only travel by THIS server's `env:`, and no
    // two stores may share one.
    //
    // The `/mcp` twin of the `consoleStores:` block above, and the rules are the
    // same shape for the same reason: none of them is checkable at runtime, by
    // which point the value is just a string in an environment.
    //
    // What is different is what a violation COSTS. A collapsed console
    // credential is one admin identity on two projects. A collapsed MCP
    // credential is that AND a collapsed capability: the secrets tree probes
    // `projects:testIamPermissions` once per store and gates every read, write
    // and delete on the answer for the store the path resolved to, so two stores
    // behind one service account is two stores whose answers cannot differ. The
    // production guarantee — that this server cannot return a production secret
    // value — is exactly that answer being "no" for the production project. It
    // must not be possible to write a config in which staging's "yes" is
    // production's answer too.
    //
    // `SECRETS_STORES` IS DERIVED, AND ONLY DERIVED.
    //
    // `renderAppSpec` composes it from `mcpStores:`, which is what subjects it to
    // every rule below. Written by hand under `env:` it reaches the container
    // unchanged and the tree reads it — skipping the viewerKeyVar-must-be-an-
    // `env:`-key rule, and with it the reason an `adminKeyVar` cannot be borrowed
    // as a viewer key. Refused whether or not the server also declares
    // `mcpStores:`, because "only when the typed field is absent" is a fence with
    // a door in it. (A server that declares both would additionally have the
    // hand-written value silently overwritten by the derived one.)
    //
    // ONE SECRETS MOUNT PER BUNDLE, likewise. A bundle is a container is one
    // `process.env`, the bundle host calls the secrets tree's `loadConfig()`
    // against the bare environment, and the renderer's bare-name pass is
    // first-wins — so two servers on one bundle both declaring `mcpStores:` and
    // sitting on DIFFERENT paths would put one of them's store list on the
    // container under both slugs, with nothing reporting it. Two slugs on ONE
    // path already throw at render time; this closes the other half.
    //
    // A DISABLED server is skipped for the BUNDLE claim alone, and checked for
    // everything else. It renders no component, so it collides with nothing —
    // but a typo'd `viewerKeyVar` or a shared credential inside its own entry is
    // wrong whether or not it is switched on today, and a rule that goes quiet
    // when a server is disabled is a rule that lies dormant until somebody
    // re-enables it.
    const storesByBundle = new Map<string, string>();
    for (const s of cfg.servers) {
      if (s.kind !== "supplementary-image") continue;

      if ("SECRETS_STORES" in s.env) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `server "${s.slug}" declares SECRETS_STORES under env:. That variable ` +
            `is DERIVED from mcpStores: by renderAppSpec, and writing it by hand ` +
            `bypasses every rule this config gate applies to a store — the ` +
            `viewerKeyVar must-be-an-env:-key check, and with it the only thing ` +
            `keeping a console admin key out of the /mcp container. Declare ` +
            `mcpStores: instead.`,
          path: ["servers"],
        });
      }

      if (s.mcpStores.length === 0) continue;

      const twinOnBundle = s.enabled ? storesByBundle.get(s.bundle) : undefined;
      if (twinOnBundle) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `servers "${twinOnBundle}" and "${s.slug}" both declare mcpStores: on ` +
            `bundle "${s.bundle}". A bundle is one container is one process.env, ` +
            `and the secrets tree reads SECRETS_STORES out of it by the BARE name ` +
            `— so one of these two store lists would answer under both slugs. ` +
            `Give one of them its own bundle, or fold its stores into the other's ` +
            `mcpStores: list.`,
          path: ["servers"],
        });
      }
      if (s.enabled) storesByBundle.set(s.bundle, s.slug);

      // ONE SHAPE OR THE OTHER, never both. The tree reads `SECRETS_STORES` and
      // ignores the single-store variables when it is present, so a leftover
      // `SECRETS_PROJECT_ID` under `env:` is a project a reader would reasonably
      // believe this server fronts and which it does not. MOVED rather than
      // deleted, though: the console resolves its single-store fallback from
      // this name in `env:` and `consoleEnv:` alike (src/ui/resolve.ts), so
      // "delete it" would take the console page with it.
      for (const legacy of ["SECRETS_PROJECT_ID", "SECRETS_NAMESPACES"]) {
        if (!(legacy in s.env)) continue;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `server "${s.slug}" declares mcpStores: AND ${legacy} under env:. ` +
            `mcpStores: REPLACES the single-store reading — the container would ` +
            `ignore ${legacy} entirely, so leaving it names a store this server ` +
            `does not front. MOVE it to consoleEnv:, or declare consoleStores: — ` +
            `the console reads this name out of env: and consoleEnv: alike, so ` +
            `deleting it outright takes the console page with it.`,
          path: ["servers"],
        });
      }

      const seenProject = new Set<string>();
      const seenViewerKeyVar = new Map<string, string>();
      /** `${NAME}` -> the project already reading its credential from it. */
      const seenViewerRef = new Map<string, string>();
      const claimed: { ns: string; project: string }[] = [];
      for (const store of s.mcpStores) {
        if (seenProject.has(store.project)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" declares the project "${store.project}" twice ` +
              `under mcpStores:. A store is addressed by its project id — in a ` +
              `refusal, in the capability report — so the ids must be unique.`,
            path: ["servers"],
          });
        }
        seenProject.add(store.project);

        if (!(store.viewerKeyVar in s.env)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" store "${store.project}" names ` +
              `viewerKeyVar: ${store.viewerKeyVar}, but that key is not declared ` +
              `under this server's env:. env: is the scope rendered onto this ` +
              `server's bundle — the component that answers /mcp — and it is the ` +
              `only way a credential reaches that container.`,
            path: ["servers"],
          });
        }

        // ONE VIEWER KEY PER STORE. See the block comment above: sharing one
        // makes two stores' capabilities identical by construction, which is
        // the collapse the per-project probe exists to prevent.
        const twin = seenViewerKeyVar.get(store.viewerKeyVar);
        if (twin) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `server "${s.slug}" stores "${twin}" and "${store.project}" both ` +
              `name viewerKeyVar: ${store.viewerKeyVar}, so one service account ` +
              `would reach both projects — and both stores would probe the same ` +
              `capability. Each store carries its OWN viewer credential: give ` +
              `them separate env: keys.`,
            path: ["servers"],
          });
        }
        seenViewerKeyVar.set(store.viewerKeyVar, store.project);

        // AND THE SAME CHECK BY REF, which is the one that matters. The key name
        // is the variable; the `${NAME}` behind it is the CREDENTIAL, and two
        // `env:` keys may carry one ref — `SECRETS_SERVICE_ACCOUNT_KEY_JSON` and
        // `PROD_VIEWER_KEY_JSON` both `${ONE_KEY}`. A name-only check waves that
        // through, and it is precisely the collapse: one identity, two projects,
        // two probes that ask Google about the SAME service account. The
        // per-store gate then works perfectly and reports staging's answer for
        // production, because it genuinely is production's answer for that key.
        // `consoleStores:` above learned this the same way; see `envRefOwners`.
        for (const ref of refsIn(s.env[store.viewerKeyVar] ?? "")) {
          const twinByRef = seenViewerRef.get(ref);
          if (twinByRef) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                `server "${s.slug}" stores "${twinByRef}" and "${store.project}" ` +
                `both resolve their viewer credential from \${${ref}}, under ` +
                `different env: keys, so one service account would reach both ` +
                `projects and both stores would probe the SAME capability. Each ` +
                `store carries its own viewer credential: use a separate one.`,
              path: ["servers"],
            });
          }
          seenViewerRef.set(ref, store.project);
        }

        // TWO STORES MAY NOT CLAIM ONE PATH. The namespace is what binds a call
        // to a project, a credential and a capability; a path both could claim
        // is a path whose capability depends on declaration order.
        for (const ns of store.namespaces) {
          for (const prior of claimed) {
            if (prior.project === store.project) continue;
            if (!ns.startsWith(prior.ns) && !prior.ns.startsWith(ns)) continue;
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                `server "${s.slug}": namespace "${ns}" ("${store.project}") and ` +
                `"${prior.ns}" ("${prior.project}") overlap under mcpStores:, so a ` +
                `parameter path could address either store. The path is what ` +
                `selects the project, the credential and the capability; it must ` +
                `select exactly one.`,
              path: ["servers"],
            });
          }
          claimed.push({ ns, project: store.project });
        }
      }
    }

    // ENV COLLISIONS.
    //
    // A component's environment is ONE flat namespace, and both merges that
    // build it are last-wins:
    //
    //   `env:`        -> per BUNDLE  (appspec.ts: `{...prev.env, ...server.env}`)
    //   `consoleEnv:` -> onto CORE   (appspec.ts: `Object.assign(merged, ...)`)
    //
    // THE SCOPES ARE NOT THE SAME, and the asymmetry is the whole rule. A bundle
    // is a component is a container is one `process.env`, so `env:` may safely
    // use BARE names — `SECRETS_PROJECT_ID` on two bundles is two containers
    // reading their own. `consoleEnv:` has no such fence: every enabled server's
    // map merges into the single `core` component, so a name there must be
    // SLUG-NAMESPACED or the last declaration wins and the other server's console
    // silently runs as the wrong identity.
    //
    // That is not hypothetical in either direction. Two secrets slugs in one
    // bundle renders `/ui/secrets` showing strad's project while holding the
    // OTHER store's admin service account, and hands the `/mcp` container the
    // wrong store under strad's slug — and before this check, both shapes parsed
    // and rendered with zero validation errors. `remote-filesystem-tmp-public`
    // had to be moved off the bare `GCS_BUCKET` name for the same reason, by
    // hand, in the bundle host, after the fact.
    //
    // Same key with the SAME value is legal and stays legal: that is the
    // capability-variant pattern. `gmail-ro` and `gmail-rw` repeat their whole
    // `env:` on purpose, because putting the credential on only one of them means
    // disabling THAT one strips it from its sibling.
    const flagCollisions = (
      entries: { slug: string; key: string; value: string }[],
      field: "env" | "consoleEnv",
      why: string,
    ): void => {
      const claimed = new Map<string, { slug: string; value: string }>();
      for (const { slug, key, value } of entries) {
        const first = claimed.get(key);
        if (!first) {
          claimed.set(key, { slug, value });
          continue;
        }
        if (first.value === value) continue;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `servers "${first.slug}" and "${slug}" both declare ${key} under ` +
            `${field}: with different values, and ${why}. One silently ` +
            `overwrites the other. Give one of them a slug-namespaced name ` +
            `(e.g. ${slug.toUpperCase().replace(/-/g, "_")}_${key}).`,
          path: ["servers"],
        });
      }
    };

    const consoleEntries: { slug: string; key: string; value: string }[] = [];
    const envByBundle = new Map<
      string,
      { slug: string; key: string; value: string }[]
    >();
    for (const s of cfg.servers) {
      // A server strad does not mount collides with nothing: its env reaches no
      // component, and render-spec skips it too.
      if (!s.enabled) continue;
      if (s.kind !== "supplementary-image") continue;
      for (const [key, value] of Object.entries(s.consoleEnv)) {
        consoleEntries.push({ slug: s.slug, key, value });
      }
      const list = envByBundle.get(s.bundle) ?? [];
      for (const [key, value] of Object.entries(s.env)) {
        list.push({ slug: s.slug, key, value });
      }
      envByBundle.set(s.bundle, list);
    }
    flagCollisions(
      consoleEntries,
      "consoleEnv",
      "consoleEnv: is merged into the core component's one environment " +
        "whatever bundle each server is on",
    );
    for (const [bundle, entries] of envByBundle) {
      flagCollisions(
        entries,
        "env",
        `they share the "${bundle}" bundle — one bundle is one container with ` +
          `one environment, which is the union of its servers' env: maps`,
      );
    }

    // Bundle occupancy rules.
    const byBundle = new Map<string, typeof cfg.servers>();
    for (const s of cfg.servers) {
      // A server strad runs no container for occupies no bundle. Skipping it is
      // not cosmetic: it has no `bundle` field at all, so counting it would key
      // the map on `undefined` and invent a phantom component.
      if (isUnhosted(s)) continue;
      const list = byBundle.get(s.bundle) ?? [];
      list.push(s);
      byBundle.set(s.bundle, list);
    }
    for (const [bundle, servers] of byBundle) {
      const images = servers.filter((s) => s.kind === "supplementary-image");

      // One component runs ONE image. Several supplementary-image servers may
      // still share a bundle — but only when they are the SAME image serving
      // different paths (a bundle-google container hosting gmail, calendar and
      // docs on /gmail, /google-calendar, /google-docs). Distinct images cannot
      // colocate.
      const distinctImages = new Set(images.map((s) => s.image));
      if (distinctImages.size > 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `bundle "${bundle}" has ${distinctImages.size} distinct images; one component runs one image`,
          path: ["bundles"],
        });
      }

      // NOTE: servers sharing a bundle MAY share a `path`. Two slugs on one path
      // is exactly a capability pair — `gmail-ro` and `gmail-rw` proxying to the
      // same upstream, told apart by their `tools:` policy, not by their route.
      // Requiring distinct paths here is what used to force a component per
      // capability tier.

      // A supplementary-image bundle holds ONLY supplementary images (all the
      // same one). A builtin mixed in would run a DIFFERENT image — the strad
      // image in bundle mode — which is "one component, one image" again.
      if (images.length >= 1 && servers.length > images.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `bundle "${bundle}" mixes a supplementary image with other servers; give the image its own bundle`,
          path: ["bundles"],
        });
      }
      if (bundle === "core" && images.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `supplementary image cannot live in the "core" bundle`,
          path: ["bundles"],
        });
      }
      if (bundle !== "core" && !cfg.bundles.some((b) => b.name === bundle)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `bundle "${bundle}" is used by a server but not declared under bundles:`,
          path: ["bundles"],
        });
      }
    }

    // The overlay lives in the parameter store, so there has to BE one. Under
    // the `env` provider there is no store client, no credential and nowhere
    // to put a write — a console edit would look like it worked and vanish at
    // the next restart. Refuse the combination rather than degrade to a console
    // whose Save button lies.
    if (
      cfg.gateway.configStore.enabled &&
      cfg.gateway.secrets.provider !== "gcp-parameter-store"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `gateway.configStore.enabled requires gateway.secrets.provider: ` +
          `gcp-parameter-store (got "${cfg.gateway.secrets.provider}"). The ` +
          `runtime server overlay is stored as a parameter, and the env ` +
          `provider has no store to write it to.`,
        path: ["gateway", "configStore", "enabled"],
      });
    }
  });

export type StradConfig = z.infer<typeof StradConfig>;
export type ServerConfig = z.infer<typeof ServerConfig>;
/**
 * The discriminant of the server union, derived from the schema that defines
 * it. Anything that needs to name the kinds derives from this rather than
 * writing the union out again, so a kind added to the schema is added once.
 */
export type ServerKind = ServerConfig["kind"];
export type RemoteHttpServer = z.infer<typeof RemoteHttpServer>;
export type OAuthRefresh = z.infer<typeof OAuthRefreshSchema>;
export type LocalTunnelServer = z.infer<typeof LocalTunnelServer>;
export type SupplementaryImageServer = z.infer<typeof SupplementaryImageServer>;
export type BuiltinServer = z.infer<typeof BuiltinServer>;
export type BundleConfig = z.infer<typeof BundleConfig>;
