import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, normalizeScopes } from "../src/config.js";
import { RENEW_BEFORE_MS, TokenSources } from "../src/token.js";
import { CLIENT_SECRET } from "./fake-linear.js";
import { APP_ENV, callText, ok, refused, stopFakes, world } from "./harness.js";

afterAll(stopFakes);
const DAY = 86_400_000;

describe("minting", () => {
  it("mints with client_credentials, once, on the first call", async () => {
    const { fake, mcp } = await world({ env: { ...APP_ENV, LINEAR_SCOPES: "write, customView:read" } });
    expect(fake.tokenRequests).toHaveLength(0);
    // Two calls at once still share one request.
    await Promise.all([ok(mcp, "get_viewer"), ok(mcp, "list_teams")]);
    await ok(mcp, "get_viewer");
    expect(fake.tokenRequests).toHaveLength(1);
    expect(Object.fromEntries(fake.tokenRequests[0]!)).toEqual({
      grant_type: "client_credentials",
      scope: "customView:read,read,write",
      client_id: APP_ENV.LINEAR_CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
  });

  it("spells one scope set one way", () => {
    expect(normalizeScopes("write,read")).toBe(normalizeScopes("read write"));
    expect(normalizeScopes("write")).toBe("read,write");
    expect(() => normalizeScopes("read&grant_type=x")).toThrow(/LINEAR_SCOPES/);
  });

  it("refuses a second scope set for one app in one process", () => {
    const sources = new TokenSources();
    const a = sources.for(loadConfig(APP_ENV));
    expect(sources.for(loadConfig({ ...APP_ENV, LINEAR_SCOPES: "write,read" }))).toBe(a);
    expect(() => sources.for(loadConfig({ ...APP_ENV, LINEAR_SCOPES: "read" }))).toThrow(/revokes an app's tokens/);
  });

  it("says what to check when Linear refuses, and never the secret", async () => {
    const { fake, mcp } = await world();
    fake.refuseTokens = {
      status: 400,
      body: { error: "Error", error_description: `Client does not support client_credentials (${CLIENT_SECRET})` },
    };
    const said = await refused(mcp, "get_viewer");
    expect(said).toContain("Client does not support client_credentials");
    expect(said).toContain("LINEAR_CLIENT_SECRET");
    expect(said).not.toContain(CLIENT_SECRET);
    // Even when the cut falls in the middle of it.
    fake.refuseTokens = { status: 400, body: { error_description: `${"x".repeat(290)}${CLIENT_SECRET}` } };
    expect(await refused(mcp, "get_viewer")).not.toContain(CLIENT_SECRET.slice(0, 8));
    // And the next call tries again.
    fake.refuseTokens = null;
    await ok(mcp, "get_viewer");
  });
});

describe("renewal", () => {
  it("mints another in the token's last day, and not before", async () => {
    const { fake, clock, mcp } = await world();
    await ok(mcp, "get_viewer");
    clock.advance(30 * DAY - RENEW_BEFORE_MS - 60_000);
    await ok(mcp, "get_viewer");
    expect(fake.tokenRequests).toHaveLength(1);
    clock.advance(120_000);
    await ok(mcp, "get_viewer");
    expect(fake.tokenRequests).toHaveLength(2);
    expect(fake.graphqlRequests.at(-1)!.token).toBe(fake.minted.at(-1)!.token);
  });

  it("keeps using a live token when an early renewal fails", async () => {
    const { fake, clock, mcp } = await world();
    await ok(mcp, "get_viewer");
    clock.advance(29.5 * DAY);
    fake.refuseTokens = { status: 503, body: {} };
    await ok(mcp, "get_viewer");
    await ok(mcp, "get_viewer");
    expect(fake.tokenRequests).toHaveLength(2); // one try, then a pause
    clock.advance(DAY);
    expect(await refused(mcp, "get_viewer")).toContain("HTTP 503");
  });

  it("replaces a revoked token once and runs the request again, a mutation included", async () => {
    const { fake, mcp } = await world();
    const issue = fake.issue();
    await ok(mcp, "get_viewer");
    fake.revokeAll();
    await ok(mcp, "create_comment", { issue: issue.identifier, body: "hello" });
    expect(fake.tokenRequests).toHaveLength(2);
    expect(fake.comments).toHaveLength(1);
  });

  it("gives up when the new token is refused too", async () => {
    const { fake, mcp } = await world();
    const no = { status: 401, body: {} };
    fake.failNext = [no, no];
    expect(await refused(mcp, "get_viewer")).toContain("refused a token it had just issued");
    expect(fake.tokenRequests).toHaveLength(2);
  });

  it("reads Linear's refusal from a GraphQL error as well as from a 401", async () => {
    const { fake, mcp } = await world();
    fake.failNext = [{ status: 400, body: { errors: [{ message: "x", extensions: { code: "AUTHENTICATION_ERROR" } }] } }];
    await ok(mcp, "get_viewer");
    expect(fake.tokenRequests).toHaveLength(2);
  });
});

describe("secrets", () => {
  it("scrubs the token, the client secret and the signing secret from results and errors", async () => {
    const { eventsEnv } = await import("./harness.js");
    const w = await world({ env: { ...eventsEnv(), LINEAR_WEBHOOK_SIGNING_SECRET: "whsec-of-the-fake-linear-0123456789" } });
    await ok(w.mcp, "get_viewer");
    const token = w.fake.minted[0]!.token;
    const issue = w.fake.issue({ title: `leaked ${token} and ${CLIENT_SECRET}` });
    const got = await callText(w.mcp, "get_issue", { issue: issue.identifier });
    expect(got.text).toContain("leaked [redacted] and [redacted]");
    w.fake.failNext = [{ status: 500, body: { errors: [{ message: `bad token ${token}` }] } }];
    expect(await refused(w.mcp, "get_viewer")).toContain("bad token [redacted]");
    // Linear hands a webhook's signing secret to whoever may read webhooks.
    const hooks = await callText(w.mcp, "query_graphql", { query: "{ webhooks { nodes { id secret } } }" });
    expect(hooks.text).toContain('"secret": "[redacted]"');
    const status = (await callText(w.mcp, "get_events_status")).text + w.warnings.join("\n");
    for (const secret of [token, CLIENT_SECRET, "whsec-of-the-fake-linear"]) expect(status).not.toContain(secret);
  });
});
