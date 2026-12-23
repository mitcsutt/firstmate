#!/usr/bin/env bash
# Refuse commits that carry private names before they reach the public fork.
# Every commit the revisions select (author, committer, message, file paths,
# and every added or removed line) is matched case-insensitively against the
# extended regular expressions in the home's private config/fork-denylist: one
# pattern per line, blank lines and lines starting with # ignored. A home with
# no denylist has nothing to check against, so it passes silently unless
# --require-denylist says this home must have one.
# --staged checks the index against HEAD plus the identity the next commit
# will carry, instead of commits; the pre-commit guard uses it.
# --secrets also matches a built-in, case-sensitive set of well-known
# credential shapes (see SECRET_RULES below), with or without a denylist.
# The matched text is never printed: a refusal names the commit and the
# denylist line numbers or secret rule names that hit, so the refusal itself
# does not spread the private name or the credential into logs or chat.
# Binary file contents are not inspected, only their paths.
# bin/fm-merge-local.sh calls this for a project that shares firstmate's own
# lineage, the only project whose landings are pushed to the public fork;
# bin/fm-fork-guard.sh calls it from the commit and push hooks it installs.
# Usage: fm-fork-scrub.sh [--project <dir>] [--secrets] [--require-denylist]
#                         (--staged | <revision>...)
# Revisions go to git rev-list as given, for example A..B, or B ^X ^Y.
# Exit: 0 clean (or no denylist), 1 denylisted text or a secret found,
# 2 usage, bad denylist, or a missing denylist under --require-denylist.
# tests/fm-fork-scrub.test.sh covers it.
set -eu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FM_ROOT="${FM_ROOT_OVERRIDE:-$(cd "$SCRIPT_DIR/.." && pwd)}"
FM_HOME="${FM_HOME:-${FM_ROOT_OVERRIDE:-$FM_ROOT}}"
CONFIG="${FM_CONFIG_OVERRIDE:-$FM_HOME/config}"
DENYLIST="$CONFIG/fork-denylist"

# name<TAB>ERE, matched case-sensitively against the same text as the denylist.
SECRET_RULES='github-token	gh[pousr]_[A-Za-z0-9]{36}
github-fine-grained-token	github_pat_[A-Za-z0-9_]{50,}
anthropic-key	sk-ant-[a-z]+[0-9]{2}-[A-Za-z0-9_-]{40,}
openai-key	sk-(proj|svcacct|admin)-[A-Za-z0-9_-]{40,}
aws-access-key-id	(AKIA|ASIA)[0-9A-Z]{16}
slack-token	xox[abposr]-[0-9A-Za-z-]{10,}
gitlab-token	glpat-[0-9A-Za-z_-]{20}
npm-token	npm_[A-Za-z0-9]{36}
google-api-key	AIza[0-9A-Za-z_-]{35}
stripe-live-key	[rs]k_live_[0-9A-Za-z]{20,}
private-key-block	-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----'

PROJ=.
STAGED=0
SECRETS=0
REQUIRE=0
REVS=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --project) [ "$#" -ge 2 ] || { echo "error: --project needs a directory" >&2; exit 2; }; PROJ=$2; shift 2 ;;
    --staged) STAGED=1; shift ;;
    --secrets) SECRETS=1; shift ;;
    --require-denylist) REQUIRE=1; shift ;;
    -h|--help) sed -n '2,25p' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) echo "error: unknown option $1" >&2; exit 2 ;;
    *) REVS+=("$1"); shift ;;
  esac
done
usage='usage: fm-fork-scrub.sh [--project <dir>] [--secrets] [--require-denylist] (--staged | <revision>...)'
if [ "$STAGED" -eq 1 ]; then
  [ "${#REVS[@]}" -eq 0 ] || { echo "$usage" >&2; exit 2; }
