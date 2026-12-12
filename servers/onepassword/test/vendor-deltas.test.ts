import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

/**
 * `shared/` is a PATCHED vendor copy of pulsemcp/mcp-servers (HACKS.md #194):
 * upstream declares `zod: ^3.25.76`, and every zod 3 is inside
 * GHSA-mrhx-c7xc-m3w5 (`< 4.6.6`), which no zod 3 release patches. strad
 * declares `^4.6.6`. A re-vendor that copies upstream's `package.json` back
 * over this one reverts that, and these fail.
 */
const shared = JSON.parse(readFileSync("shared/package.json", "utf8")) as {
  dependencies: Record<string, string>;
};

describe("strad's deltas to the vendored shared/", () => {
  it("declares a zod outside GHSA-mrhx-c7xc-m3w5", () => {
    expect(shared.dependencies.zod).toBe("^4.6.6");
  });

  it("resolves a zod outside GHSA-mrhx-c7xc-m3w5", () => {
    const require = createRequire(new URL("../shared/package.json", import.meta.url));
    const { version } = require("zod/package.json") as { version: string };
    const [major, minor, patch] = version.split(".").map(Number);
    expect(major).toBe(4);
    expect(minor * 1000 + patch).toBeGreaterThanOrEqual(6 * 1000 + 6);
  });
});
