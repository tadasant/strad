import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
} from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetJwksCache } from "../src/auth/google.ts";
import { tokenStoreFromConfig } from "../src/auth/index.ts";
import {
  MetadataFetchRefused,
  type FetchedDocument,
} from "../src/auth/mcp-oauth/cimd.ts";
import { CLIENT_ASSERTION_TYPE } from "../src/auth/mcp-oauth/client-auth.ts";
import { GoogleGrantProvider } from "../src/auth/mcp-oauth/google.ts";
import type { GrantRecord } from "../src/auth/mcp-oauth/grant-store.ts";
import { resolveMcpOAuth, type McpOAuth } from "../src/auth/mcp-oauth/index.ts";
import {
  ACCESS_TOKEN_TYPE,
  TOKEN_EXCHANGE_GRANT,
} from "../src/auth/mcp-oauth/metadata.ts";
import { parseConfig } from "../src/config/load.ts";
import { Registry } from "../src/gateway/registry.ts";
import { createApp } from "../src/http/app.ts";
import { RETRY_HOLD_MS, RetryHolds } from "../src/http/oauth.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";
import { MemoryBlobStore, type BlobStore } from "../src/state/store.ts";

/**
 * An outage refuses a request; only a rejection ends a grant.
 *
 * Three things `/oauth/token` and `/oauth/revoke` have to ask can fail to
 * answer: Google, the client's key host, and the grant store. Each of them, in
 * each way it can fail, has to come out as a retryable `503` with the grant
 * exactly as it was, and a real "no" from Google still has to be final.
 *
 * The REAL Google provider runs here, over a stubbed `fetch`, because the
 * classification under test is made from Google's statuses and bodies.
 */

const KEY = "an-oauth-signing-key-of-sufficient-length";
const CLIENT = "https://orchestrator.example.com/oauth-client/metadata.json";
const CLIENT_JWKS = "https://orchestrator.example.com/oauth-client/jwks.json";
const CALLBACK = "https://orchestrator.example.com/oauth/callback";
const GOOGLE_CLIENT = "strad.apps.googleusercontent.com";

const b64 = (v: unknown) =>
  Buffer.from(JSON.stringify(v)).toString("base64url");

// --- Google, over `fetch` ---------------------------------------------------

const googleKey = generateKeyPairSync("rsa", { modulusLength: 2048 });

function idToken(claims: Record<string, unknown> = {}): string {
  const head = b64({ alg: "RS256", kid: "g1" });
  const body = b64({
    iss: "https://accounts.google.com",
    aud: GOOGLE_CLIENT,
    sub: "google-sub-1",
    exp: Math.floor(Date.now() / 1000) + 3600,
    hd: "tadasant.com",
    email: "person@tadasant.com",
    email_verified: true,
    ...claims,
  });
  const sig = cryptoSign(
    "sha256",
    Buffer.from(`${head}.${body}`),
    googleKey.privateKey,
  );
  return `${head}.${body}.${sig.toString("base64url")}`;
}

type Answer = (init?: RequestInit) => Promise<Response>;
const answer =
  (
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): Answer =>
  async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers,
    });
const healthy: Answer = async () =>
  new Response(
    JSON.stringify({ id_token: idToken(), refresh_token: "google-rt-1" }),
  );
/** Accepts the request and never answers; only the deadline ends it. */
const silent: Answer = (init) =>
  new Promise((_, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(signal.reason as Error));
  });
const refusedConnection: Answer = () =>
  Promise.reject(new TypeError("fetch failed"));

const google = {
  token: healthy,
  certs: healthy,
  revoke: healthy,
};

// --- the client's key host --------------------------------------------------

const clientKey = generateKeyPairSync("ec", { namedCurve: "P-256" });

function doc(body: unknown, status = 200): FetchedDocument {
  return {
    status,
    // Never fresh, so every assertion asks the key host again.
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
    body: Buffer.from(JSON.stringify(body)),
  };
}
const goodKeys = async () =>
  doc({
    keys: [
      {
        ...clientKey.publicKey.export({ format: "jwk" }),
        kid: "c1",
        use: "sig",
      },
    ],
  });
