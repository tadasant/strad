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
    const workflow = readFileSync(WORKFLOW, "utf8");
    const job = workflow.slice(
      workflow.indexOf("\n  bundle_image:\n"),
      workflow.indexOf("\n  verify_lockfile:\n"),
    );

    expect(job).toMatch(/^\s+cache-from: type=gha,scope=bundle$/m);
    // `push` on this workflow is `main` only; the other trigger is a pull request.
    expect(job.match(/^\s+cache-to: (.+)$/gm)?.map((l) => l.trim())).toEqual([
      "cache-to: ${{ github.event_name == 'push' && 'type=gha,mode=max,scope=bundle' || '' }}",
    ]);
  });
});
