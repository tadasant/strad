/**
 * The app resource: listed, readable, named by get_day, and self-contained —
 * nothing loaded from the network, no storage, no HTML parsing of data.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { describe, expect, it } from "vitest";

import { APP_URI, MCP_APP_MIME, MemoryStore, appHtml, createMCPServer } from "../src/index.js";

async function client() {
  const created = createMCPServer({ version: "t", env: { DIET_TRACKER_STORE: "memory" }, store: new MemoryStore() });
  const server = new Server({ name: "t", version: "0" }, { capabilities: { tools: {}, resources: {} } });
  await created.registerHandlers(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "t", version: "0" });
  await c.connect(b);
  return c;
}

describe("the app resource", () => {
  it("is listed, and get_day names it (nested and flat keys)", async () => {
    const c = await client();
    const { resources } = await c.listResources();
    expect(resources).toEqual([expect.objectContaining({ uri: APP_URI, mimeType: MCP_APP_MIME })]);
    const { tools } = await c.listTools();
    const getDay = tools.find((t) => t.name === "get_day")!;
    expect(getDay._meta).toEqual({ ui: { resourceUri: APP_URI }, "ui/resourceUri": APP_URI });
    expect(getDay.annotations?.readOnlyHint).toBe(true);
    expect(tools.filter((t) => (t._meta as any)?.ui?.resourceUri).map((t) => t.name)).toEqual(["get_day"]);
    await c.close();
  });

  it("reads as one HTML document with pure.js inlined", async () => {
    const c = await client();
    const read = await c.readResource({ uri: APP_URI });
    const content = read.contents[0] as { uri: string; mimeType: string; text: string };
    expect(content.mimeType).toBe(MCP_APP_MIME);
    expect(content.text).toContain("const DietPure");
    expect(content.text).not.toContain("/*@@PURE@@*/");
    await expect(c.readResource({ uri: "ui://diet-tracker/other" })).rejects.toThrow(/Unknown resource/);
    await c.close();
  });

  it("loads nothing from the network, keeps no storage, and never parses data as HTML", () => {
    // Code only: the comments say what the page does NOT do, by name.
    const html = appHtml()
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(html).toContain("textContent");
    for (const banned of [/<script[^>]+src=/i, /<link[^>]+href=/i, /@import/, /url\(/, /\bfetch\(/, /XMLHttpRequest/, /WebSocket/, /localStorage/, /sessionStorage/, /indexedDB/, /document\.cookie/, /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\(/]) {
      expect(html, String(banned)).not.toMatch(banned);
    }
    // No URL outside comments but FatSecret's attribution link, which the
    // page hands the host to open (ui/open-link) and never loads itself, and
    // the SVG namespace, which createElementNS takes as a name, not a fetch.
    expect((html.match(/https?:\/\/[^\s"'`)]+/g) ?? []).sort()).toEqual(["http://www.w3.org/2000/svg", "https://platform.fatsecret.com"]);
  });
});
