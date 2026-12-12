import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * This tree's `package.json` overrides `glob` to `^14.0.6` (GHSA-c6wh-w8c3-cv3g)
 * under `puppeteer-extra-plugin-stealth` → `puppeteer-extra-plugin-user-data-dir`
 * → `rimraf` 3, which asks for `glob ^7`. No glob 7 is patched, so Dependabot
 * cannot make the move itself, and a group job that cannot patch one dependency
 * fails as a whole (strad's HACKS.md #194).
 *
 * glob 14 is not what rimraf 3 was written against. `hasMagic` and `glob.sync`
 * still work, but `require("glob")` is no longer callable, so rimraf 3's async
 * pattern path throws an uncaught TypeError for a MISSING path containing `*`,
 * `?` or `[…]`. The plugin never takes that path: it removes the directory it
 * made with `mkdtemp(os.tmpdir() + "/puppeteer_dev_profile-")`, whose suffix is
 * alphanumeric, so `hasMagic` is false and glob is never called. These tests
 * hold exactly that: the resolved glob, `hasMagic` on the plugin's path, and the
 * plugin's own `rimraf(dir, { maxBusyTries: 4 }, cb)` call.
 */
const pluginRequire = createRequire(
  createRequire(import.meta.url).resolve(
    "puppeteer-extra-plugin-user-data-dir/package.json",
  ),
);
const rimrafRequire = createRequire(pluginRequire.resolve("rimraf"));

function atLeast(version: string, floor: number[]): boolean {
  const v = version.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const a = v[i] ?? 0;
    const b = floor[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

describe("rimraf 3 on the overridden glob", () => {
  it("resolves a patched glob (>= 14.0.6) under the plugin's rimraf", () => {
    const { version } = rimrafRequire("glob/package.json") as {
      version: string;
    };
    expect(atLeast(version, [14, 0, 6])).toBe(true);
  });

  it("sees no pattern in the plugin's profile path, so rimraf never calls glob()", () => {
    const glob = rimrafRequire("glob") as {
      hasMagic: (p: string, o?: object) => boolean;
    };
    expect(typeof glob.hasMagic).toBe("function");
    expect(glob.hasMagic(join(tmpdir(), "puppeteer_dev_profile-"))).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "puppeteer_dev_profile-"));
    expect(glob.hasMagic(dir, { nosort: true, silent: true })).toBe(false);
  });

  it("removes a profile directory the way the plugin does, and calls back", async () => {
    const rimraf = pluginRequire("rimraf") as (
      p: string,
      o: { maxBusyTries: number },
      cb: (err: Error | null) => void,
    ) => void;
    const dir = mkdtempSync(join(tmpdir(), "puppeteer_dev_profile-"));
    mkdirSync(join(dir, "Default"));
    writeFileSync(join(dir, "Default", "Preferences"), "{}");
    const err = await new Promise<Error | null>((resolve) =>
      rimraf(dir, { maxBusyTries: 4 }, resolve),
    );
    expect(err).toBeNull();
    expect(existsSync(dir)).toBe(false);
  });
});
