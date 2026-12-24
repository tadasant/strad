// `POST /mcp-webhook/<slug>`: a provider's own webhook, through core, to the
// mount that can check its signature. Core authenticates nobody here, so what
// is under test is how little it lets through: the slugs that opted in, one
// path, the exact bytes, and a few named headers.
import express from "express";
import { randomBytes } from "node:crypto";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  webhookHandlers,
  type WebhookOutcome,
  type WebhookRequest,
} from "../servers/bundle/host/src/webhook-route.ts";
import { tokenStoreFromConfig } from "../src/auth/index.ts";
import { parseConfig } from "../src/config/load.ts";
import { Registry } from "../src/gateway/registry.ts";
import { createApp } from "../src/http/app.ts";
import { MAX_WEBHOOK_BYTES } from "../src/http/inbound-webhook.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";

const open: Server[] = [];
afterEach(() => {
  for (const s of open.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0);
  open.push(server);
  await new Promise((r) => server.once("listening", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The bundle host's own route behind a real core. */
async function gateway(
  receive: (r: WebhookRequest) => WebhookOutcome = () => ({
    status: 200,
    body: { ok: true },
  }),
) {
  const seen: { url: string; headers: Record<string, unknown> }[] = [];
  const bundle = express();
  bundle.use((req, _res, next) => {
    seen.push({ url: req.originalUrl, headers: req.headers });
    next();
  });
  for (const mount of ["linear", "slack"])
    bundle.post(`/${mount}/webhook`, ...webhookHandlers(mount, receive));
  const bundleUrl = await listen(bundle);

  const config = parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth: { staticTokens: { enabled: true } }
roles: { admin: { servers: ["*"] } }
bundles:
  - name: bundle
servers:
  - slug: linear
    kind: supplementary-image
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /linear
    entitlements: [admin]
    inboundWebhook: true
  - slug: slack
    kind: supplementary-image
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /slack
    entitlements: [admin]
`);
  const env = {
    STRAD_TOKENS: "[]",
    STRAD_INTERNAL_TOKEN: "internal-token",
    STRAD_BUNDLE_URL_BUNDLE: bundleUrl,
  };
  const registry = await Registry.build({
    config,
    secrets: sharedSecretProviders(new EnvSecretProvider({})),
    mode: "core",
    env,
  });
  const core = await listen(
    createApp({
      config,
      registry,
      tokenStore: tokenStoreFromConfig(config, env),
      mode: "core",
      env,
    }),
  );
  return { core, seen };
}

describe("/mcp-webhook", () => {
  it("hands the mount the exact bytes and the signature, and relays its answer", async () => {
    const got: { body: Buffer; signature?: string | undefined }[] = [];
    const { core, seen } = await gateway(({ body, header }) => {
      got.push({ body, signature: header("linear-signature") });
      return { status: 403, body: { error: "Bad signature." } };
    });
    // Not JSON, not even text: nothing on the way may parse or re-encode it.
    const sent = Buffer.concat([
      Buffer.from('{ "a" :1}\r\n'),
      randomBytes(100_000),
    ]);
    const res = await fetch(`${core}/mcp-webhook/linear?x=1`, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "linear-signature": "abc",
        authorization: "Bearer a-strangers",
        "x-strad-slug": "slack",
        "x-other": "dropped",
      },
      body: sent,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Bad signature." });
    expect(got).toHaveLength(1);
    expect(got[0]!.body.equals(sent)).toBe(true);
    expect(got[0]!.signature).toBe("abc");
    expect(seen[0]!.url).toBe("/linear/webhook");
    expect(seen[0]!.headers).toMatchObject({ "x-strad-slug": "linear" });
    expect(seen[0]!.headers.authorization).not.toBe("Bearer a-strangers");
    expect(seen[0]!.headers["x-other"]).toBeUndefined();
  });

  it("hands on what GitHub says in headers, each by name", async () => {
    const { core, seen } = await gateway();
    const github = {
      "x-hub-signature-256": "sha256=abc",
      "x-github-event": "issues",
      "x-github-delivery": "guid",
    };
    await fetch(`${core}/mcp-webhook/linear`, {
      method: "POST",
      headers: {
        ...github,
        "x-hub-signature": "sha1=abc",
        "x-github-hook-id": "1",
      },
      body: "{}",
    });
    expect(seen[0]!.headers).toMatchObject(github);
    expect(seen[0]!.headers["x-hub-signature"]).toBeUndefined();
    expect(seen[0]!.headers["x-github-hook-id"]).toBeUndefined();
  });

  it("is a 404 for a slug that did not opt in, one that does not exist, and any other path or verb", async () => {
    const { core, seen } = await gateway();
    const post = async (path: string, method = "POST") =>
      (
        await fetch(`${core}${path}`, {
          method,
          ...(method === "POST" ? { body: "{}" } : {}),
        })
      ).status;
    expect(await post("/mcp-webhook/slack")).toBe(404);
    expect(await post("/mcp-webhook/nope")).toBe(404);
    expect(await post("/mcp-webhook/linear/upload")).toBe(404);
    expect(await post("/mcp-webhook/linear%2F..%2Fslack")).toBe(404);
    expect(await post("/mcp-webhook/linear", "GET")).toBe(404);
    expect(seen).toEqual([]);
  });

  it("refuses a body over the limit, declared or not, and a compressed one", async () => {
    const { core, seen } = await gateway();
    const big = Buffer.alloc(MAX_WEBHOOK_BYTES + 1);
    const chunked = await new Promise<number | undefined>((resolve) => {
      const req = request(
        `${core}/mcp-webhook/linear`,
        { method: "POST", headers: { "transfer-encoding": "chunked" } },
        (res) => resolve(res.resume().statusCode),
      );
      req.on("error", () => {});
      req.end(big);
    });
    expect(chunked).toBe(413);
    const zipped = await fetch(`${core}/mcp-webhook/linear`, {
      method: "POST",
      headers: { "content-encoding": "gzip" },
      body: gzipSync("{}"),
    });
    expect(zipped.status).toBe(415);
    expect(seen).toEqual([]);
    const most = await fetch(`${core}/mcp-webhook/linear`, {
      method: "POST",
      body: big.subarray(0, MAX_WEBHOOK_BYTES),
    });
    expect(most.status).toBe(200);
  });

  it("an empty body reaches the mount empty, and is the mount's to refuse", async () => {
    let bytes = -1;
    const { core } = await gateway(({ body }) => {
      bytes = body.length;
      return { status: 403, body: {} };
    });
    const res = await fetch(`${core}/mcp-webhook/linear`, { method: "POST" });
    expect(res.status).toBe(403);
    expect(bytes).toBe(0);
  });

  it("answers a mount it cannot reach with a 502 that says nothing about why", async () => {
    const { core } = await gateway();
    // The bundle is the first server opened; core is the second.
    open[0]!.closeAllConnections();
    open.shift()!.close();
    const res = await fetch(`${core}/mcp-webhook/linear`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "webhook_not_delivered" });
  });
});
