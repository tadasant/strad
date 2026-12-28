import express, { type Express } from "express";
import qs from "qs";
import {
  ConsoleTokenStore,
  consoleTokenLoginStatus,
  TOKEN_SESSION_COOKIE,
} from "../auth/console-tokens.ts";
import { bearerToken } from "../auth/credential.ts";
import { emailAllowed, emailAllowlist } from "../auth/email-allowlist.ts";
import { event } from "../telemetry/events.ts";
import { authenticateConsoleBypass, consoleDenial } from "../auth/dev.ts";
import {
  googleProviderFromEnv,
  AuthError,
  type GoogleIdentity,
  type PendingAuth,
} from "../auth/google.ts";
import {
  clearOauthTxCookie,
  clearSessionCookie,
  consoleSessionsFromEnv,
  issueOauthTxCookie,
  issueSessionCookie,
  OAUTH_TX_COOKIE,
  sanitizeNext,
  sessionKeyProblem,
  readCookies,
  sessionWindows,
  stateMatches,
  unsealCookie,
  type ConsoleSessions,
  type OauthTxPayload,
} from "../auth/session.ts";
import type { TokenStore } from "../auth/tokens.ts";
import {
  metadataBaseUrl,
  protectedResourceMetadata,
  PROTECTED_RESOURCE_ROUTES,
  safeOrigin,
} from "../auth/protected-resource.ts";
import {
  resolveMcpOAuth,
  type McpGoogleProvider,
  type McpOAuth,
} from "../auth/mcp-oauth/index.ts";
import type { DocumentFetcher } from "../auth/mcp-oauth/cimd.ts";
import { advertisedScopes } from "../auth/mcp-oauth/policy.ts";
import { originAuthGuard } from "./origin-auth.ts";
import { mountMcpOAuth } from "./oauth.ts";
import type { BlobStore } from "../state/store.ts";
import {
  burnFromUrl,
  BYPASS_COOKIE,
  googlePrincipal,
  tokenSession,
} from "../ui/console-auth.ts";
import type { StradConfig } from "../config/schema.ts";
import type { EventsOutages } from "../gateway/events-outage.ts";
import { createMcpHandler } from "../gateway/router.ts";
import { createReachHandler, REACH_ROUTE } from "./reach.ts";
import type { Mode, Registry } from "../gateway/registry.ts";
import type { ToolSurfaceSnapshot } from "../gateway/reachability.ts";
import type { SecretBag } from "../secrets/index.ts";
import type { RuntimeConfig } from "../config/runtime.ts";
import { mountConsoleUi } from "../ui/index.ts";
import type { GcsLister } from "../ui/gcs-client.ts";
import type { ConsoleUiOptions } from "../ui/index.ts";
import { asyncRoute, jsonFailure, streamFailure } from "./async-route.ts";
import {
  mountConsoleTokens,
  TOKEN_LOGIN_PATH,
  tokenLoginUrlGuard,
} from "./console-tokens.ts";
import { createReadinessHandler } from "./readiness.ts";
import {
  CLIENT_METADATA_ROUTE,
  createClientMetadataHandler,
} from "./client-metadata.ts";
import { createPresenceHandler } from "./presence.ts";
import { PRESENCE_ROUTE } from "../secrets/presence.ts";
import {
  createParamReadHandler,
  createParamWriteHandler,
  createStoreRefreshHandler,
} from "./params.ts";
import {
  createDepositHandler,
  depositMethodNotAllowed,
  type DepositHandlerOptions,
} from "./deposit.ts";
import {
  DEPOSIT_ROUTE_PREFIX,
  DEPOSIT_STORE_TARGET,
} from "../secrets/deposit-wire.ts";
import {
  createInstanceEnvHandler,
  createInstanceListHandler,
  type InstancesHandlerOptions,
} from "./instances.ts";
import {
  INBOUND_WEBHOOK_ROUTE,
  inboundWebhookHandler,
} from "./inbound-webhook.ts";
import {
  INSTANCE_LIST_ROUTE,
  PARAM_ROUTE_PREFIX,
  STORE_REFRESH_ROUTE,
} from "../secrets/param-route.ts";
import { errorText } from "../util/error-text.ts";
import { param } from "./param.ts";
import { defaultBody, stripError } from "./express-defaults.ts";

