import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import type { Registry } from "../src/gateway/registry.ts";
import { MCP_APP_MIME, AppDiscovery } from "../src/ui/apps.ts";
import { appDisplayName, appPwaHead } from "../src/ui/pwa.ts";

/**
 * `AppDiscovery` (src/ui/apps.ts) — which slugs the `/apps` launcher lists —
 * against a stub registry, so the cache, the dedupe and both discovery tests
 * are visible without an upstream.
 */

type Stub = {
  tools?: Tool[];
  resources?: { uri: string; name: string; mimeType?: string }[];
  fail?: boolean;
};

function registryOf(stubs: Record<string, Stub>, calls: string[]): Registry {
  return {
    get(slug: string) {
      const stub = stubs[slug];
      if (!stub) return undefined;
      return {
        slug,
        listTools: async () => {
          calls.push(slug);
          if (stub.fail) throw new Error("down");
          return stub.tools ?? [];
        },
        listResources: stub.resources ? async () => stub.resources! : undefined,
      };
    },
  } as unknown as Registry;
}

const tool = (name: string, meta?: unknown): Tool =>
  ({
    name,
    inputSchema: { type: "object" },
    _meta: meta,
  }) as Tool;

describe("AppDiscovery", () => {
  it("finds an app by a tool's resourceUri, or by a listed app resource", async () => {
    const calls: string[] = [];
    const d = new AppDiscovery(
      registryOf(
        {
          byTool: {
            tools: [tool("show", { ui: { resourceUri: "ui://a/b" } })],
          },
          byResource: {
            tools: [tool("plain")],
            resources: [{ uri: "ui://a/b", name: "p", mimeType: MCP_APP_MIME }],
          },
          none: { tools: [tool("plain")] },
        },
        calls,
      ),
      new Map(),
    );
    const found = await d.scan(["byTool", "byResource", "none", "missing"]);
    expect(Object.fromEntries(found)).toEqual({
      byTool: "app",
      byResource: "app",
      none: "none",
      missing: "unreachable",
    });
  });

  it("does not count a tool the slug's policy denies", async () => {
    const d = new AppDiscovery(
      registryOf(
        { s: { tools: [tool("show", { ui: { resourceUri: "ui://a/b" } })] } },
        [],
      ),
      new Map([["s", { deny: new Set(["show"]) }]]),
    );
    expect((await d.scan(["s"])).get("s")).toBe("none");
  });

  it("keeps an answer, never keeps an unreachable one, and shares a probe in flight", async () => {
    const calls: string[] = [];
    const stubs: Record<string, Stub> = {
      up: { tools: [tool("show", { ui: { resourceUri: "ui://a/b" } })] },
      down: { fail: true },
    };
    const d = new AppDiscovery(registryOf(stubs, calls), new Map());
    await Promise.all([d.scan(["up", "down"]), d.scan(["up", "down"])]);
    expect(calls.sort()).toEqual(["down", "up"]);
    const again = await d.scan(["up", "down"]);
    expect(again.get("down")).toBe("unreachable");
    // `up` came from the cache; `down` was asked again.
    expect(calls.sort()).toEqual(["down", "down", "up"]);
  });
});

describe("the app's install name", () => {
  it("is escaped into the head and capped like the manifest's", () => {
    const head = appPwaHead({ slug: "x", name: 'a"b' + "&".repeat(80) });
    expect(head).not.toContain('a"b');
    expect(head).toContain('content="a&quot;b');
    const name = appDisplayName('a"b' + "&".repeat(80), "x");
    expect(name.length).toBe(60);
  });

  it("drops markup, control and format characters", () => {
    expect(appDisplayName("<i>x</i>‮​ y\n", "s")).toBe("ix/i y");
    expect(appDisplayName("", "s")).toBe("s");
    expect(appDisplayName(42, "s")).toBe("s");
  });
});
