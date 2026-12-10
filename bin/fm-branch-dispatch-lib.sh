#!/usr/bin/env bash
# fm-branch-dispatch-lib.sh - run bin/fm-branch-dispatch.mjs on a Node that can
# load its TypeScript owner (.pi/extensions/lib/fm-branch-dispatch.ts), for
# bin/fm-supervision-host.sh. Source it; it defines functions only.
#
# Node loads a .ts module only when it strips types: by default from 22.18 and
# 23.6, behind --experimental-strip-types from 22.6, never before. fm_branch_dispatch
# therefore tries `node` as the host resolves it, then that node with the flag,
# then every other node it can find (FM_BRANCH_DISPATCH_NODE, other PATH
# entries, nvm's versions newest first), and moves on only when a node fails
# because it cannot load the module or does not know the flag. Any other
# failure is that command's real answer and is returned as it is.
#
# fm_branch_dispatch <script> <err-file> <args...>
#   stdin is read once and handed to each attempt. stdout is the successful
#   attempt's stdout. On failure the exit status is returned and <err-file>
#   holds "exit <n>" then the stderr of the failing attempt (of the plain `node`
#   when every node failed to load the module), so the caller
#   can log the real error (fm_branch_dispatch_why).
#
# fm_branch_dispatch_why <err-file>
#   One line for a log: the exit status and the first stderr lines, bounded.

fm_branch_dispatch_nodes() {  # prints one candidate node path per line
  local nvm dir seen=$'\n' c
  nvm="${NVM_DIR:-${HOME:-}/.nvm}/versions/node"
  {
    [ -z "${FM_BRANCH_DISPATCH_NODE:-}" ] || printf '%s\n' "$FM_BRANCH_DISPATCH_NODE"
    type -ap node 2>/dev/null
    if [ -d "$nvm" ]; then
      for dir in "$nvm"/*/; do
        [ -x "${dir}bin/node" ] && printf '%s\n' "${dir}bin/node"
      done | sort -rV
    fi
  } | while IFS= read -r c; do
    case "$seen" in *$'\n'"$c"$'\n'*) continue ;; esac
    seen="$seen$c"$'\n'
    printf '%s\n' "$c"
  done
}

# True when the failure means this node cannot load the module, so another
# node or flag is worth trying.
fm_branch_dispatch_unloadable() {  # <err-file>
  grep -Eq 'ERR_UNKNOWN_FILE_EXTENSION|Unknown file extension|bad option' "$1" 2>/dev/null
}

fm_branch_dispatch_try() {  # <err-file> <stdin-text> <command...>
  local errfile=$1 input=$2 rc=0 raw
  shift 2
  raw=$(mktemp "$errfile.raw.XXXXXX" 2>/dev/null) || raw=/dev/null
  printf '%s' "$input" | "$@" 2>"$raw" || rc=$?
  if [ "$rc" -ne 0 ]; then
    { printf 'exit %s\n' "$rc"; cat "$raw" 2>/dev/null; } > "$errfile" 2>/dev/null || true
  fi
  [ "$raw" = /dev/null ] || rm -f "$raw"
  return "$rc"
}

fm_branch_dispatch() {  # <script> <err-file> <args...>
  local script=$1 errfile=$2 input rc=0 flag cand first first_err
  shift 2
  input=$(cat; printf x) || true
  input=${input%x}
  : > "$errfile" 2>/dev/null || true
  fm_branch_dispatch_try "$errfile" "$input" node "$script" "$@" && return 0
  rc=$?
  fm_branch_dispatch_unloadable "$errfile" || return "$rc"
  first=$rc
  first_err=$(cat "$errfile")
  fm_branch_dispatch_try "$errfile" "$input" node --experimental-strip-types "$script" "$@" && return 0
  rc=$?
  fm_branch_dispatch_unloadable "$errfile" || return "$rc"
  while IFS= read -r cand; do
    [ -n "$cand" ] || continue
    for flag in "" --experimental-strip-types; do
      # shellcheck disable=SC2086 # $flag is empty or one flag
      fm_branch_dispatch_try "$errfile" "$input" "$cand" $flag "$script" "$@" && return 0
      rc=$?
      fm_branch_dispatch_unloadable "$errfile" || return "$rc"
    done
  done < <(fm_branch_dispatch_nodes)
  printf '%s\n' "$first_err" > "$errfile" 2>/dev/null || true
  return "$first"
}

fm_branch_dispatch_why() {  # <err-file>
  local text
  text=$(head -n 4 "$1" 2>/dev/null | tr '\n\t' '  ' | cut -c1-400 | sed 's/ *$//')
  printf '%s' "${text:-no error output}"
}
