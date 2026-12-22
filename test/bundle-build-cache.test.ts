import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * What keeps the bundle image quick to build on a pull request. Losing either
 * half breaks nothing: every check stays green and every pull request gets
 * minutes slower, so both are asserted here.
 */

const DOCKERFILE = "servers/bundle/Dockerfile";
const WORKFLOW = ".github/workflows/ci.yml";

describe("the bundle image's build reuses what it can", () => {
  it("links every COPY in the final stage", () => {
    const dockerfile = readFileSync(DOCKERFILE, "utf8");
    const final = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    const copies = final.split("\n").filter((l) => /^COPY\s/.test(l));

    // Guard the guard: one COPY per baked tree at the least.
    expect(copies.length).toBeGreaterThanOrEqual(33);
    expect(
      copies.filter((l) => !l.startsWith("COPY --link ")),
      `${DOCKERFILE}: an unlinked COPY is keyed on the layer beneath it, so ` +
        `editing any tree above it rebuilds it and everything after it.`,
    ).toEqual([]);
  });

  it("reads the shared cache everywhere and writes it only from main", () => {
    const job = bundleJob();

    expect(job).toMatch(/^\s+cache-from: type=gha,scope=bundle$/m);
    // `push` on this workflow is `main` only; the other trigger is a pull request.
    expect(job.match(/^\s+cache-to: (.+)$/gm)?.map((l) => l.trim())).toEqual([
      "cache-to: ${{ github.event_name == 'push' && 'type=gha,mode=max,scope=bundle' || '' }}",
    ]);
  });

  it("pulls the Dockerfile's own base before building, in the daemon", () => {
    const job = bundleJob();
    const pull = job.indexOf(
      "- name: Pull the base image from its registry, and install",
    );
    const build = job.indexOf("- name: Build the bundle image");

    expect(pull).toBeGreaterThan(-1);
    expect(pull).toBeLessThan(build);
    // A pull into the daemon helps only a build that runs in the daemon.
    expect(job).toMatch(/^\s+driver: docker$/m);
    // And that driver ignores the cache, silently, without the containerd store.
    const check = job.indexOf(
      "- name: The docker daemon can read the build cache",
    );
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(build);
    expect(job).toContain("*io.containerd.snapshotter*)");

    // The step reads the reference with this expression, so exactly one line has
    // to match it, or the pull is of nothing and the build is quietly slow.
    expect(job).toContain("sed -n 's/^ARG PW=//p' servers/bundle/Dockerfile");
    const bases = readFileSync(DOCKERFILE, "utf8").match(/^ARG PW=\S+$/gm);
    expect(bases).toHaveLength(1);
  });
});

/** `ci.yml`'s `bundle_image` job, as text. */
function bundleJob(): string {
  const workflow = readFileSync(WORKFLOW, "utf8");
  return workflow.slice(
    workflow.indexOf("\n  bundle_image:\n"),
    workflow.indexOf("\n  verify_lockfile:\n"),
  );
}
