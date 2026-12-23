#!/usr/bin/env bash
# bin/fm-fork-scrub.sh refuses commits matching the private denylist.
set -u
# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TMP_ROOT=$(fm_test_tmproot fm-fork-scrub)
fm_git_identity fmtest fmtest@example.invalid

make_repo() {
  CASE="$TMP_ROOT/$1"
  PROJ="$CASE/project"
  HOME_DIR="$CASE/home"
  mkdir -p "$HOME_DIR/config"
  git init -q "$PROJ"
  git -C "$PROJ" commit -q --allow-empty -m base
  BASE=$(git -C "$PROJ" rev-parse HEAD)
}

scrub() {
  FM_HOME="$HOME_DIR" FM_ROOT_OVERRIDE="$HOME_DIR" bash "$ROOT/bin/fm-fork-scrub.sh" --project "$PROJ" "$@"
}

commit_file() {
  printf '%s\n' "$2" > "$PROJ/$1"
  git -C "$PROJ" add "$1"
  git -C "$PROJ" commit -q -m "${3:-add $1}"
}

test_denylisted_content_is_refused() {
  local out rc=0
  make_repo content
  printf '# private names\nacmecorp\nbob-[a-z]+\n' > "$HOME_DIR/config/fork-denylist"
  commit_file notes.txt 'shipped for AcmeCorp last week'
  out=$(scrub "$BASE..HEAD" 2>&1) || rc=$?
  [ "$rc" -eq 1 ] || fail "denylisted content was not refused (rc=$rc): $out"
  assert_contains "$out" 'REFUSED' 'the refusal was not announced'
  assert_contains "$out" 'line(s) 2' 'the refusal did not name the denylist line'
  case "$out" in *[Aa]cme[Cc]orp*) fail 'the refusal echoed the private name' ;; esac
  pass 'a commit adding a denylisted word is refused without echoing it'
}

test_denylisted_message_and_path_are_refused() {
  local rc=0
  make_repo message
  printf 'acmecorp\n' > "$HOME_DIR/config/fork-denylist"
  commit_file plain.txt clean 'fix for acmecorp'
  scrub "$BASE..HEAD" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 1 ] || fail "a denylisted commit message was not refused (rc=$rc)"
  make_repo path
  printf 'acmecorp\n' > "$HOME_DIR/config/fork-denylist"
  commit_file acmecorp-notes.txt clean
  rc=0
  scrub "$BASE..HEAD" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 1 ] || fail "a denylisted file path was not refused (rc=$rc)"
  pass 'a denylisted commit message or file path is refused'
}

test_clean_range_passes() {
  local rc=0
  make_repo clean
  printf 'acmecorp\n' > "$HOME_DIR/config/fork-denylist"
  commit_file notes.txt 'shipped for acme/web'
  scrub "$BASE..HEAD" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 0 ] || fail "a clean commit was refused (rc=$rc)"
  pass 'a clean commit passes'
}

test_missing_denylist_passes_and_bad_pattern_refuses() {
  local rc=0
  make_repo absent
  commit_file notes.txt 'shipped for acmecorp'
  scrub "$BASE..HEAD" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 0 ] || fail "an absent denylist refused (rc=$rc)"
  printf 'bad[pattern\n' > "$HOME_DIR/config/fork-denylist"
  rc=0
  scrub "$BASE..HEAD" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 2 ] || fail "an invalid denylist pattern was not rejected (rc=$rc)"
  pass 'an absent denylist passes and an invalid pattern is rejected'
}

fm_test_run test_denylisted_content_is_refused test_denylisted_message_and_path_are_refused \
  test_clean_range_passes test_missing_denylist_passes_and_bad_pattern_refuses
