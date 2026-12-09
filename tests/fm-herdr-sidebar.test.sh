#!/usr/bin/env bash
# tests/fm-herdr-sidebar.test.sh - bin/fm-herdr-sidebar.sh install against a
# throwaway Herdr app home: a fresh layout gets the firstmate block, and an
# existing block has only its root set to the --root given. Herdr is never run.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v jq >/dev/null 2>&1 || { echo "skip: jq not found"; exit 0; }

SIDEBAR="$ROOT/bin/fm-herdr-sidebar.sh"
APP_HOME=/tmp/fm-fm-dash-internal-host-config

fresh_home() {
  rm -rf /tmp/fm-fm-dash-internal-host-config
  mkdir -p /tmp/fm-fm-dash-internal-host-config/layouts
}

install_sidebar() {  # <args...>
  HERDR_APP_HOME="$APP_HOME" "$SIDEBAR" install "$@"
}

test_install_adds_the_block_to_a_layout_without_one() {
  fresh_home
  echo '{"id":"root","children":[{"id":"sidebar-lists","children":[{"id":"other","type":"block"}]}]}' > "$APP_HOME/layouts/desk.json"
  install_sidebar --root /example/alice/firstmate >/dev/null || fail "install"
  assert_equals "/example/alice/firstmate" "$(jq -r '.. | objects | select(.id == "firstmate") | .content.props.root' "$APP_HOME/layouts/desk.json")" "a fresh block reads the given root"
  assert_equals "other firstmate" "$(jq -r '.. | objects | select(.id == "sidebar-lists") | .children | map(.id) | join(" ")' "$APP_HOME/layouts/desk.json")" "the block is added after the existing one"
  pass "install adds the firstmate block to a layout without one"
}

test_install_sets_root_on_an_existing_block() {
  fresh_home
  cat > "$APP_HOME/layouts/desk.json" <<'JSON'
{"id":"root","children":[{"id":"sidebar-lists","children":[
 {"id":"other","type":"block","content":{"props":{"root":"/example/other"}}},
 {"id":"firstmate","type":"block","size":{"px":99},"content":{"mod":"firstmate","props":{"auto":false,"root":"/example/old","keep":"yes"}}}]}]}
JSON
  install_sidebar --root /example/bob/firstmate >/dev/null || fail "install"
  local layout="$APP_HOME/layouts/desk.json"
  assert_equals "/example/bob/firstmate" "$(jq -r '.. | objects | select(.id == "firstmate") | .content.props.root' "$layout")" "the existing block takes the given root"
  assert_equals "false yes 99" "$(jq -r '.. | objects | select(.id == "firstmate") | [.content.props.auto, .content.props.keep, .size.px] | join(" ")' "$layout")" "its other props and size are untouched"
  assert_equals "/example/other" "$(jq -r '.. | objects | select(.id == "other") | .content.props.root' "$layout")" "other blocks are untouched"
  assert_equals "1" "$(jq '[.. | objects | select(.id == "firstmate")] | length' "$layout")" "no second block is added"
  install_sidebar --root /example/bob/firstmate >/dev/null || fail "second install"
  assert_equals "/example/bob/firstmate" "$(jq -r '.. | objects | select(.id == "firstmate") | .content.props.root' "$layout")" "installing again with the same root changes nothing"
  pass "install sets root on an existing firstmate block"
}

fm_test_run \
  test_install_adds_the_block_to_a_layout_without_one \
  test_install_sets_root_on_an_existing_block
