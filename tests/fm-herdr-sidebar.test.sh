#!/usr/bin/env bash
# tests/fm-herdr-sidebar.test.sh - bin/fm-herdr-sidebar.sh install against a
# throwaway Herdr app home: a fresh layout gets the firstmate block, and an
# existing block has only its root set to the --root given. The mod's dashboard
# client (kit/fmdash.js, which imports nothing) runs under node with stubs for
# the sign-off list, and the fleet list (crew.js) with stubs for Herdr's
# modules. The landing hook runs in throwaway repositories. Herdr is never run.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v jq >/dev/null 2>&1 || { echo "skip: jq not found"; exit 0; }
NODE=$(command -v node || true)
KIT="$ROOT/herdr-mod/firstmate-sidebar/kit/fmdash.js"

SIDEBAR="$ROOT/bin/fm-herdr-sidebar.sh"
APP_HOME=/tmp/fm-fm-dash-internal-host-config
TMP_ROOT=$(fm_test_tmproot fm-herdr-sidebar)
fm_git_identity fmtest fmtest@example.invalid
# Never the real app home, whatever a test forgets to set.
export HERDR_APP_HOME="$APP_HOME"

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

# Prints what the fleet list shows, one line per text, then `height <px>`.
render_fleet() {  # <snapshot json> [live crew terminals json]
  local dir="$TMP_ROOT/render" m
  if [ ! -d "$dir" ]; then
    mkdir -p "$dir/node_modules"
    cp -R "$ROOT/herdr-mod/firstmate-sidebar" "$dir/mod"
    echo '{"type":"module"}' > "$dir/package.json"
    for m in gpui-kit gpui-base herdr; do
      mkdir -p "$dir/node_modules/$m"
      echo '{"type":"module","exports":"./index.js"}' > "$dir/node_modules/$m/package.json"
      cp "$ROOT/tests/fixtures/fm-herdr-sidebar-stubs.mjs" "$dir/node_modules/$m/index.js"
    done
  fi
  SNAP=$1 TERMINALS=${2:-[]} "$NODE" --input-type=module -e "
    const { Crew } = await import('$dir/mod/crew.js');
    const { slim } = await import('$dir/mod/kit/fmdash.js');
    const { lines } = await import('$dir/node_modules/herdr/index.js');
    const crew = new Crew({ status: 'live', snap: slim(JSON.parse(process.env.SNAP)) });
    console.log(lines(crew.list({})).join('\n'));
    console.log('height ' + crew.height());"
}

fleet_of() {  # <own workers json> <second mates json>
  jq -nc --argjson own "$1" --argjson mates "$2" \
    '{asks:[],now:[],fleet:{counts:null,homes:([{id:"main",label:"Firstmate",kind:"main",reachable:true,open:null,workers:$own}] + $mates)}}'
}

BUSY_MATE='[{"id":"mate-a","label":"mate-a","kind":"secondmate","reachable":true,"open":null,"workers":[{"id":"fm-b","title":"Fix the cart","state":"working","detail":"","since":null}]}]'

test_an_empty_own_block_is_left_out_beside_second_mates() {
  [ -n "$NODE" ] || { pass "an empty own block is left out # SKIP node not found"; return; }
  local out
  out=$(render_fleet "$(fleet_of '[]' "$BUSY_MATE")") || fail "node"
  assert_equals $'SECONDMATES\n1\nmate-a\n1 running\n└\nFix the cart\nrunning\nheight 118' "$out" "only the second mate and its worker are listed, and no room is kept for the block"
  pass "the main home's empty block is left out beside second mates"
}

test_own_workers_keep_their_block() {
  [ -n "$NODE" ] || { pass "own workers keep their block # SKIP node not found"; return; }
  local out
  out=$(render_fleet "$(fleet_of '[{"id":"fm-a","title":"Pick a window","state":"working","detail":"","since":null}]' "$BUSY_MATE")") || fail "node"
  assert_contains "$out" $'FLEET\n1\nPick a window\nrunning' "the main home's worker is listed under its own heading"
  out=$(render_fleet "$(fleet_of '[]' "$BUSY_MATE")" '[{"address":"t1","state":"live","status":"working","title":"","labels":{"firstmate.task":"fm-new"}}]') || fail "node"
  assert_contains "$out" $'FLEET\n1\nnew\nworking' "a crew terminal the dashboard does not list yet keeps the block"
  pass "own workers keep their block"
}