else
  [ "${#REVS[@]}" -gt 0 ] || { echo "$usage" >&2; exit 2; }
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/fm-fork-scrub.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
PATTERNS="$WORK/patterns"
: > "$PATTERNS"
[ ! -f "$DENYLIST" ] || grep -v -E '^[[:space:]]*(#|$)' "$DENYLIST" > "$PATTERNS" || true
if [ ! -s "$PATTERNS" ]; then
  if [ "$REQUIRE" -eq 1 ]; then
    echo "error: $DENYLIST is missing or empty, but this home's guard requires it; restore it before committing or pushing" >&2
    exit 2
  fi
  [ "$SECRETS" -eq 1 ] || exit 0
fi
if [ -s "$PATTERNS" ]; then
  rc=0
  printf '' | grep -E -f "$PATTERNS" >/dev/null 2>&1 || rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "error: $DENYLIST holds an invalid pattern; fix it before landing" >&2
    exit 2
  fi
fi
SECRET_PATTERNS="$WORK/secret-patterns"
: > "$SECRET_PATTERNS"
[ "$SECRETS" -eq 0 ] || printf '%s\n' "$SECRET_RULES" | cut -f2- > "$SECRET_PATTERNS"

# Print " <n>" for each denylist line and " <rule>" for each secret rule that
# matches the file in $1; print nothing when it is clean.
hits_in() {
  local text=$1 pat n=0 name
  if [ -s "$PATTERNS" ] && grep -i -E -q -f "$PATTERNS" "$text"; then
    while IFS= read -r pat; do
      n=$((n + 1))
      if printf '%s\n' "$pat" | grep -E -q '^[[:space:]]*(#|$)'; then continue; fi
      printf '%s\n' "$pat" > "$WORK/one"
      if grep -i -E -q -f "$WORK/one" "$text"; then printf ' %s' "$n"; fi
    done < "$DENYLIST"
  fi
  if [ -s "$SECRET_PATTERNS" ] && grep -E -q -f "$SECRET_PATTERNS" "$text"; then
    while IFS="$(printf '\t')" read -r name pat; do
      printf '%s\n' "$pat" > "$WORK/one"
      if grep -E -q -f "$WORK/one" "$text"; then printf ' secret:%s' "$name"; fi
    done <<EOF
$SECRET_RULES
EOF
  fi
}

refusal() {
  local what=$1 hits=$2 lines='' rules='' h
  for h in $hits; do
    case "$h" in
      secret:*) rules="$rules ${h#secret:}" ;;
      *) lines="$lines $h" ;;
    esac
  done
  [ -z "$lines" ] || echo "REFUSED: $what matches denylist line(s)${lines} in $DENYLIST; it must not reach the public fork" >&2
  [ -z "$rules" ] || echo "REFUSED: $what matches secret rule(s)${rules}; remove the credential and rotate it if it was real" >&2
}

if [ "$STAGED" -eq 1 ]; then
  {
    git -C "$PROJ" var GIT_AUTHOR_IDENT | sed 's/>.*/>/'
    git -C "$PROJ" var GIT_COMMITTER_IDENT | sed 's/>.*/>/'
    git -C "$PROJ" diff --cached -U0 --no-color --no-ext-diff --no-textconv
  } > "$WORK/commit" || { echo "error: cannot read the staged changes" >&2; exit 2; }
  hits=$(hits_in "$WORK/commit")
  [ -z "$hits" ] || { refusal "the staged commit" "$hits"; exit 1; }
  exit 0
fi

commits=$(git -C "$PROJ" rev-list "${REVS[@]}" -- 2>/dev/null) || {
  echo "error: cannot list commits for '${REVS[*]}'" >&2
  exit 2
}
status=0
for c in $commits; do
  git -C "$PROJ" show -U0 --no-color --no-ext-diff --no-textconv --format='%an <%ae>%n%cn <%ce>%n%B' "$c" > "$WORK/commit"
  hits=$(hits_in "$WORK/commit")
  if [ -n "$hits" ]; then
    refusal "commit $(git -C "$PROJ" rev-parse --short "$c")" "$hits"
    status=1
  fi
done
exit "$status"
