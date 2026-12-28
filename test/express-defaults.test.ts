import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import type { Express } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tokenStoreFromConfig } from "../src/auth/index.ts";
import { parseConfig } from "../src/config/load.ts";
import { Registry } from "../src/gateway/registry.ts";
import { createApp } from "../src/http/app.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";

/**
 * The three Express defaults strad does not take, asserted through the real app:
 * an undefined body, the simple query parser, and a log line that carries the
 * raw request body.
 */
const CANARY = "sk-live-CANARY-2c70be-DO-NOT-LOG";

const CONFIG = parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth:
  staticTokens: { enabled: true }
roles:
  admin: { servers: ["*"] }
servers:
  - slug: alpha
    kind: builtin
    module: "./servers/echo.js"
    entitlements: [admin]
`);

let app: Express;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const env: NodeJS.ProcessEnv = { STRAD_TOKENS: "[]" };
  const registry = await Registry.build({
    config: CONFIG,
    secrets: sharedSecretProviders(new EnvSecretProvider({})),
    mode: "core",
    env,
  });
  app = createApp({
    config: CONFIG,
    registry,
    tokenStore: await tokenStoreFromConfig(CONFIG, env),
    mode: "core",
    env,
  });
  // Express logs an unhandled error in every environment but "test".
  app.set("env", "production");
  app.all("/probe", (req, res) => {
    res.json({ body: req.body, servers: req.query.servers });
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => {
    server?.close(() => resolve());
  });
});

describe("Express defaults, through the real app", () => {
  it("answers a malformed body 400 and never logs the body", async () => {
    const errs = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{"value":"${CANARY}","padding":"${"x".repeat(80)}",}`,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(CANARY);

      // Express logs on a later turn than it answers.
      await vi.waitFor(() => expect(errs).toHaveBeenCalledOnce());
      const logged = errs.mock.calls[0]![0] as Error & { status?: number };
      expect(logged.status).toBe(400);
      expect(logged.stack).toBe("SyntaxError: the request body did not parse");
      expect(Object.keys(logged)).not.toContain("body");
      expect(inspect(logged, { depth: null, showHidden: true })).not.toContain(
        CANARY,
      );
    } finally {
      errs.mockRestore();
    }
  });

  it("never logs a malformed body short enough for the message to quote whole", async () => {
    const errs = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "[hunter2]",
      });
      // Express logs on a later turn than it answers.
      await vi.waitFor(() => expect(errs).toHaveBeenCalledOnce());
      expect(inspect(errs.mock.calls[0])).not.toContain("hunter2");
    } finally {
      errs.mockRestore();
    }
  });

  it("gives a route `{}` when there is no body, or one no parser takes", async () => {
    const none = await fetch(`${baseUrl}/probe`, { method: "POST" });
    expect(await none.json()).toMatchObject({ body: {} });
    const text = await fetch(`${baseUrl}/probe`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    expect(await text.json()).toMatchObject({ body: {} });
  });

  it("reads `?servers[]=` as the servers parameter, so it still narrows", async () => {
    const res = await fetch(`${baseUrl}/probe?servers[]=alpha&servers[]=beta`);
    expect(await res.json()).toMatchObject({ servers: ["alpha", "beta"] });
  });

  it("reads more repeats than there are slugs as one list", async () => {
    const slugs = Array.from({ length: 60 }, (_, i) => `s${i}`);
    const query = slugs.map((s) => `servers=${s}`).join("&");
    const res = await fetch(`${baseUrl}/probe?${query}`);
    expect(await res.json()).toMatchObject({ servers: slugs });
  });
});
