/**
 * The Google token exchange itself, through the real google-auth-library.
 *
 * No other suite here reaches the token endpoint: those that need a token stub
 * the call that mints it. So none of them can see an upgrade of the library, or
 * of the gaxios and node-fetch under it, break the exchange. This one stubs the
 * socket instead: the library builds, sends, retries and parses its own
 * requests, and `https.request` hands them to a local HTTP server standing in
 * for `oauth2.googleapis.com`. TLS and Google's own answers are the two things
 * it does not reach.
 */
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, test, vi } from "vitest";

import { OAuth2GmailClient, ServiceAccountGmailClient } from "gmail-workspace-mcp-server-shared";
import {
  createDefaultClient as createCalendarClient,
  OAuthCalendarClient,
} from "google-calendar-workspace-mcp-server-shared";
import { OAuth2GoogleDocsClient, ServiceAccountGoogleDocsClient } from "google-docs-workspace-mcp-server-shared";
import { createDefaultClient as createDriveClient } from "google-drive-workspace-mcp-server-shared";
import { createDefaultClient as createSearchConsoleClient } from "google-search-console-workspace-mcp-server-shared";
import { createDefaultClient as createSheetsClient } from "google-sheets-workspace-mcp-server-shared";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const SA_EMAIL = "bot@p.iam.gserviceaccount.com";
const SUBJECT = "you@example.com";

type Answer = { status: number; body: unknown };
/** What the library sent to the token endpoint, and the bearers the APIs were then called with. */
let exchanges: Array<{ url: string; method: string; form: Record<string, string> }> = [];
let bearers: string[] = [];
let answers: Answer[] = [];
let apiStatuses: number[] = [];
let n = 0;

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    exchanges.push({
      url: `https://${req.headers.host}${req.url}`,
      method: req.method ?? "",
      form: Object.fromEntries(new URLSearchParams(raw)),
    });
    const { status, body } = answers.shift() ?? { status: 500, body: { error: "no answer queued" } };
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
});

beforeAll(() => new Promise<void>((done) => server.listen(0, "127.0.0.1", done)));
afterAll(() => new Promise<void>((done) => server.close(() => done())));

