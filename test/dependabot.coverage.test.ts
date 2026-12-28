import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * Every dependency tree in this repo is its own lockfile and its own image, so
 * Dependabot needs one `directories` entry per tree. A manifest without one is
 * a tree nobody proposes an update for, and nothing else would notice: the
 * Messenger bridge's go.mod sat outside the config from the day it landed.
 *
 * So this walks every tracked manifest, of every kind Dependabot could read,
 * and each is either listed in `.github/dependabot.yml` or excluded below with
 * the reason. The walk is over the git index, so a tree's node_modules cannot
 * answer for it.
 */

const ROOT = join(import.meta.dirname, "..");

const tracked = execFileSync("git", ["ls-files", "-z"], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
  .split("\0")
  .filter(Boolean);

const read = (file: string): string => readFileSync(join(ROOT, file), "utf8");

/** A file's directory the way dependabot.yml spells one. */
function dirOf(file: string): string {
  const dir = dirname(file);
  return dir === "." ? "/" : `/${dir}`;
}

const dirsOf = (match: (file: string) => boolean): string[] => [
  ...new Set(tracked.filter(match).map(dirOf)),
];

interface Update {
  "package-ecosystem": string;
  directory?: string;
  directories?: string[];
  groups?: Record<
    string,
    { patterns?: string[]; "update-types"?: string[]; "group-by"?: string }
  >;
}

const { updates } = parse(read(".github/dependabot.yml")) as {
  updates: Update[];
};

/** The directories one ecosystem lists, sorted, repeats kept so they show. */
function listed(ecosystem: string): string[] {
  return updates
    .filter((u) => u["package-ecosystem"] === ecosystem)
    .flatMap((u) => u.directories ?? (u.directory ? [u.directory] : []))
    .sort();
}

/** A manifest Dependabot is deliberately not pointed at, and why. */
const EXCLUDED: Record<string, string> = {
  "servers/messenger/bridge/third_party/mautrix-meta/go.mod":
    "a patched vendor copy, kept byte for byte as upstream's; the bridge's own go.mod decides every version that ships",
  ".agent-containers/devcontainer.json":
    "the devcontainers ecosystem updates `features` and this declares none",
};

/** Manifests of ecosystems nothing here uses, or uses with no dependency. */
const UNUSED =
  /(^|\/)(requirements[^/]*\.(txt|in)|pyproject\.toml|Pipfile(\.lock)?|poetry\.lock|uv\.lock|setup\.(py|cfg)|Gemfile(\.lock)?|Cargo\.(toml|lock)|composer\.json|pom\.xml|build\.gradle(\.kts)?|Podfile(\.lock)?|Package\.resolved|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|deno\.lock|mix\.exs|pubspec\.ya?ml|[^/]+\.csproj|[^/]+\.tf|\.terraform\.lock\.hcl|\.gitmodules|\.pre-commit-config\.yaml|devcontainer\.json)$/;

describe(".github/dependabot.yml", () => {
  it("lists every directory that holds a package-lock.json, and nothing else", () => {
    const trees = dirsOf((f) => basename(f) === "package-lock.json").sort();
    expect(trees.length).toBeGreaterThan(30);
    expect(listed("npm")).toEqual(trees);
  });

  it("has no package.json outside a tree with a lockfile", () => {
    const trees = listed("npm").map((d) => (d === "/" ? "" : `${d.slice(1)}/`));
    const stray = tracked.filter(
      (f) =>
        basename(f) === "package.json" &&
        !trees.some((t) => (t === "" ? f === "package.json" : f.startsWith(t))),
    );
    expect(stray).toEqual([]);
  });

  it("lists every directory that holds a Dockerfile, and nothing else", () => {
    const images = dirsOf(
      (f) =>
        /dockerfile|containerfile/i.test(basename(f)) &&
        !f.endsWith(".dockerignore"),
    ).sort();
    expect(images.length).toBeGreaterThan(5);
    expect(listed("docker")).toEqual(images);
  });

  it("lists every Go module that is not a vendor copy", () => {
    const modules = dirsOf(
      (f) => basename(f) === "go.mod" && !(f in EXCLUDED),
    ).sort();
    expect(modules).not.toEqual([]);
    expect(listed("gomod")).toEqual(modules);
  });

  it("has no override that would block an update of a direct dependency", () => {
    // npm refuses, with EOVERRIDE, a literal override of a package the same
    // manifest depends on directly, unless the two are spelled the same.
    // Dependabot installs an exact version, so they never are, and the
    // weekly run ends red. `"$name"` follows the direct dependency instead.
    const blocking = tracked
      .filter((f) => basename(f) === "package.json")
      .flatMap((f) => {
        const manifest = JSON.parse(read(f)) as Record<
          string,
          Record<string, string | { "."?: string }> | undefined
        >;
        const direct = new Set(
          [
            "dependencies",
            "devDependencies",
            "optionalDependencies",
            "peerDependencies",
          ].flatMap((field) => Object.keys(manifest[field] ?? {})),
        );
        return Object.entries(manifest.overrides ?? {}).flatMap(
          ([key, rule]) => {
            // An object's "." is the rule for the package itself. Without one
            // npm takes the key's range (`name@^1`), and a bare key has none:
            // it only reaches the packages below.
            const name = key.replace(/(?<=.)@.*$/, "");
            const spec =
              typeof rule === "string"
                ? rule
                : (rule["."] ?? key.slice(name.length + 1));
            return direct.has(name) && spec && spec !== "$" + name
              ? [`${f}: ${key} -> ${spec}`]
              : [];
          },
        );
      });
    expect(blocking).toEqual([]);
  });

  it("reads the workflows and the local actions", () => {
    expect(listed("github-actions")).toEqual(["/", "/.github/actions/*"]);
    // The glob is one level deep, so an action nested further is not read.
    const actions = tracked.filter((f) => /(^|\/)action\.ya?ml$/.test(f));
    expect(actions).not.toEqual([]);
    for (const f of actions) {
      expect(f).toMatch(/^\.github\/actions\/[^/]+\/action\.ya?ml$/);
    }
  });

  it("excludes nothing that is gone", () => {
    expect(Object.keys(EXCLUDED).filter((f) => !tracked.includes(f))).toEqual(
      [],
    );
  });

  it("has no manifest of an ecosystem it does not cover", () => {
    // A new one of these is a decision: add an `updates` entry for it here and
    // in dependabot.yml, or name it in EXCLUDED.
    expect(tracked.filter((f) => UNUSED.test(f) && !(f in EXCLUDED))).toEqual(
      [],
    );
  });

  it("has no dev container feature, which is why devcontainers is not listed", () => {
    expect(read(".agent-containers/devcontainer.json")).not.toContain(
      '"features"',
    );
  });

  it("has no Swift package that depends on another, which is why swift is not listed", () => {
    const swift = tracked.filter((f) => basename(f) === "Package.swift");
    expect(swift).not.toEqual([]);
    expect(swift.filter((f) => /\.package\(/.test(read(f)))).toEqual([]);
    const projects = tracked.filter((f) => f.endsWith("project.pbxproj"));
    expect(projects).not.toEqual([]);
    expect(
      projects.filter((f) => read(f).includes("XCRemoteSwiftPackageReference")),
    ).toEqual([]);
  });

  it("has no compose file that names an image, which is why docker-compose is not listed", () => {
    const compose = tracked.filter((f) =>
      /^(docker-)?compose[^/]*\.ya?ml$/.test(basename(f)),
    );
    expect(compose.filter((f) => /^\s+image:/m.test(read(f)))).toEqual([]);
  });

  it("keeps packages that must move together out of the one-PR-per-major group", () => {
    // The first group that matches a dependency takes it, so order is the rule.
    const npm = updates.find((u) => u["package-ecosystem"] === "npm");
    const majors = Object.entries(npm?.groups ?? {})
      .filter(([, g]) => g["update-types"]?.includes("major"))
      .map(([name]) => name);
    expect(majors).toEqual([
      "vitest-major",
      "opentelemetry-major",
      "npm-major",
    ]);
    expect(npm?.groups?.["vitest-major"]?.patterns).toEqual([
      "vitest",
      "@vitest/*",
    ]);
    expect(npm?.groups?.["opentelemetry-major"]?.patterns).toEqual([
      "@opentelemetry/*",
    ]);
    expect(npm?.groups?.["npm-major"]?.["group-by"]).toBe("dependency-name");
  });
});
