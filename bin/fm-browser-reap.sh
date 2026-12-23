#!/usr/bin/env bash
# Stop leaked headless browsers: orphaned chrome-devtools-axi bridges and
# puppeteer profile Chromes that no live task copy is using any more.
#
# Usage: fm-browser-reap.sh [--dry-run]
#   --dry-run reports what would be stopped and signals nothing.
#
# chrome-devtools-axi starts its bridge detached, in its own process group, in
# the caller's working directory, and the bridge has no idle timeout. A worker
# that never runs `chrome-devtools-axi stop` therefore leaves the bridge, its
# MCP server and a headless Chrome running after the worker is gone, and
# teardown's reaper only covers processes still inside a task copy it is
# removing. bin/fm-watch.sh runs this sweep on every heartbeat so leaked
# browsers stop without depending on any worker remembering to close them.
#
# A candidate is a process of this user that leads its own process group and
# is either a chrome-devtools-axi bridge (node .../chrome-devtools-axi-bridge.js)
# or a puppeteer profile browser (--user-data-dir=.../puppeteer_dev_chrome_profile-*,
# never a --type= helper). It is stopped only when all of these hold:
#   - its parent is init (or a Linux `systemd --user` subreaper), so whatever
#     started it has exited;
#   - it has run for at least 30 minutes;
#   - its working directory is gone, or is not inside any live task copy.
# A live task copy is the git root (nearest ancestor holding .git) of the
# working directory of any of this user's processes that still has a live
# parent and is not itself part of a bridge or browser process group. A live
# worker's own agent process sits in its task copy, so its browser survives,
# whichever home owns the task; the captain's own Chrome never carries a
# puppeteer profile and is never a candidate.
#
# Identity (start time, command, orphaned parent, group leadership) is read
# again immediately before each signal. The whole process group gets TERM, and
# KILL only when the same leader is still there after a short grace.
#
# Under the test suite (FM_TEST_SEAM=1) only processes whose command line
# contains FM_TEST_BROWSER_REAP_SCOPE are candidates, and nothing is a
# candidate when it is unset, so a suite never stops a real browser.
# FM_TEST_BROWSER_REAP_MIN_AGE overrides the 30-minute age there.
#
# Prints one line per stopped (or, with --dry-run, stoppable) process group.
# Exits 0 unless the process or working-directory scan could not run (2), so a
# caller can sweep without risking its own outcome.
set -u

DRY_RUN=0
MIN_AGE=1800
SCOPE=
GRACE_TENTHS=30

reap_die() { printf 'fm-browser-reap: %s\n' "$1" >&2; exit 2; }

reap_usage() {
  cat <<'TXT'
Usage: fm-browser-reap.sh [--dry-run]

Stop orphaned chrome-devtools-axi bridge process groups and puppeteer profile
browsers that are at least 30 minutes old and whose working directory is gone
or outside every live task copy. --dry-run reports them and signals nothing.
Read this script's header for the full rule.
TXT
}

case "${1:-}" in
  '') ;;
  --dry-run) DRY_RUN=1; [ "$#" -eq 1 ] || reap_die "unexpected arguments" ;;
  -h|--help) reap_usage; exit 0 ;;
  *) reap_die "unexpected argument: $1" ;;
esac

if [ "${FM_TEST_SEAM:-}" = 1 ]; then
  SCOPE=${FM_TEST_BROWSER_REAP_SCOPE:-}
  [ -n "$SCOPE" ] || exit 0
  MIN_AGE=${FM_TEST_BROWSER_REAP_MIN_AGE:-$MIN_AGE}
  case "$MIN_AGE" in ''|*[!0-9]*) reap_die "FM_TEST_BROWSER_REAP_MIN_AGE must be whole seconds" ;; esac
fi

UID_SELF=$(id -u 2>/dev/null || true)
case "$UID_SELF" in ''|*[!0-9]*) reap_die "cannot resolve the current uid" ;; esac
command -v lsof >/dev/null 2>&1 || reap_die "lsof is unavailable; cannot read working directories"

