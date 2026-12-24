#!/usr/bin/env bash
# bin/fm-fork-guard.sh arms commit and push hooks that refuse private names and
# credential shapes, keep the repository's own hooks running, and refuse when
# the denylist they were armed with goes missing.
set -u
# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TMP_ROOT=$(fm_test_tmproot fm-fork-guard)
fm_git_identity fmtest fmtest@example.invalid

make_repo() {
  CASE="$TMP_ROOT/$1"
  PROJ="$CASE/project"
  HOME_DIR="$CASE/home"
  REMOTE="$CASE/remote.git"
  mkdir -p "$HOME_DIR/config"
  git init -q -b main "$PROJ"
  git -C "$PROJ" commit -q --allow-empty -m base
  git init -q --bare "$REMOTE"
  git -C "$PROJ" remote add origin "$REMOTE"
}

guard() {
  FM_HOME="$HOME_DIR" bash "$ROOT/bin/fm-fork-guard.sh" "$@"
}

edit_commit() {  # <file> <content> [message] -> commit exit status
  printf '%s\n' "$2" > "$PROJ/$1"
  git -C "$PROJ" add "$1"
  git -C "$PROJ" commit -q -m "${3:-add $1}" 2>"$CASE/commit.err"
}

fake_token() {
  printf 'gh%s_%s' p "$(printf 'Z%.0s' $(seq 1 36))"
}

test_install_needs_the_denylist() {
  local rc=0
  make_repo nodeny
  guard install --project "$PROJ" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 2 ] || fail "install without a denylist did not refuse (rc=$rc)"
  [ -z "$(git -C "$PROJ" config --local --get core.hooksPath)" ] || fail 'a refused install still set core.hooksPath'
  pass 'install refuses without the private denylist'
}

test_commit_hook_refuses_and_chains() {
  local rc=0
  make_repo commit
  printf 'acmecorp\n' > "$HOME_DIR/config/fork-denylist"
  mkdir -p "$CASE/own-hooks"
  printf '#!/bin/sh\necho ran >> "%s"\n' "$CASE/pre-commit.log" > "$CASE/own-hooks/pre-commit"
  printf '#!/bin/sh\necho ran >> "%s"\n' "$CASE/post-commit.log" > "$CASE/own-hooks/post-commit"
  chmod +x "$CASE/own-hooks/pre-commit" "$CASE/own-hooks/post-commit"
  git -C "$PROJ" config --local core.hooksPath "$CASE/own-hooks"
  guard install --project "$PROJ" >/dev/null || fail 'install failed'
  edit_commit notes.txt 'shipped for AcmeCorp' || rc=$?
  [ "$rc" -ne 0 ] || fail 'a denylisted commit was accepted'
  assert_contains "$(cat "$CASE/commit.err")" 'REFUSED' 'the commit refusal was not explained'
  [ ! -e "$CASE/pre-commit.log" ] || fail "the repository's pre-commit ran after a refusal"
  git -C "$PROJ" reset -q
  edit_commit notes.txt 'shipped for acme/web' || fail "a clean commit was refused: $(cat "$CASE/commit.err")"
  [ -s "$CASE/pre-commit.log" ] || fail "the repository's own pre-commit hook did not run"
  [ -s "$CASE/post-commit.log" ] || fail "the repository's own post-commit hook did not run"
  rc=0
  edit_commit token.txt "$(fake_token)" || rc=$?
  [ "$rc" -ne 0 ] || fail 'a credential-shaped commit was accepted'
  pass 'the commit hook refuses private names and credentials and keeps existing hooks'
}

test_linked_worktree_is_guarded() {
  local rc=0 wt
  make_repo worktree
  printf 'acmecorp\n' > "$HOME_DIR/config/fork-denylist"
  guard install --project "$PROJ" >/dev/null || fail 'install failed'
  wt="$CASE/linked"
  git -C "$PROJ" worktree add -q -b side "$wt"
  printf 'AcmeCorp\n' > "$wt/x.txt"
  git -C "$wt" add x.txt
  git -C "$wt" commit -q -m x 2>/dev/null || rc=$?
  [ "$rc" -ne 0 ] || fail 'a linked worktree commit skipped the guard'
  pass 'a linked worktree of the guarded repository is guarded too'
}

test_missing_denylist_after_install_refuses() {
  local rc=0
  make_repo vanished
  printf 'acmecorp\n' > "$HOME_DIR/config/fork-denylist"
  guard install --project "$PROJ" >/dev/null || fail 'install failed'
  rm "$HOME_DIR/config/fork-denylist"
  edit_commit notes.txt 'clean' || rc=$?
  [ "$rc" -ne 0 ] || fail 'a commit passed after the denylist vanished'
  assert_contains "$(cat "$CASE/commit.err")" 'requires it' 'the refusal did not name the missing denylist'
  pass 'a guarded repository refuses commits once its denylist is gone'
}

