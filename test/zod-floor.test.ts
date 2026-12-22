import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Every `package.json` in this repo that declares zod declares one outside
 * GHSA-mrhx-c7xc-m3w5 (`< 4.6.6`), which no zod 3 release patches.
 *
 * Two reasons it is asserted here, at the repo root, and not per tree. Several
 * of these trees are vendor copies of pulsemcp/mcp-servers
 * (`servers/onepassword/shared`, `servers/pointsyeah/shared`,
 * `servers/fetchpet/shared`, `servers/bundle-api/upstream/*`,
 * `images/bundle-google/vendor/*-shared`) that declare `^3.25.76` upstream,
 * and a re-vendor that copies a `package.json` back puts the advisory back.
 * And a workspace member's `package.json` is a manifest of its own to GitHub:
 * an advisory on its declared range is a Dependabot security job in a
 * directory with no lockfile, which fails and pages #alerts on every push to
 * main (HACKS.md #194).
 */
const FLOOR = [4, 6, 6];
const FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "overrides",
] as const;

/** The lowest version a range admits, or undefined when it is not one plain range. */
function lowest(range: string): number[] | undefined {
  if (range.includes("||") || /\s-\s/.test(range)) return undefined;
  const m = /^[\^~>=]*\s*(\d+)\.(\d+)\.(\d+)$/.exec(range.trim());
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

const declaring = execFileSync(
  "git",
  ["ls-files", "package.json", "**/package.json"],
  { encoding: "utf8" },
)
  .split("\n")
  .filter(Boolean)
  .flatMap((file) => {
    const pkg = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      Record<string, unknown> | undefined
    >;
    return FIELDS.flatMap((field) => {
      const range = pkg[field]?.zod;
      return typeof range === "string"
        ? [[`${file} (${field})`, range] as const]
        : [];
    });
  });

describe("zod floor, repo-wide", () => {
  it("finds the trees at all, so an empty walk cannot pass", () => {
    expect(declaring.length).toBeGreaterThan(20);
    const files = declaring.map(([where]) => where.split(" ")[0]);
    expect(files).toContain("package.json");
    expect(files).toContain("hostd/package.json");
  });

  it("declares one plain zod range at or above 4.6.6 everywhere it declares zod", () => {
    const off = declaring
      .filter(([, range]) => {
        const v = lowest(range);
        return !v || !atLeast(v, FLOOR);
      })
      .map(([where, range]) => `${where}: ${range}`);
    expect(off).toEqual([]);
  });

  it("rejects a range that also admits zod 3", () => {
    expect(lowest("^4.6.6 || ^3.25.0")).toBeUndefined();
    expect(lowest("^3.25.76")).toEqual([3, 25, 76]);
  });
});
