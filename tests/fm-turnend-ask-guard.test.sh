#!/usr/bin/env bash
# Behavior tests for the dashboard ask-record bounce in the Claude turn-end
# guard (docs/turnend-guard.md "Dashboard ask-record bounce").
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

GUARD="$ROOT/bin/fm-turnend-guard.sh"
TMP_ROOT=$(fm_test_tmproot fm-turnend-ask-guard)
PRIMARY="$TMP_ROOT/primary"
OUT="$TMP_ROOT/out"

mkdir -p "$PRIMARY/bin" "$PRIMARY/state"
printf '# fixture\n' > "$PRIMARY/AGENTS.md"
git -C "$PRIMARY" init -q

prepare_case() {
  CASE_STATE="$TMP_ROOT/cases/$1/state"
  CASE_CONFIG="$TMP_ROOT/cases/$1/config"
  CASE_TRANSCRIPT="$TMP_ROOT/cases/$1/transcript.jsonl"
  mkdir -p "$CASE_STATE" "$CASE_CONFIG"
  printf 'dashboard\n' > "$CASE_CONFIG/captain-surface"
  : > "$CASE_TRANSCRIPT"
}

add_prompt() {
  jq -nc --arg t "$1" '{type:"user", message:{role:"user", content:$t}}' >> "$CASE_TRANSCRIPT"
}

add_bash() {
  jq -nc --arg c "$1" \
    '{type:"assistant", message:{role:"assistant", content:[{type:"tool_use", id:"t1", name:"Bash", input:{command:$c}}]}}' \
    >> "$CASE_TRANSCRIPT"
  jq -nc '{type:"user", message:{role:"user", content:[{type:"tool_result", tool_use_id:"t1", content:"ok"}]}}' \
    >> "$CASE_TRANSCRIPT"
}

# stop <reply> [stop_hook_active] [prompt_id]: runs the --claude guard; sets RC.
stop() {
  local reply=$1 active=${2:-false} prompt=${3-p1}
  RC=0
  jq -nc --arg m "$reply" --arg t "$CASE_TRANSCRIPT" --arg p "$prompt" --argjson a "$active" \
    '{session_id:"s1", prompt_id:$p, stop_hook_active:$a, transcript_path:$t, last_assistant_message:$m}' \
    | env -u FM_TASK_ID -u FM_CAPTAIN_SURFACE -u GROK_AGENT -u GROK_HOOK_EVENT \
      FM_ROOT_OVERRIDE="$PRIMARY" FM_HOME="$PRIMARY" \
      FM_STATE_OVERRIDE="$CASE_STATE" FM_CONFIG_OVERRIDE="$CASE_CONFIG" \
      FM_CLAUDE_AUTOARM_SYNC_WAIT_MS=0 \
      bash "$GUARD" --claude >"$OUT" 2>&1 || RC=$?
}

expect_bounce() {
  [ "$RC" -eq 2 ] || fail "$1: expected a bounce (exit 2), got $RC: $(cat "$OUT")"
  grep -F 'bin/fm-ask.sh' "$OUT" >/dev/null || fail "$1: bounce does not name bin/fm-ask.sh: $(cat "$OUT")"
}

expect_through() {
  [ "$RC" -eq 0 ] || fail "$1: expected the stop through (exit 0), got $RC: $(cat "$OUT")"
}

test_surface_not_dashboard_never_bounces() {
  prepare_case lavish
  printf 'lavish\n' > "$CASE_CONFIG/captain-surface"
  add_prompt 'status?'
  stop 'Ready for review: https://github.com/acme/web/pull/12'
  expect_through "lavish surface"
  rm -f "$CASE_CONFIG/captain-surface"
  stop 'Ready for review: https://github.com/acme/web/pull/12'
  expect_through "absent surface file"
  [ ! -e "$CASE_STATE/.turnend-ask-bounce" ] || fail "a non-dashboard home wrote bounce state"
  pass "turn-end ask bounce: a home whose surface is not dashboard is unchanged"
}