/**
 * The largest body `/mcp-upload` proxies: what the bundle host's own upload
 * routes accept or discard (`servers/bundle/host/src/upload-route.ts`). A mount's
 * limit may be lower.
 */
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export interface AppOptions {
  config: StradConfig;
  registry: Registry;
  tokenStore: TokenStore;
  mode: Mode;
  env?: NodeJS.ProcessEnv;
  /**
   * The injected secret bag, used by the human console UI to resolve a server's
   * `${SECRET}` config refs (bucket, credentials) exactly as the registry does.
   * Optional so existing test call sites need not supply it.
   */
  secrets?: SecretBag;
  /**
   * The runtime secret provider, for the secret roster on `/connectors` and the
   * machine-readable one at `/api/secrets/readiness`.
   *
   * Optional, and the fallback is not a degradation under the default `env`
   * provider — the bag IS process.env there. It matters for a store-backed
   * deployment, where a referenced name lives in the parameter store and appears
   * in no bag, so presence can only be established by asking the provider.
   */
  secretProvider?: ConsoleUiOptions["secretProvider"];
  /**
   * Test seam: the transport the bundle presence probe uses. Defaults to fetch.
   *
   * The probe is how the console and the readiness report assert about secrets
   * that live on a component core is not — see src/gateway/bundle-presence.ts.
   */
  fetchImpl?: typeof fetch;
  /** Test seam: an already-probed bundle report, skipping the transport. */
  presence?: ConsoleUiOptions["presence"];
  /** Test seam: the store the four-state diagnosis reads. */
  diagnosticStore?: ConsoleUiOptions["diagnosticStore"];
  /**
   * Test seam: the clock the store re-read route's floor is measured on, and
   * the one every TTL in the `/mcp` OAuth flow is measured on.
   */
  now?: () => number;
  /**
   * The resolver the runtime providers read through, for the store-served
   * instance routes. Absent under the `env` provider — and in a test that mounts
   * none, where the env route answers 503 rather than reading anything.
   *
   * Also the read half of a `/tokens` mint or revoke, which the console's own
   * credential may not make on prod. See src/auth/token-admin.ts.
   */
  resolver?:
    | (NonNullable<InstancesHandlerOptions["resolver"]> &
        NonNullable<ConsoleUiOptions["resolver"]>)
    | null;
  /** Test seam: substitute the GCS listing surface behind the console UI. */
  gcsList?: GcsLister;
  /** Test seam: substitute the parameter store behind the console UI. */
  parametersStore?: ConsoleUiOptions["parametersStore"];
  /** Test seam: the Secret Manager client a `format: secret-manager` deposit store writes with. */
  secretManagerDepositor?: DepositHandlerOptions["secretManagerDepositor"];
  /**
   * Test seam: the transport a CONNECTOR's Google token exchange uses.
   *
   * Separate from `fetchImpl` (the bundle presence probe's) because they stub
   * different third parties. See src/ui/connector.ts.
   */
  connectorFetch?: ConsoleUiOptions["connectorFetch"];
  /** Test seam: override the console's capability probe. See ConsoleUiOptions. */
  capabilities?: ConsoleUiOptions["capabilities"];
  /**
   * Test seam: substitute the Google OAuth provider. A real round-trip needs
   * accounts.google.com, so the callback→session→gate path is exercised with a
   * stub that returns an already-verified identity.
   */
  googleProvider?: ConsoleOAuthProvider | null;
  /**
   * Test seam: the console login token store, so a test can drive its clock.
   * Used only where token login is live (`consoleTokenLoginStatus()`); a
   * deployment where it is not gets no store and no routes, whatever is passed.
   */
  consoleTokens?: ConsoleTokenStore;
  /**
   * Test seam: substitute the Google leg of the `/mcp` OAuth flow.
   *
   * Separate from `googleProvider` because they are different flows against
   * different redirect URIs — the console asks Google "who is this", and this
   * one asks for an offline GRANT it can re-verify and revoke. See
   * `src/auth/mcp-oauth/google.ts`.
   */
  mcpOAuthGoogle?: McpGoogleProvider | null;
  /**
   * Test seam: the client-metadata-document fetch (`src/auth/mcp-oauth/cimd.ts`).
   * The real one refuses loopback, which is where a test serves its documents.
   */
  mcpOAuthClientMetadataFetch?: DocumentFetcher;
  /** Test seam: the durable layer under the OAuth grant store. */
  mcpOAuthGrantBlobs?: () => Promise<BlobStore>;
  /**
   * The last tool-surface observation, for `/healthz`.
   *
   * A getter rather than a value, because the monitor re-probes on an interval
   * and this route must always read the current answer. Absent (and absent from
   * the response) when nothing is monitoring — a test app, or a mode that
   * mounts no monitor. See gateway/reachability.ts.
   */
  toolSurfaces?: () => ToolSurfaceSnapshot | null;
  /** See `McpHandlerOptions.eventsOutages`. */
  eventsOutages?: EventsOutages;
  /**
   * The runtime config holder, for the console's connector editor.
   *
   * A getter rather than a value, and for a sharper reason than most of the
   * seams above: this app is REBUILT on every roster change, and the runtime is
   * what rebuilds it, so at the moment `createApp` is first called the runtime
   * does not exist yet. The thunk is what breaks that cycle (see src/index.ts).
   *
   * Returning null is the ordinary shape of a deployment that has not enabled
   * `gateway.configStore:` — `/connectors` answers with the page that says the
   * editor is off, and every other console page is unchanged.
   */
  runtimeConfig?: () => RuntimeConfig | null;
}

/** The slice of GoogleOAuthProvider the console actually drives. */
export interface ConsoleOAuthProvider {
  beginAuth(): PendingAuth;
  completeAuth(code: string, codeVerifier: string): Promise<GoogleIdentity>;
}

