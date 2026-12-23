#!/usr/bin/env bash
# Behavior tests for the dashboard ask-record bounce in the Claude turn-end
# guard (docs/turnend-guard.md "Dashboard ask-record bounce").
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

GUARD="$ROOT/bin/fm-turnend-guard.sh"
REPLAY="$ROOT/tests/fixtures/turnend-ask-replay.jsonl"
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

# A turn started by a supervision wake, shaped like Claude Code's Stop-hook
# task notification.
add_wake() {
  jq -nc --arg t "<task-notification>
<summary>Stop hook feedback</summary>
</task-notification>
$1" '{type:"user", origin:{kind:"task-notification"}, message:{role:"user", content:$t}}' >> "$CASE_TRANSCRIPT"
}

# A turn started by the captain typing in chat.
add_captain() {
  jq -nc --arg t "$1" '{type:"user", origin:{kind:"human"}, message:{role:"user", content:$t}}' >> "$CASE_TRANSCRIPT"
}

add_captain_image() {
  jq -nc --arg t "$1" \
    '{type:"user", origin:{kind:"human"}, message:{role:"user", content:[{type:"text", text:$t}, {type:"image", source:{type:"base64", media_type:"image/png", data:"AA=="}}]}}' \
    >> "$CASE_TRANSCRIPT"
}

# A prompt entry with no origin field, as older transcripts record it.
add_bare_prompt() {
  jq -nc --arg t "$1" '{type:"user", message:{role:"user", content:$t}}' >> "$CASE_TRANSCRIPT"
}

add_bash() {
  jq -nc --arg c "$1" \
    '{type:"assistant", message:{role:"assistant", content:[{type:"tool_use", id:"t1", name:"Bash", input:{command:$c}}]}}' \
    >> "$CASE_TRANSCRIPT"
  jq -nc '{type:"user", message:{role:"user", content:[{type:"tool_result", tool_use_id:"t1", content:"ok"}]}}' \
    >> "$CASE_TRANSCRIPT"
}

# write_ask <id> <status> <answer-at|-> <closed-at|->
write_ask() {
  mkdir -p "$CASE_STATE/asks"
  jq -n --arg id "$1" --arg s "$2" --arg a "$3" --arg c "$4" \
    '{schema:"fm-ask.v1", id:$id, n:($id[1:] | tonumber), kind:"question", title:"Merge acme/web#7",
      status:$s, closed_at:(if $c == "-" then null else $c end),
      answer:(if $a == "-" then null else {via:"dashboard", action:"answer", choice:"Hold", at:$a} end)}' \
    > "$CASE_STATE/asks/$1.json"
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
  add_wake 'check: pr-health'
  stop 'Want me to merge https://github.com/acme/web/pull/12?'
  expect_through "lavish surface"
  rm -f "$CASE_CONFIG/captain-surface"
  stop 'Want me to merge https://github.com/acme/web/pull/12?'
  expect_through "absent surface file"
  [ ! -e "$CASE_STATE/.turnend-ask-bounce" ] || fail "a non-dashboard home wrote bounce state"
  pass "turn-end ask bounce: a home whose surface is not dashboard is unchanged"
}

test_bare_pr_url_goes_through() {
  prepare_case pr-url
  add_wake 'check: pr-health'
  stop 'Ready for review: https://github.com/acme/web/pull/12'
  expect_through "a PR URL in a status line"
  prepare_case mr-url
  add_wake 'check: pr-health'
  stop 'Opened https://gitlab.example.com/acme/web/-/merge_requests/7 for bob. Is the build green? Yes.'
  expect_through "a GitLab MR URL outside the question sentence"
  pass "turn-end ask bounce: a PR or MR URL outside any question goes through"
}

