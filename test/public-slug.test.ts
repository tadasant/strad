// Core tells a supplementary image which GATEWAY slug a request is for, in
// `x-strad-slug`. Several slugs can share one mount, so the path cannot say, and
// the bundle binds an upload link to the answer. It is core's word: neither a
// client's header nor a configured one can change it.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { PUBLIC_SLUG_HEADER as HOST_HEADER } from "../servers/bundle/host/src/public-slug.ts";
import { tokenStoreFromConfig } from "../src/auth/index.ts";
import { parseConfig } from "../src/config/load.ts";
import {
  PUBLIC_SLUG_HEADER,
  Registry,
  withPublicSlug,
} from "../src/gateway/registry.ts";
import { createApp } from "../src/http/app.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";

const open: Server[] = [];
afterEach(() => {
  while (open.length) open.pop()?.close();
});

const portOf = (server: Server): number => {
  const addr = server.address();
  if (typeof addr === "string" || !addr) throw new Error("no port");
  return addr.port;
};

describe("x-strad-slug", () => {
  it("is spelled the same at both ends", () => {
    expect(HOST_HEADER).toBe(PUBLIC_SLUG_HEADER);
  });

  it("replaces a configured header of the same name, in any case", () => {
    expect(withPublicSlug({ "X-Strad-Slug": "other", a: "b" }, "mine")).toEqual(
      { a: "b", "x-strad-slug": "mine" },
    );
  });

  it("names the slug on an upload, whatever the caller sent", async () => {
    const seen: IncomingMessage["headers"][] = [];
    const upstream = createServer((req, res) => {
      seen.push(req.headers);
      req.resume().on("end", () => res.end("{}"));
    });
    await new Promise<void>((resolve) => upstream.listen(0, resolve));
    open.push(upstream);

    const slug = (name: string) => `
  - slug: ${name}
    kind: supplementary-image
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /gmail
    entitlements: [admin]`;
    const config = parseConfig(`
version: 1
gateway: { name: strad, env: test }
auth: { staticTokens: { enabled: true } }
roles: { admin: { servers: ["*"] } }
bundles:
  - name: bundle
servers:${slug("gmail-rw")}${slug("gmail-rw-external")}
`);
    const env = {
      STRAD_TOKENS: "[]",
      STRAD_BUNDLE_URL_BUNDLE: `http://127.0.0.1:${portOf(upstream)}`,
    };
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
    });
    const core = await new Promise<Server>((resolve) => {
      const s = app.listen(0, () => resolve(s as unknown as Server));
    });
    open.push(core);

    for (const name of ["gmail-rw", "gmail-rw-external"]) {
      await fetch(`http://127.0.0.1:${portOf(core)}/mcp-upload/${name}/tok`, {
        method: "POST",
        headers: { "x-strad-slug": "someone-else" },
        body: "x",
      });
    }
    expect(seen.map((h) => h["x-strad-slug"])).toEqual([
      "gmail-rw",
      "gmail-rw-external",
    ]);
  });
});