test_nothing_anywhere_says_so_once() {
  [ -n "$NODE" ] || { pass "nothing anywhere says so # SKIP node not found"; return; }
  local out
  out=$(render_fleet "$(fleet_of '[]' '[]')") || fail "node"
  assert_equals 1 "$(grep -c 'No workers running' <<<"$out")" "one line says nothing is running"
  pass "with no second mates and no workers one line says nothing is running"
}

# A firstmate checkout on main with the guard's hooks armed, a `change` branch
# one commit ahead, and an installed sidebar whose files say "old".
landing_case() {  # <name> [file the branch changes]
  local file=${2:-herdr-mod/firstmate-sidebar/crew.js} name
  CASE="$TMP_ROOT/$1"
  REPO="$CASE/firstmate"
  mkdir -p "$REPO/bin" "$REPO/herdr-mod" "$REPO/config" "$CASE/app/mods/firstmate" "$CASE/app/layouts"
  export HERDR_APP_HOME="$CASE/app"
  for name in fm-herdr-sidebar.sh fm-tangle-lib.sh fm-fork-guard.sh fm-fork-scrub.sh; do cp "$ROOT/bin/$name" "$REPO/bin/$name"; done
  cp -R "$ROOT/herdr-mod/firstmate-sidebar" "$REPO/herdr-mod/"
  echo acmecorp > "$REPO/config/fork-denylist"
  echo config > "$REPO/.gitignore"
  echo old > "$CASE/app/mods/firstmate/crew.js"
  echo '{"id":"desk"}' > "$CASE/app/layouts/desk.json"
  echo '{"global":{"cmd-u":"firstmate.toggle"}}' > "$CASE/app/keys.json"
  git init -q -b main "$REPO"
  git -C "$REPO" add -A
  git -C "$REPO" commit -q -m base
  git -C "$REPO" checkout -q -b change
  echo '// landed' >> "$REPO/$file"
  git -C "$REPO" commit -q -a -m change
  git -C "$REPO" checkout -q main
  env -u FM_ROOT_OVERRIDE -u FM_CONFIG_OVERRIDE FM_HOME="$REPO" bash "$REPO/bin/fm-fork-guard.sh" install --project "$REPO" >/dev/null || fail "arm the hooks"
}

land_change() {  # [checkout]; prints what the hook said
  local out
  out=$(git -C "${1:-$REPO}" merge -q --ff-only change 2>&1) || fail "the landing failed: $out"
  assert_equals "$(git -C "$REPO" rev-parse change)" "$(git -C "${1:-$REPO}" rev-parse HEAD)" "the change landed"
  printf '%s' "$out"
}

assert_sidebar_untouched() {  # <what>
  assert_equals old "$(cat "$CASE/app/mods/firstmate/crew.js")" "$1: the installed sidebar is as it was"
  [ ! -e "$CASE/app/backups" ] || fail "$1: something was backed up"
}

test_landing_a_sidebar_change_updates_the_installed_one() {
  local out
  landing_case lands
  out=$(land_change)
  assert_equals 1 "$(grep -c . <<<"$out")" "one line is printed"
  assert_contains "$out" "updated $CASE/app/mods/firstmate" "it says what was updated"
  cmp -s "$REPO/herdr-mod/firstmate-sidebar/crew.js" "$CASE/app/mods/firstmate/crew.js" || fail "the landed files are not installed"
  assert_equals old "$(cat "$CASE"/app/backups/*/mod-firstmate/crew.js)" "the replaced files are backed up"
  assert_equals '{"id":"desk"}' "$(cat "$CASE/app/layouts/desk.json")" "the layout is untouched"
  assert_equals '{"global":{"cmd-u":"firstmate.toggle"}}' "$(cat "$CASE/app/keys.json")" "the keys are untouched"
  pass "landing a sidebar change updates the installed sidebar"
}

test_landing_anything_else_leaves_the_sidebar_alone() {
  local out
  landing_case other .gitignore
  out=$(land_change)
  assert_equals "" "$out" "nothing is printed"
  assert_sidebar_untouched "a landing without sidebar changes"

  landing_case squash
  git -C "$REPO" -c core.hooksPath=/dev/null merge -q --ff-only change || fail "land without the hook"
  git -C "$REPO" worktree add -q -b side "$CASE/side" main
  echo side > "$CASE/side/.gitignore"
  git -C "$CASE/side" commit -q -a -m side
  out=$(git -C "$REPO" merge -q --squash side 2>&1) || fail "squash: $out"
  assert_not_contains "$out" fm-herdr-sidebar "a squash, which lands nothing, prints nothing"
  assert_sidebar_untouched "a squash after a sidebar landing"
  pass "landing anything else leaves the sidebar alone"
}

