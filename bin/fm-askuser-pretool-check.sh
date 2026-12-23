#!/usr/bin/env bash
# PreToolUse guard: deny the AskUserQuestion dialog in a home whose captain
# surface is the dashboard.
#
# The turn-end ask guard only reads the final reply text, so a decision put to
# the captain through the AskUserQuestion dialog never reaches the dashboard and
# is invisible to it. In a dashboard home every captain ask goes through
# bin/fm-ask.sh instead.
# bin/fm-dashboard.sh `surface` is the single owner of the surface decision
# (FM_CAPTAIN_SURFACE, then config/captain-surface; a secondmate home is never a
# dashboard surface). This wrapper only reads it and renders the deny.
#
# Usage:
#   <PreToolUse JSON on stdin> | bin/fm-askuser-pretool-check.sh --claude
#   bin/fm-askuser-pretool-check.sh --claude --tool AskUserQuestion
#
# Exit/output contract:
#   ALLOW - exit 0 and no output (any other tool, a non-dashboard surface, or a
#           crewmate/scout worker, which FM_TASK_ID marks).
#   DENY  - exit 2 and a Claude-shaped deny object on stderr.
#   Malformed transport, a missing jq or dashboard script fail open.
set -u

TOOL=""
TOOL_SET=0

usage() {
  cat <<'EOF2'
Usage: fm-askuser-pretool-check.sh [--claude] [--tool <tool-name>]

With no --tool, reads a PreToolUse-style JSON payload on stdin (tool_name).
Denies AskUserQuestion when the home's captain surface is the dashboard, naming
bin/fm-ask.sh as the way to ask. Exits 0 to allow and 2 to deny.
A worker (FM_TASK_ID set) is never blocked.
EOF2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --tool)
      [ "$#" -gt 1 ] || { echo "error: --tool requires a value" >&2; exit 2; }
      TOOL=$2
      TOOL_SET=1
      shift 2
      ;;
    --claude) shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[ -z "${FM_TASK_ID:-}" ] || exit 0

if [ "$TOOL_SET" -eq 0 ]; then
  command -v jq >/dev/null 2>&1 || exit 0
  PAYLOAD=$(cat 2>/dev/null || true)
  [ -n "$PAYLOAD" ] || exit 0
  TOOL=$(jq -r '(.tool_name // empty)' <<<"$PAYLOAD" 2>/dev/null) || exit 0
fi

[ "$TOOL" = AskUserQuestion ] || exit 0

case ${BASH_SOURCE[0]} in
  */*) SELF_DIR=${BASH_SOURCE[0]%/*}; SELF_DIR=${SELF_DIR:-/} ;;
  *) SELF_DIR=. ;;
esac
SCRIPT_DIR=$(CDPATH='' cd -- "$SELF_DIR" 2>/dev/null && pwd -P) || exit 0
FM_ROOT=${FM_ROOT_OVERRIDE:-$(CDPATH='' cd -- "$SCRIPT_DIR/.." 2>/dev/null && pwd -P)} || exit 0
FM_HOME="${FM_HOME:-$FM_ROOT}"
CONFIG="${FM_CONFIG_OVERRIDE:-$FM_HOME/config}"
DASH="$SCRIPT_DIR/fm-dashboard.sh"
[ -x "$DASH" ] || exit 0

SURFACE=$(FM_HOME="$FM_HOME" FM_CONFIG_OVERRIDE="$CONFIG" "$DASH" surface 2>/dev/null) || exit 0
[ "$SURFACE" = dashboard ] || exit 0

MSG='[askuser-dashboard] This home asks the captain on the dashboard, not in a dialog: file it with bin/fm-ask.sh and name the Q number in your reply.'
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny"},"systemMessage":"%s"}\n' "$MSG" >&2
exit 2