export function createApp(opts: AppOptions): Express {
  const env = opts.env ?? process.env;
  const app = express();

  // Resolved ONCE, before anything that depends on it, for the same reason
  // `resolveConsoleAuth` is: three surfaces have to agree on whether this
  // deployment is an authorization server — the `/oauth/*` routes that serve
  // the flow, the RFC 9728 document that points a client at it, and the `/mcp`
  // door that accepts the tokens it issues. Two independent readings is how you
  // get a `401` naming an issuer whose `/authorize` is a 404.
  //
  // CORE ONLY, like every other public surface here: a bundle's `/mcp` is a
  // private-network hop on its own internal token and no MCP client
  // discovers it.
  const mcpOAuth: McpOAuth | null =
    opts.mode === "core"
      ? resolveMcpOAuth({
          config: opts.config,
          env,
          ...(opts.mcpOAuthGoogle !== undefined
            ? { google: opts.mcpOAuthGoogle }
            : {}),
          ...(opts.mcpOAuthClientMetadataFetch
            ? { clientMetadataFetch: opts.mcpOAuthClientMetadataFetch }
            : {}),
          ...(opts.mcpOAuthGrantBlobs
            ? { grantBlobs: opts.mcpOAuthGrantBlobs }
            : {}),
          // The grant store's `STRAD_STATE_GCS_*`: the environment first, then
          // the gateway's own secret provider — which is where a store-backed
          // deployment keeps them (`/strad/<env>/gateway/static/`), so they
          // need no hydration and sit in core's memory only once grants use
          // them.
          credentials: async (name: string) => {
            const fromEnv = env[name];
            if (fromEnv && fromEnv.trim() !== "") return fromEnv;
            return (await opts.secretProvider?.shared.get(name)) ?? undefined;
          },
        })
      : null;

  app.disable("x-powered-by");
  app.set("trust proxy", true);
  // Neither of Express's own parsers fits `?servers=`. The default reads
  // `?servers[]=a` as a parameter named `servers[]`, which would narrow nothing,
  // and "extended" turns more than 20 repeats into an object.
  app.set("query parser", (query: string) =>
    qs.parse(query, { allowPrototypes: true, arrayLimit: 1000 }),
  );
  // Ahead of every route: a request the edge never saw is refused (or, in log
  // mode, counted) before anything answers it. Core only — a bundle has no
  // public ingress. Null, and nothing installed, without `gateway.originAuth`.
  // See src/http/origin-auth.ts.
  const originGuard =
    opts.mode === "core" ? originAuthGuard(opts.config, env) : null;
  if (originGuard) app.use(originGuard);
  // Its own answer rather than `jsonFailure`'s default, because this route
  // RELAYS the upstream's message on purpose: the caller is a supplementary
  // container's client, the proxied hop is strad's own private network, and "why
  // could the gateway not reach it" is the only useful thing to say. 502, not
  // 500 — the failure is a hop, not this process.
  app.post(
    "/mcp-upload/:slug/:token",
    asyncRoute(
      async (req, res) => {
        const slug = param(req, "slug");
        const token = param(req, "token");
        const adapter = slug ? opts.registry.get(slug) : undefined;
        if (
          adapter?.kind !== "supplementary-image" ||
          !adapter.postRaw ||
          !token
        ) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        // Refused here, from the declared length. A mount that refuses while
        // the body is still arriving closes the hop under core, and the caller
        // would read a broken pipe instead of the reason.
        if (Number(req.get("content-length")) > MAX_UPLOAD_BYTES) {
          res.setHeader("connection", "close");
          res.status(413).json({
            error: "too_large",
            message: `This upload is over ${MAX_UPLOAD_BYTES / 1024 ** 2} MB, the most strad proxies in one request.`,
          });
          return;
        }
        await adapter.postRaw(`/upload/${encodeURIComponent(token)}`, req, res);
      },
      jsonFailure(
        "mcp_upload",
        (err) => ({
          error: "upload_proxy_failed",
          message: errorText(err),
        }),
        502,
      ),
    ),
  );
  // The download half of the raw data plane, and the gateway's whole part in it.
  //
  // UNAUTHENTICATED BY DESIGN, exactly as `/mcp-upload` above is. The signature
  // in `:token` IS the credential: the caller is an agent session that holds no
  // strad API key and cannot be given one, so a header-authenticated route would
  // be unusable by the only thing that needs it. The upstream that signed the
  // token is the only thing that can check it, and does.
  //
  // NOTHING SLACK-SPECIFIC LIVES HERE. The gateway resolves a slug to a
  // supplementary image and pipes; any mount that serves `/download/:token`
  // works through it unchanged. That is what keeps the Slack attachment case
  // from becoming a Slack-shaped route on a general-purpose gateway.
  //
  // Registered before `express.json` for the same reason the upload route is:
  // this is a body parser's blind spot, not its business.
  app.get(
    "/mcp-download/:slug/:token",
    asyncRoute(
      async (req, res) => {
        const slug = param(req, "slug");
        const token = param(req, "token");
        const adapter = slug ? opts.registry.get(slug) : undefined;
        if (
          adapter?.kind !== "supplementary-image" ||
          !adapter.getRaw ||
          !token
        ) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        await adapter.getRaw(
          `/download/${encodeURIComponent(token)}`,
          req,
          res,
        );
      },
      streamFailure(
        "mcp_download",
        (err) => ({
          error: "download_proxy_failed",
          message: errorText(err),
        }),
        502,
      ),
    ),
  );

  // A provider's own webhook, for a slug that opted in. Before `express.json`
  // for the reason the two above are, and one more: the signature the mount
  // checks is over the bytes as they were sent. See src/http/inbound-webhook.ts.
  if (opts.mode === "core") {
    app.post(INBOUND_WEBHOOK_ROUTE, inboundWebhookHandler(opts));
  }

  // Resolved here, ahead of the body parser, for one reason: a login token
  // anywhere in ANY URL core receives is burned before a route — or a
  // malformed body the parser refuses — can answer first and leave it live.
  // See burnFromUrl (src/ui/console-auth.ts) and src/http/console-tokens.ts.
  const consoleTokens =
    opts.mode === "core" ? resolveConsoleTokens(opts) : null;
  if (consoleTokens) {
    app.use((req, res, next) => {
      res.locals.urlTokens = burnFromUrl(consoleTokens, req.originalUrl);
      next();
    });
    app.use(TOKEN_LOGIN_PATH, tokenLoginUrlGuard());
  }
  app.use(express.json({ limit: "4mb" }));
  app.use(defaultBody());

  // --- health -------------------------------------------------------------
  // App Platform polls this. Keep it dependency-free: if it CHECKED upstream
  // MCP servers here, a flaky third party would make our component look
  // unhealthy and get it restarted, which helps nobody.
  //
  // But listing the slugs and stopping there was its own problem: this route
  // answered 200 with all 27 names while three of them served no tools at all,
  // so nothing short of holding a token and polling `tools/list` could tell the
  // two apart. `toolSurfaces` is the last observation from the background
  // monitor (gateway/reachability.ts) — read, never taken, so this stays
  // instant — and `degraded` is the one field a deploy job needs to assert on.
  //
  // `unconfigured` sits BESIDE it rather than inside it: a slug waiting on a
  // credential a human deliberately deferred (src/deploy/unseeded.ts) is not
  // broken, and folding it into `degraded` would red the staging deploy gate on
  // a deployment that is doing exactly what was asked of it. Two lists, because
  // they call for two different actions — go and look, versus go and seed.
  // SLUGS ONLY. Which `${NAME}` is missing stays in the logs and the console;
  // this route is unauthenticated and a secret name is not a thing to publish.
  //
  // `mountDegraded` is the third list, and the other half of the picture: the
  // slugs whose BUNDLE says their mount is unwell while it lists its tools — a
  // stale login is the case that ran for weeks. Also beside `degraded` rather
  // than in it, so the deploy gate that reads the surface state never fails on
  // it; the staging deploy annotates it instead. Slugs and one of two words per
  // surface (`mount`), and never the bundle's reason — that text is dropped
  // where it is parsed (gateway/mount-health.ts). `mountUnread` names the slugs
  // no reading covered, so an unreadable bundle is never an empty, all-clear
  // `mountDegraded`.
  //
  // `ok` stays true regardless. This route is liveness; a degraded upstream is
  // not a reason to restart core.
  app.get("/healthz", (_req, res) => {
    const surfaces = opts.toolSurfaces?.() ?? null;
    res.json({
      ok: true,
      mode: opts.mode,
      bundle: env.STRAD_BUNDLE ?? "core",
      env: opts.config.gateway.env,
      servers: opts.registry.slugs,
      ...(surfaces
        ? {
            toolSurfaces: {
              observedAt: surfaces.observedAt,
              servers: surfaces.surfaces,
            },
            degraded: surfaces.degraded,
            unconfigured: surfaces.unconfigured,
            ...(surfaces.mountDegraded
              ? { mountDegraded: surfaces.mountDegraded }
              : {}),
            ...(surfaces.mountUnread
              ? { mountUnread: surfaces.mountUnread }
              : {}),
          }
        : {}),
    });
  });

  // --- the endpoint -------------------------------------------------------
  //
  // Through `asyncRoute` (src/http/async-route.ts), which is not optional here:
  // `handleMcp` is async, and Express would answer its rejection with an HTML
  // error page and no event. The throw surface below the auth catch is the
  // widest in the repo — the MCP SDK driven over a caller-supplied body and a
  // caller-controlled socket.
  //
  // `jsonFailure` and not a renderer of its own, because the body is the point:
  // a fixed word. This endpoint says nothing to an agent about how it failed
  // (src/telemetry/redact.ts), and the class name it does record stays on
  // stderr. The metric side of the failure is the router's — it sets the
  // `internal_error` outcome on the way out.
  app.all(
    "/mcp",
    asyncRoute(
      createMcpHandler({
        config: opts.config,
        registry: opts.registry,
        tokenStore: opts.tokenStore,
        mode: opts.mode,
        env,
        oauth: mcpOAuth,
        toolSurfaces: opts.toolSurfaces,
        eventsOutages: opts.eventsOutages,
      }),
      jsonFailure("mcp"),
    ),
  );

  if (opts.mode === "core") {
    // --- discovery: what this endpoint is, and what it accepts -------------
    //
    // RFC 9728 protected-resource metadata for `/mcp`. UNAUTHENTICATED, and it
    // has to be: it is what a client reads BEFORE it holds a credential, and it
    // is the document `/mcp`'s `401` points at. It discloses the public URL of
    // an endpoint the caller just asked about and the name of the gateway — two
    // things already in the request — and no secret, no slug and no roster.
    //
    // CORE ONLY, because core is the door on the open internet. A bundle's
    // `/mcp` is a private-network hop authenticated with its own internal
    // token; no MCP client discovers it, and claiming otherwise would publish a
    // resource identifier nothing can reach.
    //
    // Two paths, one document — see `src/auth/protected-resource.ts` for the
    // path-insertion rule and why the root path is served beside it.
    //
    // `no-store`, the same answer the presence route gives, because a
    // deployment that declares no `gateway.publicUrl` derives the resource
    // identifier from the `Host` AND the forwarded scheme of the request in
    // hand. A cache that keyed on the URL alone could hand an `http://`
    // identifier to an `https://` client, and a compliant client compares
    // origins and refuses on the mismatch. The document is four short members;
    // there is nothing to save by caching it.
    const declared = opts.config.gateway.publicUrl;
    for (const route of PROTECTED_RESOURCE_ROUTES) {
      app.get(route, (req, res) => {
        res.set("Cache-Control", "no-store");
        const origin = metadataBaseUrl(req, declared);
        if (origin === null) {
          res.status(404).json({ error: "no_resource_identifier" });
          return;
        }
        res.json(
          protectedResourceMetadata(
            origin,
            opts.config.gateway.name,
            // The issuer is this same origin — strad serves the flow from the
            // same root it serves `/mcp` from — and it is named only when the
            // flow can actually complete. See `resolveMcpOAuth`.
            mcpOAuth
              ? {
                  issuer: origin,
                  scopes: advertisedScopes(mcpOAuth.policies, opts.config),
                }
              : null,
          ),
        );
      });
    }

    // The authorization server itself: its metadata, dynamic registration, the
    // authorization and token endpoints, and revocation. Mounted only when the
    // flow is usable end to end, so a half-configured deployment serves a `404`
    // at every one of those paths rather than a flow that dead-ends at Google.
    if (mcpOAuth) {
      mountMcpOAuth(app, {
        config: opts.config,
        oauth: mcpOAuth,
        env,
        ...(opts.now ? { now: opts.now } : {}),
      });
    }
    // A declared `publicUrl` the guard refuses — a path, userinfo, a quote —
    // makes the route a `404` and the `401` a two-parameter header, which is
    // exactly what a deployment that declared NOTHING looks like from outside.
    // So it is said here, once, at boot, the way `resolveConsoleAuth` says its
    // half-configured cases: the value is the operator's own and no secret.
    if (declared !== undefined && safeOrigin(declared) === null) {
      console.warn(
        `[strad] gateway.publicUrl is not a bare http(s) origin (${declared}), ` +
          "so /mcp serves no protected-resource metadata and its 401 carries " +
          "no resource_metadata. Declare scheme, host and port only.",
      );
    }

    // strad's own client ID metadata documents, one per remote-http Connect:
    // what an upstream's authorization server fetches when Connect signs in
    // with the document's URL as its client id. Unauthenticated for the same
    // reason the discovery documents above are. See src/http/client-metadata.ts.
    app.get(CLIENT_METADATA_ROUTE, createClientMetadataHandler(opts.config));

    // The machine's read of the human console's secret roster.
    //
    // CORE ONLY, alongside the console it mirrors: the derivation reads core's
    // own environment (a `consoleEnv:` value lands under its declared key on
    // core and nowhere else), so a bundle would answer the same question with
    // strictly less information and get it wrong.
    //
    // It is a STATIC-BEARER surface, not a session one: the consumer is a
    // platform app holding one long-lived token, and it authenticates through
    // the same authenticateMcp/STRAD_TOKENS path /mcp does. See readiness.ts.
    app.get(
      "/api/secrets/readiness",
      createReadinessHandler({
        config: opts.config,
        tokenStore: opts.tokenStore,
        env,
        secrets: opts.secrets ?? {},
        secretProvider: opts.secretProvider,
        fetchImpl: opts.fetchImpl,
        presence: opts.presence,
        diagnosticStore: opts.diagnosticStore,
      }),
    );

    // The parameter write-back pair — the FIRST bundle → core call in strad.
    //
    // CORE ONLY, and for the mirror image of the presence route's reason: core
    // is the component that holds the store-admin credential, and the caller is
    // a bundle that holds none. Authenticated with the calling component's own
    // internal token (`internalCaller`), and bounded — on every call, from the
    // config rather than from the URL — to the names the `paramsWritable:`
    // allowlists of that component's own servers name. See src/http/params.ts.
    const paramsOptions = {
      config: opts.config,
      env,
      secrets: opts.secrets ?? {},
      parametersStore: opts.parametersStore,
      secretProvider: opts.secretProvider,
      diagnosticStore: opts.diagnosticStore,
      now: opts.now,
    };
    const paramRoute = `${PARAM_ROUTE_PREFIX}/:slug/:variable`;
    app.get(paramRoute, createParamReadHandler(paramsOptions));
    app.post(paramRoute, createParamWriteHandler(paramsOptions));
    // The store re-read, over the same wire and the same token: what the
    // `secrets` MCP server calls so an agent's rotation reaches `/mcp` now
    // rather than within `ttlSeconds` — the counterpart of the console's
    // "Re-read the store" button. See src/http/params.ts.
    app.post(STORE_REFRESH_ROUTE, createStoreRefreshHandler(paramsOptions));
    // The DEPOSIT route — write-only, create-only, `static/`-only, secret-only.
    // strad-hostd's custody server is its caller, authenticated by a bearer
    // derived from that `local-tunnel` entry's own key and honoured only when
    // the CHECKED-IN config declares `deposit:` on it. See src/http/deposit.ts.
    const depositRoute = `${DEPOSIT_ROUTE_PREFIX}/:slug/:variable`;
    // The named-store form, one segment longer: `_store/{store}/{target}`,
    // the target percent-encoded into one segment. Same handler, same caller.
    const storeDepositRoute = `${DEPOSIT_ROUTE_PREFIX}/${DEPOSIT_STORE_TARGET}/:store/:target`;
    app.post(
      [depositRoute, storeDepositRoute],
      createDepositHandler({
        config: opts.config,
        env,
        secrets: opts.secrets ?? {},
        runtimeConfig: opts.runtimeConfig,
        secretProvider: opts.secretProvider,
        parametersStore: opts.parametersStore,
        diagnosticStore: opts.diagnosticStore,
        secretManagerDepositor: opts.secretManagerDepositor,
      }),
    );
    app.all([depositRoute, storeDepositRoute], depositMethodNotAllowed);
    // The store-served instance pair, same direction, same token: which
    // instances a bundle should run, and one instance's own namespace. Built
    // from THIS app's config, and the app is rebuilt on every roster change, so
    // a slug a runtime write created is listed on the next request. See
    // src/http/instances.ts.
    const instancesOptions = {
      config: opts.config,
      env,
      resolver: opts.resolver,
    };
    // FLOW-THROUGH, same direction and same token: a hosted server's MCP
    // session onto the slugs its checked-in `reaches:` grant names, and no
    // others. Built from THIS app's config and registry. See src/http/reach.ts
    // and src/config/reach.ts.
    app.all(
      REACH_ROUTE,
      createReachHandler({ config: opts.config, registry: opts.registry, env }),
    );
    app.get(INSTANCE_LIST_ROUTE, createInstanceListHandler(instancesOptions));
    app.get(
      `${INSTANCE_LIST_ROUTE}/:slug`,
      createInstanceEnvHandler(instancesOptions),
    );

    // Resolved ONCE and shared: /console begins the login and mints the session,
    // /ui verifies it. Two independent readings of "is Google usable?" is how
    // you get a gate that redirects into a flow that cannot complete.
    const auth = resolveConsoleAuth(opts, env);
    mountConsole(app, opts, env, auth, consoleTokens);
    if (consoleTokens) {
      mountConsoleTokens(app, {
        config: opts.config,
        env,
        sessions: auth.sessions,
        store: consoleTokens,
      });
    }
    // The human, SSO-gated surfaces: the landing page at "/" and the resource
    // browser at /ui. Same gate as /console; not /mcp.
    mountConsoleUi(app, {
      config: opts.config,
      registry: opts.registry,
      secrets: opts.secrets ?? {},
      secretProvider: opts.secretProvider,
      env,
      gcsList: opts.gcsList,
      parametersStore: opts.parametersStore,
      capabilities: opts.capabilities,
      fetchImpl: opts.fetchImpl,
      presence: opts.presence,
      diagnosticStore: opts.diagnosticStore,
      resolver: opts.resolver,
      sessions: auth.sessions,
      googleReady: auth.ready,
      consoleTokens,
      connectorFetch: opts.connectorFetch,
      runtimeConfig: opts.runtimeConfig,
      mcpOAuth,
    });
  }

  if (opts.mode === "bundle") {
    // BUNDLE ONLY, and it is the mirror image of the readiness endpoint above.
    //
    // A bundle component holds secrets core cannot see: a supplementary
    // server's `env:` and a `params: true` server's managed parameters are
    // resolved at render time and injected onto that component alone
    // (appspec.ts). Core asking "does ${SLACK_BOT_TOKEN} resolve?" of its own
    // environment gets a true "no" about a deployment that is completely
    // healthy — which is where the console's shrug came from.
    //
    // So the component answers for itself, in the five words of
    // secrets/presence.ts. Never a value. Mounting it on core too would be
    // pointless (core already reads its own environment directly) and would put
    // a presence surface on the one component with a public route.
    //
    // The handler is `presenceResponse` in secrets/presence.ts — the same
    // function the bundle host image serves from its vendored copy, so there is
    // one route here and not two that merely agree. Everything it answers with
    // comes from `env`, including the provenance line (`STRAD_COMPONENT`,
    // `STRAD_BUNDLE`, `STRAD_VERSION`).
    app.post(PRESENCE_ROUTE, createPresenceHandler({ env }));
  }

  app.use(stripError());
  return app;
}

