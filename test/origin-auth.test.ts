import type { Request } from "express";
import type { Server } from "node:http";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { tokenStoreFromConfig } from "../src/auth/index.ts";
import { parseConfig } from "../src/config/load.ts";
import type { StradConfig } from "../src/config/schema.ts";
import { Registry } from "../src/gateway/registry.ts";
import { createApp } from "../src/http/app.ts";
import {
  originAuthBootNote,
  originAuthBootProblem,
  originAuthExempt,
  originAuthMode,
} from "../src/http/origin-auth.ts";
import {
  EnvSecretProvider,
  sharedSecretProviders,
} from "../src/secrets/provider/index.ts";
import { hostCsp } from "../src/ui/apps.ts";
import { bootRequirements } from "../src/ui/secret-status.ts";

/**
 * `gateway.originAuth` (src/http/origin-auth.ts), and the one console header
 * that was built from the request's `Host` rather than `gateway.publicUrl`
 * (`hostCsp`, src/ui/apps.ts). Both are what a gateway needs before it can sit
 * behind an edge proxy that rewrites `Host` to the platform's ingress name.
 */

const SECRET = "edge-secret-value-0123456789";

function config(originAuth: string): StradConfig {
  return parseConfig(`
version: 1
gateway:
  name: strad
  env: test
${originAuth}
auth:
  staticTokens: { enabled: true }
roles:
  admin: { servers: ["*"] }
servers: []
`);
}

const servers: Server[] = [];

