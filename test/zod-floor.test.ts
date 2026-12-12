import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Every server tree under `servers/` declares a zod outside
 * GHSA-mrhx-c7xc-m3w5 (`< 4.6.6`), which no zod 3 release patches.
 *
 * Two reasons it is asserted here, at the repo root, and not per tree. Several
 * of these trees are vendor copies of pulsemcp/mcp-servers
 * (`servers/onepassword/shared`, `servers/pointsyeah/shared`,
 * `servers/fetchpet/shared`, `servers/bundle-api/upstream/*`) that declare
 * `^3.25.76` upstream, and a re-vendor that copies a `package.json` back puts
 * the advisory back. And a workspace member's `package.json` is a manifest of
 * its own to GitHub: an advisory on its declared range is a Dependabot
 * security job in a directory with no lockfile, which fails and pages #alerts
 * on every push to main (HACKS.md #194).
 */
const FLOOR = [4, 6, 6];

function lowest(range: string): number[] | undefined {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(range);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

function atLeast(v: number[], floor: number[]): boolean {
  for (let i = 0; i < 3; i++) {
    const a = v[i] ?? 0;
    const b = floor[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

const declaring = execFileSync("git", ["ls-files", "servers/**/package.json"], {
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean)
  .flatMap((file) => {
    const pkg = JSON.parse(readFileSync(file, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const range = pkg.dependencies?.zod ?? pkg.devDependencies?.zod;
    return range ? [[file, range] as const] : [];
  });

describe("zod floor under servers/", () => {
  it("finds the trees at all, so an empty walk cannot pass", () => {
    expect(declaring.length).toBeGreaterThan(15);
  });

  it("declares zod >= 4.6.6 in every package.json that declares it", () => {
    const off = declaring
      .filter(([, range]) => {
        const v = lowest(range);
        return !v || !atLeast(v, FLOOR);
      })
      .map(([file, range]) => `${file}: ${range}`);
    expect(off).toEqual([]);
  });
});
