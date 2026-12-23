#!/usr/bin/env bash
# Behavior tests for the dashboard-surface AskUserQuestion PreToolUse guard.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

CHECK="$ROOT/bin/fm-askuser-pretool-check.sh"
TMP_ROOT=$(fm_test_tmproot fm-askuser-pretool-tests)
HOME_DIR="$TMP_ROOT/home"
OUT="$TMP_ROOT/out"
ERR="$TMP_ROOT/err"
mkdir -p "$HOME_DIR/config"

payload() { printf '{"tool_name":"%s","tool_input":{}}' "$1"; }

# run <tool> [env...]: sets RC and fills OUT/ERR.
run() {
  local tool=$1
  shift
  RC=0
  payload "$tool" | env -u FM_TASK_ID -u FM_CAPTAIN_SURFACE FM_HOME="$HOME_DIR" "$@" \
    "$CHECK" --claude > "$OUT" 2> "$ERR" || RC=$?
}

expect_allow() {
  [ "$RC" -eq 0 ] || fail "$1 must allow, got exit $RC: $(cat "$ERR")"
  [ ! -s "$OUT" ] && [ ! -s "$ERR" ] || fail "$1 allow wrote output"
}

test_dashboard_surface_denies_askuserquestion() {
  printf 'dashboard\n' > "$HOME_DIR/config/captain-surface"
  run AskUserQuestion
  [ "$RC" -eq 2 ] || fail "dashboard surface must deny, got exit $RC"
  jq -e '.hookSpecificOutput.permissionDecision == "deny" and (.systemMessage | contains("bin/fm-ask.sh"))' "$ERR" >/dev/null \
    || fail "deny lost its decision or fm-ask message: $(cat "$ERR")"
  pass "AskUserQuestion is denied when the surface is the dashboard"
}

test_other_tools_allowed_on_dashboard() {
  printf 'dashboard\n' > "$HOME_DIR/config/captain-surface"
  run Bash
  expect_allow "other tool"
  pass "other tools are untouched on a dashboard surface"
}

test_absent_or_lavish_surface_allows() {
  rm -f "$HOME_DIR/config/captain-surface"
  run AskUserQuestion
  expect_allow "absent surface file"
  printf 'lavish\n' > "$HOME_DIR/config/captain-surface"
  run AskUserQuestion
  expect_allow "lavish surface"
  pass "AskUserQuestion is allowed without a dashboard surface"
}

test_worker_is_exempt() {
  printf 'dashboard\n' > "$HOME_DIR/config/captain-surface"
  run AskUserQuestion FM_TASK_ID=task-a
  expect_allow "worker"
  pass "a worker (FM_TASK_ID set) is never blocked"
}

test_malformed_payload_fails_open() {
  printf 'dashboard\n' > "$HOME_DIR/config/captain-surface"
  RC=0
  printf 'not json' | env -u FM_TASK_ID FM_HOME="$HOME_DIR" "$CHECK" --claude > "$OUT" 2> "$ERR" || RC=$?
  expect_allow "malformed payload"
  pass "malformed payloads fail open"
}

test_dashboard_surface_denies_askuserquestion
test_other_tools_allowed_on_dashboard
test_absent_or_lavish_surface_allows
test_worker_is_exempt
test_malformed_payload_fails_open