export interface ConsoleAuth {
  google: ConsoleOAuthProvider | null;
  sessions: ConsoleSessions | null;
  /** Google sign-in can complete end to end: provider AND session key exist. */
  ready: boolean;
  redirectUri: string;
}

/**
 * Decide, once, what the human door is.
 *
 * `ready` is deliberately narrower than `auth.google.enabled`. If the flag alone
 * flipped the gate, enabling it without seeding the OAuth client would make the
 * console STRICTLY less reachable: the honest 401 becomes a redirect into a flow
 * that cannot complete, and a console reachable by nobody has nothing to point
 * at. Both halves must be present, and a half-configured deployment says so at
 * boot rather than at 3am.
 */
export function resolveConsoleAuth(
  opts: AppOptions,
  env: NodeJS.ProcessEnv,
  log: (msg: string) => void = console.warn,
): ConsoleAuth {
  const cfg = opts.config;
  const publicUrl = cfg.gateway.publicUrl ?? "";
  const redirectUri = `${publicUrl.replace(/\/$/, "")}/console/oauth/callback`;
  const enabled = cfg.auth.google?.enabled === true;

  const google =
    opts.googleProvider !== undefined
      ? opts.googleProvider
      : enabled && cfg.auth.google
        ? googleProviderFromEnv(cfg.auth.google.hostedDomain, redirectUri, env)
        : null;

  const sessions = consoleSessionsFromEnv(env);
  // Without publicUrl the redirect URI is the relative string
  // "/console/oauth/callback", which Google rejects with invalid_request. That
  // is a dead end with no fallback, so it fails the readiness check like any
  // other missing half.
  const ready =
    enabled && google !== null && sessions !== null && publicUrl !== "";

  if (ready) {
    // The one detail that cannot be verified from inside the process: whether
    // the OAuth client registered in Google's console names THIS URI. A
    // mismatch is a redirect_uri_mismatch at sign-in, so print the exact string
    // to compare against.
    log(
      `[strad] Google console sign-in is live. The OAuth client's authorized ` +
        `redirect URI must be exactly: ${redirectUri}`,
    );
  }

  if (enabled && !ready) {
    // Both env vars are optional in scripts/render-spec.ts, so a typo'd secret
    // name is otherwise a SILENT no-op: the provider comes back null and the
    // console quietly has no front door.
    const why =
      google === null
        ? "GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET are not both set"
        : (sessionKeyProblem(env) ??
          (publicUrl === ""
            ? "gateway.publicUrl is unset, so there is no redirect URI to send Google"
            : "unknown"));
    log(
      `[strad] auth.google.enabled is true but Google sign-in cannot complete: ${why}. ` +
        "The console falls back to the dev bypass.",
    );
  }

  return { google, sessions, ready, redirectUri };
}

