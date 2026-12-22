import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `telegram` pins htmlparser2 6, which asks for domutils 2. No domutils before
 * 4.1.0 is patched, so the tree's root overrides it to `^4.1.0` (HACKS.md
 * #194). domutils 4 is ESM and htmlparser2 6 is CommonJS, so what can break is
 * the `require` itself, which would take the whole `telegram` package with it.
 */
const require = createRequire(import.meta.url);
const fromTelegram = createRequire(require.resolve("telegram"));

describe("domutils override under telegram's htmlparser2", () => {
  it("resolves a patched domutils", () => {
    const htmlparser2 = fromTelegram.resolve("htmlparser2");
    let dir = dirname(createRequire(htmlparser2).resolve("domutils"));
    while (!dir.endsWith(join("node_modules", "domutils"))) dir = dirname(dir);
    const { version } = JSON.parse(
      readFileSync(join(dir, "package.json"), "utf8"),
    ) as { version: string };
    const [major, minor] = version.split(".").map(Number);
    expect(major! > 4 || (major === 4 && minor! >= 1), version).toBe(true);

    const { DomUtils, parseDocument } = fromTelegram("htmlparser2");
    const doc = parseDocument("<div><p>a</p><p>b</p></div>");
    expect(DomUtils.getElementsByTagName("p", doc, true)).toHaveLength(2);
    expect(DomUtils.textContent(doc)).toBe("ab");
  });

  it("still parses Telegram's HTML through the library", () => {
    const { HTMLParser } = fromTelegram("./extensions/html");
    const [text, entities] = HTMLParser.parse('<b>hi</b> <a href="https://a.b">x</a>');
    expect(text).toBe("hi x");
    expect(entities.map((e: { className: string }) => e.className)).toEqual([
      "MessageEntityBold",
      "MessageEntityTextUrl",
    ]);
  });
});
