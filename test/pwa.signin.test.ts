import express from "express";
import http, { type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config/load.ts";
import { requireConsoleUi, wantsSignInPage } from "../src/ui/console-auth.ts";
import { STANDALONE_COOKIE } from "../src/ui/pwa.ts";

/**
 * HACKS.md #42: with Google sign-in live, an unauthenticated navigation from an
 * installed app, or into an MCP App, gets an IN-SCOPE sign-in page whose link
 * starts the Google trip from a tap — instead of a 302 off the origin. Every
 * other request keeps the redirect.
 */

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const config = parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth:
  staticTokens: { enabled: true }
servers: []
`);
  const gate = requireConsoleUi({ config, env: {}, googleReady: true });
  const app = express();
  app.get("/apps", gate, (_req, res) => res.send("launcher"));
  app.get("/apps/", gate, (_req, res) => res.send("launcher"));
  app.get("/apps/:server", gate, (_req, res) => res.send("host"));
  app.get("/apps/:server/frame", gate, (_req, res) => res.send("frame"));
  app.get("/connectors", gate, (_req, res) => res.send("roster"));
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => server?.close());

const NAV = {
  accept: "text/html,application/xhtml+xml",
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
};

/**
 * A raw request, because `fetch` overwrites `Sec-Fetch-Mode` with `cors` — and
 * a navigation is exactly what has to be sent here.
 */
function go(
  path: string,
  headers: Record<string, string> = NAV,
): Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${path}`, { headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: {
            get: (name) => {
              const v = res.headers[name.toLowerCase()];
              return v === undefined ? null : String(v);
            },
          },
          text: async () => body,
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

describe("the in-scope sign-in page", () => {
  it("answers a navigation into an app with a tap-to-sign-in page, not a redirect", async () => {
    const res = await go("/apps/demo-app?x=1");
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBe(null);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain(
      'href="/console/login?next=%2Fapps%2Fdemo-app%3Fx%3D1"',
    );
    // Installs the app, not the console, if Add to Home Screen starts here.
    expect(html).toContain(
      'href="/apps/demo-app/manifest.webmanifest?name=demo-app"',
    );
    expect(html).not.toContain("accounts.google.com");
  });

  it("answers the launcher the same way", async () => {
    const res = await go("/apps");
    expect(res.status).toBe(401);
    expect(await res.text()).toContain('href="/console/login?next=%2Fapps"');
  });

  it("answers any console page that way inside an installed window", async () => {
    const res = await go("/connectors", {
      ...NAV,
      cookie: `${STANDALONE_COOKIE}=1`,
    });
    expect(res.status).toBe(401);
    const html = await res.text();
    expect(html).toContain('href="/console/login?next=%2Fconnectors"');
    expect(html).toContain(
      '<link rel="manifest" href="/manifest.webmanifest" />',
    );
  });

  it("treats a browser that sends no Sec-Fetch headers as navigating", async () => {
    const res = await go("/apps/demo-app", { accept: "text/html" });
    expect(res.status).toBe(401);
  });

  it("answers the launcher with a trailing slash the same way", async () => {
    expect((await go("/apps/")).status).toBe(401);
  });

  it("keeps the redirect for a console page in an ordinary tab", async () => {
    const res = await go("/connectors");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "/console/login?next=%2Fconnectors",
    );
  });

  it("keeps the redirect for anything that is not a document navigation", async () => {
    expect(
      (await go("/apps/shop/frame", { ...NAV, "sec-fetch-dest": "iframe" }))
        .status,
    ).toBe(302);
    expect((await go("/apps/shop", { accept: "*/*" })).status).toBe(302);
    expect(
      (
        await go("/apps/shop", {
          ...NAV,
          "sec-fetch-mode": "cors",
          "sec-fetch-dest": "empty",
        })
      ).status,
    ).toBe(302);
  });

  it("wantsSignInPage refuses a POST outright", () => {
    const req = {
      method: "POST",
      path: "/apps/x",
      headers: {},
      get: () => undefined,
    } as unknown as Parameters<typeof wantsSignInPage>[0];
    expect(wantsSignInPage(req)).toBe(false);
  });
});
