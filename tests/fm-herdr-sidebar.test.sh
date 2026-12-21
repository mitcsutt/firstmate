#!/usr/bin/env bash
# tests/fm-herdr-sidebar.test.sh - bin/fm-herdr-sidebar.sh install against a
# throwaway Herdr app home: a fresh layout gets the firstmate block, and an
# existing block has only its root set to the --root given. The mod's dashboard
# client (kit/fmdash.js, which imports nothing) runs under node with stubs for
# the sign-off list. Herdr is never run.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v jq >/dev/null 2>&1 || { echo "skip: jq not found"; exit 0; }
NODE=$(command -v node || true)
KIT="$ROOT/herdr-mod/firstmate-sidebar/kit/fmdash.js"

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

node_eval() {  # <js using the imported kit as K>; prints what the script logs
  "$NODE" --input-type=module -e "import * as K from '$KIT'; $1"
}

SIGNOFF_SNAP='{"asks":[
  {"id":"Q1","kind":"question","status":"open"},
  {"id":"Q2","kind":"signoff","status":"open","items":[{"key":"a","label":"A","answer":null},{"key":"b","label":"B","answer":null}]},
  {"id":"Q3","kind":"signoff","status":"open","items":[]},
  {"id":"Q4","kind":"signoff","status":"sleeping","until":null,"items":[]}],
 "counts":{"waiting":0,"snoozed":0,"handed_over":0,"signoff":2},"now":["Q1"],"signoff":["Q3","Q2"]}'

test_sign_offs_follow_the_servers_order_and_are_not_questions() {
  [ -n "$NODE" ] || { pass "sign-offs follow the server order # SKIP node not found"; return; }
  local out
  out=$(node_eval "const d = K.derive(K.slim($SIGNOFF_SNAP)); console.log(JSON.stringify([d.signoff.map((r) => r.id), d.open.map((r) => r.id), d.held]));") || fail "node"
  assert_equals '[["Q3","Q2"],["Q1"],1]' "$out" "sign-offs in the dashboard's order, one on hold, none among the questions"
  out=$(node_eval "const d = K.derive({ asks: JSON.parse('$(jq -c .asks <<<"$SIGNOFF_SNAP")') }); console.log(JSON.stringify([d.signoff.map((r) => r.id), d.open.map((r) => r.id), d.snoozed]));") || fail "node"
  assert_equals '[["Q2","Q3"],["Q1"],0]' "$out" "without the server's lists they are worked out the same way"
  pass "sign-offs follow the dashboard's order and are not questions"
}

test_an_older_dashboard_without_sign_offs_still_works() {
  [ -n "$NODE" ] || { pass "an older dashboard still works # SKIP node not found"; return; }
  local out
  out=$(node_eval "const d = K.derive(K.slim({ asks: [{ id: 'Q1', kind: 'question', status: 'open' }], counts: { waiting: 1, snoozed: 2, handed_over: 3 }, now: ['Q1'] })); console.log(JSON.stringify([d.signoff, d.held, d.open.length, d.waiting, d.snoozed, d.handed]));") || fail "node"
  assert_equals '[[],0,1,1,2,3]' "$out" "no sign-offs, and the rest reads as before"
  pass "an older dashboard without sign-offs still works"
}

