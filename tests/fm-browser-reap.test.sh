#!/usr/bin/env bash
# Behavior tests for bin/fm-browser-reap.sh: leaked headless browsers.
#
# The leak this pins: chrome-devtools-axi starts its bridge detached in the
# caller's working directory, so a worker that never stops it leaves the
# bridge and a headless Chrome running long after the worker is gone.
#
# Every fixture is a fake process started from this suite's temp root, and the
# reaper is scoped to that root (FM_TEST_BROWSER_REAP_SCOPE), so no real
# browser on the host is ever a candidate.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v node >/dev/null 2>&1 || { echo "skip: node not found"; exit 0; }
command -v lsof >/dev/null 2>&1 || { echo "skip: lsof not found"; exit 0; }

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
TMP_ROOT=$(fm_test_tmproot fm-browser-reap)
REAPER="$ROOT/bin/fm-browser-reap.sh"
NODE=$(command -v node)

TRACKED_PIDS=()
browser_reap_cleanup() {
  local pid
  for pid in "${TRACKED_PIDS[@]:-}"; do
    [ -n "$pid" ] || continue
    kill -KILL -- "-$pid" 2>/dev/null || true
    kill -KILL "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null
  fm_test_cleanup
}
trap browser_reap_cleanup EXIT

alive() { kill -0 "$1" 2>/dev/null; }

ppid_of() { ps -p "$1" -o ppid= 2>/dev/null | tr -d '[:space:]'; }

wait_gone() { # <pid> <seconds>
  local pid=$1 deadline=$(( $(date +%s) + $2 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    alive "$pid" || return 0
    sleep 0.1
  done
  ! alive "$pid"
}

# Orphaned to init, or to a Linux `systemd --user` subreaper one hop below it.
wait_orphaned() { # <pid> <seconds>
  local pid=$1 deadline=$(( $(date +%s) + $2 )) parent
  while [ "$(date +%s)" -lt "$deadline" ]; do
    parent=$(ppid_of "$pid")
    [ "$parent" = 1 ] && return 0
    case "$parent" in ''|*[!0-9]*) ;; *)
      [ "$(ppid_of "$parent")" = 1 ] && ps -p "$parent" -o command= 2>/dev/null | grep -q 'systemd.* --user' && return 0
      ;;
    esac
    sleep 0.1
  done
  return 1
}

mkdir -p "$TMP_ROOT/axi/dist/bin" "$TMP_ROOT/chrome"
cat > "$TMP_ROOT/launch.js" <<'JS'
const { spawn } = require("child_process");
const [cwd, ...argv] = process.argv.slice(2);
const child = spawn(process.execPath, argv, { cwd, detached: true, stdio: "ignore" });
child.unref();
process.stdout.write(String(child.pid) + "\n");
JS
# The bridge keeps one helper in its own process group, as the real bridge
# keeps its MCP server, and records that helper's pid next to its own.
cat > "$TMP_ROOT/axi/dist/bin/chrome-devtools-axi-bridge.js" <<'JS'
const { spawn } = require("child_process");
const fs = require("fs");
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" });
fs.writeFileSync(process.env.FM_FIXTURE_HELPER_FILE, String(helper.pid));
setInterval(() => {}, 1e6);
JS
printf 'setInterval(() => {}, 1e6);\n' > "$TMP_ROOT/chrome/fake-chrome.js"

# start_detached <cwd> <helper-file> <script> [args...]: start a detached
# group leader the way chrome-devtools-axi starts its bridge, wait until init
# adopts it, and echo its pid.
start_detached() {
  local dir=$1 helper_file=$2 pid deadline
  shift 2
  pid=$(FM_FIXTURE_HELPER_FILE=$helper_file "$NODE" "$TMP_ROOT/launch.js" "$dir" "$@") || return 1
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  TRACKED_PIDS+=("$pid")
  wait_orphaned "$pid" 10 || return 1
  deadline=$(( $(date +%s) + 10 ))
  while [ -n "$helper_file" ] && [ ! -s "$helper_file" ] && [ "$(date +%s)" -lt "$deadline" ]; do
    sleep 0.1
  done
  printf '%s\n' "$pid"
}

run_reaper() { # [env options and assignments...]
  env "$@" FM_TEST_BROWSER_REAP_SCOPE="$TMP_ROOT" "$REAPER" 2>&1
}

mkdir -p "$TMP_ROOT/gone" "$TMP_ROOT/abandoned" "$TMP_ROOT/live/.git" "$TMP_ROOT/live/sub"

