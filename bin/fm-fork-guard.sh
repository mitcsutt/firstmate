#!/usr/bin/env bash
# Install, remove, or run the commit and push guard that keeps a home's private
# names and well-known credential shapes out of a public firstmate fork, and the
# post-merge hook that keeps an installed Herdr sidebar current.
#
# Usage:
#   fm-fork-guard.sh install [--project <dir>]
#       Arm the guard for the repository at <dir> (default: this checkout).
#       Needs this home's private config/fork-denylist (bin/fm-fork-scrub.sh
#       owns its format) and refuses without one. Writes pre-commit, pre-push
#       and post-merge hooks into <git-common-dir>/fm-fork-guard-hooks and points
#       the repository's local core.hooksPath there, so every worktree of the
#       repository, fleet workers included, runs them. The hooks directory
#       that was in effect before (a local or global core.hooksPath, else
#       .git/hooks) keeps running: each guard hook chains to its hook of the
#       same name, and every other hook it holds at install time gets a
#       chaining wrapper; rerun install after adding a hook there.
#       Rerunning install is safe and keeps the original chain target.
#       post-merge guards nothing: it runs this checkout's
#       bin/fm-herdr-sidebar.sh landed, which owns when a landing updates the
#       installed sidebar, and ignores its result.
#   fm-fork-guard.sh uninstall [--project <dir>]
#       Restore the local core.hooksPath that install replaced (or unset it)
#       and remove the guard's hooks directory.
#   fm-fork-guard.sh pre-commit
#   fm-fork-guard.sh pre-push <remote-name> <remote-url>
#       Hook entry points; the installed hooks call these with the home and
#       denylist recorded at install time. pre-commit checks the staged change
#       and the commit identity; pre-push checks every commit about to be
#       pushed that no remote-tracking ref already holds. Both run
#       bin/fm-fork-scrub.sh --require-denylist --secrets, so a guarded
#       repository whose denylist has gone missing refuses rather than
#       passing.
#
# git commit --no-verify and git push --no-verify skip every hook; the public
# repository's secret-scan workflow is the backstop for credentials, and it
# cannot see the private denylist.
# Exit: 0 clean or done, 1 refused, 2 usage or setup error.
# tests/fm-fork-guard.test.sh covers it.
set -eu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FM_ROOT="${FM_ROOT_OVERRIDE:-$(cd "$SCRIPT_DIR/.." && pwd)}"
FM_HOME="${FM_HOME:-${FM_ROOT_OVERRIDE:-$FM_ROOT}}"
CONFIG="${FM_CONFIG_OVERRIDE:-$FM_HOME/config}"
SCRUB="$SCRIPT_DIR/fm-fork-scrub.sh"
HOOKS_NAME=fm-fork-guard-hooks
ZERO_OID_RE='^0+$'

usage() {
  sed -n '6,34p' "${BASH_SOURCE[0]}" >&2
  exit 2
}

die() {
  echo "fm-fork-guard: $*" >&2
  exit 2
}

quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

parse_project() {
  PROJ=.
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --project) [ "$#" -ge 2 ] || die "--project needs a directory"; PROJ=$2; shift 2 ;;
      *) usage ;;
    esac
  done
  git -C "$PROJ" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a git checkout: $PROJ"
  COMMON=$(git -C "$PROJ" rev-parse --path-format=absolute --git-common-dir) || die "cannot resolve the git directory of $PROJ"
  OURS="$COMMON/$HOOKS_NAME"
}

# Write hook <name>: run the guard first when <guarded> is 1, then exec the
# chained hook of the same name. pre-push gets its ref list on stdin, so it is
# kept in a file that both the guard and the chained hook read.
write_hook() {
  local name=$1 guarded=$2 dest="$OURS/$1" env
  env="FM_HOME=$(quote "$FM_HOME") FM_CONFIG_OVERRIDE=$(quote "$CONFIG")"
  # shellcheck disable=SC2016
  {
    printf '#!/usr/bin/env bash\n'
    printf '# Written by fm-fork-guard.sh install; rerun it rather than editing.\n'
    printf 'set -u\n'
    printf 'chain=%s\n' "$(quote "$PREV")"
    if [ "$guarded" -eq 1 ]; then
      printf 'guard=%s\n' "$(quote "$SCRIPT_DIR/fm-fork-guard.sh")"
      printf '[ -x "$guard" ] || { echo "fm-fork-guard: $guard is missing; rerun fm-fork-guard.sh install from the home that owns the denylist" >&2; exit 1; }\n'
    fi
    if [ "$guarded" -eq 1 ] && [ "$name" = pre-push ]; then
      printf 'input=$(mktemp "${TMPDIR:-/tmp}/fm-fork-guard.XXXXXX") || exit 1\n'
      printf 'trap '"'"'rm -f "$input"'"'"' EXIT\n'
      printf 'cat > "$input"\n'
      printf '%s "$guard" pre-push "$@" < "$input" || exit 1\n' "$env"
      printf '[ ! -x "$chain/pre-push" ] || { "$chain/pre-push" "$@" < "$input"; exit $?; }\n'
    else
      [ "$guarded" -eq 0 ] || printf '%s "$guard" %s || exit 1\n' "$env" "$name"
      if [ "$name" = post-merge ]; then
        printf 'sidebar=%s\n' "$(quote "$SCRIPT_DIR/fm-herdr-sidebar.sh")"
        printf '[ ! -x "$sidebar" ] || "$sidebar" landed "$@" || true\n'
      fi
      printf '[ ! -x "$chain/%s" ] || exec "$chain/%s" "$@"\n' "$name" "$name"
    fi
  } > "$dest.tmp"
  chmod 755 "$dest.tmp"
  mv -f "$dest.tmp" "$dest"
}

