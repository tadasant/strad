import { logs, SeverityNumber } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { tokenStoreFromConfig } from "../src/auth/index.ts";
import {
  AuthError,
  type GoogleIdentity,
  type PendingAuth,
} from "../src/auth/google.ts";
import { parseConfig } from "../src/config/load.ts";
import { Registry } from "../src/gateway/registry.ts";
import { createApp, type ConsoleOAuthProvider } from "../src/http/app.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";
import {
  disableEventExport,
  enableEventExport,
  resetEventThrottle,
} from "../src/telemetry/index.ts";
import { fakeGoogleGrant } from "./helpers/fake-google-grant.ts";

/**
 * The authentication-failure events, at the two doors that had none: the
 * console's Google callback and `/oauth/token`. What is asserted is the line
 * `event()` writes, so the shape is the one an operator's ingestor sees, and
 * that no field carries what the caller sent.
 *
 * `console.login_succeeded` is here beside its refusals, asserted on the
 * EXPORTED record, because a count of one is only useful against the other.
 */

const CONFIG = parseConfig(`
version: 1
gateway: { name: strad, env: test, publicUrl: "https://strad.example.com" }
auth:
  google:
    enabled: true
    hostedDomain: tadasant.com
    allowedEmails: [tadas@tadasant.com]
    roles: [admin]
  mcpOAuth:
    enabled: true
    roles: [admin]
roles:
  admin: { servers: ["*"] }
servers: []
`);

const IDENTITY: GoogleIdentity = {
  sub: "1029384756",
  email: "tadas@tadasant.com",
  hd: "tadasant.com",
};

class FakeGoogle implements ConsoleOAuthProvider {
  identity: GoogleIdentity = IDENTITY;
  private n = 0;
  beginAuth(): PendingAuth {
    const state = `state-${++this.n}`;
    return {
      state,
      codeVerifier: `verifier-${this.n}`,
      url: `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`,
    };
  }
  failure: Error | undefined;
  async completeAuth() {
    if (this.failure) throw this.failure;
    return this.identity;
  }
}

const google = new FakeGoogle();
let server: Server;
let base: string;

