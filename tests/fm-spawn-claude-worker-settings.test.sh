#!/usr/bin/env bash
# tests/fm-spawn-claude-worker-settings.test.sh - config/claude-worker-settings.json
# is merged into the --settings value of every Claude ship and scout launch;
# an absent file leaves the launch unchanged and a malformed one refuses.
#
# The assertions drive the real spawn against a fake pane and a real isolated
# git worktree, then read the --settings argument of the captured launch.
set -u

# shellcheck source=tests/fixtures.sh
. "$(dirname "${BASH_SOURCE[0]}")/fixtures.sh"

TMP_ROOT=$(fm_test_tmproot fm-spawn-claude-worker-settings)

FM_SETTINGS='{"feedbackDrafts":"off","attribution":{"commit":"","pr":"","sessionUrl":false}}'

# new_case <name> [overlay-json]: echoes the case dir; writes the overlay when given.
new_case() {
  local name=$1 dir="$TMP_ROOT/$1"
  fm_test_spawn_home "$dir/home" claude
  fm_git_worktree "$dir/project" "$dir/wt" "wt-$name"
  fm_test_spawn_brief "$dir/home" "$name"
  fm_test_make_spawn_fakebin "$dir/fake" >/dev/null
  if [ "$#" -ge 2 ]; then
    printf '%s\n' "$2" > "$dir/home/config/claude-worker-settings.json"
  fi
  : > "$dir/launch.log"
  printf '%s\n' "$dir"
}

# spawn_case <dir> <id> [fm-spawn args...]: prints the spawn output, keeps its status.
spawn_case() {
  local dir=$1 id=$2
  shift 2
  FM_FAKE_LAUNCH_LOG="$dir/launch.log" \
    fm_test_run_spawn "$dir/home" "$dir/wt" "$dir/fake/fakebin" "$id" "$dir/project" "$@"
}

launch_of() {
  fm_test_launch_unframe "$(cat "$1/launch.log")"
}

settings_arg() {  # <launch>
  local command
  command=$(fm_test_launch_command "$1")
  eval "set -- $command"
  while [ "$#" -gt 0 ]; do
    if [ "$1" = --settings ]; then
      printf '%s' "$2"
      return 0
    fi
    shift
  done
  return 1
}

test_absent_overlay_keeps_the_launch_unchanged() {
  local dir out launch
  dir=$(new_case absent)
  out=$(spawn_case "$dir" absent --mode no-mistakes --yolo off) || fail "spawn should succeed: $out"
  launch=$(launch_of "$dir")
  assert_contains "$launch" "--settings '$FM_SETTINGS' " "an absent overlay must keep the exact settings argument"
  pass "an absent overlay keeps the Claude launch settings unchanged"
}

test_overlay_merges_into_ship_settings() {
  local dir out settings
  dir=$(new_case ship '{
    "feedbackDrafts": "on",
    "attribution": {"commit": "overlay"},
    "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "true"}]}]},
    "model": "overlay-model",
    "permissions": {
      "additionalDirectories": ["/opt/acme/plans", "/opt/acme/plans"],
      "deny": ["Read(**/.env)", "Read(**/secrets/**)"],
      "allow": ["Bash(make test:*)"],
      "defaultMode": "auto"
    }
  }')
  out=$(spawn_case "$dir" ship --mode no-mistakes --yolo off) || fail "spawn should succeed: $out"
  settings=$(settings_arg "$(launch_of "$dir")") || fail "launch carries no --settings"
  printf '%s' "$settings" | jq -e '
    .feedbackDrafts == "off"
    and .attribution == {"commit":"","pr":"","sessionUrl":false}
    and .model == "overlay-model"
    and (.hooks.Stop | length) == 1
    and .permissions.additionalDirectories == ["/opt/acme/plans"]
    and .permissions.deny == ["Read(**/.env)", "Read(**/secrets/**)"]
    and .permissions.allow == ["Bash(make test:*)"]
    and .permissions.defaultMode == "auto"
  ' >/dev/null || fail "merged ship settings are wrong: $settings"
  pass "a ship launch merges the overlay and firstmate's feedbackDrafts and attribution win"
}

