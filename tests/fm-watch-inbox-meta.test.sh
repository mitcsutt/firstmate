#!/usr/bin/env bash
# Non-T3 inbox steering retains the recorded metadata's activity verdict,
# including partial records that still identify a terminal but lack a target.
set -eu

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TMP_ROOT=$(fm_test_tmproot fm-watch-inbox-meta)
mkdir -p "$TMP_ROOT/state" "$TMP_ROOT/config"

FM_HOME="$TMP_ROOT" FM_STATE_OVERRIDE="$TMP_ROOT/state" \
  FM_BUSY_REGEX=BUSYTOKEN bash -eu -c '
  . "$1/bin/fm-watch.sh"
  meta="$STATE/worker.meta"
  printf "terminal=lab:fm-worker\nharness=grok\nkind=ship\n" > "$meta"

  verdict=$(fm_busy_classify_meta "$meta" worker "$STATE" "BUSYTOKEN active")
  [ "$verdict" = "unknown no-target" ]
  # The terminal and rendered busy token alone would classify busy.
  fm_busy_is_busy tmux lab:fm-worker grok worker "$STATE" "BUSYTOKEN active"
  if inbox_steer_busy lab:fm-worker tmux worker "BUSYTOKEN active"; then
    echo "missing metadata target incorrectly deferred non-T3 steering" >&2
    exit 1
  fi

  printf "window=lab:fm-worker\n" >> "$meta"
  inbox_steer_busy lab:fm-worker tmux worker "BUSYTOKEN active"
  if inbox_steer_busy lab:fm-worker tmux worker "quiet output"; then
    echo "idle non-T3 metadata incorrectly deferred steering" >&2
    exit 1
  fi
' _ "$ROOT"

pass "non-T3 inbox guard preserves no-target uncertainty and recorded busy/idle verdicts"

# A stuck-busy reason names when the worker's turn began against when the steer
# arrived and never calls the steer unread.
mkdir -p "$TMP_ROOT/state/turn.inbox"
FM_HOME="$TMP_ROOT" FM_STATE_OVERRIDE="$TMP_ROOT/state" bash -eu -c '
  . "$1/bin/fm-watch.sh"
  rec="$STATE/turn.inbox/001.msg"
  printf "steer\n" > "$rec"
  base=$(( $(date +%s) - 600 ))
  fmt=$(date -r "$base" +%Y%m%d%H%M.%S 2>/dev/null || date -d "@$base" +%Y%m%d%H%M.%S)
  touch -t "$fmt" "$rec"
  clause=$(inbox_busy_turn_clause turn "$rec")
  case "$clause" in *"turn start is unknown"*) ;; *) echo "no busy record should read unknown: $clause" >&2; exit 1 ;; esac

  gen=$("$1/bin/fm-busy-event.sh" arm "$STATE" turn)
  write_busy() { printf "v1 gen=%s seq=2 state=busy source=claude-hook event=UserPromptSubmit ts=%s\n" "$gen" "$1" > "$STATE/turn.busy-state"; }

  write_busy $((base + 3))
  clause=$(inbox_busy_turn_clause turn "$rec")
  case "$clause" in *"mid-turn since"*"3s after the steer arrived"*"probably working on it"*) ;; *) echo "turn after message not reported: $clause" >&2; exit 1 ;; esac
  case "$clause" in *unread*) echo "clause claims unread: $clause" >&2; exit 1 ;; esac

  write_busy $((base - 30))
  clause=$(inbox_busy_turn_clause turn "$rec")
  case "$clause" in *"30s before the steer arrived"*) ;; *) echo "turn before message not reported: $clause" >&2; exit 1 ;; esac
' _ "$ROOT"

pass "stuck-busy reason compares the worker's turn start with the steer's arrival and never says unread"