test_pr_url_without_fm_ask_bounces() {
  prepare_case pr-url
  add_prompt 'status?'
  stop 'Ready for review: https://github.com/acme/web/pull/12'
  expect_bounce "GitHub PR URL"
  prepare_case mr-url
  add_prompt 'status?'
  stop 'Opened https://gitlab.example.com/acme/web/-/merge_requests/7 for bob.'
  expect_bounce "GitLab MR URL"
  pass "turn-end ask bounce: a PR or MR URL with no fm-ask write this turn bounces"
}

test_ask_phrases_table() {
  local expected reply n=0
  while IFS='|' read -r expected reply; do
    [ -n "$expected" ] || continue
    n=$((n + 1))
    prepare_case "phrase-$n"
    add_prompt 'go'
    stop "$reply"
    case "$expected" in
      bounce) expect_bounce "phrase '$reply'" ;;
      through) expect_through "phrase '$reply'" ;;
    esac
  done <<'EOF'
bounce|Captain, want me to merge it?
bounce|Shall I start ENG-1234 now?
bounce|Captain, should I retry the deploy?
bounce|Do you want the fix on main?
bounce|Would you like a scout first?
bounce|Captain, awaiting your merge call.
bounce|Your call on the rollout.
bounce|Holding for your go-ahead.
bounce|This needs your approval.
bounce|OK to merge?
bounce|Okay to merge the branch?
bounce|Please confirm the target.
through|Captain, shipshape.
through|The fix landed on main and the tests pass.
through|alice should include the notes.
EOF
  pass "turn-end ask bounce: the ask phrase table bounces asks and lets plain replies through"
}

test_fm_ask_write_in_turn_suppresses() {
  local verb n=0
  for verb in add update close reopen; do
    n=$((n + 1))
    prepare_case "verb-$n"
    add_prompt 'status?'
    add_bash "bin/fm-ask.sh $verb Q3 --title 'Merge acme/web'"
    stop 'Ready for review: https://github.com/acme/web/pull/12'
    expect_through "fm-ask $verb this turn"
  done
  prepare_case read-only-ask
  add_prompt 'status?'
  add_bash 'bin/fm-ask.sh list'
  stop 'Ready for review: https://github.com/acme/web/pull/12'
  expect_bounce "fm-ask list is not a record write"
  prepare_case previous-turn
  add_prompt 'first'
  add_bash 'bin/fm-ask.sh update Q3 --since done'
  add_prompt 'second'
  stop 'Ready for review: https://github.com/acme/web/pull/12'
  expect_bounce "an fm-ask write from an earlier turn"
  pass "turn-end ask bounce: an fm-ask add/update/close/reopen in the same turn suppresses it"
}

test_second_stop_after_bounce_goes_through() {
  prepare_case once
  add_prompt 'status?'
  stop 'Ready for review: https://github.com/acme/web/pull/12' false ''
  expect_bounce "first stop"
  stop 'Ready for review: https://github.com/acme/web/pull/12' true ''
  expect_through "second stop after a bounce"
  prepare_case once-same-prompt
  add_prompt 'status?'
  stop 'Want me to merge it?'
  expect_bounce "first stop"
  stop 'Want me to merge it?' false
  expect_through "second stop with the same prompt id"
  add_prompt 'next'
  stop 'Want me to merge it?' false p2
  expect_bounce "a later turn"
  pass "turn-end ask bounce: bounces at most once per turn"
}

test_plain_reply_goes_through() {
  prepare_case plain
  add_prompt 'status?'
  stop 'Captain, shipshape.'
  expect_through "plain reply"
  [ -s "$OUT" ] && fail "plain reply printed output: $(cat "$OUT")"
  pass "turn-end ask bounce: a plain reply goes through silently"
}

test_unreadable_transcript_goes_through() {
  prepare_case no-transcript
  CASE_TRANSCRIPT="$TMP_ROOT/cases/no-transcript/missing.jsonl"
  stop 'Ready for review: https://github.com/acme/web/pull/12'
  expect_through "missing transcript"
  pass "turn-end ask bounce: no readable transcript means no bounce"
}

fm_test_run \
  test_surface_not_dashboard_never_bounces \
  test_pr_url_without_fm_ask_bounces \
  test_ask_phrases_table \
  test_fm_ask_write_in_turn_suppresses \
  test_second_stop_after_bounce_goes_through \
  test_plain_reply_goes_through \
  test_unreadable_transcript_goes_through
