import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import express from "express";
import type { Server } from "node:http";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tokenStoreFromConfig } from "../src/auth/index.ts";
import { parseConfig } from "../src/config/load.ts";
import { Registry } from "../src/gateway/registry.ts";
import { createApp } from "../src/http/app.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";
import {
  ADDRESS_JS,
  cspOrigin,
  frameCsp,
  MCP_APP_MIME,
  toolResourceUri,
  toolVisibility,
  withBlankTarget,
} from "../src/ui/apps.ts";

/**
 * `/apps/:server` — the console as an MCP Apps host (src/ui/apps.ts).
 *
 * The upstream is a real MCP server on a socket, shipping what SEP-1865 says a
 * server ships: a tool carrying `_meta.ui.resourceUri`, the `ui://` resource it
 * names, and an app-invisible tool. What is asserted is the host's half: the
 * app is found through the TOOL, the frame is served in an opaque origin under
 * a policy that names only well-formed declared origins, and a call from the
 * page is the signed-in human's own, onto this slug only, refusing a tool whose
 * visibility excludes "app".
 */

const PAGE = "<!doctype html><title>showcase</title><p>hello from the app</p>";
const called: string[] = [];

function upstream(): express.Express {
  const app = express();
  app.use(express.json());
  app.all("/mcp", async (req, res) => {
    const server = new McpServer(
      { name: "app-upstream", version: "1" },
      { capabilities: { tools: {}, resources: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "show",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
          _meta: { ui: { resourceUri: "ui://shop/page" } },
        },
        {
          name: "model_ui",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
          _meta: {
            ui: { resourceUri: "ui://shop/other", visibility: ["model"] },
          },
        },
        { name: "act", inputSchema: { type: "object", properties: {} } },
        {
          name: "model_only",
          inputSchema: { type: "object", properties: {} },
          _meta: { ui: { visibility: ["model"] } },
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      called.push(r.params.name);
      return {
        content: [{ type: "text", text: `ran ${r.params.name}` }],
        structuredContent: { ran: r.params.name },
      };
    });
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [
        { uri: "ui://shop/page", name: "page", mimeType: MCP_APP_MIME },
      ],
    }));
    server.setRequestHandler(ReadResourceRequestSchema, async (r) => ({
      contents: [
        {
          uri: r.params.uri,
          mimeType: MCP_APP_MIME,
          text: PAGE,
          _meta: {
            ui: {
              csp: {
                resourceDomains: [
                  "https://images.example.com",
                  // Spliced into a header: must not survive.
                  "https://evil.example.com; script-src *",
                  "http://plain.example.com",
                ],
              },
            },
          },
        },
      ],
    }));
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  return app;
}

const BOOTSTRAP = "bootstrap-secret-apps";
const cookie = `strad_console=${BOOTSTRAP}`;
let up: Server;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    up = upstream().listen(0, () => resolve());
  });
  const upPort = (up.address() as { port: number }).port;
  const config = parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth:
  staticTokens: { enabled: true }
  consoleDevBypass: { enabled: true, roles: [admin] }
roles:
  admin: { servers: [shop, echo] }
  other: { servers: [walled] }
servers:
  - slug: shop
    kind: remote-http
    url: http://127.0.0.1:${upPort}/mcp
    entitlements: [admin]
  - slug: echo
    kind: builtin
    module: "./servers/echo.js"
    entitlements: [admin]
  - slug: walled
    kind: remote-http
    url: http://127.0.0.1:${upPort}/mcp
    entitlements: [other]
`);
  const env: NodeJS.ProcessEnv = {
    ALLOW_DEV_AUTH: "true",
    ADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP,
    STRAD_TOKENS: "[]",
  };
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
    secrets: {},
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => {
  server?.close();
  up?.close();
});

const get = (path: string, withCookie = true) =>
  fetch(`${baseUrl}${path}`, { headers: withCookie ? { cookie } : {} });

const call = (slug: string, body: unknown) =>
  fetch(`${baseUrl}/apps/${slug}/tools/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify(body),
  });