test_push_hook_checks_only_new_commits() {
  local rc=0 out
  make_repo push
  printf 'acmecorp\n' > "$HOME_DIR/config/fork-denylist"
  git -C "$PROJ" commit -q --allow-empty -m 'old work by bob'
  git -C "$PROJ" push -q origin main || fail 'the unguarded seed push failed'
  guard install --project "$PROJ" >/dev/null || fail 'install failed'
  printf 'acmecorp\nbob\n' > "$HOME_DIR/config/fork-denylist"
  git -C "$PROJ" commit -q --allow-empty -m 'clean follow-up'
  git -C "$PROJ" push -q origin main 2>"$CASE/push.err" || fail "a clean push was refused because of an already-pushed commit: $(cat "$CASE/push.err")"
  git -C "$PROJ" commit -q --no-verify --allow-empty -m 'fix for acmecorp'
  out=$(git -C "$PROJ" push origin main 2>&1) || rc=$?
  [ "$rc" -ne 0 ] || fail 'a denylisted commit message was pushed'
  assert_contains "$out" 'refused' 'the push refusal was not explained'
  git -C "$PROJ" reset -q --hard HEAD~1
  git -C "$PROJ" checkout -q -b feature
  git -C "$PROJ" commit -q --no-verify --allow-empty -m 'new branch, clean'
  git -C "$PROJ" push -q origin feature 2>"$CASE/push.err" || fail "a clean new branch was refused: $(cat "$CASE/push.err")"
  printf '%s\n' "$(fake_token)" > "$PROJ/t.txt"
  git -C "$PROJ" add t.txt
  git -C "$PROJ" commit -q --no-verify -m t
  rc=0
  git -C "$PROJ" push -q origin feature 2>/dev/null || rc=$?
  [ "$rc" -ne 0 ] || fail 'a credential-shaped commit was pushed'
  pass 'the push hook refuses new private or credential commits and skips pushed ones'
}

test_uninstall_restores_hooks_path() {
  local rc=0
  make_repo uninstall
  printf 'acmecorp\n' > "$HOME_DIR/config/fork-denylist"
  git -C "$PROJ" config --local core.hooksPath "$CASE/own-hooks"
  guard install --project "$PROJ" >/dev/null || fail 'install failed'
  guard install --project "$PROJ" >/dev/null || fail 'a second install failed'
  assert_contains "$(cat "$(git -C "$PROJ" rev-parse --path-format=absolute --git-common-dir)/fm-fork-guard-hooks/pre-commit")" \
    "$CASE/own-hooks" 'a reinstall lost the original chain target'
  guard uninstall --project "$PROJ" >/dev/null || fail 'uninstall failed'
  assert_equals "$CASE/own-hooks" "$(git -C "$PROJ" config --local --get core.hooksPath)" 'uninstall did not restore core.hooksPath'
  make_repo uninstall-unset
  printf 'acmecorp\n' > "$HOME_DIR/config/fork-denylist"
  guard install --project "$PROJ" >/dev/null || fail 'install failed'
  guard uninstall --project "$PROJ" >/dev/null || fail 'uninstall failed'
  git -C "$PROJ" config --local --get core.hooksPath >/dev/null || rc=$?
  [ "$rc" -eq 1 ] || fail 'uninstall left a core.hooksPath behind'
  pass 'uninstall restores or clears the local hooks path'
}

test_install_ignores_a_launch_hooks_path() {
  local hook
  make_repo launch
  printf 'acmecorp\n' > "$HOME_DIR/config/fork-denylist"
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0="$CASE/launch-hooks" \
    guard install --project "$PROJ" >/dev/null || fail 'install failed'
  hook=$(cat "$(git -C "$PROJ" rev-parse --path-format=absolute --git-common-dir)/fm-fork-guard-hooks/pre-commit")
  assert_not_contains "$hook" "$CASE/launch-hooks" 'install chained to a hooks path from the environment'
  assert_contains "$hook" "$(git -C "$PROJ" rev-parse --path-format=absolute --git-common-dir)/hooks" \
    "install did not chain to the repository's own hooks directory"
  pass 'install chains to the hooks the config files name, not a per-launch override'
}

test_post_merge_hook_chains() {
  make_repo merge
  printf 'acmecorp\n' > "$HOME_DIR/config/fork-denylist"
  mkdir -p "$CASE/own-hooks"
  # shellcheck disable=SC2016
  printf '#!/bin/sh\necho "$1" >> "%s"\n' "$CASE/post-merge.log" > "$CASE/own-hooks/post-merge"
  chmod +x "$CASE/own-hooks/post-merge"
  git -C "$PROJ" config --local core.hooksPath "$CASE/own-hooks"
  guard install --project "$PROJ" >/dev/null || fail 'install failed'
  git -C "$PROJ" checkout -q -b side
  git -C "$PROJ" commit -q --allow-empty -m side
  git -C "$PROJ" checkout -q main
  git -C "$PROJ" merge -q --ff-only side || fail 'the merge failed'
  assert_equals 0 "$(cat "$CASE/post-merge.log")" "the repository's own post-merge hook did not run once with git's argument"
  pass "a merge still runs the repository's own post-merge hook"
}

fm_test_run test_install_needs_the_denylist test_install_ignores_a_launch_hooks_path test_commit_hook_refuses_and_chains \
  test_linked_worktree_is_guarded test_missing_denylist_after_install_refuses \
  test_push_hook_checks_only_new_commits test_uninstall_restores_hooks_path test_post_merge_hook_chains
