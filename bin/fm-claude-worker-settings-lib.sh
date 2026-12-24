#!/usr/bin/env bash
# fm-claude-worker-settings-lib.sh - load and merge config/claude-worker-settings.json,
# the optional per-home overlay for the --settings value of every Claude ship and
# scout launch, sourced by bin/fm-spawn.sh and bin/fm-control.sh.
#
# docs/configuration.md "Claude worker settings overlay" owns the file contract;
# bin/fm-spawn.sh's header owns where the merged value lands in the launch.

FM_CLAUDE_WORKER_SETTINGS_FILE=claude-worker-settings.json

# fm_claude_worker_settings_load <config-dir>: print the overlay as compact JSON,
# nothing when the file is absent, without autoContinueAtUsageLimit (dropped
# with a warning on stderr). Non-zero with the file and the reason on
# stderr when the file is unreadable, is not JSON, is not a JSON object, or
# gives a non-object permissions or a non-array permission list.
fm_claude_worker_settings_load() {
  local file=$1/$FM_CLAUDE_WORKER_SETTINGS_FILE present out
  present=$(perl -MErrno=ENOENT -e '
    if (lstat $ARGV[0]) { print 1 }
    elsif ($! == ENOENT) { print 0 }
    else { die "error: cannot inspect config/claude-worker-settings.json: $!\n" }
  ' -- "$file") || return 1
  [ "$present" = 1 ] || return 0
  if [ ! -f "$file" ] || [ ! -r "$file" ]; then
    echo "error: config/claude-worker-settings.json ($file) must be a readable regular file holding one JSON object" >&2
    return 1
  fi
  if ! out=$(jq -s -c '
      if length != 1 then error("expected exactly one JSON value, found \(length)")
      else .[0] end
      | if type != "object" then error("top level must be a JSON object, found \(type)") else . end
      | if has("permissions") and (.permissions | type) != "object"
        then error("permissions must be an object") else . end
      | reduce ("allow", "deny", "ask", "additionalDirectories") as $k (.;
          if (.permissions // {} | has($k)) and (.permissions[$k] | type) != "array"
          then error("permissions.\($k) must be an array") else . end)
    ' "$file" 2>&1); then
    echo "error: config/claude-worker-settings.json ($file) is malformed: $out" >&2
    return 1
  fi
  # A lower-scope autoContinueAtUsageLimit overrides the captain's user-level
  # value, so it is dropped rather than refused: a stray key never blocks a launch.
  if [ "$(printf '%s' "$out" | jq 'has("autoContinueAtUsageLimit")')" = true ]; then
    echo "warning: config/claude-worker-settings.json ($file) sets autoContinueAtUsageLimit; dropped from worker settings" >&2
    out=$(printf '%s' "$out" | jq -c 'del(.autoContinueAtUsageLimit)') || return 1
  fi
  printf '%s\n' "$out"
}

# fm_claude_worker_settings_merge <firstmate-json> <overlay-json>: print the
# compact merge. Firstmate's own keys (feedbackDrafts, attribution, hooks) keep
# firstmate's whole value wherever firstmate sets them; permissions.allow, deny,
# ask, and additionalDirectories concatenate firstmate-first with exact
# duplicates dropped; every other key deep-merges with the overlay winning.
fm_claude_worker_settings_merge() {
  jq -n -c --argjson fm "$1" --argjson ov "$2" '
    def uniq_keep: reduce .[] as $x ([]; if any(.[]; . == $x) then . else . + [$x] end);
    ["feedbackDrafts", "attribution", "hooks"] as $own
    | ($fm | with_entries(select(.key | IN($own[])))) as $fm_own
    | ($fm | with_entries(select(.key | IN($own[]) | not))) as $fm_rest
    | ($ov | with_entries(select(.key as $k | $fm_own | has($k) | not))) as $ov_rest
    | $fm_own + ($fm_rest * $ov_rest)
    | reduce ("allow", "deny", "ask", "additionalDirectories") as $k (.;
        if ($fm.permissions // {} | has($k)) or ($ov.permissions // {} | has($k))
        then .permissions[$k] = ((($fm.permissions[$k]? // []) + ($ov.permissions[$k]? // [])) | uniq_keep)
        else . end)
  '
}
