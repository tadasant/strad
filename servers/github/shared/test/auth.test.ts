import { afterAll, describe, expect, it } from "vitest";
import { PERMISSIONS } from "../src/auth.js";
import { loadConfig, parsePrivateKey, parseRepos } from "../src/config.js";
import { ADA, APP_ID, PRIVATE_KEY } from "./fake-github.js";
import { APP, APP_ENV, callText, eventsEnv, LIB, ok, refused, SECRET, stopFakes, world } from "./harness.js";

afterAll(stopFakes);
const HOUR = 3_600_000;

describe("configuration", () => {
  it("lists the tools without any, and each call names what is missing", async () => {
    const { mcp, mount, fake } = await world({ env: {} });
    expect((await mcp.listTools()).tools.map((t) => t.name)).toEqual([
      "get_issue",
      "get_pull_request",
      "list_comments",
      "get_events_status",
    ]);
    expect(mount.missing).toEqual(["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_REPOS"]);
    expect(await refused(mcp, "get_issue", { repo: APP, number: 1 })).toMatch(
      /GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_REPOS are not set/,
    );
    expect(await ok(mcp, "get_events_status")).toMatchObject({ state: "not_configured", events_served: false });
    expect(fake.requests).toEqual([]);
  });

  it("takes the key as PEM, with escaped newlines, or as base64, and refuses anything else without quoting it", () => {
    for (const raw of [PRIVATE_KEY, PRIVATE_KEY.replace(/\n/g, "\\n"), Buffer.from(PRIVATE_KEY).toString("base64")]) {
      expect(parsePrivateKey(raw).asymmetricKeyType).toBe("rsa");
    }
    let said = "";
    try {
      loadConfig({ ...APP_ENV, GITHUB_APP_PRIVATE_KEY: "hunter2-not-a-key" });
    } catch (err) {
      said = String(err);
    }
    expect(said).toContain("GITHUB_APP_PRIVATE_KEY is not an RSA private key");
    expect(said).not.toContain("hunter2");
  });

  it("takes only owner/name, folds case, and refuses what could leave a URL path", () => {
    expect([...parseRepos("Acme/App,\n acme/app other/x.y").keys()]).toEqual(["acme/app", "other/x.y"]);
    for (const bad of ["acme", "acme/*", "acme/..", "acme/app/issues", "acme/app?x", "https://github.com/acme/app"]) {
      expect(() => parseRepos(bad), bad).toThrow(/GITHUB_APP_REPOS/);
    }
    expect(() => parseRepos(" , ")).toThrow(/names no repository/);
    expect(() => parseRepos(Array.from({ length: 101 }, (_, i) => `a/r${i}`).join())).toThrow(/at most 100/);
  });
});

describe("installation tokens", () => {
  it("mints one per repository, for that repository and three reads, in each account's installation", async () => {
    const { fake, mcp } = await world();
    // An App that was granted more still hands out only reads.
    fake.granted = { metadata: "read", issues: "write", pull_requests: "write", contents: "write" };
    fake.issue(APP);
    fake.issue(LIB);
    await Promise.all([ok(mcp, "get_issue", { repo: APP, number: 1 }), ok(mcp, "get_issue", { repo: APP, number: 1 })]);
    expect((await ok(mcp, "get_issue", { repo: "other-org/LIB", number: 1 })).repository).toBe(LIB);
    expect(fake.tokens.map((t) => [t.repos, t.permissions])).toEqual([
      [[APP], PERMISSIONS],
      [[LIB.toLowerCase()], PERMISSIONS],
    ]);
    const minted = fake.requests.filter((r) => r.method === "POST").map((r) => r.path);
    expect(minted).toEqual(["/app/installations/11/access_tokens", "/app/installations/22/access_tokens"]);
    // And each is used for its own.
    for (const r of fake.reads()) {
      expect(fake.tokens.find((t) => t.token === r.auth)!.repos).toEqual([r.path.split("/").slice(2, 4).join("/").toLowerCase()]);
    }
  });

  it("replaces one in its last five minutes, and one refused early, once", async () => {
    const { fake, clock, mcp } = await world();
    fake.issue(APP);
    const get = () => ok(mcp, "get_issue", { repo: APP, number: 1 });
    await get();
    clock.advance(HOUR - 6 * 60_000);
    await get();
    expect(fake.tokens).toHaveLength(1);
    clock.advance(2 * 60_000);
    await get();
    expect(fake.tokens).toHaveLength(2);
    fake.revokeAll();
    await get();
    expect(fake.tokens).toHaveLength(3);
    const no = { match: /issues\/1$/, answer: { status: 401, body: { message: "Bad credentials" } } };
    fake.fail.push(no, no);
    expect(await refused(mcp, "get_issue", { repo: APP, number: 1 })).toContain("refused a token it had just issued");
  });

  it("finds the new installation after the App is uninstalled and installed again", async () => {
    const { fake, clock, mcp } = await world();
    fake.issue(APP);
    await ok(mcp, "get_issue", { repo: APP, number: 1 });
    fake.installed.set(APP, 33);
    clock.advance(HOUR);
    await ok(mcp, "get_issue", { repo: APP, number: 1 });
    expect(fake.requests.filter((r) => r.method === "POST").at(-1)!.path).toContain("/33/");
  });

  it("says what to do when it is not installed, suspended, short of a permission, renamed, or the wrong key", async () => {
    const { fake, mcp } = await world();
    const said = (repo = APP) => refused(mcp, "get_issue", { repo, number: 1 });
    fake.installed.delete(LIB.toLowerCase());
    expect(await said(LIB)).toMatch(/not installed on Other-Org\/lib/);
    fake.suspended.add(11);
    expect(await said()).toMatch(/suspended/);
    fake.suspended.clear();
    fake.granted = { metadata: "read", issues: "read" };
    expect(await said()).toMatch(/needs read access to metadata, issues and pull requests/);
    fake.renamed.add(APP);
    expect(await said()).toMatch(/renamed or moved. Put its new name in GITHUB_APP_REPOS/);
    const wrong = await world({ fake, env: { ...APP_ENV, GITHUB_APP_ID: `${APP_ID}1` } });
    expect(await refused(wrong.mcp, "get_issue", { repo: APP, number: 1 })).toMatch(/belong to the same App/);
  });
});