install_guard() {
  parse_project "$@"
  [ -x "$SCRUB" ] || die "missing $SCRUB"
  local denylist="$CONFIG/fork-denylist" recorded=0 name local_hooks f
  grep -q -v -E '^[[:space:]]*(#|$)' "$denylist" 2>/dev/null \
    || die "$denylist is missing or empty; the guard needs this home's private denylist"
  if [ -f "$OURS/.chain-to" ]; then
    PREV=$(cat "$OURS/.chain-to")
    recorded=1
  else
    # Only config files name the repository's own hooks; a fleet worker's
    # per-launch core.hooksPath arrives through the environment, and chaining
    # to it would loop back here.
    PREV=$(env -u GIT_CONFIG_PARAMETERS -u GIT_CONFIG_COUNT git -C "$PROJ" rev-parse --path-format=absolute --git-path hooks) \
      || die "cannot resolve the hooks directory of $PROJ"
    [ "$PREV" != "$OURS" ] || die "core.hooksPath already names $OURS but its install record is gone; run uninstall first"
    local_hooks=
    if local_hooks=$(git -C "$PROJ" config --local --get core.hooksPath); then
      printf 'set\n%s\n' "$local_hooks" > "$WORK/original"
    else
      printf 'unset\n' > "$WORK/original"
    fi
  fi
  mkdir -p "$OURS"
  [ "$recorded" -eq 1 ] || { cp "$WORK/original" "$OURS/.original-local"; printf '%s\n' "$PREV" > "$OURS/.chain-to"; }
  write_hook pre-commit 1
  write_hook pre-push 1
  write_hook post-merge 0
  if [ -d "$PREV" ]; then
    for f in "$PREV"/*; do
      name=${f##*/}
      case "$name" in pre-commit|pre-push|post-merge|*.*) continue ;; esac
      [ -f "$f" ] && [ -x "$f" ] || continue
      write_hook "$name" 0
    done
  fi
  git -C "$PROJ" config --local core.hooksPath "$OURS"
  echo "fm-fork-guard: armed for $(git -C "$PROJ" rev-parse --show-toplevel) with $denylist; chaining to $PREV"
}

uninstall_guard() {
  parse_project "$@"
  local state
  if [ -f "$OURS/.original-local" ]; then
    state=$(sed -n 1p "$OURS/.original-local")
    if [ "$state" = set ]; then
      git -C "$PROJ" config --local core.hooksPath "$(sed -n 2p "$OURS/.original-local")"
    else
      git -C "$PROJ" config --local --unset core.hooksPath || true
    fi
  elif [ "$(git -C "$PROJ" config --local --get core.hooksPath || true)" = "$OURS" ]; then
    git -C "$PROJ" config --local --unset core.hooksPath
  fi
  [ ! -d "$OURS" ] || rm -rf -- "$OURS"
  echo "fm-fork-guard: removed from $(git -C "$PROJ" rev-parse --show-toplevel)"
}

run_scrub() {
  FM_HOME="$FM_HOME" FM_CONFIG_OVERRIDE="$CONFIG" "$SCRUB" --project "$TOP" --require-denylist --secrets "$@"
}

hook_pre_commit() {
  TOP=$(git rev-parse --show-toplevel) || exit 2
  run_scrub --staged || {
    echo "fm-fork-guard: commit refused; use made-up placeholders (acme/web, alice, ACME-1234) instead" >&2
    exit 1
  }
}

hook_pre_push() {
  [ "$#" -ge 1 ] || usage
  TOP=$(git rev-parse --show-toplevel) || exit 2
  local lref loid rref roid status=0 excludes
  excludes=$(git for-each-ref --format='^%(objectname)' refs/remotes/)
  while read -r lref loid rref roid; do
    [ -n "${loid:-}" ] || continue
    if printf '%s\n' "$loid" | grep -E -q "$ZERO_OID_RE"; then continue; fi
    if ! printf '%s\n' "$roid" | grep -E -q "$ZERO_OID_RE" && git cat-file -e "$roid^{commit}" 2>/dev/null; then
      # shellcheck disable=SC2086
      run_scrub "$loid" "^$roid" $excludes || status=1
    else
      # shellcheck disable=SC2086
      run_scrub "$loid" $excludes || status=1
    fi
    [ "$status" -eq 0 ] || echo "fm-fork-guard: push of $lref to $1 $rref refused" >&2
  done
  [ "$status" -eq 0 ] || echo "fm-fork-guard: rewrite those commits with made-up placeholders (acme/web, alice, ACME-1234) before pushing" >&2
  exit "$status"
}

[ "$#" -ge 1 ] || usage
cmd=$1
shift
WORK=$(mktemp -d "${TMPDIR:-/tmp}/fm-fork-guard.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
case "$cmd" in
  install) install_guard "$@" ;;
  uninstall) uninstall_guard "$@" ;;
  pre-commit) hook_pre_commit ;;
  pre-push) hook_pre_push "$@" ;;
  -h|--help) sed -n '2,40p' "${BASH_SOURCE[0]}"; exit 0 ;;
  *) usage ;;
esac
