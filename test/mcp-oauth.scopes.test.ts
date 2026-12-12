import { createHash, randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tokenStoreFromConfig } from "../src/auth/index.ts";
import type { FetchedDocument } from "../src/auth/mcp-oauth/cimd.ts";
import { clientFingerprint } from "../src/auth/mcp-oauth/clients.ts";
import {
  mintAccessToken,
  mintRefreshToken,
  readAccessToken,
  readRefreshToken,
} from "../src/auth/mcp-oauth/grants.ts";
import {
  resolveMcpOAuth,
  verifyAccessToken,
  type McpOAuth,
} from "../src/auth/mcp-oauth/index.ts";
import {
  ClientPolicies,
  requestedSlugs,
  scopeString,
} from "../src/auth/mcp-oauth/policy.ts";
import { parseConfig } from "../src/config/load.ts";
import { entitledServers } from "../src/gateway/entitlements.ts";
import { Registry } from "../src/gateway/registry.ts";
import { createApp } from "../src/http/app.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";
import {
  fakeGoogleGrant,
  type FakeGoogleGrant,
} from "./helpers/fake-google-grant.ts";

/**
 * Per-client policy and `slug:` scopes on strad's authorization server.
 *
 * Two halves, and the first is the one that matters most:
 *
 *   - **A config with no `clients` block, and a token minted before slug
 *     scopes existed, behave exactly as before.** Same roles, no narrowing,
 *     `scope: "mcp"`, DCR open, one TTL.
 *   - **Every new knob only narrows.** A listed client's ceiling, its slug
 *     allowlist, a `slug:` scope, a box unticked on the consent screen, a
 *     narrower scope on refresh — and a request for more than the ceiling is
 *     refused rather than quietly granted or quietly dropped.
 */

const KEY = "an-oauth-signing-key-of-sufficient-length";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const ZIMMER = "https://zimmer.example.com/oauth/client.json";
const STRANGER = "https://stranger.example.com/client.json";

function yaml(mcpOAuthExtra = ""): string {
  return `
version: 1
gateway: { name: strad, env: test }
auth:
  staticTokens: { enabled: true }
  mcpOAuth:
    enabled: true
    hostedDomain: tadasant.com
    roles: [admin]
${mcpOAuthExtra}
roles:
  admin: { servers: ["*"] }
  limited: { servers: [alpha, beta] }
servers:
  - slug: alpha
    kind: builtin
    module: "./servers/echo.js"
    entitlements: [admin, limited]
  - slug: beta
    kind: builtin
    module: "./servers/echo.js"
    entitlements: [admin, limited]
  - slug: gamma
    kind: builtin
    module: "./servers/echo.js"
    entitlements: [admin]
`;
}

const documents = new Map<string, FetchedDocument>();
for (const [id, name] of [
  [CLAUDE, "Claude"],
  [ZIMMER, "Zimmer"],
  [STRANGER, "Stranger"],
] as const) {
  documents.set(id, {
    status: 200,
    headers: { "content-type": "application/json" },
    body: Buffer.from(
      JSON.stringify({
        client_id: id,
        client_name: name,
        redirect_uris: [CALLBACK],
        token_endpoint_auth_method: "none",
      }),
    ),
  });
}
async function fetchDocument(url: URL): Promise<FetchedDocument> {
  const doc = documents.get(url.href);
  if (!doc) throw new Error(`no document for ${url.href}`);
  return doc;
}

interface Gateway {
  base: string;
  server: Server;
  google: FakeGoogleGrant;
  oauth: McpOAuth;
  close: () => Promise<void>;
}