test_an_answer_can_name_one_item() {
  [ -n "$NODE" ] || { pass "an answer can name one item # SKIP node not found"; return; }
  local out
  out=$(node_eval "
    const seen = [];
    const fetch = async (url, o) => { seen.push(JSON.parse(o.body)); return { ok: true, json: async () => ({}) }; };
    const ask = { id: 'Q2', revision: 3 };
    await K.sendAnswer({ fetch, port: 1, ask, action: 'answer', choice: 'Make it live', note: 'n', item: 'a' });
    await K.sendAnswer({ fetch, port: 1, ask, action: 'answer', choice: 'Make it live' });
    console.log(JSON.stringify(seen.map((b) => [b.item ?? null, b.choice, b.revision])));") || fail "node"
  assert_equals '[["a","Make it live",3],[null,"Make it live",3]]' "$out" "the item is sent only when one is named"
  pass "an answer can name one item"
}

test_sign_off_words_come_from_the_dashboard() {
  [ -n "$NODE" ] || { pass "sign-off words come from the dashboard # SKIP node not found"; return; }
  local out
  out=$(node_eval "
    const go = { verb: 'go', label: 'Make it live', label_all: 'Make all {n} live', label_rest: 'Make the other {n} live' };
    const rec = (answers) => ({ items: answers.map((a) => ({ answer: a })) });
    console.log(JSON.stringify([
      K.goLabel(go, rec([null, null, null])),
      K.goLabel(go, rec([{ verb: 'go' }, null, null])),
      K.goLabel(go, rec([null])),
      K.remaining(rec([{ verb: 'go' }, null])),
      K.liveText({ checks: 'fail', sync: 'conflict', comments: 2 }),
      K.liveText({ checks: 'pass', comments: 1 }),
      K.liveText(null)]));") || fail "node"
  assert_equals '["Make all 3 live","Make the other 2 live","Make it live",1,"checks failing · conflict · 2 comments","checks pass · 1 comment",""]' "$out" "labels and live facts"
  assert_equals "" "$(grep -il 'review' "$ROOT"/herdr-mod/firstmate-sidebar/signoff.js)" "the word review is not used on screen"
  pass "sign-off words come from the dashboard"
}

FLEET_SNAP='{"asks":[],"now":[],"fleet":{"counts":{"homes":3,"workers":3,"working":1,"waiting":0,"blocked":1,"done":1,"failed":0,"idle_homes":0,"unreachable":1},"homes":[
  {"id":"main","label":"Firstmate","kind":"main","reachable":true,"open":null,"workers":[{"id":"fm-a","title":"Fix the cart","state":"working","detail":"Working","since":"2026-01-02T03:04:05.000Z"}]},
  {"id":"mate-a","label":"mate-a","kind":"secondmate","reachable":true,"open":{"backend":"tmux","target":"fm:mate-a"},"workers":[{"id":"fm-b","title":"Pick a window","state":"blocked","detail":"Which day?","since":null},{"id":"fm-c","title":"","state":"done","detail":"","since":null}]},
  {"id":"mate-b","label":"mate-b","kind":"secondmate","reachable":false,"reason":"mate-b is not answering.","observed_at":"2026-01-02T03:00:00.000Z","open":null,"workers":[]}]}}'

test_the_fleet_list_comes_from_the_streams_fleet() {
  [ -n "$NODE" ] || { pass "the fleet list comes from the stream # SKIP node not found"; return; }
  local out
  out=$(node_eval "
    const f = K.fleetRows(K.slim($FLEET_SNAP));
    console.log(JSON.stringify([
      f.crew.map((w) => [w.id, w.title, w.word, w.since]),
      f.mates.map((m) => [m.id, m.reachable, m.reason, m.open, m.running, m.need, m.workers.map((w) => [w.title, w.word, w.detail])]),
      f.counts.unreachable]));") || fail "node"
  assert_equals '[[["fm-a","Fix the cart","running",1767323045000]],[["mate-a",true,null,{"session":"fm","window":"mate-a"},0,1,[["Pick a window","needs you","Which day?"],["fm-c","ready",""]]],["mate-b",false,"mate-b is not answering.",null,0,0,[]]],1]' "$out" "mates nest their workers, the main home's workers are the crew"
  pass "the fleet list comes from the stream's fleet"
}

test_an_older_dashboard_without_a_fleet_lists_no_fleet() {
  [ -n "$NODE" ] || { pass "an older dashboard lists no fleet # SKIP node not found"; return; }
  local out
  out=$(node_eval "console.log(JSON.stringify([K.fleetRows(K.slim({ asks: [], now: [] })), K.fleetRows(null), K.slim({ fleet: { homes: 'x' } }).fleet]));") || fail "node"
  assert_equals '[null,null,null]' "$out" "no fleet block means no fleet rows"
  pass "an older dashboard without a fleet lists no fleet"
}

fm_test_run \
  test_the_fleet_list_comes_from_the_streams_fleet \
  test_an_older_dashboard_without_a_fleet_lists_no_fleet \
  test_install_adds_the_block_to_a_layout_without_one \
  test_install_sets_root_on_an_existing_block \
  test_sign_offs_follow_the_servers_order_and_are_not_questions \
  test_an_older_dashboard_without_sign_offs_still_works \
  test_an_answer_can_name_one_item \
  test_sign_off_words_come_from_the_dashboard