/**
 * The console login token store, or null where token login is not live.
 *
 * Null is what keeps the routes unmounted and the gate from ever resolving a
 * token session — so on a production deployment there is no store to reach,
 * not merely a route that refuses. See src/auth/console-tokens.ts.
 */
export function resolveConsoleTokens(
  opts: Pick<AppOptions, "config" | "consoleTokens">,
  log: (msg: string) => void = console.warn,
): ConsoleTokenStore | null {
  const status = consoleTokenLoginStatus(opts.config);
  if (!status.active) {
    // Only worth a line when somebody asked for it and did not get it.
    if (opts.config.auth.consoleTokenLogin.enabled) {
      log(`[strad] console token login is enabled but off: ${status.reason}.`);
    }
    return null;
  }
  log(
    "[strad] console token login is live: POST /console/tokens mints a " +
      "single-use console login token with a standing console credential. " +
      "It opens a 30-minute console session and cannot reach /mcp.",
  );
  return opts.consoleTokens ?? new ConsoleTokenStore();
}

/**
 * The human path.
 *
 * Google OAuth when credentials exist; otherwise the bootstrap-token bypass.
 * Either way it is authenticated — strad is on the open internet and there is
 * no network perimeter behind it, so an unauthenticated console is not an
 * option even in "dev mode".
 *
 * Routes:
 *   GET /console                — status JSON, or the start of a Google login
 *   GET /console/login          — start a Google login, with `?next=`
 *   GET /console/oauth/callback — finish it: verify, mint the session, redirect
 *   GET /console/logout         — drop the session
 *
 * And, where console token login is live, src/http/console-tokens.ts:
 *   POST /console/tokens              — mint a single-use login token
 *   POST /console/token-login         — exchange it for a 30-minute session
 *   POST /console/tokens/:jti/revoke  — revoke it, ending any session it opened
 */
