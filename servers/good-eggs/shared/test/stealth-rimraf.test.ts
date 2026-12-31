import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * `puppeteer-extra-plugin-stealth` → `puppeteer-extra-plugin-user-data-dir` →
 * `rimraf` 3 → `glob` 7. The plugin makes a temporary browser profile before a
 * launch and removes it with rimraf when the browser disconnects.
 *
 * rimraf 3 is written against glob 7, and it calls `require("glob")` as a
 * function. A glob from 9 on is not callable, so an `overrides` entry that lifts
 * glob breaks rimraf's pattern path with an uncaught TypeError. This tree has no
 * such entry (strad's HACKS.md #194 says why none is needed), and the pattern
 * test below fails if one comes back.
 */
const pluginRequire = createRequire(
  createRequire(import.meta.url).resolve(
    "puppeteer-extra-plugin-user-data-dir/package.json",
  ),
);

type Rimraf = (
  path: string,
  options: { maxBusyTries: number },
  callback: (err: Error | null) => void,
) => void;

interface UserDataDirPlugin {
  beforeLaunch(options: { userDataDir?: string }): Promise<void>;
  onDisconnected(): Promise<void>;
  getDataFromPlugins(name?: string): unknown[];
}

describe("the stealth plugin's rimraf", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "stealth-rimraf-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("removes the temporary profile the plugin made, when the browser disconnects", async () => {
    const create = pluginRequire("puppeteer-extra-plugin-user-data-dir") as (
      options: object,
    ) => UserDataDirPlugin;
    const plugin = create({
      folderPath: root,
      files: [{ target: "Profile", file: "Preferences", contents: "{}" }],
    });
    plugin.getDataFromPlugins = () => [];

    const launch: { userDataDir?: string } = {};
    await plugin.beforeLaunch(launch);
    const profile = launch.userDataDir ?? "";
    expect(existsSync(join(profile, "Default", "Preferences"))).toBe(true);

    // The plugin does not wait for rimraf, so poll for the result.
    await plugin.onDisconnected();
    await expect
      .poll(() => existsSync(profile), { timeout: 10_000 })
      .toBe(false);
  });

  it("expands a pattern, which needs the glob rimraf was written against", async () => {
    // Checked first: rimraf's TypeError is thrown outside its callback, so without
    // this the failure would be a timeout.
    const glob = createRequire(pluginRequire.resolve("rimraf"))("glob") as unknown;
    expect(typeof glob).toBe("function");

    const rimraf = pluginRequire("rimraf") as Rimraf;
    for (const name of ["profile-a", "profile-b", "other"]) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, "Preferences"), "{}");
    }
    const err = await new Promise<Error | null>((resolve) =>
      rimraf(join(root, "profile-*"), { maxBusyTries: 4 }, resolve),
    );
    expect(err).toBeNull();
    expect(existsSync(join(root, "profile-a"))).toBe(false);
    expect(existsSync(join(root, "profile-b"))).toBe(false);
    expect(existsSync(join(root, "other"))).toBe(true);
  });
});