let keyHost: () => Promise<FetchedDocument> = goodKeys;

// --- the gateway ------------------------------------------------------------

interface Gateway {
  base: string;
  oauth: McpOAuth;
  close: () => Promise<void>;
}
const open: Gateway[] = [];
/** The grant store's failure switch: `after` lands the write, then throws. */
let store: "up" | "down" | "after" = "up";
let logged: string[] = [];
/** Moves every clock in the process forward. */
let skew = 0;
const later = (ms: number) => void (skew += ms);
const realFetch = globalThis.fetch;

beforeEach(() => {
  google.token = healthy;
  google.revoke = answer(200, {});
  google.certs = answer(200, {
    keys: [{ ...googleKey.publicKey.export({ format: "jwk" }), kid: "g1" }],
  });
  keyHost = goodKeys;
  store = "up";
  logged = [];
  skew = 0;
  const clock = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => clock() + skew);
  resetJwksCache();
  for (const stream of ["log", "error", "warn"] as const) {
    vi.spyOn(console, stream).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
  // The ten-second bound on a Google call, shortened so it can be met.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    timeout(ms === 10_000 ? 250 : ms),
  );
  vi.stubGlobal(
    "fetch",
    (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://oauth2.googleapis.com/token")
        return google.token(init);
      if (url === "https://oauth2.googleapis.com/revoke")
        return google.revoke(init);
      if (url === "https://www.googleapis.com/oauth2/v3/certs")
        return google.certs(init);
      return realFetch(input, init);
    },
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(open.splice(0).map((g) => g.close()));
});