async function gateway(
  extra = "",
  sharedGoogle?: FakeGoogleGrant,
): Promise<Gateway> {
  const config = parseConfig(yaml(extra));
  const env = {
    NODE_ENV: "test",
    STRAD_OAUTH_KEY: KEY,
    STRAD_TOKENS: "[]",
  } as NodeJS.ProcessEnv;
  const google = sharedGoogle ?? fakeGoogleGrant("tadasant.com");
  const registry = await Registry.build({
    config,
    secrets: sharedSecretProviders(new EnvSecretProvider({})),
    mode: "core",
    env,
  });
  const app = createApp({
    config,
    registry,
    tokenStore: tokenStoreFromConfig(config, env),
    mode: "core",
    env,
    mcpOAuthGoogle: google,
    mcpOAuthClientMetadataFetch: fetchDocument,
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Same config, same key: the same ciphers and policies the app holds, so a
  // test can open what the app sealed.
  const oauth = resolveMcpOAuth({ config, env, google, log: () => {} });
  if (!oauth) throw new Error("no oauth");
  return {
    base,
    server,
    google,
    oauth,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256")
      .update(verifier, "ascii")
      .digest("base64url"),
  };
}

interface Walk {
  /** The /oauth/authorize answer when it did not go to Google. */
  refused?: Response;
  consent?: string;
  /** Where /oauth/approve sent the browser. */
  landed?: URL;
  verifier: string;
}

/**
 * The browser half: authorize, Google, consent, approve.
 *
 * `tick` is the human's checkbox choice: `"all"` posts every offered box,
 * an array posts those, and `undefined` posts the form without the slug list
 * at all — what a page from before slug consent existed would post.
 * `choose` is the "all, including ones added later" / "only these" radio,
 * posted as `slug_scope`; absent posts what a page from before it would.
 */
async function walk(
  g: Gateway,
  opts: {
    clientId: string;
    scope?: string;
    tick?: "all" | string[];
    choose?: string | string[];
    redirectUri?: string;
  },
): Promise<Walk> {
  const { verifier, challenge } = pkce();
  const url = new URL(`${g.base}/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri ?? CALLBACK);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", "s");
  if (opts.scope !== undefined) url.searchParams.set("scope", opts.scope);
  const started = await fetch(url, { redirect: "manual" });
  const location = started.headers.get("location") ?? "";
  if (started.status !== 302 || !location.startsWith("https://accounts")) {
    return { refused: started, verifier };
  }
  const cookie = (started.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const callback = new URL(`${g.base}/oauth/callback/google`);
  callback.searchParams.set("code", "google-code");
  callback.searchParams.set("state", g.google.lastState);
  const consentRes = await fetch(callback, {
    headers: { cookie },
    redirect: "manual",
  });
  const consent = await consentRes.text();
  const approval = /name="approval" value="([^"]+)"/.exec(consent)?.[1] ?? "";
  const offered = [...consent.matchAll(/name="slug" value="([^"]+)"/g)].map(
    (m) => m[1] ?? "",
  );
  const form = new URLSearchParams({ approval, decision: "allow" });
  if (opts.tick !== undefined) {
    form.append("slug_choice", "1");
    for (const slug of opts.tick === "all" ? offered : opts.tick)
      form.append("slug", slug);
  }
  for (const c of [opts.choose ?? []].flat()) form.append("slug_scope", c);
  const approved = await fetch(`${g.base}/oauth/approve`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
    redirect: "manual",
  });
  return {
    consent,
    landed: new URL(approved.headers.get("location") ?? ""),
    verifier,
  };
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
  error?: string;
  error_description?: string;
}

async function token(
  g: Gateway,
  body: Record<string, string>,
): Promise<{ status: number; json: TokenResponse }> {
  const res = await fetch(`${g.base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  return { status: res.status, json: (await res.json()) as TokenResponse };
}

async function exchange(
  g: Gateway,
  clientId: string,
  w: Walk,
): Promise<{ status: number; json: TokenResponse }> {
  return token(g, {
    grant_type: "authorization_code",
    code: w.landed?.searchParams.get("code") ?? "",
    client_id: clientId,
    code_verifier: w.verifier,
  });
}

async function mcp(g: Gateway, bearer: string, query: string): Promise<number> {
  const res = await fetch(`${g.base}/mcp${query}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  return res.status;
}

/** The slug set a token opens onto, through the real verifier. */
async function principalOf(g: Gateway, access: string) {
  const verdict = await verifyAccessToken(access, g.oauth, `${g.base}/mcp`);
  if (!verdict.ok) throw new Error(verdict.reason);
  return verdict.principal;
}

async function register(g: Gateway): Promise<Response> {
  return fetch(`${g.base}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "DCR", redirect_uris: [CALLBACK] }),
  });
}

// ---------------------------------------------------------------------------

describe("a config with no clients block behaves exactly as before", () => {
  let g: Gateway;
  beforeAll(async () => (g = await gateway()));
  afterAll(async () => g.close());

  it("defaults every new setting to the open, unnarrowed answer", () => {
    const settings = parseConfig(yaml()).auth.mcpOAuth;
    expect(settings.clients).toEqual([]);
    expect(settings.allowUnlistedClients).toBe(true);
    expect(settings.dynamicRegistration).toBe(true);
    expect(settings.advertiseSlugScopes).toBe(false);
    const off = parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth: { staticTokens: { enabled: true } }
`).auth.mcpOAuth;
    expect(off).toMatchObject({
      enabled: false,
      clients: [],
      allowUnlistedClients: true,
      dynamicRegistration: true,
    });
  });

  it("issues `mcp`, with no narrowing, when every box is left ticked", async () => {
    const w = await walk(g, { clientId: CLAUDE, tick: "all" });
    expect(w.consent).toContain('value="alpha" checked');
    expect(w.consent).toContain('value="gamma" checked');
    const { status, json } = await exchange(g, CLAUDE, w);
    expect(status).toBe(200);
    expect(json.scope).toBe("mcp");
    expect(json.expires_in).toBe(3600);
    const access = readAccessToken(g.oauth.keys.access, json.access_token);
    expect(access?.slugs).toBe(undefined);
    // `v: 1` — the exact payload version a pre-slug build opens.
    expect(access?.v).toBe(1);
    expect(
      readRefreshToken(g.oauth.keys.refresh, json.refresh_token)?.slugs,
    ).toBe(undefined);
    // The exact principal a token verified to before this change.
    expect(await principalOf(g, json.access_token)).toEqual({
      kind: "mcp-oauth",
      id: "google-sub-1",
      label: "tadas@tadasant.com",
      roles: ["admin"],
    });
    expect(await mcp(g, json.access_token, "?servers=gamma")).toBe(200);
  });

  it("grants the request unchanged when the approve post carries no slug list", async () => {
    const w = await walk(g, { clientId: CLAUDE });
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).toBe("mcp");
  });

  it("grants an approval sealed before slug consent unchanged, whatever boxes are posted", async () => {
    // Walk to a live Google grant, then post an approval in the pre-change
    // shape: `v: 1`, no `offered`.
    const w = await walk(g, { clientId: CLAUDE });
    const code = w.landed?.searchParams.get("code") ?? "";
    expect(code).not.toBe("");
    const { verifier, challenge } = pkce();
    const approval = g.oauth.keys.approval.seal({
      v: 1,
      cid: clientFingerprint(CLAUDE),
      redirectUri: CALLBACK,
      challenge,
      state: "s",
      resource: `${g.base}/mcp`,
      issuer: g.base,
      identity: {
        sub: "google-sub-1",
        email: "tadas@tadasant.com",
        hd: "tadasant.com",
      },
      googleRefreshToken: g.google.lastRefreshToken,
      exp: Date.now() + 60_000,
    });
    const approved = await fetch(`${g.base}/oauth/approve`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams([
        ["approval", approval],
        ["decision", "allow"],
        ["slug_choice", "1"],
        ["slug", "alpha"],
      ]),
      redirect: "manual",
    });
    const landed = new URL(approved.headers.get("location") ?? "");
    const { json } = await exchange(g, CLAUDE, { landed, verifier });
    expect(json.scope).toBe("mcp");
  });

  it("ignores a scope it does not know, as it always did", async () => {
    const w = await walk(g, {
      clientId: CLAUDE,
      scope: "mcp openid whatever",
      tick: "all",
    });
    const { status, json } = await exchange(g, CLAUDE, w);
    expect(status).toBe(200);
    expect(json.scope).toBe("mcp");
  });

  it("still registers DCR clients and lets them complete a grant", async () => {
    const res = await register(g);
    expect(res.status).toBe(201);
    const { client_id } = (await res.json()) as { client_id: string };
    const w = await walk(g, { clientId: client_id, tick: "all" });
    expect((await exchange(g, client_id, w)).status).toBe(200);
  });

  it("advertises `mcp` and nothing else, in both metadata documents", async () => {
    const as = (await (
      await fetch(`${g.base}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(as.scopes_supported).toEqual(["mcp"]);
    expect(as.registration_endpoint).toBe(`${g.base}/oauth/register`);
    const pr = (await (
      await fetch(`${g.base}/.well-known/oauth-protected-resource/mcp`)
    ).json()) as Record<string, unknown>;
    expect(pr.scopes_supported).toEqual(["mcp"]);
  });

  it("verifies and refreshes tokens minted in the format from before slug scopes", async () => {
    // These two calls are the pre-change minting shapes, field for field: no
    // `slugs` member at all.
    const identity = {
      sub: "google-sub-1",
      email: "tadas@tadasant.com",
      hd: "tadasant.com",
    };
    const access = mintAccessToken(g.oauth.keys.access, {
      cid: clientFingerprint(CLAUDE),
      aud: `${g.base}/mcp`,
      identity,
      ttlMs: 60_000,
    });
    expect(await principalOf(g, access)).toEqual({
      kind: "mcp-oauth",
      id: "google-sub-1",
      label: "tadas@tadasant.com",
      roles: ["admin"],
    });
    expect(await mcp(g, access, "?servers=gamma")).toBe(200);

    // A refresh token needs a live Google grant behind it.
    await walk(g, { clientId: CLAUDE, tick: "all" });
    const refresh = mintRefreshToken(g.oauth.keys.refresh, {
      cid: clientFingerprint(CLAUDE),
      resource: `${g.base}/mcp`,
      identity,
      googleRefreshToken: g.google.lastRefreshToken,
    });
    for (const scope of [undefined, "mcp"]) {
      const { status, json } = await token(g, {
        grant_type: "refresh_token",
        refresh_token: refresh,
        client_id: CLAUDE,
        ...(scope ? { scope } : {}),
      });
      expect(status).toBe(200);
      expect(json.scope).toBe("mcp");
      expect(json.refresh_token).toBe(refresh);
      expect((await principalOf(g, json.access_token)).slugs).toBe(undefined);
    }
  });
});

describe("slug scopes", () => {
  let g: Gateway;
  beforeAll(async () => (g = await gateway()));
  afterAll(async () => g.close());

  it("confines a token to the slugs the client asked for", async () => {
    const w = await walk(g, {
      clientId: CLAUDE,
      scope: "slug:alpha slug:beta",
      tick: "all",
    });
    // Only the asked-for slugs are offered.
    expect(w.consent).toContain('value="alpha"');
    expect(w.consent).toContain('value="beta"');
    expect(w.consent).not.toContain('value="gamma"');
    expect(w.consent).toContain("asked for");
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).toBe("slug:alpha slug:beta");
    expect((await principalOf(g, json.access_token)).slugs).toEqual([
      "alpha",
      "beta",
    ]);
    // `v: 2`, so a build that predates `slugs` refuses these rather than
    // reading them as the whole ceiling.
    expect(readAccessToken(g.oauth.keys.access, json.access_token)?.v).toBe(2);
    expect(readRefreshToken(g.oauth.keys.refresh, json.refresh_token)?.v).toBe(
      2,
    );
    expect(await mcp(g, json.access_token, "?servers=alpha")).toBe(200);
    // Not entitled: the ordinary 424, exactly as a narrower role answers.
    expect(await mcp(g, json.access_token, "?servers=gamma")).toBe(424);
  });

  it("refuses a slug beyond the client's ceiling, by name, to the client", async () => {
    const w = await walk(g, {
      clientId: CLAUDE,
      scope: "slug:alpha slug:nope",
    });
    expect(w.refused?.status).toBe(302);
    const back = new URL(w.refused?.headers.get("location") ?? "");
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get("error")).toBe("invalid_scope");
    expect(back.searchParams.get("error_description")).toContain("slug:nope");
    expect(back.searchParams.get("error_description")).not.toContain(
      "slug:alpha",
    );
  });

  it("narrows an `mcp` request to the boxes the human left ticked", async () => {
    const w = await walk(g, { clientId: CLAUDE, tick: ["beta"] });
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).toBe("slug:beta");
    expect(await mcp(g, json.access_token, "?servers=alpha")).toBe(424);
    expect(await mcp(g, json.access_token, "?servers=beta")).toBe(200);
  });

  it("cannot be widened by posting a slug the screen did not offer", async () => {
    const w = await walk(g, {
      clientId: CLAUDE,
      scope: "slug:alpha",
      tick: ["alpha", "gamma"],
    });
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).toBe("slug:alpha");
  });

  it("offers 'all, including ones added later' on an `mcp` request, chosen by default", async () => {
    const w = await walk(g, { clientId: CLAUDE });
    expect(w.consent).toContain('name="slug_scope" value="all" checked');
    expect(w.consent).toContain('name="slug_scope" value="only" />');
    expect(w.consent).toContain("including ones added later");
    expect(w.consent).toContain('querySelector(".consent-slugs")');
  });

  it("does not offer it on a narrowed request", async () => {
    const w = await walk(g, { clientId: CLAUDE, scope: "slug:alpha" });
    expect(w.consent).not.toContain('name="slug_scope"');
    expect(w.consent).not.toContain('querySelector(".consent-slugs")');
    expect(w.consent).not.toContain("added later");
    expect(w.consent).toContain("Untick any it should not reach");
  });

  it("grants `mcp` when 'all' is chosen and every box is still ticked", async () => {
    const w = await walk(g, { clientId: CLAUDE, tick: "all", choose: "all" });
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).toBe("mcp");
    expect((await principalOf(g, json.access_token)).slugs).toBe(undefined);
    expect(await mcp(g, json.access_token, "?servers=gamma")).toBe(200);
  });

  it("grants `mcp` when 'all' is posted without the list", async () => {
    const w = await walk(g, { clientId: CLAUDE, choose: "all" });
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).toBe("mcp");
  });

  it("takes the narrower reading of 'all' with a box unticked (no script)", async () => {
    const w = await walk(g, {
      clientId: CLAUDE,
      tick: ["beta"],
      choose: "all",
    });
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).toBe("slug:beta");
    expect(await mcp(g, json.access_token, "?servers=gamma")).toBe(424);
  });

  it("pins on a duplicated or unknown choice, even with every box ticked", async () => {
    for (const choose of [["all", "only"], "ONLY"]) {
      const w = await walk(g, { clientId: CLAUDE, tick: "all", choose });
      const { json } = await exchange(g, CLAUDE, w);
      expect(json.scope).not.toBe("mcp");
      expect(json.scope).toContain("slug:gamma");
    }
  });

  it("pins to the ticked boxes when 'only' is chosen", async () => {
    const w = await walk(g, {
      clientId: CLAUDE,
      tick: ["beta"],
      choose: "only",
    });
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).toBe("slug:beta");
  });

  it("pins to today's list when 'only' is chosen with every box ticked", async () => {
    const w = await walk(g, { clientId: CLAUDE, tick: "all", choose: "only" });
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).not.toBe("mcp");
    expect(json.scope.split(" ").every((s) => s.startsWith("slug:"))).toBe(
      true,
    );
    expect(json.scope).toContain("slug:gamma");
    expect((await principalOf(g, json.access_token)).slugs).toContain("gamma");
  });

  it("treats 'only' with every box unticked as a denial", async () => {
    const w = await walk(g, { clientId: CLAUDE, tick: [], choose: "only" });
    expect(w.landed?.searchParams.get("error")).toBe("access_denied");
  });

  it("cannot be widened by a crafted 'all' on a narrowed request", async () => {
    const w = await walk(g, {
      clientId: CLAUDE,
      scope: "slug:alpha slug:beta",
      tick: ["alpha", "gamma"],
      choose: "all",
    });
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).toBe("slug:alpha");
    expect(await mcp(g, json.access_token, "?servers=beta")).toBe(424);
    expect(await mcp(g, json.access_token, "?servers=gamma")).toBe(424);
  });

  it("intersects 'only' on a narrowed request, as it always did", async () => {
    const w = await walk(g, {
      clientId: CLAUDE,
      scope: "slug:alpha slug:beta",
      tick: ["beta", "gamma"],
      choose: "only",
    });
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).toBe("slug:beta");
  });

  it("cannot turn a narrowed request into `mcp` by a crafted 'all' with every box ticked", async () => {
    const w = await walk(g, {
      clientId: CLAUDE,
      scope: "slug:alpha",
      tick: "all",
      choose: "all",
    });
    const { json } = await exchange(g, CLAUDE, w);
    expect(json.scope).toBe("slug:alpha");
  });

  it("treats every box unticked as a denial", async () => {
    const w = await walk(g, { clientId: CLAUDE, tick: [] });
    expect(w.landed?.searchParams.get("error")).toBe("access_denied");
    expect(w.landed?.searchParams.get("code")).toBe(null);
  });

  it("lets a refresh ask for a subset of the grant, and never more", async () => {
    const w = await walk(g, {
      clientId: CLAUDE,
      scope: "slug:alpha slug:beta",
      tick: "all",
    });
    const first = (await exchange(g, CLAUDE, w)).json;
    const refresh = (scope?: string) =>
      token(g, {
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: CLAUDE,
        ...(scope !== undefined ? { scope } : {}),
      });

    const subset = await refresh("slug:alpha");
    expect(subset.status).toBe(200);
    expect(subset.json.scope).toBe("slug:alpha");
    expect(subset.json.refresh_token).toBe(first.refresh_token);
    expect((await principalOf(g, subset.json.access_token)).slugs).toEqual([
      "alpha",
    ]);

    // The refresh token kept the grant's scope: the next one can ask for all
    // of it again.
    const whole = await refresh();
    expect(whole.json.scope).toBe("slug:alpha slug:beta");
    // `mcp` on a narrowed grant means "the grant as given", not the ceiling.
    expect((await refresh("mcp")).json.scope).toBe("slug:alpha slug:beta");

    const wider = await refresh("slug:alpha slug:gamma");
    expect(wider.status).toBe(400);
    expect(wider.json.error).toBe("invalid_scope");
    expect(wider.json.error_description).toContain("slug:gamma");
  });

  it("lets a refresh of an `mcp` grant narrow to slugs inside the ceiling only", async () => {
    const w = await walk(g, { clientId: CLAUDE, tick: "all" });
    const first = (await exchange(g, CLAUDE, w)).json;
    const narrowed = await token(g, {
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: CLAUDE,
      scope: "slug:gamma",
    });
    expect(narrowed.json.scope).toBe("slug:gamma");
    const unknown = await token(g, {
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: CLAUDE,
      scope: "slug:nope",
    });
    expect(unknown.json.error).toBe("invalid_scope");
  });
});