beforeAll(async () => {
  const env = {
    NODE_ENV: "test",
    STRAD_TOKENS: "[]",
    GOOGLE_CLIENT_ID: "client-id",
    GOOGLE_CLIENT_SECRET: "a-google-client-secret-long-enough",
    STRAD_OAUTH_KEY: "an-oauth-signing-key-of-sufficient-length",
  } as NodeJS.ProcessEnv;
  const app = createApp({
    config: CONFIG,
    registry: await Registry.build({
      config: CONFIG,
      secrets: sharedSecretProviders(new EnvSecretProvider({})),
      mode: "core",
      env,
    }),
    tokenStore: tokenStoreFromConfig(CONFIG, env),
    mode: "core",
    env,
    googleProvider: google,
    mcpOAuthGoogle: fakeGoogleGrant("tadasant.com"),
  });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

/** Run `fn`, and return every structured event it wrote with this name. */
async function captured(
  evt: string,
  fn: () => Promise<unknown>,
): Promise<Record<string, unknown>[]> {
  const lines: unknown[] = [];
  const out = vi.spyOn(console, "log").mockImplementation((l) => {
    lines.push(l);
  });
  const err = vi.spyOn(console, "error").mockImplementation((l) => {
    lines.push(l);
  });
  try {
    await fn();
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  return lines.flatMap((l) => {
    if (typeof l !== "string") return [];
    try {
      const parsed = JSON.parse(l) as Record<string, unknown>;
      return parsed.evt === evt ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

function cookieJar(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter((c) => !c.endsWith("="))
    .join("; ");
}

describe("console.login_refused", () => {
  it("records a forged or stale callback, by reason", async () => {
    const stale = await captured("console.login_refused", () =>
      fetch(`${base}/console/oauth/callback?code=c&state=s`, {
        redirect: "manual",
      }),
    );
    expect(stale).toEqual([
      { evt: "console.login_refused", reason: "unknown_state" },
    ]);

    const begin = await fetch(`${base}/console/login?next=/ui`, {
      redirect: "manual",
    });
    const forged = await captured("console.login_refused", () =>
      fetch(`${base}/console/oauth/callback?code=c&state=not-the-state`, {
        redirect: "manual",
        headers: { cookie: cookieJar(begin) },
      }),
    );
    expect(forged).toEqual([
      { evt: "console.login_refused", reason: "state_mismatch" },
    ]);
  });

  it("records an account the allowlist does not name, without naming it", async () => {
    google.identity = { ...IDENTITY, email: "seat@tadasant.com" };
    try {
      const begin = await fetch(`${base}/console/login?next=/ui`, {
        redirect: "manual",
      });
      const state = new URL(
        begin.headers.get("location") ?? "",
      ).searchParams.get("state");
      const events = await captured("console.login_refused", () =>
        fetch(`${base}/console/oauth/callback?code=c&state=${state}`, {
          redirect: "manual",
          headers: { cookie: cookieJar(begin) },
        }),
      );
      expect(events).toEqual([
        { evt: "console.login_refused", reason: "not_allowlisted" },
      ]);
    } finally {
      google.identity = IDENTITY;
    }
  });
});

describe("console.login_succeeded", () => {
  const exporter = new InMemoryLogRecordExporter();
  const provider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter })],
  });

  beforeAll(() => {
    logs.setGlobalLoggerProvider(provider);
    enableEventExport("strad", "test");
  });
  beforeEach(() => {
    exporter.reset();
    resetEventThrottle();
  });
  afterEach(() => {
    google.identity = IDENTITY;
    google.failure = undefined;
  });
  afterAll(async () => {
    disableEventExport();
    logs.disable();
    await provider.shutdown();
  });

  /** Begin a sign-in and drive its callback; `state` overrides the sealed one. */
  async function signIn(state?: string): Promise<Response> {
    const begin = await fetch(`${base}/console/login?next=/ui`, {
      redirect: "manual",
    });
    const sealed = new URL(begin.headers.get("location") ?? "").searchParams;
    return fetch(
      `${base}/console/oauth/callback?code=c&state=${state ?? sealed.get("state")}`,
      { redirect: "manual", headers: { cookie: cookieJar(begin) } },
    );
  }

  const exported = () =>
    exporter.getFinishedLogRecords().map((r) => ({
      body: r.body,
      severityNumber: r.severityNumber,
      attributes: r.attributes,
    }));

  it("exports one record per completed sign-in, with no account in it", async () => {
    const record = {
      body: "console.login_succeeded",
      severityNumber: SeverityNumber.INFO,
      attributes: { "strad.evt": "console.login_succeeded" },
    };

    const lines = await captured("console.login_succeeded", async () => {
      const res = await signIn();
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/ui");
    });
    // stdout carries the full payload, so it is the stricter half: nothing was
    // handed to `event()` for the allowlist to drop.
    expect(lines).toEqual([{ evt: "console.login_succeeded" }]);
    expect(exported()).toEqual([record]);

    // A second one inside the throttle window still exports: it is a count.
    await signIn();
    expect(exported()).toEqual([record, record]);
  });

  it.each([
    ["state_mismatch", 400, () => signIn("not-the-state")],
    [
      "unknown_state",
      400,
      () =>
        fetch(`${base}/console/oauth/callback?code=c&state=s`, {
          redirect: "manual",
        }),
    ],
    [
      "not_allowlisted",
      403,
      () => {
        google.identity = { ...IDENTITY, email: "seat@example.com" };
        return signIn();
      },
    ],
    [
      "google_refused",
      403,
      () => {
        google.failure = new AuthError("refused");
        return signIn();
      },
    ],
    [
      "sign_in_failed",
      403,
      () => {
        google.failure = new Error("socket hang up");
        return signIn();
      },
    ],
  ])("is not exported for a refusal: %s", async (reason, status, attempt) => {
    expect((await attempt()).status).toBe(status);
    // The refusal alone, so an exporter that ships nothing cannot pass this.
    expect(exported().map((r) => r.attributes)).toEqual([
      { "strad.evt": "console.login_refused", reason },
    ]);
  });
});

describe("mcp_oauth.token_refused", () => {
  async function post(body: Record<string, string>) {
    return fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    });
  }

  it("records a refused code exchange as the grant and the error code, and nothing the caller sent", async () => {
    const events = await captured("mcp_oauth.token_refused", () =>
      post({
        grant_type: "authorization_code",
        code: "CANARY-code-must-not-be-logged",
        code_verifier: "v",
        client_id: "CANARY-client",
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      evt: "mcp_oauth.token_refused",
      grant: "authorization_code",
    });
    expect(Object.keys(events[0]!).sort()).toEqual(["code", "evt", "grant"]);
    expect(JSON.stringify(events)).not.toContain("CANARY");
  });

  it("maps a grant_type it does not serve onto `other`, never the caller's bytes", async () => {
    const events = await captured("mcp_oauth.token_refused", () =>
      post({ grant_type: "CANARY-grant-type" }),
    );
    expect(events).toEqual([
      {
        evt: "mcp_oauth.token_refused",
        grant: "other",
        code: "unsupported_grant_type",
      },
    ]);
  });
});
