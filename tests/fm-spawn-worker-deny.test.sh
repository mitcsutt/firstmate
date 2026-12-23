#!/usr/bin/env bash
# tests/fm-spawn-worker-deny.test.sh - a Claude ship or scout worker launches
# with permissions.deny rules for screen-opening and infrastructure-write
# commands, while read-only commands stay allowed.
#
# The assertions drive the real spawn against a fake pane and a real isolated
# git worktree, then read the settings file the worker's Claude Code loads.
set -u

# shellcheck source=tests/fixtures.sh
. "$(dirname "${BASH_SOURCE[0]}")/fixtures.sh"

TMP_ROOT=$(fm_test_tmproot fm-spawn-worker-deny)

# spawn_claude_worker <name> [extra fm-spawn args...] - echoes the settings path.
spawn_claude_worker() {
  local name=$1 case_dir home proj wt fakebin out
  shift
  case_dir="$TMP_ROOT/$name"
  home="$case_dir/home"
  proj="$case_dir/project"
  wt="$case_dir/wt"
  fakebin=$(fm_test_make_spawn_fakebin "$case_dir/fake")
  fm_test_spawn_home "$home" claude
  fm_git_worktree "$proj" "$wt" "wt-$name"
  fm_test_spawn_brief "$home" "$name-a1"
  : > "$case_dir/launch.log"
  : > "$case_dir/pane.log"
  out=$(FM_FAKE_LAUNCH_LOG="$case_dir/launch.log" FM_FAKE_PANE_LOG="$case_dir/pane.log" \
    fm_test_run_spawn "$home" "$wt" "$fakebin" "$name-a1" "$proj" "$@") \
    || fail "$name: spawn should succeed: $out"
  printf '%s\n' "$wt/.claude/settings.local.json"
}

deny_list() {
  node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(((d.permissions || {}).deny || []).join("\n"))' "$1"
}

test_ship_worker_gets_deny_rules() {
  local settings deny rule
  settings=$(spawn_claude_worker ship --mode no-mistakes --yolo off)
  [ -f "$settings" ] || fail "ship worker settings file missing: $settings"
  deny=$(deny_list "$settings")
  for rule in 'Bash(open:*)' 'Bash(osascript:*)' 'Bash(gh * --web*)' \
    'Bash(pulumi up:*)' 'Bash(pulumi destroy:*)' 'Bash(pulumi refresh:*)' \
    'Bash(kubectl apply:*)' 'Bash(kubectl delete:*)' 'Bash(kubectl edit:*)' 'Bash(kubectl patch:*)' \
    'Bash(devbox restart:*)' 'Bash(devbox build:*)'; do
    assert_contains "$deny" "$rule" "ship worker settings must deny $rule"
  done
  pass "a claude ship worker's settings deny screen-opening and infra-write commands"
}

test_read_only_commands_stay_allowed() {
  local settings deny
  settings=$(spawn_claude_worker readonly --mode no-mistakes --yolo off)
  deny=$(deny_list "$settings")
  case "$deny" in
    *'Bash(gh:*)'* | *'Bash(git'* | *'kubectl get'* | *'kubectl describe'* | *'kubectl logs'* | *'pulumi preview'* | *'pulumi stack'*)
      fail "read-only commands must not be denied, got:"$'\n'"$deny" ;;
  esac
  [ "$(node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(Object.keys(d.hooks).includes("UserPromptSubmit") ? "ok" : "no")' "$settings")" = ok ] \
    || fail "the busy hooks must survive next to the deny rules"
  pass "read-only commands are not denied and the busy hooks are kept"
}

test_scout_worker_gets_deny_rules() {
  local settings deny
  settings=$(spawn_claude_worker scout --scout)
  deny=$(deny_list "$settings")
  assert_contains "$deny" 'Bash(open:*)' "scout worker settings must deny open"
  pass "a claude scout worker's settings deny screen-opening commands"
}

test_ship_worker_gets_deny_rules
test_read_only_commands_stay_allowed
test_scout_worker_gets_deny_rules