describe("per-client configuration", () => {
  let g: Gateway;
  beforeAll(
    async () =>
      (g = await gateway(`    clients:
      - clientId: ${ZIMMER}
        name: Zimmer sessions
        roles: [limited]
        servers: [alpha]
        accessTokenTtlSeconds: 600
      - clientId: ${CLAUDE}
        roles: [limited]
    advertiseSlugScopes: true`)),
  );
  afterAll(async () => g.close());

  it("bounds a listed client by its own roles and allowlist", async () => {
    const w = await walk(g, { clientId: ZIMMER, tick: "all" });
    expect(w.consent).toContain("Zimmer sessions");
    expect(w.consent).toContain("listed by this gateway");
    // `limited` reaches alpha and beta; the allowlist leaves alpha.
    expect(w.consent).toContain('value="alpha"');
    expect(w.consent).not.toContain('value="beta"');
    const { json } = await exchange(g, ZIMMER, w);
    expect(json.expires_in).toBe(600);
    expect(json.scope).toBe("mcp");
    const p = await principalOf(g, json.access_token);
    expect(p.roles).toEqual(["limited"]);
    expect(p.slugs).toEqual(["alpha"]);
    expect(await mcp(g, json.access_token, "?servers=alpha")).toBe(200);
    expect(await mcp(g, json.access_token, "?servers=beta")).toBe(424);
  });

  it("refuses a slug scope outside a listed client's ceiling", async () => {
    const w = await walk(g, { clientId: CLAUDE, scope: "slug:gamma" });
    expect(
      new URL(w.refused?.headers.get("location") ?? "").searchParams.get(
        "error",
      ),
    ).toBe("invalid_scope");
  });

  it("still applies the global defaults to an unlisted client", async () => {
    const w = await walk(g, { clientId: STRANGER, tick: "all" });
    const { json } = await exchange(g, STRANGER, w);
    expect(json.expires_in).toBe(3600);
    expect((await principalOf(g, json.access_token)).roles).toEqual(["admin"]);
  });

  it("advertises every slug some ceiling reaches, when asked to", async () => {
    const as = (await (
      await fetch(`${g.base}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(as.scopes_supported).toEqual([
      "mcp",
      "slug:alpha",
      "slug:beta",
      "slug:gamma",
    ]);
  });
});

describe("closing the door to unlisted clients", () => {
  let g: Gateway;
  beforeAll(
    async () =>
      (g = await gateway(`    allowUnlistedClients: false
    dynamicRegistration: false
    clients:
      - clientId: ${CLAUDE}`)),
  );
  afterAll(async () => g.close());

  it("refuses an unlisted client at /oauth/authorize, on a page", async () => {
    const w = await walk(g, { clientId: STRANGER });
    expect(w.refused?.status).toBe(403);
    expect(await w.refused?.text()).toContain("not allowed on this gateway");
  });

  it("admits the listed client", async () => {
    const w = await walk(g, { clientId: CLAUDE, tick: "all" });
    expect((await exchange(g, CLAUDE, w)).status).toBe(200);
  });

  it("refuses an unlisted DCR client's code exchange", async () => {
    // Registration is off here, so mint the client id the way the route would.
    const { registerClient } = await import("../src/auth/mcp-oauth/clients.ts");
    const outcome = registerClient(
      { client_name: "DCR", redirect_uris: [CALLBACK] },
      g.oauth.keys.client,
      "mcp",
    );
    if (!outcome.ok) throw new Error("registration refused");
    const { status, json } = await token(g, {
      grant_type: "authorization_code",
      code: "anything",
      client_id: outcome.response.client_id,
      code_verifier: "x".repeat(43),
    });
    expect(status).toBe(401);
    expect(json.error).toBe("invalid_client");
  });

  it("refuses an unlisted client's tokens at /mcp and at /oauth/token", async () => {
    const identity = {
      sub: "google-sub-1",
      email: "tadas@tadasant.com",
      hd: "tadasant.com",
    };
    const access = mintAccessToken(g.oauth.keys.access, {
      cid: clientFingerprint(STRANGER),
      aud: `${g.base}/mcp`,
      identity,
      ttlMs: 60_000,
    });
    expect(await verifyAccessToken(access, g.oauth, `${g.base}/mcp`)).toEqual({
      ok: false,
      reason: "oauth_client_not_allowed",
    });
    expect(await mcp(g, access, "?servers=alpha")).toBe(401);
    const refresh = mintRefreshToken(g.oauth.keys.refresh, {
      cid: clientFingerprint(STRANGER),
      resource: `${g.base}/mcp`,
      identity,
      googleRefreshToken: "whatever",
    });
    const { status, json } = await token(g, {
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: STRANGER,
    });
    expect(status).toBe(401);
    expect(json.error).toBe("invalid_client");
  });

  it("turns registration off, in the route and in the metadata", async () => {
    const res = await register(g);
    expect(res.status).toBe(404);
    const as = (await (
      await fetch(`${g.base}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(as.registration_endpoint).toBe(undefined);
    expect(as.scopes_supported).toEqual(["mcp"]);
  });
});

describe("a pre-registered public client, with registration closed", () => {
  // The shape `strad.prod.yaml` takes to close the door: strad's iOS app as a
  // fixed public client beside a metadata-document client, and nothing else.
  const APP = "strad-ios";
  const APP_CALLBACK = "com.tadasant.strad:/oauth/callback";
  let g: Gateway;
  beforeAll(
    async () =>
      (g = await gateway(`    allowUnlistedClients: false
    dynamicRegistration: false
    clients:
      - clientId: ${CLAUDE}
      - clientId: ${APP}
        name: strad for iOS
        redirectUris: ["${APP_CALLBACK}"]`)),
  );
  afterAll(async () => g.close());

  it("completes a grant, a refresh and an /mcp call under its fixed id", async () => {
    const w = await walk(g, {
      clientId: APP,
      redirectUri: APP_CALLBACK,
      tick: "all",
    });
    expect(w.consent).toContain("strad for iOS");
    expect(w.consent).toContain("listed by this gateway");
    expect(w.consent).toContain("pre-registered by this gateway");
    expect(w.consent).not.toContain("self-registered");
    // Nothing vouches for who presents a constant id: the app warning stays.
    expect(w.consent).toContain("Any\n    app installed here");
    expect(`${w.landed?.protocol}${w.landed?.pathname}`).toBe(APP_CALLBACK);
    expect(w.landed?.searchParams.get("state")).toBe("s");
    const { status, json } = await exchange(g, APP, w);
    expect(status).toBe(200);
    expect(json.scope).toBe("mcp");
    expect((await principalOf(g, json.access_token)).roles).toEqual(["admin"]);
    expect(await mcp(g, json.access_token, "?servers=alpha")).toBe(200);
    const refreshed = await token(g, {
      grant_type: "refresh_token",
      refresh_token: json.refresh_token,
      client_id: APP,
    });
    expect(refreshed.status).toBe(200);
    expect(await mcp(g, refreshed.json.access_token, "?servers=gamma")).toBe(
      200,
    );
  });

  it("omits redirect_uri only because exactly one is configured", async () => {
    const { challenge } = pkce();
    const url = new URL(`${g.base}/oauth/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", APP);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    const res = await fetch(url, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(/^https:\/\/accounts/);
  });

  it("refuses a redirect URI the config does not list, on a page", async () => {
    for (const redirectUri of [
      "com.tadasant.strad:/oauth/elsewhere",
      "com.attacker.app:/oauth/callback",
      CALLBACK,
    ]) {
      const w = await walk(g, { clientId: APP, redirectUri });
      expect(w.refused?.status).toBe(400);
      expect(await w.refused?.text()).toContain(
        "configuration lists for this client",
      );
    }
  });

  it("does not let the code be spent under another client id", async () => {
    const w = await walk(g, {
      clientId: APP,
      redirectUri: APP_CALLBACK,
      tick: "all",
    });
    const { status, json } = await exchange(g, CLAUDE, w);
    expect(status).toBe(400);
    expect(json.error).toBe("invalid_grant");
  });

  it("knows only the ids the config lists", async () => {
    const w = await walk(g, {
      clientId: "strad-android",
      redirectUri: APP_CALLBACK,
    });
    expect(w.refused?.status).toBe(400);
    expect(await w.refused?.text()).toContain("Unknown client");
    const { status, json } = await token(g, {
      grant_type: "authorization_code",
      code: "anything",
      client_id: "strad-android",
      code_verifier: "x".repeat(43),
    });
    expect(status).toBe(401);
    expect(json.error).toBe("invalid_client");
  });

  it("leaves registration closed in the route and the metadata", async () => {
    expect((await register(g)).status).toBe(404);
    const as = (await (
      await fetch(`${g.base}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(as.registration_endpoint).toBe(undefined);
    expect(as.token_endpoint_auth_methods_supported).toEqual(["none"]);
  });
});

describe("a pre-registered client on grant records", () => {
  const APP = "strad-ios";
  const APP_CALLBACK = "com.tadasant.strad:/oauth/callback";
  let g: Gateway;
  beforeAll(
    async () =>
      (g = await gateway(`    allowUnlistedClients: false
    dynamicRegistration: false
    clients:
      - clientId: ${APP}
        name: strad for iOS
        redirectUris: ["${APP_CALLBACK}"]
    grants:
      enabled: true
      store: memory`)),
  );
  afterAll(async () => g.close());

  it("rotates its refresh token, and a revoked grant refreshes no more", async () => {
    const w = await walk(g, {
      clientId: APP,
      redirectUri: APP_CALLBACK,
      tick: "all",
    });
    const { status, json } = await exchange(g, APP, w);
    expect(status).toBe(200);
    expect(await mcp(g, json.access_token, "?servers=alpha")).toBe(200);
    const rotated = await token(g, {
      grant_type: "refresh_token",
      refresh_token: json.refresh_token,
      client_id: APP,
    });
    expect(rotated.status).toBe(200);
    expect(rotated.json.refresh_token).not.toBe(json.refresh_token);
    const revoked = await fetch(`${g.base}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: rotated.json.refresh_token,
        client_id: APP,
      }),
    });
    expect(revoked.status).toBe(200);
    const after = await token(g, {
      grant_type: "refresh_token",
      refresh_token: rotated.json.refresh_token,
      client_id: APP,
    });
    expect(after.status).toBe(400);
    expect(after.json.error).toBe("invalid_grant");
  });
});

describe("a pre-registered client's stateless grant, when records come on", () => {
  // The order production takes: the phone signs in as `strad-ios` while grant
  // records are off, and records come on later with `legacyTokens: upgrade`.
  const APP = "strad-ios";
  const APP_CALLBACK = "com.tadasant.strad:/oauth/callback";
  const CLIENTS = `    allowUnlistedClients: false
    dynamicRegistration: false
    clients:
      - clientId: ${APP}
        name: strad for iOS
        redirectUris: ["${APP_CALLBACK}"]`;
  let before: Gateway;
  let after: Gateway;
  beforeAll(async () => {
    before = await gateway(CLIENTS);
    after = await gateway(
      `${CLIENTS}
    grants:
      enabled: true
      store: memory
      legacyTokens: upgrade`,
      before.google,
    );
  });
  afterAll(async () => {
    await before.close();
    await after.close();
  });

  it("upgrades on its next refresh, with no new sign-in", async () => {
    const w = await walk(before, {
      clientId: APP,
      redirectUri: APP_CALLBACK,
      tick: "all",
    });
    const { json: legacy } = await exchange(before, APP, w);
    const up = await token(after, {
      grant_type: "refresh_token",
      refresh_token: legacy.refresh_token,
      client_id: APP,
    });
    expect(up.status).toBe(200);
    // A record-backed refresh token is a new one: the app stores it
    // (`AuthSession` keeps whatever a refresh returns).
    expect(up.json.refresh_token).not.toBe(legacy.refresh_token);
    const next = await token(after, {
      grant_type: "refresh_token",
      refresh_token: up.json.refresh_token,
      client_id: APP,
    });
    expect(next.status).toBe(200);
    // It rotates, which only a record-backed grant does.
    expect(next.json.refresh_token).not.toBe(up.json.refresh_token);
  });
});

describe("the pieces", () => {
  const cfg = parseConfig(yaml());

  it("intersects a principal's slugs last, so they can only remove", () => {
    const base = { kind: "mcp-oauth" as const, id: "x", label: "x" };
    expect(
      [...entitledServers({ ...base, roles: ["limited"] }, cfg)].sort(),
    ).toEqual(["alpha", "beta"]);
    expect([
      ...entitledServers(
        { ...base, roles: ["limited"], slugs: ["beta", "gamma"] },
        cfg,
      ),
    ]).toEqual(["beta"]);
    expect([
      ...entitledServers({ ...base, roles: ["admin"], slugs: [] }, cfg),
    ]).toEqual([]);
  });

  it("reads and writes the scope grammar", () => {
    expect(requestedSlugs(undefined)).toBe(null);
    expect(requestedSlugs("mcp")).toBe(null);
    expect(requestedSlugs("mcp slug: openid")).toBe(null);
    expect(requestedSlugs("slug:b slug:a slug:b")).toEqual(["b", "a"]);
    expect(scopeString(undefined)).toBe("mcp");
    expect(scopeString(["b", "a"])).toBe("slug:a slug:b");
  });

  it("resolves an unlisted client to the global roles only while the door is open", () => {
    const open = new ClientPolicies(cfg.auth.mcpOAuth);
    expect(open.forClient(STRANGER)?.roles).toEqual(["admin"]);
    const closed = new ClientPolicies({
      ...cfg.auth.mcpOAuth,
      allowUnlistedClients: false,
    });
    expect(closed.forClient(STRANGER)).toBe(null);
    expect(closed.forFingerprint(clientFingerprint(STRANGER))).toBe(null);
  });

  it("refuses a client entry it could never match, a duplicate, or an unknown role", () => {
    const bad = (clients: string) => () =>
      parseConfig(yaml(`    clients:\n${clients}`));
    expect(bad(`      - clientId: not-a-url`)).toThrow(/metadata/);
    expect(bad(`      - clientId: https://claude.ai/`)).toThrow(/metadata/);
    expect(
      bad(`      - clientId: ${CLAUDE}\n      - clientId: ${CLAUDE}`),
    ).toThrow(/twice/);
    expect(bad(`      - clientId: ${CLAUDE}\n        roles: [nobody]`)).toThrow(
      /unknown role "nobody"/,
    );
  });

  it("takes a plain id only with redirectUris, and keeps that entry public", () => {
    const bad = (clients: string) => () =>
      parseConfig(yaml(`    clients:\n${clients}`));
    const app = `      - clientId: strad-ios\n        redirectUris: ["com.tadasant.strad:/oauth/callback"]`;
    expect(() => parseConfig(yaml(`    clients:\n${app}`))).not.toThrow();
    expect(bad(`      - clientId: strad-ios`)).toThrow(/redirectUris/);
    expect(
      bad(`      - clientId: ${CLAUDE}\n        redirectUris: ["${CALLBACK}"]`),
    ).toThrow(/plain name/);
    expect(
      bad(
        `      - clientId: strad-ios\n        redirectUris: ["http://example.com/cb"]`,
      ),
    ).toThrow(/redirectUris\[0\]/);
    expect(
      bad(
        `      - clientId: strad-ios\n        redirectUris: ["javascript:alert(1)"]`,
      ),
    ).toThrow(/redirectUris\[0\]/);
    expect(
      bad(`${app}\n        tokenEndpointAuthMethod: private_key_jwt`),
    ).toThrow(/PUBLIC pre-registered client/);
    expect(bad(`${app}\n${app}`)).toThrow(/twice/);
    expect(
      bad(
        `      - clientId: strad-ios\n        redirectUris: ["com.tadasant.strad:/cb", "com.tadasant.strad:/cb"]`,
      ),
    ).toThrow(/twice/);
    // Defaults: no entry carries redirectUris, so nothing is pre-registered.
    const open = new ClientPolicies(parseConfig(yaml()).auth.mcpOAuth);
    expect(open.preRegistered("strad-ios")).toBe(null);
  });
});