# One row per process: pid ppid pgid etime command.
PS_TABLE=$(ps -ww -u "$UID_SELF" -o pid=,ppid=,pgid=,etime=,command= 2>/dev/null) ||
  reap_die "cannot scan this account's processes"
# pid<TAB>cwd for every process of this user. A partial scan could miss the
# process that keeps a browser alive, so any lsof failure stops the sweep.
LSOF_OUT=$(lsof -a -u "$UID_SELF" -d cwd -Fpn 2>/dev/null) ||
  reap_die "cannot read this account's working directories"
CWD_TABLE=$(printf '%s\n' "$LSOF_OUT" |
  awk '/^p/ { pid = substr($0, 2); next } /^n/ && pid != "" { print pid "\t" substr($0, 2) }')
[ -n "$CWD_TABLE" ] || reap_die "cannot read this account's working directories"

# Emits "C<TAB>pid<TAB>ppid<TAB>kind<TAB>age<TAB>cwd" per candidate and
# "P<TAB>cwd" per protecting working directory.
CLASSIFIED=$(
  awk -v min_age="$MIN_AGE" -v scope="$SCOPE" '
    function etime_seconds(t,   d, n, parts, s) {
      d = 0
      if (index(t, "-") > 0) { d = substr(t, 1, index(t, "-") - 1) + 0; t = substr(t, index(t, "-") + 1) }
      n = split(t, parts, ":")
      s = 0
      if (n == 3) s = parts[1] * 3600 + parts[2] * 60 + parts[3]
      else if (n == 2) s = parts[1] * 60 + parts[2]
      else s = parts[1] + 0
      return d * 86400 + s
    }
    function kind_of(cmd,   w, n, base) {
      n = split(cmd, w, " ")
      base = w[1]; sub(/.*\//, "", base)
      if (n == 2 && base == "node" && w[2] ~ /\/chrome-devtools-axi-bridge\.js$/) return "bridge"
      if (cmd ~ / --user-data-dir=[^ ]*\/puppeteer_dev_chrome_profile-/ && cmd !~ / --type=/) return "browser"
      return ""
    }
    FNR == NR { cwd[$1] = substr($0, length($1) + 2); next }
    {
      line = $0
      sub(/^[ \t]+/, "", line)
      pid = $1; ppid = $2; pgid = $3; et = $4
      cmd = line
      sub(/^[0-9]+[ \t]+[0-9]+[ \t]+[0-9]+[ \t]+[^ \t]+[ \t]+/, "", cmd)
      if (pid !~ /^[0-9]+$/) next
      n_rows++
      r_pid[n_rows] = pid; r_ppid[n_rows] = ppid; r_pgid[n_rows] = pgid
      r_age[n_rows] = etime_seconds(et); r_cmd[n_rows] = cmd
      ppid_of[pid] = ppid; cmd_of[pid] = cmd
      k = kind_of(cmd)
      if (k != "" && pid == pgid) { family[pgid] = 1; kind[pid] = k }
    }
    END {
      for (i = 1; i <= n_rows; i++) {
        pid = r_pid[i]; ppid = r_ppid[i]
        orphan = (ppid == 1) || (ppid_of[ppid] == 1 && cmd_of[ppid] ~ /systemd.* --user/)
        if (pid in kind) {
          if (!orphan || r_age[i] < min_age) continue
          if (scope != "" && index(r_cmd[i], scope) == 0) continue
          if (!(pid in cwd)) continue
          print "C\t" pid "\t" ppid "\t" kind[pid] "\t" r_age[i] "\t" cwd[pid]
          continue
        }
        if (ppid == 1 || (r_pgid[i] in family)) continue
        if (pid in cwd) print "P\t" cwd[pid]
      }
    }
  ' <(printf '%s\n' "$CWD_TABLE") <(printf '%s\n' "$PS_TABLE")
) || reap_die "cannot classify this account's processes"

# The nearest ancestor of <dir> (itself included) that holds a .git entry.
git_root_of() { # <dir>
  local dir=$1
  while :; do
    [ ! -e "$dir/.git" ] || { printf '%s\n' "$dir"; return 0; }
    [ -n "$dir" ] && [ "$dir" != / ] || return 1
    dir=${dir%/*}
    [ -n "$dir" ] || dir=/
  done
}

LIVE_ROOTS=$(
  printf '%s\n' "$CLASSIFIED" | awk -F '\t' '$1 == "P" { print $2 }' | sort -u |
    while IFS= read -r dir; do
      [ -d "$dir" ] || continue
      git_root_of "$dir" || true
    done | sort -u
)

inside_live_copy() { # <dir>
  local root
  while IFS= read -r root; do
    [ -n "$root" ] || continue
    case "$1" in "$root"|"$root"/*) return 0 ;; esac
    [ "$root" != / ] || return 0
  done <<EOF
$LIVE_ROOTS
EOF
  return 1
}

# Identity of <pid> as start time, parent, group and command, or failure.
identity_of() { # <pid>
  local start row
  start=$(LC_ALL=C ps -p "$1" -o lstart= 2>/dev/null) || return 1
  row=$(ps -ww -p "$1" -o ppid=,pgid=,command= 2>/dev/null) || return 1
  [ -n "$start" ] && [ -n "$row" ] || return 1
  printf '%s|%s\n' "$start" "$row"
}

# True while <pid> still has <identity>, leads its own group, keeps the
# orphaned parent <ppid> it was classified under, and runs a <kind> command.
still_same_orphan_leader() { # <pid> <identity> <ppid> <kind>
  local current ppid pgid command
  current=$(identity_of "$1") || return 1
  [ "$current" = "$2" ] || return 1
  read -r ppid pgid command <<< "${current#*|}"
  [ "$ppid" = "$3" ] && [ "$pgid" = "$1" ] || return 1
  case "$4:$command" in
    bridge:*/chrome-devtools-axi-bridge.js) ;;
    browser:*/puppeteer_dev_chrome_profile-*) ;;
    *) return 1 ;;
  esac
}

