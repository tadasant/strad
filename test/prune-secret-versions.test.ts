import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `scripts/prune-secret-versions.sh` — the one-off backlog pass for
 * tadasant/strad#241 — against a stub `gcloud` on PATH that keeps secret state
 * on disk and records every `versions destroy`. No credential is involved.
 *
 * `:destroy` is irreversible, so the assertions are about what it must NOT
 * touch: the newest ENABLED version, anything above it, anything already
 * DESTROYED, a secret with no ENABLED version, and everything at all on a dry
 * run.
 */

const SCRIPT = resolve("scripts/prune-secret-versions.sh");

const STUB_GCLOUD = `#!/usr/bin/env bash
set -u
echo "gcloud $*" >> "$STUB_LOG"
[ "\${1:-}" = secrets ] || exit 2
shift; cmd="$1"; shift
proj=""; secret=""; positional=()
while [ $# -gt 0 ]; do
  case "$1" in
    --project) proj="$2"; shift 2 ;;
    --secret) secret="$2"; shift 2 ;;
    --format=*|--quiet) shift ;;
    *) positional+=("$1"); shift ;;
  esac
done
[ "$proj" = test-project ] || { echo "stub: wrong project '$proj'" >&2; exit 2; }
f() { echo "$STUB_STATE/$1.versions"; }
case "$cmd" in
  list)
    for x in "$STUB_STATE"/*.versions; do
      n=$(basename "$x" .versions)
      case " \${STUB_UNLABELLED:-} " in *" $n "*) printf '%s\\t\\n' "$n" ;; *) printf '%s\\tstrad\\n' "$n" ;; esac
    done ;;
  versions)
    case "\${positional[0]}" in
      list)
        name="\${positional[1]}"
        [ "\${STUB_FAIL_LIST:-}" = "$name" ] && { echo "ERROR: PERMISSION_DENIED" >&2; exit 1; }
        # Lowercase, as real gcloud prints it.
        sort -rn "$(f "$name")" | tr '[:upper:]' '[:lower:]' ;;
      destroy)
        v="\${positional[1]}"
        [ "\${STUB_FAIL_DESTROY:-}" = "$secret:$v" ] && { echo "ERROR: PERMISSION_DENIED" >&2; exit 1; }
        grep -q "^$v	DESTROYED" "$(f "$secret")" && { echo "ERROR: FAILED_PRECONDITION" >&2; exit 1; }
        awk -v v="$v" -F'\\t' -v OFS='\\t' '$1==v{$2="DESTROYED"}1' "$(f "$secret")" > "$(f "$secret").tmp" && mv "$(f "$secret").tmp" "$(f "$secret")"
        echo "$secret $v" >> "$STUB_DESTROYED" ;;
    esac ;;
esac
`;

type State = Record<string, [number, string][]>;

function run(state: State, args: string[], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "prune-sv-"));
  const bin = join(dir, "bin");
  const st = join(dir, "state");
  mkdirSync(bin);
  mkdirSync(st);
  writeFileSync(join(bin, "gcloud"), STUB_GCLOUD);
  chmodSync(join(bin, "gcloud"), 0o755);
  for (const [name, versions] of Object.entries(state)) {
    writeFileSync(
      join(st, `${name}.versions`),
      versions.map(([n, s]) => `${n}\t${s}\n`).join(""),
    );
  }
  const destroyedFile = join(dir, "destroyed");
  const r = spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      STUB_STATE: st,
      STUB_LOG: join(dir, "log"),
      STUB_DESTROYED: destroyedFile,
      ...env,
    },
  });
  const destroyed = existsSync(destroyedFile)
    ? readFileSync(destroyedFile, "utf8").trim().split("\n").sort()
    : [];
  const after = (name: string) =>
    readFileSync(join(st, `${name}.versions`), "utf8")
      .trim()
      .split("\n")
      .map((l) => l.split("\t"));
  return { ...r, destroyed, after };
}

const STATE: State = {
  // The refresh-token shape: one live version and a pile under it.
  rt: [
    [1, "ENABLED"],
    [2, "ENABLED"],
    [3, "DISABLED"],
    [4, "ENABLED"],
  ],
  // Already clean.
  clean: [[1, "ENABLED"]],
  // Partly cleaned; a destroyed version is not destroyed twice.
  partial: [
    [1, "DESTROYED"],
    [2, "ENABLED"],
    [3, "ENABLED"],
  ],
  // Newest is DISABLED: the keeper is the newest ENABLED, and nothing above it goes.
  "disabled-top": [
    [1, "ENABLED"],
    [2, "ENABLED"],
    [3, "DISABLED"],
  ],
  // Deliberately all disabled: no live version, so nothing is touched.
  dark: [
    [1, "DISABLED"],
    [2, "DISABLED"],
  ],
};