async function gateway(
  opts: {
    records?: boolean;
    confidential?: boolean;
    grace?: number;
    legacy?: string;
    port?: number;
  } = {},
): Promise<Gateway> {
  const records = opts.records ?? true;
  const confidential = opts.confidential ?? true;
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const port = opts.port ?? (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  const base = `http://127.0.0.1:${port}`;
  const config = parseConfig(`
version: 1
gateway: { name: strad, env: test, publicUrl: "${base}" }
auth:
  staticTokens: { enabled: true }
  mcpOAuth:
    enabled: true
    hostedDomain: tadasant.com
    roles: [admin]
    clients:
      - clientId: ${CLIENT}
${
  confidential
    ? `        tokenEndpointAuthMethod: private_key_jwt
        jwksUri: ${CLIENT_JWKS}`
    : "        name: Orchestrator"
}
${
  records && confidential
    ? `        refreshTokenTtlSeconds: null
        tokenExchange: {}`
    : ""
}
${
  records
    ? `    grants:
      enabled: true
      store: memory
      legacyTokens: ${opts.legacy ?? "accept"}
      refreshReuseGraceSeconds: ${opts.grace ?? 30}`
    : ""
}
roles:
  admin: { servers: ["*"] }
servers:
  - slug: alpha
    kind: builtin
    module: "./servers/echo.js"
    entitlements: [admin]
`);
  const env = {
    NODE_ENV: "test",
    STRAD_OAUTH_KEY: KEY,
    STRAD_TOKENS: "[]",
  } as NodeJS.ProcessEnv;
  const provider = new GoogleGrantProvider({
    clientId: GOOGLE_CLIENT,
    clientSecret: "shh",
    hostedDomain: "tadasant.com",
  });
  const memory = new MemoryBlobStore();
  const down = () => Promise.reject(new Error("store down"));
  const blobs = () =>
    Promise.resolve<BlobStore>({
      read: (n) => (store === "down" ? down() : memory.read(n)),
      list: (p) => memory.list(p),
      delete: (n) => memory.delete(n),
      write: async (n, d, gen) => {
        if (store === "down") return down();
        const landed = await memory.write(n, d, gen);
        return store === "after" ? down() : landed;
      },
    });
  const app = createApp({
    config,
    registry: await Registry.build({
      config,
      secrets: sharedSecretProviders(new EnvSecretProvider({})),
      mode: "core",
      env,
    }),
    tokenStore: tokenStoreFromConfig(config, env),
    mode: "core",
    env,
    mcpOAuthGoogle: provider,
    mcpOAuthClientMetadataFetch: async (url) =>
      url.href === CLIENT_JWKS
        ? keyHost()
        : doc({
            client_id: CLIENT,
            client_name: "Orchestrator",
            redirect_uris: [CALLBACK],
            token_endpoint_auth_method: confidential
              ? "private_key_jwt"
              : "none",
            ...(confidential ? { jwks_uri: CLIENT_JWKS } : {}),
          }),
    mcpOAuthGrantBlobs: blobs,
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(port, "127.0.0.1", () => resolve(s));
  });
  const oauth = resolveMcpOAuth({
    config,
    env,
    google: provider,
    grantBlobs: blobs,
    log: () => {},
  });
  if (!oauth) throw new Error("no oauth");
  const g: Gateway = {
    base,
    oauth,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
  open.push(g);
  return g;
}

interface Answered {
  status: number;
  retryAfter: string | null;
  json: {
    access_token?: string;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };
}

async function post(
  g: Gateway,
  path: string,
  body: Record<string, string>,
): Promise<Answered> {
  const now = Math.floor(Date.now() / 1000);
  const signing = `${b64({ alg: "ES256", kid: "c1" })}.${b64({
    iss: CLIENT,
    sub: CLIENT,
    aud: `${g.base}/oauth/token`,
    iat: now,
    exp: now + 60,
    jti: randomUUID(),
  })}`;
  const sig = cryptoSign("sha256", Buffer.from(signing), {
    key: clientKey.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  const res = await realFetch(`${g.base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: CLIENT,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: `${signing}.${sig.toString("base64url")}`,
      ...body,
    }),
  });
  const text = await res.text();
  return {
    status: res.status,
    retryAfter: res.headers.get("retry-after"),
    json: (text ? JSON.parse(text) : {}) as Answered["json"],
  };
}

async function authorize(
  g: Gateway,
): Promise<{ code: string; code_verifier: string }> {
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL(`${g.base}/oauth/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT,
    redirect_uri: CALLBACK,
    code_challenge: createHash("sha256")
      .update(verifier, "ascii")
      .digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  const started = await realFetch(url, { redirect: "manual" });
  const state = new URL(started.headers.get("location") ?? "").searchParams.get(
    "state",
  );
  const consent = await (
    await realFetch(
      `${g.base}/oauth/callback/google?code=c&state=${String(state)}`,
      {
        headers: {
          cookie: (started.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
        },
      },
    )
  ).text();
  const approved = await realFetch(`${g.base}/oauth/approve`, {
    method: "POST",
    body: new URLSearchParams({
      approval: /name="approval" value="([^"]+)"/.exec(consent)?.[1] ?? "",
      decision: "allow",
    }),
    redirect: "manual",
  });
  const code = new URL(approved.headers.get("location") ?? "").searchParams.get(
    "code",
  );
  return { code: code ?? "", code_verifier: verifier };
}

async function connect(
  g: Gateway,
): Promise<{ access: string; refresh: string }> {
  const t = await post(g, "/oauth/token", {
    grant_type: "authorization_code",
    ...(await authorize(g)),
  });
  expect(t.status).toBe(200);
  return {
    access: t.json.access_token ?? "",
    refresh: t.json.refresh_token ?? "",
  };
}

const refresh = (g: Gateway, token: string) =>
  post(g, "/oauth/token", {
    grant_type: "refresh_token",
    refresh_token: token,
  });
const exchange = (g: Gateway, subject: string) =>
  post(g, "/oauth/token", {
    grant_type: TOKEN_EXCHANGE_GRANT,
    subject_token: subject,
    subject_token_type: ACCESS_TOKEN_TYPE,
    scope: "slug:alpha",
  });

/** The one root grant, read from the durable layer. */
async function record(g: Gateway): Promise<GrantRecord> {
  const all = (await g.oauth.grants?.store.list()) ?? [];
  const root = all.find((r) => !r.parentGid);
  if (!root) throw new Error("no grant");
  const fresh = await g.oauth.grants?.store.get(root.gid, { fresh: true });
  if (!fresh) throw new Error("no grant");
  return fresh;
}

function expectRetryable(a: Answered, seconds = "5"): void {
  expect(a).toMatchObject({
    status: 503,
    retryAfter: seconds,
    json: { error: "temporarily_unavailable" },
  });
  expect(a.json.access_token).toBeUndefined();
}

// ---------------------------------------------------------------------------

const GOOGLE_OUTAGES: [string, Answer, string][] = [
  ["a timeout", silent, "timeout"],
  ["a connection error", refusedConnection, "network"],
  ["a 500", answer(500, "oops"), "server_error"],
  // The status decides. A 5xx is an outage whatever its body says.
  [
    "a 503 naming invalid_grant",
    answer(503, { error: "invalid_grant" }),
    "server_error",
  ],
  ["a 429", answer(429, { error: "rate_limited" }), "rate_limited"],
  ["a 400 that is not OAuth", answer(400, "<html>"), "request_refused"],
  // strad's own client secret is wrong: not a fact about the grant.
  [
    "a 401 invalid_client",
    answer(401, { error: "invalid_client" }),
    "request_refused",
  ],
  ["a 200 that is not JSON", answer(200, "<html>"), "unverifiable_answer"],
  ["a 200 with no id_token", answer(200, {}), "unverifiable_answer"],
];

describe("a refresh while Google does not answer", () => {
  it.each(GOOGLE_OUTAGES)(
    "%s: 503, the record untouched, and the same token refreshes afterwards",
    async (_name, outage, reason) => {
      const g = await gateway();
      const t = await connect(g);
      const before = await record(g);
      google.token = outage;
      // Twice: the second presentation is not a replay either.
      expectRetryable(await refresh(g, t.refresh));
      expectRetryable(await refresh(g, t.refresh));
      expect(await record(g)).toEqual(before);
      expect(logged.join("\n")).toContain(
        `{"evt":"mcp_oauth.upstream_unavailable","stage":"refresh","reason":"${reason}"}`,
      );
      // An outage is not a refusal, in either event.
      expect(logged.join("\n")).not.toMatch(/token_refused|google_dead/);

      google.token = healthy;
      const r = await refresh(g, t.refresh);
      expect(r.status).toBe(200);
      const after = await record(g);
      expect(after).toMatchObject({ state: "active", generation: 2 });
      // The whole grace window is still there for THIS rotation.
      expect((await refresh(g, t.refresh)).status).toBe(200);
      expect((await refresh(g, r.json.refresh_token ?? "")).status).toBe(200);
    },
  );

  it("Google's key set not arriving is an outage too", async () => {
    const g = await gateway();
    const t = await connect(g);
    resetJwksCache();
    const certs = google.certs;
    google.certs = answer(500, "oops");
    expectRetryable(await refresh(g, t.refresh));
    google.certs = certs;
    expect((await refresh(g, t.refresh)).status).toBe(200);
  });

  it("passes on Google's own Retry-After, within bounds", async () => {
    const g = await gateway();
    const t = await connect(g);
    for (const [sent, answered] of [
      ["42", "42"],
      ["0", "5"],
      ["86400", "300"],
      ["soon", "5"],
    ] as const) {
      google.token = answer(429, {}, { "retry-after": sent });
      expectRetryable(await refresh(g, t.refresh), answered);
    }
  });

  it("a stateless grant: the same, and the same token still works", async () => {
    const g = await gateway({ records: false, confidential: false });
    const t = await connect(g);
    google.token = answer(500, "oops");
    expectRetryable(await refresh(g, t.refresh));
    google.token = healthy;
    expect((await refresh(g, t.refresh)).status).toBe(200);
  });

  it("of two concurrent refreshes, the one told to wait is not a replay when it comes back", async () => {
    const g = await gateway();
    const t = await connect(g);
    google.token = answer(429, {}, { "retry-after": "300" });
    expectRetryable(await refresh(g, t.refresh), "300");
    google.token = healthy;
    // The sibling rotates meanwhile.
    expect((await refresh(g, t.refresh)).status).toBe(200);
    later(301_000);
    expect((await refresh(g, t.refresh)).status).toBe(200);
    later(31_000);
    expect((await refresh(g, t.refresh)).json.error).toBe("invalid_grant");
  });
});

describe("an outage longer than the reuse grace", () => {
  const OUTAGES: [string, () => void][] = [
    ["Google", () => (google.token = answer(500, "oops"))],
    ["the key host", () => (keyHost = async () => doc({}, 500))],
    ["the grant store", () => (store = "down")],
  ];
  const recover = () => {
    google.token = healthy;
    keyHost = goodKeys;
    store = "up";
  };

  it.each(OUTAGES)(
    "%s: a lost-response retry is honoured after it, and a replay is one again",
    async (_name, fail) => {
      const g = await gateway();
      const t = await connect(g);
      // A rotation whose response the client never saw.
      expect((await refresh(g, t.refresh)).status).toBe(200);
      fail();
      expectRetryable(await refresh(g, t.refresh));
      // Longer than one hold, kept alive by the client retrying.
      for (let i = 0; i < 3; i++) {
        later(10 * 60_000);
        expectRetryable(await refresh(g, t.refresh));
      }
      later(6_000);
      recover();
      const r = await refresh(g, t.refresh);
      expect(r.status).toBe(200);
      expect((await record(g)).generation).toBe(2);
      // Answered: the ordinary grace is all that is left.
      later(31_000);
      expect((await refresh(g, t.refresh)).json.error).toBe("invalid_grant");
      expect((await record(g)).revokedReason).toBe("refresh_replay");
    },
  );

  it.each(OUTAGES)(
    "%s: a token already past its grace is not made welcome by the outage",
    async (_name, fail) => {
      const g = await gateway();
      const t = await connect(g);
      expect((await refresh(g, t.refresh)).status).toBe(200);
      later(31_000);
      fail();
      const during = await refresh(g, t.refresh);
      recover();
      if (during.status === 503) {
        expect((await refresh(g, t.refresh)).json.error).toBe("invalid_grant");
      }
      expect((await record(g)).state).toBe("revoked");
    },
  );
});

describe("a refresh Google rejects", () => {
  it.each([
    ["invalid_grant", answer(400, { error: "invalid_grant" })],
    ["a policy block", answer(400, { error: "admin_policy_enforced" })],
    [
      "an account in another Workspace",
      async () =>
        new Response(
          JSON.stringify({ id_token: idToken({ hd: "x.example" }) }),
        ),
    ],
    [
      "an account in no Workspace",
      async () =>
        new Response(JSON.stringify({ id_token: idToken({ hd: undefined }) })),
    ],
    [
      "an unverified email",
      async () =>
        new Response(
          JSON.stringify({ id_token: idToken({ email_verified: false }) }),
        ),
    ],
  ] as [string, Answer][])("%s is final: invalid_grant", async (_name, no) => {
    const g = await gateway();
    const t = await connect(g);
    google.token = no;
    expect(await refresh(g, t.refresh)).toMatchObject({
      status: 400,
      retryAfter: null,
      json: { error: "invalid_grant" },
    });
    expect(logged.join("\n")).toContain("mcp_oauth.denied");
    expect(logged.join("\n")).not.toContain("upstream_unavailable");
  });
});

const KEY_HOST_OUTAGES: [string, () => Promise<FetchedDocument>][] = [
  [
    "a timeout",
    () =>
      Promise.reject(
        new MetadataFetchRefused("client_metadata_unreachable", "late", true),
      ),
  ],
  ["a connection error", () => Promise.reject(new Error("ECONNRESET"))],
  ["a 500", async () => doc({}, 500)],
  ["a 429", async () => doc({}, 429)],
];

describe("token exchange", () => {
  it.each(GOOGLE_OUTAGES)(
    "Google answering %s does not matter: no exchange asks it",
    async (_name, outage) => {
      const g = await gateway();
      const t = await connect(g);
      google.token = outage;
      expectRetryable(await refresh(g, t.refresh));
      expect((await exchange(g, t.access)).status).toBe(200);
    },
  );

  it.each(KEY_HOST_OUTAGES)(
    "the client's key host answering %s: 503, and the same subject exchanges afterwards",
    async (_name, outage) => {
      const g = await gateway();
      const t = await connect(g);
      const before = await record(g);
      keyHost = outage;
      expectRetryable(await exchange(g, t.access));
      expect(await record(g)).toEqual(before);
      keyHost = goodKeys;
      expect((await exchange(g, t.access)).status).toBe(200);
    },
  );

  it("the grant store down: 503, and the same subject exchanges afterwards", async () => {
    const g = await gateway();
    const t = await connect(g);
    store = "down";
    expectRetryable(await exchange(g, t.access));
    store = "up";
    expect((await exchange(g, t.access)).status).toBe(200);
  });

  it("a child minted before an outage survives it", async () => {
    const g = await gateway();
    const t = await connect(g);
    const child = (await exchange(g, t.access)).json.access_token ?? "";
    google.token = answer(500, "oops");
    expectRetryable(await refresh(g, t.refresh));
    const res = await realFetch(`${g.base}/mcp?servers=alpha`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${child}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    await res.text();
    expect(res.status).toBe(200);
  });

  it("a subject whose grant is revoked is still refused for good", async () => {
    const g = await gateway();
    const t = await connect(g);
    expect((await post(g, "/oauth/revoke", { token: t.refresh })).status).toBe(
      200,
    );
    expect(await exchange(g, t.access)).toMatchObject({
      status: 400,
      json: { error: "invalid_request" },
    });
  });
});

describe("the client's key host", () => {
  it.each(KEY_HOST_OUTAGES)(
    "answering %s: a refresh and a revocation are 503, and both work afterwards",
    async (_name, outage) => {
      const g = await gateway();
      const t = await connect(g);
      keyHost = outage;
      expectRetryable(await refresh(g, t.refresh));
      expectRetryable(await post(g, "/oauth/revoke", { token: t.refresh }));
      expect((await record(g)).state).toBe("active");
      keyHost = goodKeys;
      const r = await refresh(g, t.refresh);
      expect(r.status).toBe(200);
      expect(
        (await post(g, "/oauth/revoke", { token: r.json.refresh_token ?? "" }))
          .status,
      ).toBe(200);
      expect((await record(g)).state).toBe("revoked");
    },
  );

  it("an answer that is not a usable key set is still invalid_client", async () => {
    const g = await gateway();
    const t = await connect(g);
    for (const bad of [
      async () => doc({}, 404),
      async () => doc({ keys: [] }),
      () =>
        Promise.reject(
          new MetadataFetchRefused("client_metadata_blocked", "private"),
        ),
    ]) {
      keyHost = bad;
      expect(await refresh(g, t.refresh)).toMatchObject({
        status: 401,
        json: { error: "invalid_client" },
      });
    }
  });
});

describe("a grant-store write that landed and was reported as failed", () => {
  it("a refresh retried after the grace gets the generation it was owed", async () => {
    const g = await gateway({ grace: 0 });
    const t = await connect(g);
    store = "after";
    expectRetryable(await refresh(g, t.refresh));
    store = "up";
    expect((await record(g)).generation).toBe(2);
    const r = await refresh(g, t.refresh);
    expect(r.status).toBe(200);
    expect((await refresh(g, r.json.refresh_token ?? "")).status).toBe(200);
    expect((await record(g)).state).toBe("active");
  });

  it("a stateless code the store could not record is still good", async () => {
    const off = await gateway({ records: false, confidential: false });
    const code = {
      grant_type: "authorization_code",
      ...(await authorize(off)),
    };
    // Same key and origin, records now on: a code caught mid-deploy.
    await open.pop()?.close();
    const g = await gateway({
      confidential: false,
      legacy: "upgrade",
      port: Number(new URL(off.base).port),
    });
    store = "down";
    expectRetryable(await post(g, "/oauth/token", code));
    store = "up";
    expect((await post(g, "/oauth/token", code)).status).toBe(200);
    expect((await post(g, "/oauth/token", code)).json.error).toBe(
      "invalid_grant",
    );
  });

  it("a code exchange is redeemed once by the retry, and then is a replay", async () => {
    const g = await gateway();
    const code = {
      grant_type: "authorization_code",
      ...(await authorize(g)),
    };
    store = "after";
    expectRetryable(await post(g, "/oauth/token", code));
    store = "up";
    expect((await post(g, "/oauth/token", code)).status).toBe(200);
    expect((await record(g)).state).toBe("active");
    expect((await post(g, "/oauth/token", code)).json.error).toBe(
      "invalid_grant",
    );
    expect((await record(g)).state).toBe("revoked");
  });
});

describe("revocation at Google, without grant records", () => {
  it.each([
    ["a timeout", silent],
    ["a connection error", refusedConnection],
    ["a 500", answer(500, "oops")],
    ["a 429", answer(429, {})],
  ] as [string, Answer][])(
    "%s: 503 rather than a 200 for a token that still works",
    async (_name, outage) => {
      const g = await gateway({ records: false, confidential: false });
      const t = await connect(g);
      google.revoke = outage;
      expectRetryable(await post(g, "/oauth/revoke", { token: t.refresh }));
      expect((await refresh(g, t.refresh)).status).toBe(200);
      // A 400 is Google saying the token is already dead: done.
      google.revoke = answer(400, { error: "invalid_token" });
      expect(
        (await post(g, "/oauth/revoke", { token: t.refresh })).status,
      ).toBe(200);
    },
  );
});

describe("RetryHolds", () => {
  it("holds one generation of one grant, until it expires or is dropped", () => {
    const h = new RetryHolds();
    h.keep("a", 3, 1_000);
    expect(h.has("a", 3, 1_000)).toBe(true);
    expect(h.has("a", 2, 1_000)).toBe(false);
    expect(h.has("b", 3, 1_000)).toBe(false);
    expect(h.has("a", 3, 1_000 + RETRY_HOLD_MS)).toBe(false);
    h.drop("a");
    expect(h.has("a", 3, 1_000)).toBe(false);
  });

  it("settles to a grace window from the answer, or from a Retry-After still ahead", () => {
    const h = new RetryHolds();
    h.keep("a", 3, 1_000, 5_000);
    h.settle("a", 3, 10_000, 30);
    expect(h.has("a", 3, 10_029)).toBe(true);
    expect(h.has("a", 3, 10_030)).toBe(false);
    h.keep("a", 3, 1_000, 5_000);
    h.settle("a", 3, 2_000, 30);
    expect(h.has("a", 3, 6_029)).toBe(true);
    expect(h.has("a", 3, 6_030)).toBe(false);
  });

  it("is bounded: the oldest hold goes first, and a renewed one is not old", () => {
    const h = new RetryHolds(2);
    h.keep("a", 1, 1);
    h.keep("b", 1, 2);
    h.keep("a", 1, 3);
    h.keep("c", 1, 4);
    expect([h.has("a", 1, 5), h.has("b", 1, 5), h.has("c", 1, 5)]).toEqual([
      true,
      false,
      true,
    ]);
  });
});