describe("pure units", () => {
  it("cspOrigin keeps an https origin and nothing that could add a directive", () => {
    expect(cspOrigin("https://images.craigslist.org")).toBe(
      "https://images.craigslist.org",
    );
    expect(cspOrigin("https://*.example.com:8443")).toBe(
      "https://*.example.com:8443",
    );
    for (const bad of [
      "https://a.example.com; script-src *",
      "https://a.example.com/path",
      "http://a.example.com",
      "https://localhost",
      "*",
      42,
    ]) {
      expect(cspOrigin(bad)).toBe(null);
    }
  });

  it("frameCsp sandboxes without allow-same-origin and connects nowhere", () => {
    const csp = frameCsp(["https://images.example.com"]);
    expect(csp).toMatch(/^sandbox allow-scripts /);
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("img-src data: blob: https://images.example.com");
  });

  it("reads the spec's _meta.ui fields, and the deprecated flat key", () => {
    expect(toolResourceUri({ ui: { resourceUri: "ui://a/b" } })).toBe(
      "ui://a/b",
    );
    expect(toolResourceUri({ "ui/resourceUri": "ui://a/b" })).toBe("ui://a/b");
    expect(toolResourceUri({ ui: { resourceUri: "https://x" } })).toBe(null);
    expect(toolVisibility(undefined)).toEqual(["model", "app"]);
    expect(toolVisibility({ ui: { visibility: ["app"] } })).toEqual(["app"]);
  });
});

/**
 * Runs the host page's inline script against a stub browser opened at `url`,
 * and returns what it framed plus a way to post from the frame. The script is
 * the one the server rendered, not a copy.
 */
function runHost(html: string, url: string) {
  // The bridge, not the head's service-worker registration.
  const script =
    [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1]!)
      .find((s) => s.includes("const slug =")) ?? "";
  const u = new URL(url);
  const location = { pathname: u.pathname, search: u.search, hash: u.hash };
  const posted: unknown[] = [];
  const contentWindow = {
    postMessage(m: unknown) {
      posted.push(m);
    },
  };
  const frame: Record<string, unknown> = {
    contentWindow,
    setAttribute() {},
    addEventListener() {},
  };
  const listeners: Record<string, (e: unknown) => void> = {};
  const replaced: string[] = [];
  const pushed: string[] = [];
  const go = (next: string) => {
    const n = new URL(next, new URL(location.pathname + location.search, u));
    Object.assign(location, {
      pathname: n.pathname,
      search: n.search,
      hash: n.hash,
      href: n.href,
    });
  };
  go(u.href);
  const userActivation = { isActive: true };
  vm.runInNewContext(script, {
    URL,
    URLSearchParams,
    location,
    navigator: { userActivation },
    document: {
      createElement: () => frame,
      body: { appendChild() {} },
    },
    window: {
      addEventListener: (t: string, f: (e: unknown) => void) => {
        listeners[t] = f;
      },
    },
    history: {
      state: null,
      replaceState: (_s: unknown, _t: string, next: string) => {
        replaced.push(next);
        go(next);
      },
      pushState: (_s: unknown, _t: string, next: string) => {
        pushed.push(next);
        go(next);
      },
    },
  });
  return {
    src: frame.src as string,
    replaced,
    pushed,
    posted,
    userActivation,
    /** The browser's Back or Forward, landing on `url`. */
    popTo(url: string) {
      go(url);
      listeners.popstate?.({});
    },
    notify(method: string, params: unknown) {
      listeners.message?.({
        source: contentWindow,
        data: { jsonrpc: "2.0", method, params },
      });
    },
  };
}

