import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * This tree's `package.json` overrides `glob` to `^14.0.6` (GHSA-c6wh-w8c3-cv3g),
 * under `puppeteer-extra-plugin-stealth` → `puppeteer-extra-plugin-user-data-dir`
 * → `rimraf` 3, which asks for `glob ^7`. Dependabot cannot make that move
 * itself, and a group job that cannot patch one dependency fails as a whole
 * (strad's HACKS.md #194). rimraf 3 calls glob only to expand a pattern, and
 * the plugin hands it a temporary profile directory. This drives that exact
 * call — the plugin's own `rimraf(dir, { maxBusyTries: 4 }, cb)` — against the
 * glob this lockfile resolves, so a glob that rimraf 3 cannot run on fails here
 * rather than as a profile directory left behind on every browser close.
 */
const pluginRequire = createRequire(
  createRequire(import.meta.url).resolve(
    "puppeteer-extra-plugin-user-data-dir/package.json",
  ),
);

describe("rimraf 3 on the overridden glob", () => {
  it("resolves glob 14 or later under the user-data-dir plugin's rimraf", () => {
    const rimrafRequire = createRequire(pluginRequire.resolve("rimraf"));
    const { version } = rimrafRequire("glob/package.json") as {
      version: string;
    };
    expect(Number(version.split(".")[0])).toBeGreaterThanOrEqual(14);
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
