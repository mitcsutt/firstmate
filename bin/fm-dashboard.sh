#!/usr/bin/env bash
# fm-dashboard.sh - start, stop and find the firstmate dashboard: one local
# page of everything waiting on the captain, live, with a desktop alert for
# each new question.
#
# bin/fm-dashboard.mjs is the server and owns its HTTP surface; bin/fm-ask.sh
# owns the ask records it shows.
#
# Usage:
#   fm-dashboard.sh start      start the server for this home unless it runs; print its URL
#   fm-dashboard.sh stop       stop it
#   fm-dashboard.sh status     print `running <url> pid <pid>` (exit 0) or `stopped` (exit 3)
#   fm-dashboard.sh url        print the URL of the running server (exit 1 when stopped)
#   fm-dashboard.sh open [Q<n>]  open the running page, or one card, in the default browser
#   fm-dashboard.sh surface    print the captain surface for this home: lavish or dashboard
#   fm-dashboard.sh ensure     start the server when the surface is dashboard, stop it otherwise
#
# The captain surface is the opt-in switch (docs/configuration.md, "Captain
# surface"): FM_CAPTAIN_SURFACE, else the first non-blank line of
# config/captain-surface, else lavish; anything other than `dashboard` means
# lavish. A secondmate home is always lavish, because the captain talks only to
# the main home. `surface` is the one reader; every caller uses it.
#
# The server listens on 127.0.0.1 only. Its port is FM_DASHBOARD_PORT, else the
# first non-blank line of config/dashboard-port, else 4390; 0 picks a free port.
# Desktop alerts use terminal-notifier when installed, else osascript; a
# config/dashboard-alerts file holding `off` silences them. Runtime files live
# in state/dashboard/: server.json while it runs, and server.log.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=bin/fm-primary-scope-lib.sh
. "$SCRIPT_DIR/fm-primary-scope-lib.sh"
FM_ROOT="${FM_ROOT_OVERRIDE:-$(cd "$SCRIPT_DIR/.." && pwd)}"
FM_HOME="${FM_HOME:-$FM_ROOT}"
STATE="${FM_STATE_OVERRIDE:-$FM_HOME/state}"
CONFIG="${FM_CONFIG_OVERRIDE:-$FM_HOME/config}"
RUN="$STATE/dashboard"
RECORD="$RUN/server.json"
LOG="$RUN/server.log"
START_WAIT_SECS=${FM_DASHBOARD_START_WAIT:-10}

die() { printf 'fm-dashboard: %s\n' "$*" >&2; exit 1; }

first_line() {  # <config-file-name>
  local path="$CONFIG/$1" line
  [ -r "$path" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%%#*}
    line=${line#"${line%%[![:space:]]*}"}
    line=${line%"${line##*[![:space:]]}"}
    [ -n "$line" ] || continue
    printf '%s' "$line"
    return 0
  done < "$path"
}

port() {
  local p=${FM_DASHBOARD_PORT:-}
  [ -n "$p" ] || p=$(first_line dashboard-port)
  [ -n "$p" ] || p=4390
  case "$p" in
    ''|*[!0-9]*) die "the dashboard port must be a number: $p" ;;
  esac
  printf '%s' "$p"
}

record_field() {  # <field>
  [ -r "$RECORD" ] || return 1
  node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const v = r[process.argv[2]]; if (v === undefined) process.exit(1); process.stdout.write(String(v));' \
    "$RECORD" "$1" 2>/dev/null
}

# The pid in server.json counts only while it is alive AND is this server, so a
# recycled pid is never mistaken for the dashboard or signalled.
running_pid() {
  local pid cmd
  pid=$(record_field pid) || return 1
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  kill -0 "$pid" 2>/dev/null || return 1
  cmd=$(ps -p "$pid" -o command= 2>/dev/null) || return 1
  case "$cmd" in
    *fm-dashboard.mjs*) printf '%s' "$pid" ;;
    *) return 1 ;;
  esac
}

cmd_start() {
  local pid p i
  if pid=$(running_pid); then
    record_field url
    printf '\n'
    return 0
  fi
  command -v node >/dev/null 2>&1 || die "node is required"
  p=$(port)
  mkdir -p "$RUN"
  rm -f "$RECORD"
  # Detached three ways (subshell, nohup, stdio closed) so the server outlives
  # the shell, session-start hook or agent turn that started it.
  ( FM_HOME="$FM_HOME" FM_STATE_OVERRIDE="$STATE" FM_CONFIG_OVERRIDE="$CONFIG" \
      nohup node "$SCRIPT_DIR/fm-dashboard.mjs" --port "$p" </dev/null >>"$LOG" 2>&1 & )
  for ((i = 0; i < START_WAIT_SECS * 10; i++)); do
    if running_pid >/dev/null; then
      record_field url
      printf '\n'
      return 0
    fi
    sleep 0.1
  done
  die "the dashboard did not start on 127.0.0.1:$p; see $LOG"
}

cmd_stop() {
  local pid i
  if ! pid=$(running_pid); then
    rm -f "$RECORD"
    printf 'stopped\n'
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null || true
  for ((i = 0; i < 50; i++)); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null || true
  rm -f "$RECORD"
  printf 'stopped\n'
}

cmd_status() {
  local pid
  if pid=$(running_pid); then
    printf 'running %s pid %s\n' "$(record_field url)" "$pid"
    return 0
  fi
  printf 'stopped\n'
  return 3
}

cmd_url() {
  running_pid >/dev/null || die "the dashboard is not running; start it with bin/fm-dashboard.sh start"
  record_field url
  printf '\n'
}

surface() {
  local s=${FM_CAPTAIN_SURFACE:-}
  if fm_root_is_secondmate_home "$FM_HOME"; then
    printf lavish
    return 0
  fi
  [ -n "$s" ] || s=$(first_line captain-surface)
  case "$s" in
    dashboard) printf dashboard ;;
    *) printf lavish ;;
  esac
}

cmd_ensure() {
  if [ "$(surface)" = dashboard ]; then
    cmd_start
  else
    cmd_stop
  fi
}

cmd_open() {
  local url anchor=${1:-}
  url=$(cmd_url)
  if [ -n "$anchor" ]; then
    case "$anchor" in
      Q[1-9]*) url="$url#$anchor" ;;
      *) die "open takes an ask id like Q104" ;;
    esac
  fi
  command -v open >/dev/null 2>&1 || { printf '%s\n' "$url"; return 0; }
  open "$url"
}

case "${1:-}" in
  start) shift; cmd_start "$@" ;;
  stop) shift; cmd_stop "$@" ;;
  status) shift; cmd_status "$@" ;;
  url) shift; cmd_url "$@" ;;
  open) shift; cmd_open "$@" ;;
  surface) shift; surface; printf '\n' ;;
  ensure) shift; cmd_ensure "$@" ;;
  -h|--help) sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) printf 'usage: fm-dashboard.sh start|stop|status|url|open [Q<n>]|surface|ensure\n' >&2; exit 2 ;;
esac