OWN_PGID=$(ps -o pgid= -p "$$" 2>/dev/null | tr -d '[:space:]')

stop_group() { # <pid> <identity> <ppid> <kind>
  local pid=$1 waited=0
  [ "$pid" != "$OWN_PGID" ] || return 1
  still_same_orphan_leader "$@" || return 1
  kill -TERM -- "-$pid" 2>/dev/null || return 1
  while [ "$waited" -lt "$GRACE_TENTHS" ]; do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.1
    waited=$((waited + 1))
  done
  still_same_orphan_leader "$@" || return 0
  kill -KILL -- "-$pid" 2>/dev/null || true
  return 0
}

printf '%s\n' "$CLASSIFIED" | awk -F '\t' '$1 == "C"' |
  while IFS=$'\t' read -r _tag pid ppid kind age dir; do
    case "$pid" in ''|*[!0-9]*) continue ;; esac
    case "$dir" in *" (deleted)") reason=gone ;; *) reason='' ;; esac
    if [ -z "$reason" ]; then
      if [ ! -d "$dir" ]; then
        reason=gone
      elif inside_live_copy "$dir"; then
        continue
      else
        reason='outside every live task copy'
      fi
    fi
    identity=$(identity_of "$pid") || continue
    still_same_orphan_leader "$pid" "$identity" "$ppid" "$kind" || continue
    if [ "$DRY_RUN" -eq 1 ]; then
      printf 'would reap leaked %s process group %s (age %ss, working directory %s: %s)\n' "$kind" "$pid" "$age" "$reason" "$dir"
      continue
    fi
    if stop_group "$pid" "$identity" "$ppid" "$kind"; then
      printf 'reaped leaked %s process group %s (age %ss, working directory %s: %s)\n' "$kind" "$pid" "$age" "$reason" "$dir"
    fi
  done
exit 0