async function boot(
  cfg: StradConfig,
  env: NodeJS.ProcessEnv,
  mode: "core" | "bundle" = "core",
): Promise<string> {
  const fullEnv = {
    STRAD_TOKENS: "[]",
    STRAD_INTERNAL_TOKEN: "internal-root",
    STRAD_BUNDLE: mode === "bundle" ? "b" : undefined,
    ...env,
  };
  const registry = await Registry.build({
    config: cfg,
    secrets: sharedSecretProviders(new EnvSecretProvider({})),
    mode,
    env: fullEnv,
  });
  const app = createApp({
    config: cfg,
    registry,
    tokenStore: tokenStoreFromConfig(cfg, fullEnv),
    mode,
    env: fullEnv,
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  servers.push(server);
  const addr = server.address();
  if (typeof addr === "string" || !addr) throw new Error("no port");
  return `http://127.0.0.1:${addr.port}`;
}

afterAll(() => {
  for (const s of servers) s.close();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Every stdout/stderr line the guard emitted, parsed. */
function captureEvents(): { lines: () => Record<string, unknown>[] } {
  const seen: string[] = [];
  const spy = (msg: unknown) => {
    if (typeof msg === "string") seen.push(msg);
  };
  vi.spyOn(console, "log").mockImplementation(spy);
  vi.spyOn(console, "error").mockImplementation(spy);
  return {
    lines: () =>
      seen
        .map((l) => {
          try {
            return JSON.parse(l) as Record<string, unknown>;
          } catch {
            return {};
          }
        })
        .filter((e) => e.evt === "gateway.origin_auth_failed"),
  };
}

describe("gateway.originAuth — config", () => {
  it("is absent by default, and the domain is attached by default", () => {
    const cfg = config("");
    expect(cfg.gateway.originAuth).toBeUndefined();
    expect(cfg.gateway.attachDomain).toBe(true);
    expect(originAuthMode(cfg, { STRAD_ORIGIN_SECRET: SECRET })).toBe("off");
  });

  it("defaults the header and leaves enforcement off", () => {
    const cfg = config("  originAuth: {}");
    expect(cfg.gateway.originAuth).toEqual({
      header: "x-strad-origin-auth",
      enforce: false,
    });
  });

  it("refuses a header name that is not an x- header", () => {
    expect(() => config("  originAuth: { header: authorization }")).toThrow(
      /x- header name/,
    );
  });

  it("is log mode with a secret, off without one, enforce whenever enforce is set", () => {
    const log = config("  originAuth: {}");
    expect(originAuthMode(log, { STRAD_ORIGIN_SECRET: SECRET })).toBe("log");
    expect(originAuthMode(log, {})).toBe("off");
    expect(originAuthMode(log, { STRAD_ORIGIN_SECRET: "  " })).toBe("off");
    const enforce = config("  originAuth: { enforce: true }");
    expect(originAuthMode(enforce, {})).toBe("enforce");
  });

  it("refuses to boot enforcing with no secret, and notes log mode with no secret", () => {
    const enforce = config("  originAuth: { enforce: true }");
    expect(originAuthBootProblem(enforce, {})).toMatch(/STRAD_ORIGIN_SECRET/);
    expect(
      originAuthBootProblem(enforce, { STRAD_ORIGIN_SECRET: SECRET }),
    ).toBeNull();
    const log = config("  originAuth: {}");
    expect(originAuthBootProblem(log, {})).toBeNull();
    expect(originAuthBootNote(log, {})).toEqual({
      evt: "gateway.origin_auth_unconfigured",
      key: "STRAD_ORIGIN_SECRET",
    });
    expect(originAuthBootNote(log, { STRAD_ORIGIN_SECRET: SECRET })).toBeNull();
    expect(originAuthBootNote(config(""), {})).toBeNull();
  });

  it("lists STRAD_ORIGIN_SECRET among the gateway's boot keys only when the config declares the check", () => {
    const names = (c: StradConfig) => bootRequirements(c).map((r) => r.name);
    expect(names(config(""))).not.toContain("STRAD_ORIGIN_SECRET");
    expect(names(config("  originAuth: {}"))).toContain("STRAD_ORIGIN_SECRET");
    expect(
      bootRequirements(config("  originAuth: {}")).find(
        (r) => r.name === "STRAD_ORIGIN_SECRET",
      )?.required,
    ).toBe(false);
  });

  it("exempts /healthz and the private-network /_strad/ routes only", () => {
    expect(originAuthExempt("/healthz")).toBe(true);
    expect(originAuthExempt("/_strad/params/x/Y")).toBe(true);
    expect(originAuthExempt("/_strad/reach/diet-tracker/mcp")).toBe(true);
    expect(originAuthExempt("/healthz/x")).toBe(false);
    expect(originAuthExempt("/mcp")).toBe(false);
    expect(originAuthExempt("/")).toBe(false);
    expect(originAuthExempt("/_stradx")).toBe(false);
  });
});

describe("gateway.originAuth — over HTTP", () => {
  it("changes nothing when unset, even with the secret in the environment", async () => {
    const base = await boot(config(""), { STRAD_ORIGIN_SECRET: SECRET });
    const events = captureEvents();
    const res = await fetch(`${base}/.well-known/oauth-protected-resource`);
    expect(res.status).not.toBe(403);
    const mcp = await fetch(`${base}/mcp`, { method: "POST" });
    expect(mcp.status).toBe(401);
    expect(events.lines()).toEqual([]);
  });

  it("log mode serves every request and logs the ones without the header, never the value", async () => {
    const base = await boot(config("  originAuth: {}"), {
      STRAD_ORIGIN_SECRET: SECRET,
    });
    const events = captureEvents();

    const missing = await fetch(`${base}/mcp`, { method: "POST" });
    expect(missing.status).toBe(401); // reached /mcp's own auth
    const wrong = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "x-strad-origin-auth": "not-the-secret" },
    });
    expect(wrong.status).toBe(401);
    const right = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "x-strad-origin-auth": SECRET },
    });
    expect(right.status).toBe(401);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);

    const lines = events.lines();
    expect(lines.map((l) => [l.reason, l.mode])).toEqual([
      ["missing", "log"],
      ["mismatch", "log"],
    ]);
    for (const l of lines) {
      expect(Object.keys(l).sort()).toEqual(["evt", "ip", "mode", "reason"]);
      expect(JSON.stringify(l)).not.toContain("not-the-secret");
      expect(JSON.stringify(l)).not.toContain(SECRET);
    }
  });

  it("enforce mode refuses a request without the right header with a 403", async () => {
    const base = await boot(config("  originAuth: { enforce: true }"), {
      STRAD_ORIGIN_SECRET: SECRET,
    });
    const events = captureEvents();

    for (const headers of [
      {} as Record<string, string>,
      { "x-strad-origin-auth": "" },
      { "x-strad-origin-auth": "not-the-secret" },
      { "x-strad-origin-auth": `${SECRET}x` },
      { "x-other": SECRET },
    ]) {
      const res = await fetch(`${base}/mcp`, { method: "POST", headers });
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).not.toContain("x-strad-origin-auth");
      expect(body).not.toContain(SECRET);
    }
    // Every route, not only /mcp.
    expect((await fetch(`${base}/`)).status).toBe(403);
    expect(
      (await fetch(`${base}/.well-known/oauth-protected-resource`)).status,
    ).toBe(403);

    // The right header goes on to the route's own answer.
    const ok = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "X-Strad-Origin-Auth": SECRET },
    });
    expect(ok.status).toBe(401);

    expect(events.lines().every((l) => l.mode === "enforce")).toBe(true);
  });

  it("enforce mode never checks /healthz or the private-network /_strad/ routes", async () => {
    const base = await boot(config("  originAuth: { enforce: true }"), {
      STRAD_ORIGIN_SECRET: SECRET,
    });
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true);
    // Reaches the route's own internal-token check, not the origin check.
    const params = await fetch(`${base}/_strad/presence`, { method: "POST" });
    expect(params.status).not.toBe(403);
  });

  it("checks every spelling of a path that is not exactly an exempt one", async () => {
    const base = await boot(config("  originAuth: { enforce: true }"), {
      STRAD_ORIGIN_SECRET: SECRET,
    });
    captureEvents();
    for (const path of [
      "/%5Fstrad/presence",
      "/_STRAD/presence",
      "//_strad/presence",
      "/healthz/",
      "/HEALTHZ",
      "/healthzx",
    ]) {
      const res = await fetch(`${base}${path}`);
      expect([path, res.status]).toEqual([path, 403]);
    }
    for (const method of ["HEAD", "OPTIONS", "DELETE"]) {
      const res = await fetch(`${base}/mcp`, { method });
      expect([method, res.status]).toEqual([method, 403]);
    }
    expect((await fetch(`${base}/healthz?x=1`)).status).toBe(200);
  });

  it("compares against the trimmed secret, so a seeded trailing newline does not refuse the edge", async () => {
    const base = await boot(config("  originAuth: { enforce: true }"), {
      STRAD_ORIGIN_SECRET: `${SECRET}\n`,
    });
    captureEvents();
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "x-strad-origin-auth": SECRET },
    });
    expect(res.status).toBe(401);
  });

  it("honours a custom header name", async () => {
    const base = await boot(
      config("  originAuth: { header: x-edge-proof, enforce: true }"),
      { STRAD_ORIGIN_SECRET: SECRET },
    );
    captureEvents();
    expect(
      (
        await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { "x-strad-origin-auth": SECRET },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { "x-edge-proof": SECRET },
        })
      ).status,
    ).toBe(401);
  });

  it("enforcing with no secret refuses every checked request rather than none", async () => {
    const base = await boot(config("  originAuth: { enforce: true }"), {});
    captureEvents();
    expect(
      (
        await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { "x-strad-origin-auth": "anything" },
        })
      ).status,
    ).toBe(403);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });

  it("is not installed on a bundle, which has no public ingress", async () => {
    const base = await boot(
      config("  originAuth: { enforce: true }"),
      { STRAD_ORIGIN_SECRET: SECRET },
      "bundle",
    );
    const res = await fetch(`${base}/mcp`, { method: "POST" });
    expect(res.status).not.toBe(403);
  });
});