test_pr_url_in_question_bounces() {
  local reply n=0
  while IFS= read -r reply; do
    [ -n "$reply" ] || continue
    n=$((n + 1))
    prepare_case "pr-question-$n"
    add_wake 'check: pr-mergeable'
    stop "$reply"
    expect_bounce "PR question '$reply'"
  done <<'EOF'
Merge https://github.com/acme/web/pull/12 now?
- **Q3:** Merge https://github.com/acme/web/pull/12? It is approved.
Should [acme/web#12](https://github.com/acme/web/pull/12) wait for bob?**
Is https://gitlab.example.com/acme/web/-/merge_requests/7 the one to land?
EOF
  pass "turn-end ask bounce: a PR or MR URL inside a question sentence bounces"
}

test_ask_phrases_table() {
  local expected reply n=0
  while IFS='|' read -r expected reply; do
    [ -n "$expected" ] || continue
    n=$((n + 1))
    prepare_case "phrase-$n"
    add_wake 'check: rearm-resurface'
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

test_bounce_asks_for_only_the_q_line() {
  prepare_case q-line
  add_wake 'check: rearm-resurface'
  stop 'Captain, want me to merge it?'
  expect_bounce "ask phrase"
  grep -F 'Q line' "$OUT" >/dev/null || fail "bounce does not ask for only the Q line: $(cat "$OUT")"
  grep -Fi 'give the reply again' "$OUT" | grep -Fiv 'not give the reply again' >/dev/null \
    && fail "bounce still asks for the reply again: $(cat "$OUT")"
  pass "turn-end ask bounce: the bounce asks for the Q line, not the reply again"
}

test_captain_chat_turn_never_bounces() {
  prepare_case captain-human
  add_captain 'Is the deploy done?'
  stop 'Captain, want me to merge https://github.com/acme/web/pull/12?'
  expect_through "a typed captain message"
  prepare_case captain-bare
  add_bare_prompt 'merge it'
  stop 'Want me to merge https://github.com/acme/web/pull/12 as well?'
  expect_through "a typed captain message with no origin field"
  prepare_case captain-image
  add_captain_image 'What is wrong with this card? [Image #1]'
  stop 'Want me to re-file it?'
  expect_through "a typed captain message with an image"
  prepare_case bare-notification
  add_bare_prompt '<task-notification>
<summary>Stop hook feedback</summary>
</task-notification>'
  stop 'Want me to merge it?'
  expect_bounce "a task notification with no origin field"
  prepare_case human-notification
  add_captain '<task-notification>
<summary>Stop hook feedback</summary>
</task-notification>'
  stop 'Want me to merge it?'
  expect_bounce "task-notification content under a human origin"
  pass "turn-end ask bounce: a turn the captain started in chat never bounces"
}

test_operational_doorbell_is_not_the_captain() {
  local doorbell
  prepare_case doorbell
  doorbell=$(printf 'check: rearm-resurface' \
    | FM_STATE_OVERRIDE="$CASE_STATE" bash "$ROOT/bin/fm-operational-input.sh" record watcher) \
    || fail "could not write an operational record"
  add_captain "$doorbell"
  stop 'Captain, want me to merge it?'
  expect_bounce "an operational-input doorbell typed into the session"
  prepare_case envelope
  add_captain "$(printf 'body' | bash "$ROOT/bin/fm-operational-input.sh" encode away-supervisor)"
  stop 'Captain, want me to merge it?'
  expect_bounce "a typed operational-input envelope"
  pass "turn-end ask bounce: Firstmate operational input does not count as the captain"
}

test_stale_ask_named_as_waiting_bounces_once() {
  prepare_case stale-answered
  write_ask Q12 answered 2026-01-02T03:04:05.000Z -
  add_wake 'check: rearm-resurface'
  stop "Q12 still needs alice's call."
  expect_bounce "answered Q12 named as waiting"
  grep -F 'Q12' "$OUT" | grep -F '2026-01-02T03:04:05' >/dev/null \
    || fail "stale bounce does not name Q12 and its answer time: $(cat "$OUT")"
  stop "Q12 still needs alice's call."
  expect_through "second stop of the same turn"
  prepare_case stale-closed
  write_ask Q12 closed - 2026-01-03T00:00:00.000Z
  add_wake 'check: rearm-resurface'
  stop 'https://github.com/acme/web/pull/7 is still waiting on the merge call (Q12).'
  expect_bounce "closed Q12 named as waiting"
  grep -F '2026-01-03T00:00:00' "$OUT" >/dev/null || fail "stale bounce does not name the close time: $(cat "$OUT")"
  prepare_case stale-written
  write_ask Q12 answered 2026-01-02T03:04:05.000Z -
  add_wake 'check: rearm-resurface'
  add_bash 'bin/fm-ask.sh update Q12 --checked-at now'
  stop "Q12 still needs alice's call."
  expect_bounce "an fm-ask write does not excuse naming an answered ask as waiting"
  pass "turn-end ask bounce: a reply naming an answered or closed ask as waiting bounces once"
}

test_live_or_answered_but_not_waiting_goes_through() {
  prepare_case open-ask
  write_ask Q12 open - -
  add_wake 'check: rearm-resurface'
  stop "Q12 still needs alice's call."
  expect_through "open Q12 named as waiting"
  prepare_case answered-mentioned
  write_ask Q12 answered 2026-01-02T03:04:05.000Z -
  add_wake 'check: rearm-resurface'
  stop 'Q12 was answered Hold, so the PR stays parked.'
  expect_through "answered Q12 named without a waiting claim"
  prepare_case unknown-ask
  add_wake 'check: rearm-resurface'
  stop 'Q99 is still waiting on alice.'
  expect_through "no record for the named ask"
  pass "turn-end ask bounce: an open ask, or an answered ask not called waiting, goes through"
}

test_replayed_bounces_go_through() {
  local n=0 name turn prompt reply
  [ -s "$REPLAY" ] || fail "replay fixture missing: $REPLAY"
  while IFS= read -r line; do
    n=$((n + 1))
    name=$(printf '%s' "$line" | jq -r .name)
    turn=$(printf '%s' "$line" | jq -r .turn)
    prompt=$(printf '%s' "$line" | jq -r .prompt)
    reply=$(printf '%s' "$line" | jq -r .reply)
    prepare_case "replay-$n"
    case "$turn" in
      captain) add_captain "$prompt" ;;
      captain-image) add_captain_image "$prompt" ;;
      wake) jq -nc --arg t "$prompt" '{type:"user", origin:{kind:"task-notification"}, message:{role:"user", content:$t}}' >> "$CASE_TRANSCRIPT" ;;
      *) fail "replay $n: unknown turn kind $turn" ;;
    esac
    stop "$reply"
    expect_through "replay '$name'"
  done < "$REPLAY"
  [ "$n" -eq 7 ] || fail "expected 7 replayed bounces, read $n"
  pass "turn-end ask bounce: none of the 7 replayed bounced replies bounces now"
}

