#!/usr/bin/env bash
# Refuse commits that carry private names before they reach the public fork.
# Every commit in <range> (author, message, file paths, and every added or
# removed line) is matched case-insensitively against the extended regular
# expressions in the home's private config/fork-denylist: one pattern per line,
# blank lines and lines starting with # ignored. A home with no denylist has
# nothing to check against, so it passes silently.
# The matched text is never printed: a refusal names the commit and the
# denylist line numbers that hit, so the refusal itself does not spread the
# private name into logs or chat.
# bin/fm-merge-local.sh calls this for a project that shares firstmate's own
# lineage, the only project whose landings are pushed to the public fork.
# Usage: fm-fork-scrub.sh [--project <dir>] <range>
# Exit: 0 clean (or no denylist), 1 denylisted text found, 2 usage or bad denylist.
# tests/fm-fork-scrub.test.sh covers it.
set -eu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FM_ROOT="${FM_ROOT_OVERRIDE:-$(cd "$SCRIPT_DIR/.." && pwd)}"
FM_HOME="${FM_HOME:-${FM_ROOT_OVERRIDE:-$FM_ROOT}}"
CONFIG="${FM_CONFIG_OVERRIDE:-$FM_HOME/config}"
DENYLIST="$CONFIG/fork-denylist"

PROJ=.
RANGE=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --project) [ "$#" -ge 2 ] || { echo "error: --project needs a directory" >&2; exit 2; }; PROJ=$2; shift 2 ;;
    -h|--help) sed -n '2,17p' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) echo "error: unknown option $1" >&2; exit 2 ;;
    *) [ -z "$RANGE" ] || { echo "error: one range only" >&2; exit 2; }; RANGE=$1; shift ;;
  esac
done
[ -n "$RANGE" ] || { echo "usage: fm-fork-scrub.sh [--project <dir>] <range>" >&2; exit 2; }

[ -f "$DENYLIST" ] || exit 0

WORK=$(mktemp -d "${TMPDIR:-/tmp}/fm-fork-scrub.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
PATTERNS="$WORK/patterns"
grep -v -E '^[[:space:]]*(#|$)' "$DENYLIST" > "$PATTERNS" || true
[ -s "$PATTERNS" ] || exit 0
rc=0
printf '' | grep -E -f "$PATTERNS" >/dev/null 2>&1 || rc=$?
if [ "$rc" -gt 1 ]; then
  echo "error: $DENYLIST holds an invalid pattern; fix it before landing" >&2
  exit 2
fi

commits=$(git -C "$PROJ" rev-list "$RANGE" 2>/dev/null) || {
  echo "error: cannot list commits in range '$RANGE'" >&2
  exit 2
}
status=0
for c in $commits; do
  git -C "$PROJ" show -U0 --format='%an <%ae>%n%B' "$c" > "$WORK/commit"
  hits=
  n=0
  while IFS= read -r pat; do
    n=$((n + 1))
    if printf '%s\n' "$pat" | grep -E -q '^[[:space:]]*(#|$)'; then continue; fi
    printf '%s\n' "$pat" > "$WORK/one"
    if grep -i -E -q -f "$WORK/one" "$WORK/commit"; then hits="$hits $n"; fi
  done < "$DENYLIST"
  if [ -n "$hits" ]; then
    echo "REFUSED: commit $(git -C "$PROJ" rev-parse --short "$c") matches denylist line(s)${hits} in $DENYLIST; it must not reach the public fork" >&2
    status=1
  fi
done
exit "$status"
