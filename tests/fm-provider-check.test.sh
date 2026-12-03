#!/usr/bin/env bash
# Behavior tests for bin/fm-provider-check.sh, the on-demand and bootstrap
# guard that reports a Claude provider switch (CLAUDE_CODE_USE_*) on a surface
# new launches inherit or on a live fleet process when firstmate itself is not
# on that provider.
#
# Live surfaces are real processes: stand-ins named claude (exec -a) carrying a
# chosen environment, and fake tmux and hc commands that answer the way the
# real ones print. The tmux server and hc daemon of the machine running the
# suite are never read, because both commands are replaced.
set -u

# shellcheck source=tests/fixtures.sh
. "$(dirname "${BASH_SOURCE[0]}")/fixtures.sh"

ROOT=${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
TMP_ROOT=$(fm_test_tmproot fm-provider-check)
STANDIN_PIDS=""
unset CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY CLAUDE_CODE_USE_ANTHROPIC_AWS CLAUDE_CODE_USE_MANTLE

cleanup_standins() {
  local pid
  for pid in $STANDIN_PIDS; do kill "$pid" 2>/dev/null || true; done
}
trap 'cleanup_standins; fm_test_cleanup' EXIT

# make_case <name>: builds <case>/home (with data/) and fake tmux and hc
# commands that print what $CASE/tmux-env and $CASE/hc-status hold.
make_case() {
  local dir="$TMP_ROOT/$1"
  mkdir -p "$dir/home/data" "$dir/bin"
  : > "$dir/tmux-env"
  : > "$dir/hc-status"
  cat > "$dir/bin/tmux" <<SH
#!/usr/bin/env bash
[ "\${1:-}" = show-environment ] && [ "\${2:-}" = -g ] && cat '$dir/tmux-env'
SH
  cat > "$dir/bin/hc" <<SH
#!/usr/bin/env bash
[ "\${1:-} \${2:-}" = "server status" ] && cat '$dir/hc-status'
SH
  chmod +x "$dir/bin/tmux" "$dir/bin/hc"
  printf '%s\n' "$dir"
}

# standin_claude <case-dir> <FM_HOME> <task-or-empty> [VAR=value...]
# Starts a long-lived process whose command is "claude" and whose environment
# carries the given variables; prints its pid. ps shows the environment of a
# non-platform binary only on macOS, so the stand-in is a signed copy of sleep
# reached through a symlink named claude.
standin_claude() {
  local dir=$1 home=$2 task=$3 pid copy i=0
  shift 3
  if [ ! -e "$dir/standin/claude" ]; then
    mkdir -p "$dir/standin"
    copy=$(fm_test_nonplatform_binary "$(command -v sleep)" "$dir/standin") || fail "could not build a claude stand-in"
    ln -s "$copy" "$dir/standin/claude"
  fi
  if [ -n "$task" ]; then
    env FM_HOME="$home" FM_TASK_ID="$task" "$@" "$dir/standin/claude" 300 >/dev/null 2>&1 &
  else
    env FM_HOME="$home" "$@" "$dir/standin/claude" 300 >/dev/null 2>&1 &
  fi
  pid=$!
  STANDIN_PIDS="$STANDIN_PIDS $pid"
  while [ "$i" -lt 50 ]; do
    ps eww -p "$pid" -o command= 2>/dev/null | grep -q "FM_HOME=$home" && break
    sleep 0.1
    i=$((i + 1))
  done
  printf '%s\n' "$pid"
}

run_check() {  # <case-dir> [args...]
  local dir=$1
  shift
  FM_HOME="$dir/home" FM_PROVIDER_CHECK_TMUX="$dir/bin/tmux" FM_PROVIDER_CHECK_HC="$dir/bin/hc" \
    bash "$ROOT/bin/fm-provider-check.sh" "$@"
}

test_clean_fleet_is_silent_and_verbose_names_what_was_compared() {
  local dir out
  dir=$(make_case clean)
  printf 'AWS_PROFILE=default\nANTHROPIC_DEFAULT_OPUS_MODEL=x\n' > "$dir/tmux-env"
  out=$(run_check "$dir")
  assert_equals "" "$out" "a clean fleet printed a finding"
  out=$(run_check "$dir" --verbose)
  assert_contains "$out" "PROVIDER_CHECK: firstmate provider: the ordinary Claude login" "verbose run did not name firstmate's provider"
  assert_contains "$out" "compared: tmux-global-env" "verbose run did not say it read the tmux environment"
  assert_contains "$out" "mismatches: 0" "verbose run did not report zero mismatches"
  pass "a clean fleet is silent and --verbose says what was compared"
}

test_tmux_global_provider_firstmate_lacks_is_reported() {
  local dir out
  dir=$(make_case tmux-bedrock)
  printf 'CLAUDE_CODE_USE_BEDROCK=1\nAWS_REGION=us-west-2\n' > "$dir/tmux-env"
  out=$(run_check "$dir")
  assert_contains "$out" "PROVIDER_MISMATCH: the tmux global environment" "tmux Bedrock switch was not reported"
  assert_contains "$out" "CLAUDE_CODE_USE_BEDROCK=1" "finding did not name the switch and value"
  assert_contains "$out" "firstmate runs on the ordinary Claude login" "finding did not say what firstmate runs on"
  assert_contains "$out" "tmux set-environment -g -u" "finding did not carry the remediation"
  pass "a tmux global provider switch firstmate lacks is reported"
}

test_switch_off_values_and_agreeing_provider_are_not_reported() {
  local out dir
  dir=$(make_case agree)
  printf 'CLAUDE_CODE_USE_BEDROCK=0\nCLAUDE_CODE_USE_VERTEX=\n' > "$dir/tmux-env"
  out=$(run_check "$dir")
  assert_equals "" "$out" "an off switch was reported"
  printf 'CLAUDE_CODE_USE_BEDROCK=1\n' > "$dir/tmux-env"
  out=$(CLAUDE_CODE_USE_BEDROCK=1 run_check "$dir")
  assert_equals "" "$out" "a provider firstmate itself runs on was reported"
  out=$(CLAUDE_CODE_USE_BEDROCK=1 run_check "$dir" --verbose)
  assert_contains "$out" "firstmate provider: CLAUDE_CODE_USE_BEDROCK=1" "verbose run did not name firstmate's own provider"
  pass "off values and a provider firstmate shares are not mismatches"
}

test_a_different_provider_than_firstmates_is_reported() {
  local dir out
  dir=$(make_case other-provider)
  printf 'CLAUDE_CODE_USE_VERTEX=1\n' > "$dir/tmux-env"
  out=$(CLAUDE_CODE_USE_BEDROCK=1 run_check "$dir")
  assert_contains "$out" "carries CLAUDE_CODE_USE_VERTEX=1 but firstmate runs on CLAUDE_CODE_USE_BEDROCK=1" "a differing provider was not reported"
  pass "a provider other than firstmate's is reported"
}

test_live_claude_processes_are_named_by_mate_and_task() {
  local dir out mate_pid worker_pid clean_pid foreign_pid
  dir=$(make_case live)
  printf -- '- mate-a - Owns CI. (home: %s/ci-home; scope: CI work; projects: acme-infra; added 2026-11-06)\n' "$dir" > "$dir/home/data/secondmates.md"
  mate_pid=$(standin_claude "$dir" "$dir/ci-home" "" CLAUDE_CODE_USE_BEDROCK=1)
  worker_pid=$(standin_claude "$dir" "$dir/home" "fix-widget" CLAUDE_CODE_USE_BEDROCK=1)
  clean_pid=$(standin_claude "$dir" "$dir/home" "clean-task")
  foreign_pid=$(standin_claude "$dir" "$dir/other-home" "foreign" CLAUDE_CODE_USE_BEDROCK=1)
  out=$(run_check "$dir")
  assert_contains "$out" "PROVIDER_MISMATCH: secondmate mate-a (live Claude process $mate_pid) carries CLAUDE_CODE_USE_BEDROCK=1" "the secondmate process was not named by its id"
  assert_contains "$out" "worker fix-widget of the main home (live Claude process $worker_pid)" "the worker process was not named by its task"
  assert_not_contains "$out" "$clean_pid" "a process without a switch was reported"
  assert_not_contains "$out" "$foreign_pid" "a process outside this fleet's homes was reported"
  pass "live Claude processes are named by secondmate id or task id and only this fleet's are checked"
}

test_hc_server_environment_is_checked() {
  local dir out pid
  dir=$(make_case hc)
  pid=$(standin_claude "$dir" "$dir/elsewhere" "" CLAUDE_CODE_USE_BEDROCK=1)
  printf '{"holder":{"pid":%s},"pid":%s,"version":"0"}\n' "$pid" "$pid" > "$dir/hc-status"
  out=$(run_check "$dir")
  assert_contains "$out" "PROVIDER_MISMATCH: the hc server process (pid $pid" "the hc server environment was not reported"
  assert_contains "$out" "hc server restart" "the hc finding did not carry its remediation"
  pass "an hc server process carrying a provider switch is reported"
}

test_missing_tmux_and_hc_are_skipped_without_error() {
  local dir out
  dir=$(make_case absent)
  out=$(FM_HOME="$dir/home" FM_PROVIDER_CHECK_TMUX="$dir/bin/no-such-tmux" FM_PROVIDER_CHECK_HC="$dir/bin/no-such-hc" \
    bash "$ROOT/bin/fm-provider-check.sh" --verbose)
  assert_contains "$out" "mismatches: 0" "absent tmux and hc made the check fail"
  pass "absent tmux and hc are skipped without error"
}

test_bootstrap_surfaces_the_finding_on_the_primary_home_only() {
  local dir out
  dir=$(make_case bootstrap)
  mkdir -p "$dir/home/config" "$dir/home/state"
  printf 'CLAUDE_CODE_USE_BEDROCK=1\n' > "$dir/tmux-env"
  out=$(PATH="$dir/bin:$PATH" FM_HOME="$dir/home" FM_ROOT_OVERRIDE="$dir/home" FM_BOOTSTRAP_NETWORK=skip \
    FM_BOOTSTRAP_DETECT_ONLY=1 FM_PROVIDER_CHECK_TMUX="$dir/bin/tmux" FM_PROVIDER_CHECK_HC="$dir/bin/hc" \
    "$ROOT/bin/fm-bootstrap.sh" 2>&1)
  assert_contains "$out" "PROVIDER_MISMATCH: the tmux global environment" "bootstrap did not surface the mismatch"
  : > "$dir/home/.fm-secondmate-home"
  out=$(PATH="$dir/bin:$PATH" FM_HOME="$dir/home" FM_ROOT_OVERRIDE="$dir/home" FM_BOOTSTRAP_NETWORK=skip \
    FM_BOOTSTRAP_DETECT_ONLY=1 FM_PROVIDER_CHECK_TMUX="$dir/bin/tmux" FM_PROVIDER_CHECK_HC="$dir/bin/hc" \
    "$ROOT/bin/fm-bootstrap.sh" 2>&1)
  assert_not_contains "$out" "PROVIDER_MISMATCH" "a secondmate home's bootstrap repeated the fleet-wide finding"
  pass "bootstrap surfaces the finding on the primary home and not on a secondmate home"
}

fm_test_run \
  test_clean_fleet_is_silent_and_verbose_names_what_was_compared \
  test_tmux_global_provider_firstmate_lacks_is_reported \
  test_switch_off_values_and_agreeing_provider_are_not_reported \
  test_a_different_provider_than_firstmates_is_reported \
  test_live_claude_processes_are_named_by_mate_and_task \
  test_hc_server_environment_is_checked \
  test_missing_tmux_and_hc_are_skipped_without_error \
  test_bootstrap_surfaces_the_finding_on_the_primary_home_only