describe("the address bar hand-over (ADDRESS_JS)", () => {
  const fn = vm.runInNewContext(
    `${ADDRESS_JS}; ({ frameSrcFor, hostUrlFor })`,
    { URLSearchParams },
  ) as {
    frameSrcFor(base: string, search: string, hash: string): string;
    hostUrlFor(p: string, s: string, h: string, app: string): string;
  };
  const BASE = "/apps/shop/frame?uri=ui%3A%2F%2Fshop%2Fpage";

  it("forwards the query onto the frame, minus the host's uri", () => {
    expect(
      fn.frameSrcFor(
        BASE,
        "?uri=ui%3A%2F%2Fevil&updated=2026-09-20&keys=a,b",
        "",
      ),
    ).toBe(`${BASE}&updated=2026-09-20&keys=a%2Cb`);
    expect(fn.frameSrcFor(BASE, "?uri=ui%3A%2F%2Fevil", "")).toBe(BASE);
    expect(fn.frameSrcFor(BASE, "", "")).toBe(BASE);
  });

  it("never hands the console gate's token, or a bracketed uri, to the app", () => {
    expect(
      fn.frameSrcFor(
        BASE,
        "?token=sekrit&token%5B%5D=x&uri%5B%5D=ui%3A%2F%2Fevil&uri%5Ba%5D=b&tokens=1&a=1",
        "",
      ),
    ).toBe(`${BASE}&tokens=1&a=1`);
  });

  it("keeps the hash, after the query", () => {
    expect(fn.frameSrcFor(BASE, "?listing=k1", "#photos")).toBe(
      `${BASE}&listing=k1#photos`,
    );
    expect(fn.frameSrcFor(BASE, "", "#photos")).toBe(`${BASE}#photos`);
    expect(fn.frameSrcFor(BASE, "", "#")).toBe(BASE);
  });

  it("starts a query when the base has none", () => {
    expect(fn.frameSrcFor("/apps/shop/frame", "?a=1", "#h")).toBe(
      "/apps/shop/frame?a=1#h",
    );
  });

  it("mirrors an app's search onto the address bar, keeping only the host's uri", () => {
    expect(
      fn.hostUrlFor(
        "/apps/shop",
        "?uri=ui%3A%2F%2Fx&old=1",
        "#h",
        "?updated=2026-09-20",
      ),
    ).toBe("/apps/shop?uri=ui%3A%2F%2Fx&updated=2026-09-20#h");
    // An app cannot move the host onto another page through the mirror.
    expect(
      fn.hostUrlFor("/apps/shop", "", "", "uri=ui%3A%2F%2Fevil&keys=a"),
    ).toBe("/apps/shop?keys=a");
    expect(fn.hostUrlFor("/apps/shop", "?old=1", "", "")).toBe("/apps/shop");
    // Nor plant a sign-in token for the console gate to try on reload.
    expect(
      fn.hostUrlFor("/apps/shop", "", "", "token=x&token%5B%5D=y&keys=a"),
    ).toBe("/apps/shop?keys=a");
  });
});

describe("withBlankTarget", () => {
  it("lands after <head>, else after the doctype, else first", () => {
    expect(withBlankTarget("<html><head><title>x</title></head></html>")).toBe(
      '<html><head><base target="_blank"><title>x</title></head></html>',
    );
    expect(withBlankTarget("<!DOCTYPE html><p>x")).toBe(
      '<!DOCTYPE html><base target="_blank"><p>x',
    );
    expect(withBlankTarget("<p>x")).toBe('<base target="_blank"><p>x');
  });
});

