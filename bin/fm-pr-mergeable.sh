#!/usr/bin/env bash
# Tell the captain when one of their own open PRs becomes mergeable, and when a
# PR's required reviewers are not all requested.
#
# Usage:
#   fm-pr-mergeable.sh poll
#   fm-pr-mergeable.sh arm
#
# Opt-in: with config/pr-mergeable absent, poll exits silently without reading
# or writing anything, and arm refuses (docs/configuration.md).
#
# Why it exists: bin/fm-pr-health.sh and bin/fm-contributions.sh read only PRs a
# firstmate task owns, so a PR the captain opened by hand that gains its approval
# was never surfaced. poll reads every open PR the captain authored through
# bin/fm-prs.sh mine, at most every 15 minutes (FM_PR_MERGEABLE_INTERVAL, seconds),
# and bin/fm-pr-mergeable.mjs owns the rule: one dashboard merge question per
# mergeable PR (deduped on PR URL and head), a held task behind it so a merge
# answer runs through bin/fm-pr-merge.sh, one reviewer question per PR whose
# required reviewers are not requested, and nothing changed when GitHub cannot
# be read (one wake line, and one more after an hour). It never comments on,
# edits, reviews or merges a PR, and never requests a reviewer.
#
# arm writes state/pr-mergeable.check.sh and binds it through
# bin/fm-check-register.sh, so the watcher's check sweep runs poll. Session start
# arms it when the flag exists. Wake lines read `check: pr-mergeable: <line>`.
set -eu
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FM_ROOT="${FM_ROOT_OVERRIDE:-$(cd "$SCRIPT_DIR/.." && pwd)}"
FM_HOME="${FM_HOME:-$FM_ROOT}"
STATE="${FM_STATE_OVERRIDE:-$FM_HOME/state}"
DATA="${FM_DATA_OVERRIDE:-$FM_HOME/data}"
CONFIG="${FM_CONFIG_OVERRIDE:-$FM_HOME/config}"
export FM_HOME FM_STATE_OVERRIDE="$STATE" FM_DATA_OVERRIDE="$DATA" FM_CONFIG_OVERRIDE="$CONFIG"
# shellcheck source=bin/fm-pr-lib.sh
. "$SCRIPT_DIR/fm-pr-lib.sh"

fail() { printf 'fm-pr-mergeable: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -eu$/s/^# \{0,1\}//p' "$0" | sed '$d'; }
case "${1:-}" in -h|--help) usage; exit 0 ;; esac

flag_on() { [ -e "$CONFIG/pr-mergeable" ]; }

poll() {
  flag_on || exit 0
  command -v node >/dev/null 2>&1 || fail 'node is required'
  [ -d "$STATE" ] && [ ! -L "$STATE" ] || fail 'state directory unavailable'
  # shellcheck source=bin/fm-wake-lib.sh
  . "$SCRIPT_DIR/fm-wake-lib.sh"
  fm_lock_try_acquire "$STATE/.pr-mergeable.lock" || exit 0
  trap 'fm_lock_release "$STATE/.pr-mergeable.lock" || true' EXIT
  node "$SCRIPT_DIR/fm-pr-mergeable.mjs" poll
}

arm() {
  local staged
  flag_on || fail 'config/pr-mergeable is absent; the mergeable-PR check stays off'
  [ -d "$STATE" ] && [ ! -L "$STATE" ] || fail 'state directory unavailable'
  fm_pr_regular_destination_on_device_or_absent "$STATE/pr-mergeable.check.sh" "$(fm_pr_file_device "$STATE")" \
    || fail 'unsafe check destination'
  staged=$(umask 077; mktemp "$STATE/.pr-mergeable-check.XXXXXX")
  printf '%s\n' '#!/usr/bin/env bash' \
    "export FM_HOME=$(printf '%q' "$FM_HOME")" \
    "export FM_STATE_OVERRIDE=$(printf '%q' "$STATE")" \
    "export FM_DATA_OVERRIDE=$(printf '%q' "$DATA")" \
    "export FM_CONFIG_OVERRIDE=$(printf '%q' "$CONFIG")" \
    "exec $(printf '%q' "$SCRIPT_DIR/fm-pr-mergeable.sh") poll" > "$staged"
  chmod 700 "$staged"
  mv -f -- "$staged" "$STATE/pr-mergeable.check.sh"
  "$SCRIPT_DIR/fm-check-register.sh" pr-mergeable
}

case "${1:-}" in
  poll) [ "$#" -eq 1 ] || fail 'poll takes no arguments'; poll ;;
  arm) [ "$#" -eq 1 ] || fail 'arm takes no arguments'; arm ;;
  *) usage >&2; exit 2 ;;
esac