test_fm_ask_write_in_turn_suppresses() {
  local verb n=0
  for verb in add update close reopen; do
    n=$((n + 1))
    prepare_case "verb-$n"
    add_wake 'check: pr-mergeable'
    add_bash "bin/fm-ask.sh $verb Q3 --title 'Merge acme/web'"
    stop 'Want me to merge https://github.com/acme/web/pull/12?'
    expect_through "fm-ask $verb this turn"
  done
  prepare_case read-only-ask
  add_wake 'check: pr-mergeable'
  add_bash 'bin/fm-ask.sh list'
  stop 'Want me to merge https://github.com/acme/web/pull/12?'
  expect_bounce "fm-ask list is not a record write"
  prepare_case previous-turn
  add_wake 'first'
  add_bash 'bin/fm-ask.sh update Q3 --since done'
  add_wake 'second'
  stop 'Want me to merge https://github.com/acme/web/pull/12?'
  expect_bounce "an fm-ask write from an earlier turn"
  pass "turn-end ask bounce: an fm-ask add/update/close/reopen in the same turn suppresses it"
}

test_second_stop_after_bounce_goes_through() {
  prepare_case once
  add_wake 'check: pr-mergeable'
  stop 'Want me to merge https://github.com/acme/web/pull/12?' false ''
  expect_bounce "first stop"
  stop 'Want me to merge https://github.com/acme/web/pull/12?' true ''
  expect_through "second stop after a bounce"
  prepare_case once-same-prompt
  add_wake 'check: pr-mergeable'
  stop 'Want me to merge it?'
  expect_bounce "first stop"
  stop 'Want me to merge it?' false
  expect_through "second stop with the same prompt id"
  add_wake 'next'
  stop 'Want me to merge it?' false p2
  expect_bounce "a later turn"
  pass "turn-end ask bounce: bounces at most once per turn"
}

test_plain_reply_goes_through() {
  prepare_case plain
  add_wake 'check: rearm-resurface'
  stop 'Captain, shipshape.'
  expect_through "plain reply"
  [ -s "$OUT" ] && fail "plain reply printed output: $(cat "$OUT")"
  pass "turn-end ask bounce: a plain reply goes through silently"
}

test_unreadable_transcript_goes_through() {
  prepare_case no-transcript
  CASE_TRANSCRIPT="$TMP_ROOT/cases/no-transcript/missing.jsonl"
  stop 'Want me to merge https://github.com/acme/web/pull/12?'
  expect_through "missing transcript"
  pass "turn-end ask bounce: no readable transcript means no bounce"
}

fm_test_run \
  test_surface_not_dashboard_never_bounces \
  test_bare_pr_url_goes_through \
  test_pr_url_in_question_bounces \
  test_ask_phrases_table \
  test_bounce_asks_for_only_the_q_line \
  test_captain_chat_turn_never_bounces \
  test_operational_doorbell_is_not_the_captain \
  test_stale_ask_named_as_waiting_bounces_once \
  test_live_or_answered_but_not_waiting_goes_through \
  test_replayed_bounces_go_through \
  test_fm_ask_write_in_turn_suppresses \
  test_second_stop_after_bounce_goes_through \
  test_plain_reply_goes_through \
  test_unreadable_transcript_goes_through