test_overlay_reaches_scout_settings() {
  local dir out settings
  dir=$(new_case scout '{"permissions":{"deny":["Read(**/.env)"]}}')
  out=$(spawn_case "$dir" scout --scout) || fail "scout spawn should succeed: $out"
  settings=$(settings_arg "$(launch_of "$dir")") || fail "launch carries no --settings"
  printf '%s' "$settings" | jq -e '.feedbackDrafts == "off" and .permissions.deny == ["Read(**/.env)"]' >/dev/null \
    || fail "merged scout settings are wrong: $settings"
  pass "a scout launch receives the overlay too"
}

test_keep_ai_trailers_still_merges() {
  local dir out settings
  dir=$(new_case trailers '{"permissions":{"deny":["Read(**/.env)"]}}')
  : > "$dir/home/config/keep-ai-trailers"
  out=$(spawn_case "$dir" trailers --mode no-mistakes --yolo off) || fail "spawn should succeed: $out"
  settings=$(settings_arg "$(launch_of "$dir")") || fail "launch carries no --settings"
  printf '%s' "$settings" | jq -e '.feedbackDrafts == "off" and (has("attribution") | not) and .permissions.deny == ["Read(**/.env)"]' >/dev/null \
    || fail "keep-ai-trailers settings are wrong: $settings"
  pass "with keep-ai-trailers the overlay merges without adding attribution"
}

test_quote_in_overlay_survives_the_launch() {
  local dir out settings
  dir=$(new_case quote '{"permissions":{"additionalDirectories":["/opt/alice'"'"'s plans"]}}')
  out=$(spawn_case "$dir" quote --mode no-mistakes --yolo off) || fail "spawn should succeed: $out"
  settings=$(settings_arg "$(launch_of "$dir")") || fail "launch carries no --settings"
  printf '%s' "$settings" | jq -e '.permissions.additionalDirectories == ["/opt/alice'"'"'s plans"]' >/dev/null \
    || fail "a single quote in the overlay was not preserved: $settings"
  pass "a single quote in an overlay value survives the launch quoting"
}

test_auto_continue_key_is_dropped_with_a_warning() {
  local dir out settings
  dir=$(new_case autocontinue '{"autoContinueAtUsageLimit":false,"permissions":{"deny":["Read(**/.env)"]}}')
  out=$(spawn_case "$dir" autocontinue --mode no-mistakes --yolo off) || fail "spawn should succeed: $out"
  assert_contains "$out" "warning: config/claude-worker-settings.json" "the spawn must warn about the dropped key"
  assert_contains "$out" "autoContinueAtUsageLimit" "the warning must name the dropped key"
  settings=$(settings_arg "$(launch_of "$dir")") || fail "launch carries no --settings"
  printf '%s' "$settings" | jq -e '(has("autoContinueAtUsageLimit") | not) and .permissions.deny == ["Read(**/.env)"]' >/dev/null \
    || fail "autoContinueAtUsageLimit reached the worker settings: $settings"
  pass "an overlay's autoContinueAtUsageLimit is dropped with a warning and the rest still merges"
}

test_malformed_overlay_refuses_before_launch() {
  local case_name content dir out status
  for case_name in not-json array deny-string permissions-list empty; do
    case "$case_name" in
    not-json) content='{"permissions":' ;;
    array) content='["Read(**/.env)"]' ;;
    deny-string) content='{"permissions":{"deny":"Read(**/.env)"}}' ;;
    permissions-list) content='{"permissions":["deny"]}' ;;
    empty) content='' ;;
    esac
    dir=$(new_case "bad-$case_name" "$content")
    out=$(spawn_case "$dir" "bad-$case_name" --mode no-mistakes --yolo off)
    status=$?
    expect_code 1 "$status" "a malformed overlay ($case_name) must refuse the spawn"
    assert_contains "$out" "config/claude-worker-settings.json" "refusal must name the file ($case_name)"
    assert_contains "$out" "malformed" "refusal must say the file is malformed ($case_name)"
    [ ! -s "$dir/launch.log" ] || fail "a malformed overlay ($case_name) launched an agent"
    assert_absent "$dir/home/state/bad-$case_name.meta" "a malformed overlay ($case_name) wrote metadata"
  done
  pass "a malformed overlay refuses the spawn before any launch or metadata"
}

test_absent_overlay_keeps_the_launch_unchanged
test_overlay_merges_into_ship_settings
test_overlay_reaches_scout_settings
test_keep_ai_trailers_still_merges
test_quote_in_overlay_survives_the_launch
test_auto_continue_key_is_dropped_with_a_warning
test_malformed_overlay_refuses_before_launch