describe("hostCsp — the app host's frame-src", () => {
  const req = (host: string | undefined) =>
    ({ get: (h: string) => (h === "host" ? host : undefined) }) as Request;

  it("names gateway.publicUrl's origin when it is set, with the request Host beside it", () => {
    expect(
      hostCsp(
        req("strad-prod-xxxx.ondigitalocean.app"),
        "shop",
        "https://gateway.example.com",
      ),
    ).toBe(
      "frame-ancestors 'none'; frame-src https://gateway.example.com/apps/shop/frame strad-prod-xxxx.ondigitalocean.app/apps/shop/frame",
    );
    // The same host twice is listed once.
    expect(
      hostCsp(
        req("Gateway.example.com"),
        "shop",
        "https://gateway.example.com",
      ),
    ).toBe(
      "frame-ancestors 'none'; frame-src https://gateway.example.com/apps/shop/frame",
    );
    // A Host that is not a plain host[:port] adds nothing beside publicUrl.
    expect(
      hostCsp(
        req("evil.example; script-src *"),
        "shop",
        "https://gateway.example.com",
      ),
    ).toBe(
      "frame-ancestors 'none'; frame-src https://gateway.example.com/apps/shop/frame",
    );
    expect(
      hostCsp(req(undefined), "shop", "https://gateway.example.com/"),
    ).toBe(
      "frame-ancestors 'none'; frame-src https://gateway.example.com/apps/shop/frame",
    );
  });

  it("falls back to the request Host without a publicUrl", () => {
    expect(hostCsp(req("localhost:8080"), "shop")).toBe(
      "frame-ancestors 'none'; frame-src localhost:8080/apps/shop/frame",
    );
    expect(hostCsp(req("evil.example; script-src *"), "shop")).toBe(
      "frame-ancestors 'none'; frame-src 'none'",
    );
    // A publicUrl that is not http(s) is ignored, not trusted.
    expect(hostCsp(req("localhost:8080"), "shop", "ftp://x.example")).toBe(
      "frame-ancestors 'none'; frame-src localhost:8080/apps/shop/frame",
    );
  });
});
