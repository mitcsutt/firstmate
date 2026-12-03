#!/usr/bin/env bash
# fm-provider-check.sh - detect a Claude provider mismatch between firstmate and
# what its launches and live fleet processes actually run on.
#
# Usage: fm-provider-check.sh [--verbose]
#          Read-only. Prints one "PROVIDER_MISMATCH: ..." line per finding and
#          exits 0; silent when everything agrees. --verbose also prints a
#          "PROVIDER_CHECK: ..." summary of what was compared, so an on-demand
#          run can be told apart from one that checked nothing.
#          fm-bootstrap.sh runs this on the primary home, so session start and
#          every detect-only bootstrap surface the same lines.
#
# Firstmate's provider is the set of CLAUDE_CODE_USE_* switches
# (FM_WORKER_ACCOUNT_CLAUDE_PROVIDER_SWITCHES) that are on in its own
# environment. A surface is a MISMATCH when it carries a switch that is on there
# while firstmate's own environment has it off, because that is the direction
# that silently spends the wrong provider. The opposite direction is not
# reported: an account-pinned launch deliberately sheds every switch.
# Surfaces checked:
#   - the tmux server's global environment, which every new pane inherits
#   - the hc server processes, which every terminal they start inherits
#   - every live Claude process whose FM_HOME is this home or a registered local
#     secondmate home (named by secondmate id or task id, never pid alone)
#
# Environment overrides, for tests: FM_PROVIDER_CHECK_TMUX and
# FM_PROVIDER_CHECK_HC replace the tmux and hc commands.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FM_ROOT="${FM_ROOT_OVERRIDE:-$(cd "$SCRIPT_DIR/.." && pwd)}"
FM_HOME="${FM_HOME:-${FM_ROOT_OVERRIDE:-$FM_ROOT}}"
DATA="${FM_DATA_OVERRIDE:-$FM_HOME/data}"
# shellcheck source=bin/fm-worker-account-lib.sh disable=SC1091
. "$SCRIPT_DIR/fm-worker-account-lib.sh"
# shellcheck source=bin/fm-secondmate-registry-lib.sh disable=SC1091
. "$SCRIPT_DIR/fm-secondmate-registry-lib.sh"
# shellcheck source=bin/fm-timeout-lib.sh disable=SC1091
. "$SCRIPT_DIR/fm-timeout-lib.sh"

PROVIDER_CHECK_TMUX=${FM_PROVIDER_CHECK_TMUX:-tmux}
PROVIDER_CHECK_HC=${FM_PROVIDER_CHECK_HC:-hc}
PROVIDER_CHECK_BOUND=5
VERBOSE=0
[ "${1:-}" = "--verbose" ] && VERBOSE=1

provider_switch_on() {  # <value>
  case $(printf '%s' "$1" | tr '[:upper:]' '[:lower:]') in
  1 | true | yes | on) return 0 ;;
  esac
  return 1
}

# Prints the NAME=value pairs, one per line, of switches that are on in the
# KEY=VALUE text on stdin (an env listing, or a ps eww line split on spaces).
provider_switches_on() {
  local pair name
  while IFS= read -r pair; do
    name=${pair%%=*}
    case " $FM_WORKER_ACCOUNT_CLAUDE_PROVIDER_SWITCHES " in
    *" $name "*) provider_switch_on "${pair#*=}" && printf '%s\n' "$pair" ;;
    esac
  done < <(tr ' ' '\n' | grep -E '^CLAUDE_CODE_USE_[A-Z0-9_]+=')
}

# Prints the environment of a live pid as space-separated KEY=VALUE text.
provider_pid_env() {  # <pid>
  if [ -r "/proc/$1/environ" ]; then
    tr '\0' ' ' <"/proc/$1/environ"
  else
    ps eww -p "$1" -o command= 2>/dev/null
  fi
}

FIRSTMATE_ON=$(env | provider_switches_on)
FIRSTMATE_DESC="the ordinary Claude login"
[ -z "$FIRSTMATE_ON" ] || FIRSTMATE_DESC="$(printf '%s' "$FIRSTMATE_ON" | tr '\n' ' ')"
FINDINGS=0
CHECKED=""