it("scrubs every live token of as many repositories as there can be", async () => {
  const repos = Array.from({ length: 100 }, (_, i) => `acme/r${i}`);
  const { fake, mcp } = await world({ env: { ...APP_ENV, GITHUB_APP_REPOS: repos.join() } });
  for (const r of repos) {
    fake.installed.set(r, 11);
    fake.issue(r);
    await ok(mcp, "get_issue", { repo: r, number: 1 });
  }
  const all = fake.issue(repos[0]!, { body: fake.tokens.map((t) => t.token).join(" ") });
  const { body } = await ok(mcp, "get_issue", { repo: repos[0], number: all.number });
  expect(body).toBe(Array(100).fill("[redacted]").join(" "));
});

describe("a repository that is not configured", () => {
  it("is refused by every tool before anything is sent, even when the App is installed on it", async () => {
    const { fake, mcp } = await world();
    fake.installed.set("acme/secret", 11);
    fake.issue("acme/secret");
    for (const name of ["get_issue", "get_pull_request", "list_comments"]) {
      for (const repo of ["acme/secret", "acme/app/../secret", "acme/app/issues/1?", ""]) {
        expect(await refused(mcp, name, { repo, number: 1 })).toMatch(/not a repository this server is configured for|repo:/);
      }
    }
    expect(fake.requests).toEqual([]);
  });
});

describe("secrets", () => {
  it("never appear in a result, an error, the status or a warning", async () => {
    const w = await world({ env: eventsEnv({ GITHUB_APP_WEBHOOK_SECRET: SECRET }) });
    w.fake.issue(APP);
    await ok(w.mcp, "get_issue", { repo: APP, number: 1 });
    const token = w.fake.tokens[0]!.token;
    const jwt = w.fake.requests[0]!.auth;
    const leaky = w.fake.issue(APP, { title: `leaked ${token} ${SECRET} ${jwt}`, body: PRIVATE_KEY.trim() }, ADA);
    const got = await ok(w.mcp, "get_issue", { repo: APP, number: leaky.number });
    expect(got.title).toBe("leaked [redacted] [redacted] [redacted]");
    expect(got.body).toBe("[redacted]");
    for (const given of [PRIVATE_KEY.replace(/\n/g, "\\n"), Buffer.from(PRIVATE_KEY).toString("base64")]) {
      const other = await world({ fake: w.fake, env: { ...APP_ENV, GITHUB_APP_PRIVATE_KEY: given } });
      expect((await ok(other.mcp, "get_issue", { repo: APP, number: leaky.number })).body).toBe("[redacted]");
    }
    w.fake.fail.push({ match: /issues\/1$/, answer: { status: 500, body: { message: `${"x".repeat(290)}${token}` } } });
    expect(await refused(w.mcp, "get_issue", { repo: APP, number: 1 })).not.toContain(token.slice(0, 8));
    await w.mount.events.start();
    await w.mount.events.schedulerTick();
    const status = (await callText(w.mcp, "get_events_status")).text + w.warnings.join("\n");
    for (const secret of [token, jwt, SECRET, "PRIVATE KEY"]) expect(status).not.toContain(secret);
  });
});