# A live task copy: a git root with an attached (non-orphaned) process in it,
# standing in for the worker agent that owns the copy.
( cd "$TMP_ROOT/live" && exec sleep 600 ) &
LIVE_AGENT=$!
TRACKED_PIDS+=("$LIVE_AGENT")

GONE_BRIDGE=$(start_detached "$TMP_ROOT/gone" "$TMP_ROOT/gone-helper" \
  "$TMP_ROOT/axi/dist/bin/chrome-devtools-axi-bridge.js") || fail "could not start the gone-copy bridge fixture"
GONE_HELPER=$(cat "$TMP_ROOT/gone-helper")
TRACKED_PIDS+=("$GONE_HELPER")
rmdir "$TMP_ROOT/gone" || fail "could not delete the gone-copy fixture directory"

LIVE_BRIDGE=$(start_detached "$TMP_ROOT/live/sub" "$TMP_ROOT/live-helper" \
  "$TMP_ROOT/axi/dist/bin/chrome-devtools-axi-bridge.js") || fail "could not start the live-copy bridge fixture"
TRACKED_PIDS+=("$(cat "$TMP_ROOT/live-helper")")

ABANDONED_BROWSER=$(start_detached "$TMP_ROOT/abandoned" "" "$TMP_ROOT/chrome/fake-chrome.js" \
  --headless=new "--user-data-dir=$TMP_ROOT/puppeteer_dev_chrome_profile-AbC123") ||
  fail "could not start the abandoned puppeteer browser fixture"

test_scope_unset_reaps_nothing() {
  local out
  out=$(env -u FM_TEST_BROWSER_REAP_SCOPE FM_TEST_BROWSER_REAP_MIN_AGE=0 "$REAPER" 2>&1) ||
    fail "an unscoped sweep under the test seam failed: $out"
  [ -z "$out" ] || fail "an unscoped sweep under the test seam reported work: $out"
  alive "$GONE_BRIDGE" || fail "an unscoped sweep under the test seam stopped a fixture"
  pass "under the test seam an unscoped sweep reaps nothing"
}

test_young_bridge_survives() {
  local out
  out=$(run_reaper -u FM_TEST_BROWSER_REAP_MIN_AGE) || fail "default-age sweep failed: $out"
  alive "$GONE_BRIDGE" || fail "a bridge younger than 30 minutes was reaped"
  alive "$ABANDONED_BROWSER" || fail "a browser younger than 30 minutes was reaped"
  pass "a leaked bridge younger than 30 minutes survives"
}

test_dry_run_signals_nothing() {
  local out
  out=$(env FM_TEST_BROWSER_REAP_SCOPE="$TMP_ROOT" FM_TEST_BROWSER_REAP_MIN_AGE=0 "$REAPER" --dry-run 2>&1) ||
    fail "dry run failed: $out"
  case "$out" in *"would reap leaked bridge process group $GONE_BRIDGE "*) ;; *)
    fail "dry run did not name the gone-copy bridge: $out" ;;
  esac
  alive "$GONE_BRIDGE" || fail "dry run stopped the gone-copy bridge"
  pass "dry run names an old leaked bridge and signals nothing"
}

test_old_leaks_reaped_live_copy_survives() {
  local out
  out=$(run_reaper FM_TEST_BROWSER_REAP_MIN_AGE=0) || fail "sweep failed: $out"
  wait_gone "$GONE_BRIDGE" 5 || fail "the bridge whose working directory is gone survived: $out"
  wait_gone "$GONE_HELPER" 5 || fail "the gone-copy bridge's process group helper survived"
  case "$out" in *"reaped leaked bridge process group $GONE_BRIDGE "*"gone"*) ;; *)
    fail "the sweep did not report the gone-copy bridge: $out" ;;
  esac
  wait_gone "$ABANDONED_BROWSER" 5 || fail "the puppeteer browser outside every live task copy survived: $out"
  alive "$LIVE_BRIDGE" || fail "the bridge under a live task copy was reaped: $out"
  alive "$LIVE_AGENT" || fail "the live task copy's own process was signalled"
  # Once nothing live works in that copy, the same bridge is a leak.
  kill "$LIVE_AGENT" 2>/dev/null
  wait "$LIVE_AGENT" 2>/dev/null
  out=$(run_reaper FM_TEST_BROWSER_REAP_MIN_AGE=0) || fail "sweep after the copy went idle failed: $out"
  wait_gone "$LIVE_BRIDGE" 5 || fail "the bridge survived after its task copy had no live process: $out"
  pass "old leaked bridges and browsers are reaped while one under a live task copy survives"
}

fm_test_run \
  test_scope_unset_reaps_nothing \
  test_young_bridge_survives \
  test_dry_run_signals_nothing \
  test_old_leaks_reaped_live_copy_survives