describe("prune-secret-versions.sh", () => {
  it("destroys nothing on a dry run, and says what it would do and what it costs", () => {
    const r = run(STATE, ["--project", "test-project"]);
    expect(r.status).toBe(0);
    expect(r.destroyed).toEqual([]);
    expect(r.stdout).toContain("rt: keep 4, would destroy 3: 1 2 3");
    expect(r.stdout).toContain("partial: keep 3, would destroy 1: 2");
    expect(r.stdout).toContain("disabled-top: keep 2, would destroy 1: 1");
    expect(r.stdout).toContain("dark: no ENABLED version; skipped");
    expect(r.stdout).toContain(
      "DRY RUN — test-project: 5 secrets, 12 billed versions, 5 superseded versions (~$0.01/day)",
    );
  });

  it("with --apply keeps the newest ENABLED version and destroys every live one below it", () => {
    const r = run(STATE, ["--project", "test-project", "--apply"]);
    expect(r.status).toBe(0);
    expect(r.destroyed).toEqual([
      "disabled-top 1",
      "partial 2",
      "rt 1",
      "rt 2",
      "rt 3",
    ]);
    expect(r.after("rt").at(-1)).toEqual(["4", "ENABLED"]);
    expect(r.after("disabled-top")).toContainEqual(["3", "DISABLED"]);
    expect(r.after("dark")).toEqual([
      ["1", "DISABLED"],
      ["2", "DISABLED"],
    ]);
    expect(r.stdout).toContain(
      "test-project: 5 secrets, 5 of 5 superseded versions destroyed, 0 failures. Billed versions: 12 before, 7 after.",
    );
  });

  it("is idempotent: a second pass finds nothing", () => {
    const first = run(STATE, ["--project", "test-project", "--apply"]);
    expect(first.status).toBe(0);
    const settled: State = Object.fromEntries(
      Object.keys(STATE).map((k) => [
        k,
        first.after(k).map(([n, s]) => [Number(n), s!] as [number, string]),
      ]),
    );
    const second = run(settled, ["--project", "test-project", "--apply"]);
    expect(second.status).toBe(0);
    expect(second.destroyed).toEqual([]);
  });

  it("keeps going past a failure, destroys nothing on a secret it could not list, and exits non-zero", () => {
    const r = run(STATE, ["--project", "test-project", "--apply"], {
      STUB_FAIL_LIST: "partial",
      STUB_FAIL_DESTROY: "rt:2",
    });
    expect(r.status).not.toBe(0);
    expect(r.destroyed).toEqual(["disabled-top 1", "rt 1", "rt 3"]);
    expect(r.stderr).toContain(
      "partial: could not list versions; nothing destroyed",
    );
    expect(r.stderr).toContain("rt: could not destroy version 2");
  });

  it("refuses to run without a project, including a trailing --project with no value", () => {
    for (const args of [[], ["--project"], ["--apply", "--project"]]) {
      const r = run(STATE, args);
      expect(r.status).toBe(2);
      expect(r.destroyed).toEqual([]);
    }
  });

  it("leaves a secret strad did not label alone unless told otherwise", () => {
    const r = run(STATE, ["--project", "test-project", "--apply"], {
      STUB_UNLABELLED: "rt",
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("rt: not labelled managed-by=strad; skipped");
    expect(r.destroyed).not.toContain("rt 1");
    expect(r.after("rt")).toHaveLength(4);
    expect(r.after("rt").every(([, st]) => st !== "DESTROYED")).toBe(true);

    const wide = run(
      STATE,
      ["--project", "test-project", "--apply", "--include-unlabelled"],
      { STUB_UNLABELLED: "rt" },
    );
    expect(wide.destroyed).toContain("rt 1");
  });

  it("with --prefix touches only secrets whose name starts with it", () => {
    const r = run(
      STATE,
      [
        "--project",
        "test-project",
        "--apply",
        "--include-unlabelled",
        "--prefix",
        "part",
      ],
      { STUB_UNLABELLED: "rt partial" },
    );
    expect(r.status).toBe(0);
    expect(r.destroyed).toEqual(["partial 2"]);
    expect(r.stdout).toContain("4 secrets not named part*; skipped");
    expect(r.stdout).toContain(
      "test-project: 1 secrets, 1 of 1 superseded versions destroyed, 0 failures. Billed versions: 2 before, 1 after.",
    );
  });
});
