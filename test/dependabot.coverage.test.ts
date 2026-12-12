import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * Every dependency tree in this repo is its own lockfile and its own image, so
 * Dependabot needs one `directories` entry per lockfile. A tree added under
 * `servers/**` without a line in `.github/dependabot.yml` is a tree whose
 * advisories nobody is told about, and nothing else would notice.
 */

const ROOT = join(import.meta.dirname, "..");
// Dot-directories hold caches and tooling (`.git`, `.npm-cache`, `.claude`),
// never a tree this repo ships.
const SKIP = new Set(["node_modules", "dist"]);

function lockfileDirs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name) && !entry.name.startsWith(".")) {
        lockfileDirs(join(dir, entry.name), out);
      }
    } else if (entry.name === "package-lock.json") {
      const rel = relative(ROOT, dir);
      out.push(rel === "" ? "/" : `/${rel}`);
    }
  }
  return out;
}

describe(".github/dependabot.yml", () => {
  it("lists every directory that holds a package-lock.json, and nothing else", () => {
    const config = parse(
      readFileSync(join(ROOT, ".github/dependabot.yml"), "utf8"),
    ) as {
      updates: { "package-ecosystem": string; directories?: string[] }[];
    };
    const npm = config.updates.find((u) => u["package-ecosystem"] === "npm");
    expect(npm?.directories).toBeDefined();
    expect([...(npm?.directories ?? [])].sort()).toEqual(
      lockfileDirs(ROOT).sort(),
    );
  });
});
