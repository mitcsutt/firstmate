#!/usr/bin/env bash
# Library: the record behind a merge question held for the captain.
#
# bin/fm-pr-mergeable.mjs files one captain-held backlog task per merge
# question for a PR nobody here opened, and writes
# data/<task>/merge-question.json beside it (schema fm-merge-question.v1:
# task, url, repo, number, head, created_at). The task has no worker and no
# task record, so bin/fm-pr-merge.sh would refuse it as "task metadata is
# unavailable". fm_merge_question_materialise gives it the one record the merge
# path reads, and only when the captain's own go-ahead is on file:
#   - the sidecar names exactly this task and exactly this PR URL;
#   - the backlog row exists, is not Done, and is no longer held for the captain
#     (a go answer releases the hold; any other answer closes the row, and a
#     closed row is a captain "no").
# The record is a minimal private task record (kind=pr-merge, no worktree), made
# with a hard link so a concurrent merge for the same task cannot replace it.
# Every guard bin/fm-pr-merge.sh applies afterwards is unchanged: the released
# hold check, the live green read, the default-branch base check, the head pin.
# Callers source bin/fm-pr-lib.sh and bin/fm-backlog-transition-lib.sh first.
_FM_MERGE_QUESTION_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=bin/fm-tasks-axi-lib.sh
. "$_FM_MERGE_QUESTION_LIB_DIR/fm-tasks-axi-lib.sh"

fm_merge_question_path() {  # <data> <task-id>
  printf '%s/%s/merge-question.json\n' "$1" "$2"
}

fm_merge_question_named() {  # <data> <task-id> <url>
  local file
  file=$(fm_merge_question_path "$1" "$2")
  [ -f "$file" ] && [ ! -L "$file" ] || return 1
  jq -e --arg id "$2" --arg url "$3" \
    '.schema == "fm-merge-question.v1" and .task == $id and .url == $url' "$file" >/dev/null 2>&1
}

fm_merge_question_materialise() {  # <state> <data> <task-id> <url>
  local state=$1 data=$2 id=$3 url=$4 meta tmp
  fm_pr_task_id_valid "$id" || return 1
  [ -d "$state" ] && [ ! -L "$state" ] || return 1
  fm_merge_question_named "$data" "$id" "$url" || return 1
  fm_backlog_row_probe "$data" "$id" || return 1
  case "${FM_BACKLOG_ROW_STATE%% *}" in done | '') return 1 ;; esac
  [ "${FM_BACKLOG_ROW_HOLD_KIND:-}" != captain ] || return 1
  meta="$state/$id.meta"
  tmp=$(umask 077; mktemp "$state/.fm-merge-question.XXXXXX") || return 1
  if ! { printf '%s\n' 'kind=pr-merge' 'mode=direct-PR' 'yolo=off' > "$tmp" && chmod 0600 "$tmp"; }; then
    rm -f -- "$tmp"
    return 1
  fi
  if ! ln "$tmp" "$meta" 2>/dev/null; then
    rm -f -- "$tmp"
    # A concurrent run may have made the record first; that one is the record.
    [ -f "$meta" ] && [ ! -L "$meta" ]
    return
  fi
  rm -f -- "$tmp"
}