describe("GET /apps/:server", () => {
  it("runs no tool when another site started the navigation", async () => {
    const res = await fetch(`${baseUrl}/apps/shop`, {
      headers: { cookie, "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("initialTool");
    expect(html).toContain("You followed a link from outside the console");
    // The way in is a same-origin link to the same URL.
    expect(html).toContain('class="open" href="/apps/shop"');
  });

  it("keeps a shared link's query on the way in, and its hash on the click", async () => {
    const res = await fetch(`${baseUrl}/apps/shop?updated=2026-09-20`, {
      headers: { cookie, "sec-fetch-site": "cross-site" },
    });
    const html = await res.text();
    expect(html).toContain('class="open" href="/apps/shop?updated=2026-09-20"');
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    const a = { hash: "" };
    vm.runInNewContext(script, {
      location: { hash: "#photos" },
      document: { querySelector: () => a },
    });
    expect(a.hash).toBe("#photos");
  });

  it("renders the host with the frame and the tool that declares the UI", async () => {
    const res = await get("/apps/shop");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(
      JSON.stringify(
        `/apps/shop/frame?uri=${encodeURIComponent("ui://shop/page")}`,
      ),
    );
    expect(html).toContain(
      '"sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox"',
    );
    // Nothing frames the host, and the host frames exactly its frame route.
    const host = new URL(baseUrl).host;
    expect(res.headers.get("content-security-policy")).toBe(
      `frame-ancestors 'none'; frame-src ${host}/apps/shop/frame`,
    );
    expect(html).toContain('const initialTool = "show"');
    // The page itself is never inlined into the console's origin.
    expect(html).not.toContain("hello from the app");
  });

  it("frames the app with the address bar's query (minus uri) and hash, and mirrors search back", async () => {
    const html = await (await get("/apps/shop")).text();
    const host = runHost(
      html,
      `${baseUrl}/apps/shop?uri=ui%3A%2F%2Fshop%2Fother&updated=2026-09-20&listing=k1#photos`,
    );
    expect(host.src).toBe(
      `/apps/shop/frame?uri=${encodeURIComponent("ui://shop/page")}&updated=2026-09-20&listing=k1#photos`,
    );
    host.notify("x-strad/search", { search: "?updated=2026-09-21" });
    expect(host.replaced).toEqual([
      "/apps/shop?uri=ui%3A%2F%2Fshop%2Fother&updated=2026-09-21#photos",
    ]);
    // Each mirror keeps the other's half of the address.
    host.notify("x-strad/hash", { hash: "floorplan" });
    host.notify("x-strad/search", { search: "keys=a" });
    // Anything but a string is ignored.
    host.notify("x-strad/search", { search: { toString: 1 } });
    expect(host.replaced.slice(1)).toEqual([
      "#floorplan",
      "/apps/shop?uri=ui%3A%2F%2Fshop%2Fother&keys=a#floorplan",
    ]);
  });

  it("makes a history entry for a route the app pushes, and hands Back's hash down", async () => {
    const html = await (await get("/apps/shop")).text();
    const host = runHost(html, `${baseUrl}/apps/shop?keys=a`);
    // Opening a listing: an entry, carrying the query.
    host.notify("x-strad/hash", { hash: "k1", push: true });
    expect(host.pushed).toEqual(["#k1"]);
    // The same route again — a re-statement, or the echo of a Back — is not
    // a second entry.
    host.notify("x-strad/hash", { hash: "k1", push: true });
    // Paging asks for no entry, and replaces.
    host.notify("x-strad/hash", { hash: "k2" });
    expect(host.pushed).toEqual(["#k1"]);
    expect(host.replaced).toEqual(["#k1", "#k2"]);
    // The app replaced its query since the first entry was made.
    host.notify("x-strad/search", { search: "?keys=b" });
    host.replaced.length = 0;
    host.posted.length = 0;
    // Back to the gallery: the app is told, and the address bar keeps the
    // app's current query rather than the older entry's.
    host.popTo(`${baseUrl}/apps/shop?keys=a`);
    expect(host.posted).toEqual([
      { jsonrpc: "2.0", method: "x-strad/hash", params: { hash: "" } },
    ]);
    expect(host.replaced).toEqual(["/apps/shop?keys=b"]);
    // The app follows and says where it is: already there, so no entry.
    host.notify("x-strad/hash", { hash: "", push: true });
    expect(host.pushed).toEqual(["#k1"]);
    // Forward: the restored hash goes down as it stands in the address bar.
    host.posted.length = 0;
    host.popTo(`${baseUrl}/apps/shop?keys=a#map/k%201`);
    expect(host.posted).toEqual([
      { jsonrpc: "2.0", method: "x-strad/hash", params: { hash: "map/k%201" } },
    ]);
  });

  it("drops the app's late report of a hash Back has moved past", async () => {
    const html = await (await get("/apps/shop")).text();
    const host = runHost(html, `${baseUrl}/apps/shop`);
    host.notify("x-strad/hash", { hash: "map", push: true });
    host.notify("x-strad/hash", { hash: "map/k 1", push: true });
    expect(host.pushed).toEqual(["#map", "#map/k 1"]);
    // Back twice, before the app has answered the first.
    host.popTo(`${baseUrl}/apps/shop#map`);
    host.popTo(`${baseUrl}/apps/shop`);
    host.replaced.length = 0;
    host.notify("x-strad/hash", { hash: "map", push: true });
    host.notify("x-strad/hash", { hash: "", push: true });
    expect(host.pushed).toEqual(["#map", "#map/k 1"]);
    expect(host.replaced).toEqual(["/apps/shop"]);
    // Caught up: the same hash is an ordinary step again.
    host.notify("x-strad/hash", { hash: "map", push: true });
    expect(host.pushed).toEqual(["#map", "#map/k 1", "#map"]);
    // An echo in another spelling of the hash sent down is still an echo.
    host.popTo(`${baseUrl}/apps/shop#map/k%201`);
    host.notify("x-strad/hash", { hash: "map/k 1", push: true });
    expect(host.pushed).toHaveLength(3);
  });

  it("pushes only for a step the person took, and only on push: true", async () => {
    const html = await (await get("/apps/shop")).text();
    const host = runHost(html, `${baseUrl}/apps/shop`);
    host.userActivation.isActive = false;
    host.notify("x-strad/hash", { hash: "k1", push: true });
    host.userActivation.isActive = true;
    host.notify("x-strad/hash", { hash: "k2", push: "true" });
    expect(host.pushed).toEqual([]);
    expect(host.replaced).toEqual(["#k1", "#k2"]);
  });

  it("frames the bare app when the address bar carries nothing", async () => {
    const html = await (await get("/apps/shop")).text();
    expect(runHost(html, `${baseUrl}/apps/shop`).src).toBe(
      `/apps/shop/frame?uri=${encodeURIComponent("ui://shop/page")}`,
    );
  });

  it("says so for a server that ships no app", async () => {
    const res = await get("/apps/echo");
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("ships no app");
  });

  it("refuses a slug the console identity is not entitled to", async () => {
    expect((await get("/apps/walled")).status).toBe(424);
  });

  it("is behind the console gate", async () => {
    const res = await get("/apps/shop", false);
    expect(res.status).not.toBe(200);
  });
});

describe("GET /apps/:server/frame", () => {
  it("serves the server's page in an opaque origin, naming only well-formed origins", async () => {
    const res = await get(
      `/apps/shop/frame?uri=${encodeURIComponent("ui://shop/page")}`,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(
      '<!doctype html><base target="_blank"><title>showcase</title><p>hello from the app</p>',
    );
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("https://images.example.com");
    expect(csp).not.toContain("evil.example.com");
    expect(csp).not.toContain("plain.example.com");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("is behind the console gate", async () => {
    expect((await get("/apps/shop/frame", false)).status).not.toBe(200);
  });
});

describe("POST /apps/:server/tools/call", () => {
  it("runs a tool on this slug and returns its result", async () => {
    const res = await call("shop", { tool: "act", arguments: {} });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      result: { structuredContent: unknown };
    };
    expect(body.ok).toBe(true);
    expect(body.result.structuredContent).toEqual({ ran: "act" });
  });

  it("lets the host's opening call through for a read-only UI tool, and nothing else", async () => {
    // Host-initiated per the spec, so visibility does not bind it.
    const opening = await call("shop", { tool: "model_ui", initial: true });
    expect(opening.status).toBe(200);
    // `initial` on a tool that declares no UI is not an opening call.
    called.length = 0;
    const res = await call("shop", { tool: "model_only", initial: true });
    expect(res.status).toBe(403);
    expect(called).not.toContain("model_only");
  });

  it("refuses a tool the server does not list", async () => {
    called.length = 0;
    const res = await call("shop", { tool: "not_a_tool" });
    expect(res.status).toBe(404);
    expect(called).toEqual([]);
  });

  it("does not treat an opening call with arguments as the host's", async () => {
    const res = await call("shop", {
      tool: "model_ui",
      initial: true,
      arguments: { anything: 1 },
    });
    expect(res.status).toBe(403);
  });

  it("refuses a tool whose visibility excludes app, before it runs", async () => {
    called.length = 0;
    const res = await call("shop", { tool: "model_only" });
    expect(res.status).toBe(403);
    expect(called).not.toContain("model_only");
  });

  it("pins a call to its own slug: another slug's name is not a way out", async () => {
    // `echo__whoami` is taken as a bare name ON `shop`, which lists no such
    // tool: refused before any upstream runs, and the echo builtin never runs.
    called.length = 0;
    const res = await call("shop", { tool: "echo__whoami" });
    expect(res.status).toBe(404);
    expect(called).toEqual([]);
  });

  it("demands JSON, which a cross-site form cannot send", async () => {
    const res = await fetch(`${baseUrl}/apps/shop/tools/call`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        cookie,
      },
      body: "tool=act",
    });
    expect(res.status).toBe(415);
  });
});

type Manifest = Record<string, unknown> & { name: string };
const manifestOf = async (path: string): Promise<Manifest> =>
  (await (await get(path, false)).json()) as Manifest;

describe("installing an app to a home screen", () => {
  it("/apps lists the slugs this identity may open whose tools declare a UI", async () => {
    const res = await get("/apps");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="/apps/shop"');
    // echo ships no app; walled is not this identity's.
    expect(html).not.toContain('href="/apps/echo"');
    expect(html).not.toContain("walled");
    expect(html).toContain('<nav class="mainnav"');
  });

  it("/apps is gated, so an anonymous caller learns no slug", async () => {
    const res = await get("/apps", false);
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("shop");
  });

  it("the host page links the app's own manifest and names the install", async () => {
    const html = await (await get("/apps/shop")).text();
    expect(html).toContain(
      '<link rel="manifest" href="/apps/shop/manifest.webmanifest?name=shop" />',
    );
    expect(html).toContain(
      '<meta name="apple-mobile-web-app-title" content="shop" />',
    );
    expect(html).toContain(
      '<link rel="apple-touch-icon" href="/pwa/icon-192.png" />',
    );
    expect(html).toContain('navigator.serviceWorker.register("/sw.js"');
  });

  it("the manifest is its own app — not the console's id — and opens straight into it", async () => {
    const res = await get(
      "/apps/shop/manifest.webmanifest?name=Shop%20Window",
      false,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain(
      "application/manifest+json",
    );
    const m = (await res.json()) as Record<string, unknown>;
    expect(m.id).toBe("/apps/shop");
    expect(m.id).not.toBe("/ui");
    expect(m.start_url).toBe("/apps/shop");
    expect(m.scope).toBe("/");
    expect(m.display).toBe("standalone");
    expect(m.name).toBe("Shop Window");
    expect(m.short_name).toBe("Shop Window");
    expect((m.icons as unknown[]).length).toBeGreaterThan(0);
  });

  it("the manifest looks nothing up: a slug that does not exist answers the same way", async () => {
    const real = await manifestOf("/apps/shop/manifest.webmanifest");
    const fake = await manifestOf("/apps/no-such-app/manifest.webmanifest");
    expect(real.name).toBe("shop");
    expect(fake.name).toBe("no-such-app");
    expect(Object.keys(fake).sort()).toEqual(Object.keys(real).sort());
    // A walled slug's manifest says nothing the path did not.
    const walled = await (
      await get("/apps/walled/manifest.webmanifest", false)
    ).text();
    expect(walled).not.toContain("127.0.0.1");
  });

  it("the manifest refuses a path outside the slug alphabet and strips markup from the name", async () => {
    expect(
      (await get("/apps/Bad_Slug/manifest.webmanifest", false)).status,
    ).toBe(404);
    const m = await manifestOf(
      `/apps/shop/manifest.webmanifest?name=${encodeURIComponent("<b>x</b>\n" + "y".repeat(100))}`,
    );
    expect(m.name).not.toMatch(/[<>\n]/);
    expect(m.name.length).toBeLessThanOrEqual(60);
  });
});