test_a_landing_never_installs_the_sidebar_first() {
  local out
  landing_case absent
  mv "$CASE/app/mods/firstmate" "$CASE/elsewhere"
  out=$(land_change)
  assert_equals 1 "$(grep -c . <<<"$out")" "one line is printed"
  assert_contains "$out" "not installed" "it says why nothing was updated"
  [ ! -e "$CASE/app/mods/firstmate" ] || fail "a landing installed the sidebar"
  mv "$CASE/app" "$CASE/no-herdr"
  git -C "$REPO" reset -q --hard main~1
  out=$(land_change)
  assert_contains "$out" "not installed" "no Herdr home reads the same"
  [ ! -e "$CASE/app" ] || fail "a landing created a Herdr home"
  pass "a landing never installs the sidebar first"
}

test_only_the_primary_checkout_on_its_landing_branch_updates_it() {
  local out
  landing_case worktree
  git -C "$REPO" worktree add -q -b side "$CASE/linked" main
  out=$(land_change "$CASE/linked")
  assert_equals "" "$out" "a worktree prints nothing"
  assert_sidebar_untouched "a merge in a worktree"

  landing_case armed-worktree
  git -C "$REPO" checkout -q --detach
  git -C "$REPO" worktree add -q "$CASE/linked" main
  env -u FM_ROOT_OVERRIDE -u FM_CONFIG_OVERRIDE FM_HOME="$REPO" bash "$CASE/linked/bin/fm-fork-guard.sh" install --project "$REPO" >/dev/null || fail "arm from the worktree"
  out=$(land_change "$CASE/linked")
  assert_equals "" "$out" "a worktree on main that armed the hooks prints nothing"
  assert_sidebar_untouched "a merge in a worktree on main"

  landing_case branch
  git -C "$REPO" checkout -q -b side
  out=$(land_change)
  assert_equals "" "$out" "another branch prints nothing"
  assert_sidebar_untouched "a merge on another branch"

  landing_case mate
  echo mate-a > "$REPO/.fm-secondmate-home"
  out=$(land_change)
  assert_equals "" "$out" "a second mate's home prints nothing"
  assert_sidebar_untouched "a merge in a second mate's home"

  landing_case clone
  git clone -q "$REPO" "$CASE/clone" 2>/dev/null
  git -C "$CASE/clone" branch -q change origin/change
  git -C "$CASE/clone" config core.hooksPath "$(git -C "$REPO" config --local --get core.hooksPath)"
  out=$(land_change "$CASE/clone")
  assert_equals "" "$out" "another clone prints nothing"
  assert_sidebar_untouched "a merge in another clone"
  pass "only the primary checkout on its landing branch updates the sidebar"
}

test_a_failed_update_never_fails_the_landing() {
  local out
  landing_case fails
  echo "in the way" > "$CASE/app/backups"
  out=$(land_change)
  assert_equals 1 "$(grep -c . <<<"$out")" "one line is printed"
  assert_contains "$out" "could not update" "it says the update failed"
  assert_equals old "$(cat "$CASE/app/mods/firstmate/crew.js")" "the installed sidebar is as it was"
  pass "a failed update never fails the landing"
}

fm_test_run \
  test_landing_a_sidebar_change_updates_the_installed_one \
  test_landing_anything_else_leaves_the_sidebar_alone \
  test_a_landing_never_installs_the_sidebar_first \
  test_only_the_primary_checkout_on_its_landing_branch_updates_it \
  test_a_failed_update_never_fails_the_landing \
  test_an_empty_own_block_is_left_out_beside_second_mates \
  test_own_workers_keep_their_block \
  test_nothing_anywhere_says_so_once \
  test_the_fleet_list_comes_from_the_streams_fleet \
  test_an_older_dashboard_without_a_fleet_lists_no_fleet \
  test_install_adds_the_block_to_a_layout_without_one \
  test_install_sets_root_on_an_existing_block \
  test_sign_offs_follow_the_servers_order_and_are_not_questions \
  test_an_older_dashboard_without_sign_offs_still_works \
  test_an_answer_can_name_one_item \
  test_sign_off_words_come_from_the_dashboard
