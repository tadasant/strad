#!/usr/bin/env bash
# Destroy every superseded Secret Manager version in one project, keeping the
# newest ENABLED version of each secret. A DRY RUN unless --apply is given.
#
#   scripts/prune-secret-versions.sh --project strad-secrets-prod            # dry run
#   scripts/prune-secret-versions.sh --project strad-secrets-prod --apply    # destroy
#
# Only secrets labelled `managed-by=strad` are touched — the label strad's own
# create() writes. Anything else in the project is listed as skipped, because
# its reader may pin a numbered version. `--include-unlabelled` widens the pass
# to every secret in the project, for one created before strad labelled them.
# `--prefix <p>` narrows the pass to secrets whose name starts with <p>, so a
# project shared with other systems is only touched where the readers are known.
#
# Why it exists: a rotate added a version and never destroyed the one it
# replaced (tadasant/strad#241), and Secret Manager bills every version that is
# not DESTROYED, disabled ones included. The rotate paths prune after every add
# now (`supersededSecretVersions` in src/secrets/parameters/write-rules.ts), ten
# versions per rotate, so a secret that keeps rotating clears its own backlog.
# This is for the rest: one
# pass over what had piled up before that, and over secrets that never rotate.
#
# The rule is the one the rotate paths apply, from the listing's side: keep the
# greatest-numbered ENABLED version and destroy every version numbered BELOW it
# that is not already DESTROYED. Every strad `__REF__` reads `versions/latest`,
# the most recently created version, which is never below the keeper. Nothing
# above it is touched, so a rotate that lands while this runs keeps its version
# and prunes this run's keeper itself. A secret with no ENABLED version is
# skipped: somebody disabled it on purpose, and there is no live version to keep.
#
# Idempotent: a second run finds nothing to do. `:destroy` is irreversible, so
# read the dry run first. Needs `secretmanager.secrets.list`,
# `secretmanager.versions.list` and, for --apply, `secretmanager.versions.destroy`
# on the project — run it as a human with those, not as strad.
#
# No secret value is read or printed: the listing carries names and states only.
set -uo pipefail

project=""
apply=0
unlabelled=0
prefix=""
usage() { echo "usage: $0 --project <gcp-project> [--apply] [--include-unlabelled] [--prefix <name-prefix>]" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --project) [ $# -ge 2 ] || usage; project="$2"; shift 2 ;;
    --project=*) project="${1#--project=}"; shift ;;
    --apply) apply=1; shift ;;
    --include-unlabelled) unlabelled=1; shift ;;
    --prefix) [ $# -ge 2 ] || usage; prefix="$2"; shift 2 ;;
    --prefix=*) prefix="${1#--prefix=}"; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$project" ] || usage

if ! roster=$(gcloud secrets list --project "$project" \
    --format='value(name.basename(),labels.managed-by)'); then
  echo "could not list the secrets in $project" >&2
  exit 1
fi
if [ -n "$prefix" ]; then
  outside=$(printf '%s\n' "$roster" | awk -F'\t' -v p="$prefix" 'NF && index($1, p) != 1' | wc -l | tr -d ' ')
  roster=$(printf '%s\n' "$roster" | awk -F'\t' -v p="$prefix" 'NF && index($1, p) == 1')
  echo "$outside secrets not named $prefix*; skipped"
fi
secrets=$(printf '%s\n' "$roster" | awk -F'\t' -v all="$unlabelled" 'NF && ($2 == "strad" || all == 1) { print $1 }')
printf '%s\n' "$roster" | awk -F'\t' -v all="$unlabelled" \
  'NF && $2 != "strad" && all != 1 { print $1 ": not labelled managed-by=strad; skipped" }'

scanned=0
billed=0
superseded=0
destroyed=0
failed=0
for s in $secrets; do
  scanned=$((scanned + 1))
  if ! listing=$(gcloud secrets versions list "$s" --project "$project" \
      --format='value(name.basename(),state)'); then
    echo "$s: could not list versions; nothing destroyed" >&2
    failed=$((failed + 1))
    continue
  fi
  # gcloud prints the state in lowercase (`enabled`) while the API's enum is
  # uppercase; compare on one spelling.
  listing=$(printf '%s\n' "$listing" | tr '[:lower:]' '[:upper:]')
  here_billed=$(printf '%s\n' "$listing" | awk -F'\t' '$1 ~ /^[0-9]+$/ && $2 != "DESTROYED"' | wc -l | tr -d ' ')
  billed=$((billed + here_billed))
  keep=$(printf '%s\n' "$listing" | awk -F'\t' '$1 ~ /^[0-9]+$/ && $2 == "ENABLED" { print $1 }' | sort -n | tail -1)
  if [ -z "$keep" ]; then
    echo "$s: no ENABLED version; skipped"
    continue
  fi
  doomed=$(printf '%s\n' "$listing" | awk -F'\t' -v k="$keep" \
    '$1 ~ /^[0-9]+$/ && $1 + 0 < k + 0 && $2 != "DESTROYED" { print $1 }' | sort -n)
  [ -n "$doomed" ] || continue
  count=$(printf '%s\n' "$doomed" | wc -l | tr -d ' ')
  superseded=$((superseded + count))
  if [ "$apply" -eq 0 ]; then
    echo "$s: keep $keep, would destroy $count: $(echo $doomed)"
    continue
  fi
  here=0
  for v in $doomed; do
    if gcloud secrets versions destroy "$v" --secret "$s" --project "$project" --quiet >/dev/null; then
      destroyed=$((destroyed + 1))
      here=$((here + 1))
    else
      echo "$s: could not destroy version $v" >&2
      failed=$((failed + 1))
    fi
  done
  echo "$s: keep $keep, destroyed $here of $count"
done

# $0.06 per version per month (Secret Manager list price), as a daily figure.
dollars_per_day=$(awk -v n="$superseded" 'BEGIN { printf "%.2f", n * 0.06 / 30 }')
# The census: versions not DESTROYED (what Secret Manager bills) against the
# secret count. A project with no backlog has one per secret.
if [ "$apply" -eq 0 ]; then
  echo "DRY RUN — $project: $scanned secrets, $billed billed versions, $superseded superseded versions (~\$${dollars_per_day}/day). Re-run with --apply to destroy them."
else
  echo "$project: $scanned secrets, $destroyed of $superseded superseded versions destroyed, $failed failures. Billed versions: $billed before, $((billed - destroyed)) after."
fi
[ "$failed" -eq 0 ]