beforeEach(() => {
  exchanges = [];
  bearers = [];
  answers = [];
  apiStatuses = [];
  n += 1;
  const { port } = server.address() as AddressInfo;
  vi.spyOn(https, "request").mockImplementation(((url: string, options: http.RequestOptions) => {
    const { host, pathname, search } = new URL(url);
    const headers = { ...(options.headers as Record<string, string>), host };
    return http.request({ ...options, agent: undefined, headers, host: "127.0.0.1", port, path: pathname + search });
  }) as never);
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    bearers.push(new Headers(init?.headers).get("authorization") ?? "");
    const status = apiStatuses.shift() ?? 200;
    return new Response(JSON.stringify(status === 200 ? {} : { error: { code: status, message: "no" } }), { status });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const granted = (token: string, expiresIn = 3600): Answer => ({
  status: 200,
  body: { access_token: token, expires_in: expiresIn, token_type: "Bearer" },
});

const appEnv = (prefix: string) => ({
  [`${prefix}_OAUTH_CLIENT_ID`]: "client-id",
  [`${prefix}_OAUTH_CLIENT_SECRET`]: "client-secret",
  [`${prefix}_OAUTH_REFRESH_TOKEN`]: `refresh-${n}`,
});

/** Each server's OAuth client, and one cheap read through it. */
const OAUTH: Record<string, () => () => Promise<unknown>> = {
  gmail: () => {
    const c = new OAuth2GmailClient("client-id", "client-secret", `refresh-${n}`);
    return () => c.listMessages();
  },
  "google-calendar": () => {
    const c = new OAuthCalendarClient("client-id", "client-secret", `refresh-${n}`);
    return () => c.listEvents("primary");
  },
  "google-docs": () => {
    const c = new OAuth2GoogleDocsClient("client-id", "client-secret", `refresh-${n}`);
    return () => c.getDocument("doc");
  },
  "google-drive": () => {
    const c = createDriveClient(appEnv("GOOGLE_DRIVE"));
    return () => c.listFiles({});
  },
  "google-search-console": () => {
    const c = createSearchConsoleClient(appEnv("GOOGLE_SEARCH_CONSOLE"));
    return () => c.listSites();
  },
  "google-sheets": () => {
    const c = createSheetsClient(appEnv("GOOGLE_SHEETS"));
    return () => c.getSpreadsheet("sheet");
  },
};

/** The three servers that also take a service account with domain-wide delegation. */
const SERVICE_ACCOUNT: Record<string, () => () => Promise<unknown>> = {
  gmail: () => {
    const c = new ServiceAccountGmailClient(serviceAccount(), SUBJECT);
    return () => c.listMessages();
  },
  "google-calendar": () => {
    const c = createCalendarClient({
      GCAL_SERVICE_ACCOUNT_CLIENT_EMAIL: SA_EMAIL,
      GCAL_SERVICE_ACCOUNT_PRIVATE_KEY: privateKey,
      GCAL_IMPERSONATE_EMAIL: SUBJECT,
    });
    return () => c.listEvents("primary");
  },
  "google-docs": () => {
    const c = new ServiceAccountGoogleDocsClient(serviceAccount(), SUBJECT);
    return () => c.getDocument("doc");
  },
};

const serviceAccount = () => ({ type: "service_account", client_email: SA_EMAIL, private_key: privateKey }) as never;

for (const [name, build] of Object.entries(OAUTH)) {
  test(`${name}: a refresh token is exchanged once, and the bearer it buys is reused`, async () => {
    answers = [granted("tok-A")];
    const read = build();
    await read();
    await read();
    assert.deepEqual(exchanges, [
      {
        url: "https://oauth2.googleapis.com/token",
        method: "POST",
        form: {
          refresh_token: `refresh-${n}`,
          client_id: "client-id",
          client_secret: "client-secret",
          grant_type: "refresh_token",
        },
      },
    ]);
    assert.deepEqual(bearers, ["Bearer tok-A", "Bearer tok-A"]);
  });

  test(`${name}: the token's own expires_in decides when the next exchange happens`, async () => {
    // Both this library's refresh window and the clients' own are wider than a second.
    answers = [granted("tok-A", 1), granted("tok-B")];
    const read = build();
    await read();
    await read();
    assert.deepEqual(bearers, ["Bearer tok-A", "Bearer tok-B"]);
  });

  test(`${name}: a revoked refresh token fails the call as invalid_grant, with no retry`, async () => {
    answers = [
      { status: 400, body: { error: "invalid_grant", error_description: "Token has been expired or revoked." } },
    ];
    // The re-consent hints key on this word in the message.
    await assert.rejects(build()(), /invalid_grant/);
    assert.equal(exchanges.length, 1);
    assert.deepEqual(bearers, []);
  });
}

test("a 503 from the token endpoint is retried by the library", async () => {
  answers = [{ status: 503, body: { error: "backend" } }, granted("tok-A")];
  await OAUTH["google-drive"]!()();
  assert.equal(exchanges.length, 2);
  assert.deepEqual(bearers, ["Bearer tok-A"]);
});

test("a bearer the API refuses is dropped from the library's cache too, so the next call mints another", async () => {
  answers = [granted("tok-A"), granted("tok-B")];
  apiStatuses = [401];
  const read = OAUTH["google-drive"]!();
  await assert.rejects(read());
  await read();
  assert.deepEqual(bearers, ["Bearer tok-A", "Bearer tok-B"]);
});

/** What the domain-wide delegation has to be granted, spelled out rather than imported. */
const SCOPES: Record<string, string> = {
  gmail: ["gmail.readonly", "gmail.modify", "gmail.compose", "gmail.send"]
    .map((s) => `https://www.googleapis.com/auth/${s}`)
    .join(" "),
  "google-calendar": "https://www.googleapis.com/auth/calendar",
  "google-docs": "https://www.googleapis.com/auth/documents https://www.googleapis.com/auth/drive",
};

for (const [name, build] of Object.entries(SERVICE_ACCOUNT)) {
  test(`${name}: a service account's token is renewed when its own expires_in runs out`, async () => {
    // The clients assume an hour when the library reports no expiry, which would reuse tok-A.
    answers = [granted("tok-A", 1), granted("tok-B")];
    const read = build();
    await read();
    await read();
    assert.deepEqual(bearers, ["Bearer tok-A", "Bearer tok-B"]);
  });

  test(`${name}: a service account signs an assertion for the impersonated user`, async () => {
    answers = [granted("tok-SA")];
    const read = build();
    await read();
    await read();

    assert.equal(exchanges.length, 1);
    const { url, form } = exchanges[0]!;
    assert.equal(url, "https://oauth2.googleapis.com/token");
    assert.equal(form.grant_type, "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [header, payload, signature] = form.assertion!.split(".") as [string, string, string];
    assert.ok(createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, signature, "base64url"));
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    assert.equal(claims.iss, SA_EMAIL);
    assert.equal(claims.sub, SUBJECT);
    assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
    assert.equal(claims.scope, SCOPES[name]);
    assert.equal(Number(claims.exp) - Number(claims.iat), 3600);
    assert.deepEqual(bearers, ["Bearer tok-SA", "Bearer tok-SA"]);
  });
}