function mountConsole(
  app: Express,
  opts: AppOptions,
  env: NodeJS.ProcessEnv,
  auth: ConsoleAuth,
  consoleTokens: ConsoleTokenStore | null,
) {
  const cfg = opts.config;
  const { google, sessions } = auth;

  /**
   * Begin a login.
   *
   * The PKCE verifier, the CSRF `state` and the return path all travel in ONE
   * signed, short-lived, HttpOnly cookie rather than a server-side map. That is
   * what makes the console horizontally scalable: any replica can finish a login
   * any other replica began, and a redeploy mid-login is not a failed login.
   */
  function beginLogin(res: express.Response, next: string): void {
    if (!google || !sessions) {
      res.status(404).json({ error: "google_oauth_not_configured" });
      return;
    }
    const pending = google.beginAuth();
    issueOauthTxCookie(
      res,
      sessions.tx,
      {
        // The provider's state, sealed verbatim: it is the value Google echoes
        // back, so it has to be the value we compare against.
        state: pending.state,
        verifier: pending.codeVerifier,
        next: sanitizeNext(next),
      },
      env,
    );
    res.redirect(302, pending.url);
  }

  app.get("/console", (req, res) => {
    const bypass = authenticateConsoleBypass(
      consoleToken(req.query.token, req.headers.authorization),
      cfg,
      env,
    );

    if (bypass) {
      res.json({
        signedInAs: bypass.label,
        via: "dev-bypass",
        warning:
          "Authenticated via ADMIN_BOOTSTRAP_TOKEN, not Google OAuth. " +
          "This path disappears once GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET are set.",
        roles: bypass.roles,
        servers: cfg.servers.map((s) => ({
          slug: s.slug,
          kind: s.kind,
          enabled: s.enabled,
        })),
      });
      return;
    }

    // Already signed in with Google: report it rather than looping them back
    // through consent.
    const signedIn = googlePrincipal(req.headers.cookie, sessions, cfg);
    if (signedIn) {
      res.json({
        signedInAs: signedIn.label,
        via: "google",
        hd: cfg.auth.google?.hostedDomain,
        roles: signedIn.roles,
        servers: cfg.servers.map((s) => ({
          slug: s.slug,
          kind: s.kind,
          enabled: s.enabled,
        })),
      });
      return;
    }

    // A token session: an automated actor asking "did my exchange take".
    const viaToken = tokenSession(req.headers.cookie, consoleTokens);
    if (viaToken) {
      res.json({
        signedInAs: viaToken.principal.label,
        via: "token-login",
        roles: viaToken.principal.roles,
        expiresAt: new Date(viaToken.expiresAt).toISOString(),
        servers: cfg.servers.map((s) => ({
          slug: s.slug,
          kind: s.kind,
          enabled: s.enabled,
        })),
      });
      return;
    }

    if (auth.ready) {
      beginLogin(res, sanitizeNext(req.query.next));
      return;
    }

    // Two refusals, not one: a wrong bootstrap token against a live bypass is a
    // different problem from a deployment with no console door at all, and they
    // are told apart in consoleDenial() (src/auth/dev.ts), which also carries
    // the reasoning about what that distinction discloses.
    res.status(401).json(consoleDenial(cfg, env));
  });

  // The gate sends people here with the page they were trying to reach. Always
  // a fresh login, so a stale session cookie cannot wedge someone out.
  app.get("/console/login", (req, res) => {
    beginLogin(res, sanitizeNext(req.query.next));
  });

  // Wrapped, because everything down to `google.completeAuth` runs outside this
  // handler's own `try`: unsealing the transaction cookie, clearing it, the
  // state comparison and the session cookie it issues on the way out. Any of
  // them can throw on a callback a browser reaches unauthenticated.
  app.get(
    "/console/oauth/callback",
    asyncRoute(async (req, res) => {
      if (!google || !sessions) {
        res.status(404).json({ error: "google_oauth_not_configured" });
        return;
      }

      const tx = unsealCookie<OauthTxPayload>(
        sessions.tx,
        req.headers.cookie,
        OAUTH_TX_COOKIE,
      );
      // Spend the transaction, whatever happens next. This is a Set-Cookie on the
      // RESPONSE, so it binds a browser and not a script that kept the value —
      // what actually stops a replayed callback is Google's authorization code
      // being single-use. Clearing it is still right: it keeps a stale tab from
      // re-entering the flow and bounds how long the verifier lives.
      clearOauthTxCookie(res, env);

      // No transaction cookie is a stale tab, a cross-origin forgery, or a login
      // begun more than ten minutes ago. None of them is a sign-in.
      if (!tx) {
        event({ evt: "console.login_refused", reason: "unknown_state" });
        res.status(400).json({ error: "unknown_state" });
        return;
      }
      // The state in the URL must be the state we sealed for THIS browser. The
      // signature proves the cookie is ours; this proves the callback is its
      // partner, which is the CSRF check.
      if (!stateMatches(String(req.query.state ?? ""), tx.state)) {
        event({ evt: "console.login_refused", reason: "state_mismatch" });
        res.status(400).json({ error: "state_mismatch" });
        return;
      }

      try {
        const identity = await google.completeAuth(
          String(req.query.code ?? ""),
          tx.verifier,
        );
        // The Workspace test ran inside completeAuth. This is the narrower one,
        // and it runs before a cookie exists: principalFromSession would refuse
        // the session anyway, but a cookie that can never open anything is a
        // sign-in that looks like it worked.
        if (
          !emailAllowed(
            emailAllowlist(cfg.auth.google?.allowedEmails),
            identity.email,
          )
        ) {
          event({ evt: "console.login_refused", reason: "not_allowlisted" });
          res.status(403).json({
            error: "forbidden",
            message: "this account is not on this gateway's sign-in allowlist",
          });
          return;
        }
        issueSessionCookie(
          res,
          sessions.session,
          identity,
          sessionWindows(cfg),
          env,
        );
        // The count and the time, and not who: `identity` stays out of it.
        event({ evt: "console.login_succeeded" });
        // Back to the page they asked for, as a human expects — not JSON.
        res.redirect(302, sanitizeNext(tx.next));
      } catch (err) {
        // `google_refused` is Google's verdict on the account (outside the
        // Workspace, no verified address, a bad ID token); `sign_in_failed`
        // is anything else. The message is not logged: it can name the
        // account.
        event({
          evt: "console.login_refused",
          reason:
            err instanceof AuthError ? "google_refused" : "sign_in_failed",
        });
        const message =
          err instanceof AuthError ? err.message : "sign-in failed";
        res.status(403).json({ error: "forbidden", message });
      }
    }, jsonFailure("console_oauth_callback")),
  );

  app.get("/console/logout", (req, res) => {
    clearSessionCookie(res, env);
    clearOauthTxCookie(res, env);
    // A token session is ENDED, not just forgotten by this browser: the record
    // is server-side, so a copy of the cookie held elsewhere dies with it.
    for (const v of readCookies(req.headers.cookie, TOKEN_SESSION_COOKIE)) {
      consoleTokens?.endSession(v);
    }
    res.clearCookie(TOKEN_SESSION_COOKIE, {
      httpOnly: true,
      sameSite: "lax",
      secure: env.NODE_ENV === "production",
      path: "/",
    });
    // The bypass cookie too, or "sign out" leaves every human who entered with
    // the bootstrap token — which is all of staging — still signed in.
    res.clearCookie(BYPASS_COOKIE, {
      httpOnly: true,
      sameSite: "lax",
      secure: env.NODE_ENV === "production",
      path: "/",
    });
    res.redirect(302, "/");
  });
}

/** Console credential: `?token=` for a browser, or a bearer header for curl. */
function consoleToken(
  queryToken: unknown,
  header: string | undefined,
): string | undefined {
  if (typeof queryToken === "string" && queryToken) return queryToken;
  return bearerToken(header) ?? undefined;
}