# Reports each switch on in the stdin text that firstmate's own environment lacks.
report_extra_switches() {  # <where> <fix>
  local pair extra=""
  while IFS= read -r pair; do
    [ -n "$pair" ] || continue
    printf '%s\n' "$FIRSTMATE_ON" | grep -qxF "$pair" || extra="$extra $pair"
  done
  [ -n "$extra" ] || return 0
  FINDINGS=$((FINDINGS + 1))
  echo "PROVIDER_MISMATCH: $1 carries${extra} but firstmate runs on $FIRSTMATE_DESC; $2"
}

check_tmux() {
  local out
  command -v "$PROVIDER_CHECK_TMUX" >/dev/null 2>&1 || return 0
  out=$(fm_run_timed "$PROVIDER_CHECK_BOUND" "$PROVIDER_CHECK_TMUX" show-environment -g 2>/dev/null) || return 0
  CHECKED="$CHECKED tmux-global-env"
  printf '%s\n' "$out" | provider_switches_on | report_extra_switches \
    "the tmux global environment (every new pane inherits it)" \
    "clear it with tmux set-environment -g -u <NAME>, then relaunch the panes that started after it was set"
}

check_hc() {
  local out pids pid
  command -v "$PROVIDER_CHECK_HC" >/dev/null 2>&1 || return 0
  out=$(fm_run_timed "$PROVIDER_CHECK_BOUND" "$PROVIDER_CHECK_HC" server status 2>/dev/null) || return 0
  # The server pid and its terminal holder pid both appear as "pid":N.
  pids=$(printf '%s' "$out" | grep -oE '"pid":[0-9]+' | cut -d: -f2 | sort -u)
  for pid in $pids; do
    kill -0 "$pid" 2>/dev/null || continue
    CHECKED="$CHECKED hc-pid-$pid"
    provider_pid_env "$pid" | provider_switches_on | report_extra_switches \
      "the hc server process (pid $pid; every terminal it starts inherits it)" \
      "restart hc (hc server restart parks kept terminals) from a session without the switch, then relaunch the affected terminals"
  done
}

# Prints "<home>\t<label>" for this home and every registered local secondmate.
fleet_homes() {
  local line
  printf '%s\t%s\n' "$FM_HOME" "main home"
  [ -r "$DATA/secondmates.md" ] || return 0
  while IFS= read -r line; do
    secondmate_registry_parse_line "$line" || continue
    [ "$SECONDMATE_REGISTRY_REMOTE" = 0 ] || continue
    [ -n "$SECONDMATE_REGISTRY_HOME" ] || continue
    printf '%s\t%s\n' "$SECONDMATE_REGISTRY_HOME" "secondmate $SECONDMATE_REGISTRY_ID"
  done <"$DATA/secondmates.md"
}

check_processes() {
  local homes pid cmd first env_text home label task row
  homes=$(fleet_homes)
  while read -r pid cmd; do
    first=${cmd%% *}
    [ "${first##*/}" = claude ] || continue
    case " $cmd " in
    *" bg-spare "* | *" bg-pty-host "* | *" daemon "* | *" --output-format "*) continue ;;
    esac
    env_text=$(provider_pid_env "$pid")
    home=$(printf '%s\n' "$env_text" | tr ' ' '\n' | sed -n 's/^FM_HOME=//p' | head -1)
    [ -n "$home" ] || continue
    row=$(printf '%s\n' "$homes" | awk -F'\t' -v h="$home" '$1 == h { print $2; exit }')
    [ -n "$row" ] || continue
    label=$row
    task=$(printf '%s\n' "$env_text" | tr ' ' '\n' | sed -n 's/^FM_TASK_ID=//p' | head -1)
    [ -z "$task" ] || label="worker $task of the $row"
    CHECKED="$CHECKED claude-pid-$pid"
    printf '%s\n' "$env_text" | provider_switches_on | report_extra_switches \
      "$label (live Claude process $pid)" \
      "relaunch it so it picks up firstmate's provider (bin/fm-control.sh <id> relaunch)"
  done < <(ps -axo pid=,command= 2>/dev/null)
}

check_tmux
check_hc
check_processes

if [ "$VERBOSE" = 1 ]; then
  echo "PROVIDER_CHECK: firstmate provider: $FIRSTMATE_DESC; compared:${CHECKED:- nothing}; mismatches: $FINDINGS"
fi
exit 0
