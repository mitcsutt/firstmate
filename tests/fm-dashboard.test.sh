#!/usr/bin/env bash
# Tests for the firstmate dashboard (bin/fm-dashboard.sh and its server,
# bin/fm-dashboard.mjs): lifecycle, the state API and its host check, live
# server-sent events, the summary view, desktop alerts, answers from the page
# and from Herdr, bringing a snoozed
# ask back, start requests and nudges, plain backlog fields, the done feed,
# opening files the page shows, serving sign-off images and pages from data/
# folders, the captain surface switch, the PR block and its pane, the crew
# pane, the header counters, the one-screen Now layout and its movable widgets,
# the overlap sweep and short progress-line links, the ship's zoom, saved
# layouts, and the desktop nudge
# for a sign-off a day old.
set -u

# shellcheck source=tests/lib.sh
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v node >/dev/null 2>&1 || { echo "skip: node not found"; exit 0; }
command -v jq >/dev/null 2>&1 || { echo "skip: jq not found"; exit 0; }
command -v curl >/dev/null 2>&1 || { echo "skip: curl not found"; exit 0; }

DASH="$ROOT/bin/fm-dashboard.sh"
ASK="$ROOT/bin/fm-ask.sh"
TMP_ROOT=$(fm_test_tmproot fm-dashboard)
printf '#!/usr/bin/env bash\nexit 0\n' >"$TMP_ROOT/hold-always.sh"
TASKS_AXI_BIN=$(command -v tasks-axi || true)
STARTED="$TMP_ROOT/.started"
: > "$STARTED"

stop_all() {
  local home
  if [ -f "$STARTED" ]; then
    while IFS= read -r home; do
      [ -n "$home" ] && dash "$home" stop >/dev/null 2>&1
    done < "$STARTED"
  fi
  if [ -f "$TMP_ROOT/.browser" ]; then
    command chrome-devtools-axi stop >/dev/null 2>&1
  fi
  fm_test_cleanup
}
trap stop_all EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

chrome-devtools-axi() {  # records that this suite started a browser, so stop_all can stop it on any exit
  if [ "${1:-}" = open ]; then : > "$TMP_ROOT/.browser"; fi
  command chrome-devtools-axi "$@"
}

# shellcheck source=tests/captain-hold-helpers.sh
. "$(dirname "${BASH_SOURCE[0]}")/captain-hold-helpers.sh"

add_notifier() {  # <home>
  local home=$1
  cat > "$home/notifier" <<EOF
#!/bin/sh
printf '%s|%s|%s\n' "\$1" "\$2" "\$3" >> "$home/notified"
EOF
  chmod +x "$home/notifier"
}

dash_home() {  # <name>
  local home="$TMP_ROOT/$1"
  mkdir -p "$home/state" "$home/config" "$home/data"
  add_notifier "$home"
  printf '%s\n' "$home"
}

dash() {  # <home> <args...>
  local home=$1
  shift
  PATH="$home/fakebin:$PATH" REAL_TASKS_AXI="$TASKS_AXI_BIN" FM_DATA_OVERRIDE="$home/data" \
    FM_HOME="$home" FM_STATE_OVERRIDE="$home/state" FM_CONFIG_OVERRIDE="$home/config" \
    FM_DASHBOARD_PORT=0 FM_DASHBOARD_GITHUB="${FM_TEST_GITHUB:-off}" FM_DASHBOARD_NOTIFIER="$home/notifier" "$DASH" "$@"
}

ask() {  # <home> <args...>
  local home=$1
  shift
  FM_ASK_CAPTAIN_HOLD_BIN="${FM_ASK_CAPTAIN_HOLD_BIN:-$TMP_ROOT/hold-always.sh}" FM_HOME="$home" FM_STATE_OVERRIDE="$home/state" FM_CONFIG_OVERRIDE="$home/config" "$ASK" "$@"
}

# Files a design sign-off in a shape fm-ask now refuses (one design, or paths with no link), so
# the dashboard's own rendering of such records stays covered: it files the ask as "other", then
# makes it a design with the design actions.
ask_design_fixture() {  # <home> <fm-ask add args, with --subject design>
  local home=$1 id opts args=() prev=""
  shift
  for a in "$@"; do
    if [ "$prev" = "--subject" ] && [ "$a" = design ]; then args+=(other); else args+=("$a"); fi
    prev=$a
  done
  id=$(ask "$home" "${args[@]}") || return 1
  opts=$(node --input-type=module -e "import('$ROOT/bin/fm-ask.mjs').then((m) => console.log(JSON.stringify(m.SIGNOFF_ACTIONS.design.map((o) => ({ ...o, recommended: false })))))") || return 1
  jq --argjson o "$opts" '.subject = "design" | .options = $o' "$home/state/asks/$id.json" > "$home/state/asks/$id.json.tmp" \
    && mv "$home/state/asks/$id.json.tmp" "$home/state/asks/$id.json"
}

start() {  # <home>; prints the URL
  printf '%s\n' "$1" >> "$STARTED"
  dash "$1" start
}

wait_for() {  # <command...>; up to 8 s
  local i
  for ((i = 0; i < 80; i++)); do
    "$@" && return 0
    sleep 0.1
  done
  return 1
}

file_has() {  # <file> <text>
  [ -f "$1" ] && grep -qF -- "$2" "$1"
}

state_has() {  # <url> <text>
  curl -sf "${1}api/state" | grep -qF -- "$2"
}

test_lifecycle_start_status_url_stop() {
  local home url again out rc
  home=$(dash_home life)
  out=$(dash "$home" status)
  rc=$?
  expect_code 3 "$rc" "status before start"
  assert_equals stopped "$out" "status says stopped"
  url=$(start "$home") || fail "start: $url"
  case "$url" in http://127.0.0.1:[1-9]*/) ;; *) fail "start printed a local URL, got: $url" ;; esac
  again=$(dash "$home" start) || fail "second start"
  assert_equals "$url" "$again" "a second start reuses the running server"
  out=$(dash "$home" status) || fail "status while running"
  assert_contains "$out" "running $url pid " "status names the URL and pid"
  assert_equals "$url" "$(dash "$home" url)" "url prints the running URL"
  assert_equals "$url" "$(jq -r .url "$home/state/dashboard/server.json")" "server.json records the URL"
  assert_equals stopped "$(dash "$home" stop)" "stop"
  [ ! -e "$home/state/dashboard/server.json" ] || fail "stop removes server.json"
  dash "$home" status >/dev/null
  rc=$?
  expect_code 3 "$rc" "status after stop"
  dash "$home" url >/dev/null 2>&1
  rc=$?
  expect_code 1 "$rc" "url refuses while stopped"
  pass "lifecycle: start, status, url and stop"
}

test_state_api_serves_records_holds_and_refuses_foreign_hosts() {
  local home url body code headers
  home=$(dash_home api)
  ask "$home" add --kind question --title "Merge web 1234?" --option "Merge" --option "Wait" --recommend 1 >/dev/null || fail "add Q1"
  ask "$home" add --kind question --title "Settled already" >/dev/null || fail "add Q2"
  ask "$home" close Q2 --outcome "Merged" >/dev/null || fail "close Q2"
  cat > "$home/state/captain-view.json" <<'EOF'
{"schema":"fm-captain-view.v1","cards":[
 {"key":"(main)/infra-5678","state":"waiting-on","waiting_on":"Carol","title":"acme-infra 5678","reason":"approved, waiting on Carol","asked":"2026-12-08T00:00:00Z"},
 {"key":"(main)/other","state":"needs-you","waiting_on":null,"title":"Not a wait","reason":"x","asked":null}]}
EOF
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "GET /api/state"
  assert_equals fm-dashboard-state.v1 "$(jq -r .schema <<<"$body")" "state schema"
  assert_equals "Q1 Q2" "$(jq -r '[.asks[].id] | join(" ")' <<<"$body")" "open asks and asks closed today"
  assert_equals "Merged" "$(jq -r '.asks[] | select(.id == "Q2") | .outcome' <<<"$body")" "closed ask keeps its outcome"
  assert_equals "Carol" "$(jq -r '.waiting_holds | map(.waiting_on) | join(",")' <<<"$body")" "only waiting-on holds are listed"
  headers=$(curl -s -D - -o /dev/null "$url") || fail "GET /"
  assert_contains "$headers" "Content-Security-Policy: default-src 'self'" "the page carries its CSP"
  code=$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: evil.example' "${url}api/state")
  assert_equals 403 "$code" "a foreign Host is refused"
  code=$(curl -s -o /dev/null -w '%{http_code}' "${url}app.js")
  assert_equals 200 "$code" "the page script is served"
  code=$(curl -s --path-as-is -o /dev/null -w '%{http_code}' "${url}../fm-ask.mjs")
  assert_equals 404 "$code" "nothing outside the page files is served"
  pass "state API serves records and holds and refuses foreign hosts"
}

test_events_push_a_new_ask_live() {
  local home url out pid
  home=$(dash_home sse)
  url=$(start "$home") || fail "start: $url"
  out="$home/events.out"
  curl -sN --max-time 15 "${url}api/events" > "$out" 2>/dev/null &
  pid=$!
  wait_for file_has "$out" "event: state" || { kill "$pid" 2>/dev/null; fail "the stream opens with a state event"; }
  ask "$home" add --kind question --title "Fresh question for the stream" >/dev/null || fail "add"
  wait_for file_has "$out" "Fresh question for the stream" || { kill "$pid" 2>/dev/null; fail "a new ask reaches the open stream"; }
  kill "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  pass "events push a new ask to an open page"
}

test_alerts_fire_for_new_questions_only() {
  local home url
  home=$(dash_home alerts)
  ask "$home" add --kind question --title "Already here at start" >/dev/null || fail "add Q1"
  url=$(start "$home") || fail "start: $url"
  ask "$home" add --kind question --title "Brand new question" >/dev/null || fail "add Q2"
  ask "$home" add --title "Just a wait" --kind wait --waiting-on Carol >/dev/null || fail "add Q3"
  wait_for file_has "$home/notified" "Brand new question" || fail "a new question raises an alert"
  assert_contains "$(cat "$home/notified")" "Firstmate: Q2 needs you|Brand new question|${url}#Q2" "the alert names the ask and links its card"
  assert_not_contains "$(cat "$home/notified")" "Already here at start" "asks present at start are not re-announced"
  assert_not_contains "$(cat "$home/notified")" "Just a wait" "waits never alert"
  printf 'off\n' > "$home/config/dashboard-alerts"
  ask "$home" add --kind question --title "Silenced question" >/dev/null || fail "add Q4"
  wait_for state_has "$url" "Silenced question" || fail "Q4 reaches the state"
  sleep 0.5
  assert_not_contains "$(cat "$home/notified")" "Silenced question" "dashboard-alerts off silences alerts"
  pass "alerts fire for new questions only"
}

POST_OUT="$TMP_ROOT/post.out"
post() {  # <url> <json> [origin] [content-type]; prints the status code, body in $POST_OUT
  curl -s -o "$POST_OUT" -w '%{http_code}' -H "Origin: ${3-${1%/}}" \
    -H "Content-Type: ${4-application/json}" --data "$2" "${1}api/answer"
}

field() {  # <home> <id> <jq>
  jq -r "$3" "$1/state/asks/$2.json"
}

note_of() {  # <home> <id>; the note body delivered for that ask
  local nid
  nid=$(field "$1" "$2" .answer.note_id)
  cat "$1/state/inbox/$nid.note" "$1/state/inbox/handled/$nid.note" 2>/dev/null
}

test_page_answer_reaches_firstmate_and_is_recorded() {
  local home url code
  home=$(dash_home answer)
  ask "$home" add --kind question --title "Merge web 1234?" --option "Merge now" --option "Wait for Bob" >/dev/null || fail "add"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"Merge now","note":"ship it\nthen tell Alice"}')
  assert_equals 200 "$code" "the answer is accepted: $(cat "$POST_OUT")"
  assert_equals answered "$(field "$home" Q1 .status)" "the ask is answered"
  assert_equals "dashboard announced dash-Q1-r1-answer" \
    "$(field "$home" Q1 '[.answer.via, .answer.delivery, .answer.request_id] | join(" ")')" "the record names how it was sent"
  assert_contains "$(note_of "$home" Q1)" \
    "Captain answer from the dashboard [merge-web-1234] Q1 Merge web 1234?: Merge now | comment: ship it / then tell Alice" \
    "firstmate gets the answer in one line"
  [ -s "$home/state/.wake-queue" ] || fail "the answer wakes firstmate"
  assert_equals false "$(curl -sf "${url}api/state" | jq -r '.asks[0].acknowledged')" "not yet acknowledged"
  mkdir -p "$home/state/inbox/handled"
  mv "$home/state/inbox/$(field "$home" Q1 .answer.note_id).note" "$home/state/inbox/handled/"
  assert_equals true "$(curl -sf "${url}api/state" | jq -r '.asks[0].acknowledged')" "a handled note shows firstmate has it"
  code=$(post "$url" '{"id":"Q1","revision":2,"action":"answer","choice":"Merge now"}')
  assert_equals 409 "$code" "an answered ask is not answered twice"
  pass "a page answer reaches firstmate and is recorded"
}

test_multi_select_answer_lists_every_pick() {
  local home url code
  home=$(dash_home multi)
  ask "$home" add --kind question --multi --title "Which tickets next?" \
    --option "Ticket A" --option "Ticket B" --option "Ticket C" >/dev/null || fail "add Q1"
  ask "$home" add --kind question --title "One only" --option A --option B >/dev/null || fail "add Q2"
  ask "$home" add --kind question --multi --title "Which repos?" --option A --option B >/dev/null || fail "add Q3"
  ask "$home" add --kind question --multi --title "Which docs?" --option A --option B >/dev/null || fail "add Q4"
  url=$(start "$home") || fail "start: $url"
  assert_equals true "$(curl -sf "${url}api/state" | jq -r '.asks[] | select(.id=="Q1") | .multi')" "the state marks the ask multi"
  code=$(post "$url" '{"id":"Q2","revision":1,"action":"answer","choices":["A","B"]}')
  assert_equals 400 "$code" "several picks on a single question are refused"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choices":["Ticket A","Nope"]}')
  assert_equals 400 "$code" "a pick the ask does not offer is refused"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choices":[]}')
  assert_equals 400 "$code" "an empty selection with no note is refused"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"drop","choices":["Ticket A","Ticket B"]}')
  assert_equals 400 "$code" "choices only go with an answer"
  code=$(post "$url" '{"id":"Q3","revision":1,"action":"answer","choice":"A"}')
  assert_equals 200 "$code" "one pick on a multi ask is accepted (the Herdr sidebar sends only choice): $(cat "$POST_OUT")"
  assert_equals "A" "$(field "$home" Q3 '.answer.choices | join("|")')" "the single pick is recorded as choices[]"
  code=$(post "$url" '{"id":"Q4","revision":1,"action":"answer","choices":["A","A","B"]}')
  assert_equals 200 "$code" "duplicate picks are accepted"
  assert_equals "A|B" "$(field "$home" Q4 '.answer.choices | join("|")')" "duplicates are recorded once"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choices":["Ticket A","Ticket C"],"note":"B waits"}')
  assert_equals 200 "$code" "two picks are accepted: $(cat "$POST_OUT")"
  assert_equals "Ticket A|Ticket C" "$(field "$home" Q1 '.answer.choices | join("|")')" "the answer carries choices[]"
  assert_equals answered "$(field "$home" Q1 .status)" "the ask is answered"
  assert_contains "$(note_of "$home" Q1)" "Ticket A; Ticket C | comment: B waits" "the inbox note lists both picks"
  pass "a multi-select answer carries every pick to firstmate"
}

test_page_keeps_a_single_pick_when_the_question_updates() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(make_home pageupd)
  add_notifier "$home"
  ask "$home" add --kind question --title "Which one?" --option Alpha --option Beta >/dev/null || fail "add question"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-upd-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  page_eval "[...document.querySelectorAll('.opt')].find((o) => o.dataset.label === 'Alpha').click()" >/dev/null
  ask "$home" update Q1 --context "More detail now." >/dev/null || { chrome-devtools-axi stop >/dev/null 2>&1; fail "update Q1"; }
  sleep 2
  out=$(page_eval "[...document.querySelectorAll('.opt')].find((o) => o.dataset.label === 'Alpha').getAttribute('aria-checked') + '+' + (document.querySelector('.strip--warn')?.textContent.includes('updated this question') ? 'strip' : 'nostrip')")
  chrome-devtools-axi stop >/dev/null 2>&1
  assert_contains "$out" "true+strip" "the pick survives the update and the updated-question strip shows"
  pass "a single pick survives a question update on the page"
}

wait_for_answer() {  # <home> <id>; the page holds a send for a few seconds before posting it
  local i
  for ((i = 0; i < 150; i++)); do
    [ "$(field "$1" "$2" .status)" = answered ] && return 0
    sleep 0.1
  done
  return 1
}

test_page_checkboxes_send_several_picks() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(make_home pagemulti)
  add_notifier "$home"
  ask "$home" add --kind question --multi --title "Which tickets next?" \
    --option "Ticket A" --option "Ticket B" --option "Ticket C" >/dev/null || fail "add question"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-multi-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  chrome-devtools-axi resize 1280 800 >/dev/null 2>&1
  sleep 1
  out=$(page_eval "(document.querySelector('.answer__legend').getBoundingClientRect().height > 0) + ' ' + document.querySelector('.answer__legend').textContent")
  assert_contains "$out" "true Your answerPick one or more" "a multi question shows its Pick one or more line at 1280 px"
  out=$(page_eval "[...document.querySelectorAll('.opt')].map((o) => o.getAttribute('role')).join('+')")
  assert_contains "$out" 'checkbox+checkbox+checkbox' "a multi question shows checkboxes"
  page_eval "['Ticket A', 'Ticket C'].forEach((l) => document.querySelector('.opt[data-label=\"' + l + '\"]').click())" >/dev/null
  out=$(page_eval "[...document.querySelectorAll('.opt')].map((o) => o.getAttribute('aria-checked')).join('+')")
  assert_contains "$out" 'true+false+true' "two boxes are ticked at once"
  page_eval "document.querySelector('.send').click()" >/dev/null
  wait_for_answer "$home" Q1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page sends the answer"; }
  chrome-devtools-axi stop >/dev/null 2>&1
  assert_equals "Ticket A|Ticket C" "$(field "$home" Q1 '.answer.choices | join("|")')" "the record carries both picks"
  assert_contains "$(note_of "$home" Q1)" "Ticket A; Ticket C" "the inbox note lists both picks"
  pass "the page's checkboxes send several picks"
}

test_answers_are_refused_when_unsafe_or_stale() {
  local home url code
  home=$(dash_home refuse)
  ask "$home" add --kind question --title "Pick one" --option A --option B >/dev/null || fail "add Q1"
  ask "$home" add --title "Carol reviews" --kind wait --waiting-on Carol >/dev/null || fail "add Q2"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"A"}' "")
  assert_equals 403 "$code" "no Origin"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"A"}' "http://evil.example")
  assert_equals 403 "$code" "a foreign Origin"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"A"}' "${url%/}" "text/plain")
  assert_equals 415 "$code" "a non-JSON content type"
  code=$(post "$url" '{"id":"Q1","revision":7,"action":"answer","choice":"A"}')
  assert_equals 409 "$code" "a stale revision"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"C"}')
  assert_equals 400 "$code" "an option the ask does not offer"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer"}')
  assert_equals 400 "$code" "an empty answer"
  code=$(post "$url" '{"id":"Q2","revision":1,"action":"answer","note":"ok"}')
  assert_equals 409 "$code" "a wait on someone else"
  code=$(post "$url" '{"id":"Q9","revision":1,"action":"answer","note":"ok"}')
  assert_equals 404 "$code" "an unknown ask"
  assert_equals open "$(field "$home" Q1 .status)" "nothing was recorded"
  [ ! -d "$home/state/inbox" ] || [ -z "$(find "$home/state/inbox" -name '*.note')" ] || fail "nothing was sent to firstmate"
  pass "answers are refused when unsafe or stale"
}

test_summary_view_drops_bulk_and_adds_counts_and_order() {
  local home url full sum code out pid page_order
  home=$(dash_home summary)
  ask "$home" add --kind question --title "First" --option A --option B >/dev/null || fail "add Q1"
  ask "$home" add --title "Carol reviews" --kind wait --waiting-on Carol >/dev/null || fail "add Q2"
  ask "$home" add --kind question --title "Third" --option A >/dev/null || fail "add Q3"
  ask "$home" add --kind question --title "Later one" --option A >/dev/null || fail "add Q4"
  ask "$home" add --kind question --title "Answered one" --option A >/dev/null || fail "add Q5"
  ask "$home" add --kind question --title "Settled" >/dev/null || fail "add Q6"
  ask "$home" close Q6 --outcome "Merged" >/dev/null || fail "close Q6"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" '{"id":"Q4","revision":1,"action":"later","until":"+2h"}')
  assert_equals 200 "$code" "snooze Q4: $(cat "$POST_OUT")"
  code=$(post "$url" '{"id":"Q5","revision":1,"action":"answer","choice":"A"}')
  assert_equals 200 "$code" "answer Q5: $(cat "$POST_OUT")"
  full=$(curl -sf "${url}api/state") || fail "GET full"
  sum=$(curl -sf "${url}api/state?view=summary") || fail "GET summary"
  assert_equals summary "$(jq -r .view <<<"$sum")" "the summary names its view"
  assert_equals null "$(jq -c '.done' <<<"$sum")" "no done feed in the summary"
  assert_equals null "$(jq -c '.backlog.items' <<<"$sum")" "no backlog items in the summary"
  assert_equals null "$(jq -c '.view' <<<"$full")" "the default response has no view field"
  assert_equals null "$(jq -c '.counts' <<<"$full")" "the default response has no counts"
  assert_equals null "$(jq -c '.now' <<<"$full")" "the default response has no order"
  assert_equals '{"needs_you":2,"waiting":1,"snoozed":1,"handed_over":1,"review":0,"signoff":0}' "$(jq -c '.counts | {needs_you, waiting, snoozed, handed_over, review, signoff}' <<<"$sum")" "server-computed counts"
  assert_equals '["Q1","Q3"]' "$(jq -c .now <<<"$sum")" "ids that need the captain, in order"
  page_order=$(jq -c '.asks' <<<"$full" | node -e 'const o=require(process.argv[1]);let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(o.nowOrder(JSON.parse(s)))))' "$ROOT/bin/fm-dashboard-ui/order.cjs")
  assert_equals "$(jq -c .now <<<"$sum")" "$page_order" "the page's ordering module gives the same order"
  code=$(curl -s -o /dev/null -w '%{http_code}' "${url}order.cjs")
  assert_equals 200 "$code" "the shared ordering module is served to the page"
  out="$home/summary-events.out"
  curl -sN --max-time 15 "${url}api/events?view=summary" > "$out" 2>/dev/null &
  pid=$!
  wait_for file_has "$out" '"view":"summary"' || { kill "$pid" 2>/dev/null; fail "the summary stream opens with a summary state"; }
  ask "$home" add --kind question --title "Pushed into the summary stream" >/dev/null || fail "add Q7"
  wait_for file_has "$out" "Pushed into the summary stream" || { kill "$pid" 2>/dev/null; fail "a new ask reaches the summary stream"; }
  kill "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  if grep -q '"done":\[' "$out"; then fail "the summary stream carries no done feed"; fi
  grep -q '"now":\["Q1","Q3","Q7"\]' "$out" || fail "the summary stream carries the updated order"
  pass "summary view drops bulk and adds counts and order on both endpoints"
}

hpost() {  # <url> <json> <origin|-> [client-header]; status code, body in $POST_OUT
  local args=(-H "Content-Type: application/json")
  [ "$3" = - ] || args+=(-H "Origin: $3")
  [ -z "${4-}" ] || args+=(-H "X-Firstmate-Client: $4")
  curl -s -o "$POST_OUT" -w '%{http_code}' "${args[@]}" --data "$2" "${1}api/answer"
}

test_herdr_header_answers_are_recorded_via_herdr() {
  local home url code
  home=$(dash_home herdr)
  ask "$home" add --kind question --title "Pick one" --option A --option B >/dev/null || fail "add Q1"
  ask "$home" add --kind question --title "Pick two" --option A --option B >/dev/null || fail "add Q2"
  ask "$home" add --kind question --title "Pick three" --option A --option B >/dev/null || fail "add Q3"
  url=$(start "$home") || fail "start: $url"
  code=$(hpost "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"A"}' - herdr)
  assert_equals 200 "$code" "header auth with no Origin is accepted: $(cat "$POST_OUT")"
  assert_equals "herdr announced dash-Q1-r1-answer" \
    "$(field "$home" Q1 '[.answer.via, .answer.delivery, .answer.request_id] | join(" ")')" "the answer is recorded via herdr"
  code=$(hpost "$url" '{"id":"Q2","revision":1,"action":"answer","choice":"A"}' "${url%/}" herdr)
  assert_equals 200 "$code" "the page's own Origin still works with the header"
  assert_equals dashboard "$(field "$home" Q2 .answer.via)" "an own-Origin answer stays via dashboard"
  code=$(hpost "$url" '{"id":"Q3","revision":1,"action":"answer","choice":"A"}' http://evil.example herdr)
  assert_equals 403 "$code" "the header with a foreign Origin is refused"
  code=$(hpost "$url" '{"id":"Q3","revision":1,"action":"answer","choice":"A"}' - "")
  assert_equals 403 "$code" "no header and no Origin is refused"
  code=$(hpost "$url" '{"id":"Q3","revision":1,"action":"answer","choice":"A"}' - other)
  assert_equals 403 "$code" "another client name is refused"
  code=$(hpost "$url" '{"id":"Q3","revision":1,"action":"answer","choice":"A"}' - herdr)
  assert_equals 200 "$code" "the same ask is still answerable after the refusals"
  code=$(hpost "$url" '{"id":"Q3","revision":1,"action":"answer","choice":"A"}' - herdr)
  assert_equals 409 "$code" "an answered ask is not answered twice through the header path"
  code=$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'X-Firstmate-Client: herdr' --data '{}' "${url}api/work")
  assert_equals 403 "$code" "the header opens no other route"
  code=$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: evil.example' -H 'Content-Type: application/json' -H 'X-Firstmate-Client: herdr' --data '{}' "${url}api/answer")
  assert_equals 403 "$code" "a foreign Host is still refused on the header path"
  pass "header answers are recorded via herdr and every other guard holds"
}

test_later_defers_and_drop_answers() {
  local home url code until
  home=$(dash_home later)
  ask "$home" add --kind question --title "Cache cost follow-up" >/dev/null || fail "add Q1"
  ask "$home" add --kind question --title "Rename the bucket" >/dev/null || fail "add Q2"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"later","until":"+2h","note":"after lunch"}')
  assert_equals 200 "$code" "later is accepted: $(cat "$POST_OUT")"
  assert_equals sleeping "$(field "$home" Q1 .status)" "later defers the ask"
  until=$(field "$home" Q1 .until)
  assert_contains "$(note_of "$home" Q1)" "Q1 Cache cost follow-up: Later, until $until | comment: after lunch" "firstmate learns it was deferred"
  code=$(post "$url" '{"id":"Q1","revision":2,"action":"later","until":"2001-01-01"}')
  assert_equals 400 "$code" "a past time is refused"
  code=$(post "$url" '{"id":"Q2","revision":1,"action":"drop"}')
  assert_equals 200 "$code" "drop is accepted"
  assert_equals "answered drop" "$(field "$home" Q2 '[.status, .answer.action] | join(" ")')" "drop answers the ask"
  assert_contains "$(note_of "$home" Q2)" "Q2 Rename the bucket: Drop it, I'm not doing this" "firstmate learns it was dropped"
  pass "later defers and drop answers"
}

test_held_ask_answers_through_the_hold_intake() {
  local home url code
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "held ask answers through the hold intake # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home held)
  add_notifier "$home"
  run_captain "$home" hold pick-colour --title "Pick a colour" --reason "Which colour ships?" --repo sample >/dev/null \
    || fail "hold"
  [ "$(jq -r .counts.total "$home/state/captain-view.json")" = 1 ] || fail "the hold is open"
  ask "$home" add --kind question --title "Pick a colour" --option Red --option Blue --task pick-colour >/dev/null || fail "add"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"Red","note":"the bright one"}')
  assert_equals 200 "$code" "the held answer is accepted: $(cat "$POST_OUT")"
  assert_contains "$(note_of "$home" Q1)" "Captain answered held task pick-colour from the dashboard (Q1)" "firstmate is woken about the held task"
  assert_contains "$(note_of "$home" Q1)" "Red | comment: the bright one" "the note carries the answer"
  assert_equals 0 "$(jq -r .counts.total "$home/state/captain-view.json")" "the intake resolved the hold"
  pass "held ask answers through the hold intake"
}

test_a_released_mate_hold_steers_the_mate_and_leaves_a_receipt() {
  local main mate url code relay
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "a released mate hold steers the mate and leaves a receipt # SKIP tasks-axi not found"
    return 0
  fi
  main=$(make_home relay-main)
  add_notifier "$main"
  mate=$(make_home relay-mate)
  printf 'mate-a\n' > "$mate/.fm-secondmate-home"
  printf 'schema=fm-secondmate-parent.v1\nroute=local\nparent_home=%s\n' "$main" > "$mate/.fm-secondmate-parent"
  printf -- '- mate-a - sample mate (home: %s; scope: sample scope; projects: sample; added 2026-11-01)\n' \
    "$mate" > "$main/data/secondmates.md"
  fm_write_secondmate_meta "$main/state/mate-a.meta" "$mate" "firstmate:fm-mate-a" sample claude
  run_captain "$mate" hold acme-web-deploy --title "Deploy acme/web" --reason "Ship it?" --repo sample >/dev/null \
    || fail "mate hold"
  ask "$main" add --kind question --title "Deploy acme/web?" --option Go --option Wait \
    --task acme-web-deploy --task-home "$mate" --release >/dev/null || fail "add"
  url=$(start "$main") || fail "start: $url"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"Go","note":"alice signed off"}')
  assert_equals 200 "$code" "the released answer is accepted: $(cat "$POST_OUT")"
  assert_equals answered "$(field "$main" Q1 .status)" "the ask is answered"
  relay=$(cat "$main"/state/mate-a.inbox/*.msg 2>/dev/null)
  assert_contains "$relay" "Captain released acme-web-deploy: Go | comment: alice signed off; dispatch it" \
    "the owning mate's steering inbox gets the captain's answer"
  assert_contains "$(note_of "$main" Q1)" "Captain answered held task acme-web-deploy from the dashboard (Q1)" \
    "main gets a receipt"
  assert_contains "$(note_of "$main" Q1)" "mate-a was told to dispatch it" "the receipt says the mate was told"
  pass "a released mate hold steers the mate and leaves a receipt"
}

test_an_answer_recorded_after_the_delivery_timeout_still_counts() {
  local stub home url code
  stub="$TMP_ROOT/slow-hold-root"
  mkdir -p "$stub"
  cp -R "$ROOT/bin" "$stub/bin"
  cat > "$stub/bin/fm-captain-hold.sh" <<'SH'
#!/usr/bin/env bash
set -u
marker="$FM_HOME/state/hold-recorded"
case "${1:-}" in
  answers)
    IFS=$'\t' read -r task _rest || exit 2
    : > "$marker"
    sleep 25
    printf 'closed: %s\nanswers: closed=1 skipped=0\n' "$task" ;;
  open) [ -e "$marker" ] && exit 1; exit 0 ;;
  *) exit 2 ;;
esac
SH
  chmod +x "$stub/bin/fm-captain-hold.sh"
  home=$(dash_home slow-hold)
  ask "$home" add --kind question --title "Deploy acme/web?" --option Go --option Wait \
    --task acme-web-deploy --release >/dev/null || fail "add"
  printf '%s\n' "$home" >> "$STARTED"
  url=$(DASH="$stub/bin/fm-dashboard.sh" dash "$home" start) || fail "start: $url"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"Go"}')
  DASH="$stub/bin/fm-dashboard.sh" dash "$home" stop >/dev/null 2>&1
  assert_equals 200 "$code" "an answer the owning home recorded is not reported as failed: $(cat "$POST_OUT")"
  assert_equals answered "$(field "$home" Q1 .status)" "the ask still shows the answer"
  assert_equals Go "$(field "$home" Q1 .answer.choice)" "the recorded answer is the captain's pick"
  assert_contains "$(note_of "$home" Q1)" "acme-web-deploy" "firstmate still gets a receipt"
  pass "an answer recorded after the delivery timeout still counts"
}

post_work() {  # <url> <json> [origin]; prints the status code, body in $POST_OUT
  curl -s -o "$POST_OUT" -w '%{http_code}' -H "Origin: ${3-${1%/}}" \
    -H "Content-Type: application/json" --data "$2" "${1}api/work"
}

post_open() {  # <url> <json> [origin]; prints the status code, body in $POST_OUT
  curl -s -o "$POST_OUT" -w '%{http_code}' -H "Origin: ${3-${1%/}}" \
    -H "Content-Type: application/json" --data "$2" "${1}api/open"
}

test_local_paths_in_an_ask_open_in_their_default_app() {
  local home url code script other
  home=$(dash_home openfile)
  script="$home/data/note-capture-test.md"
  other="$home/data/secret.md"
  printf 'steps\n' > "$script"
  printf 'private\n' > "$other"
  cat > "$home/opener" <<EOF
#!/bin/sh
printf '%s\n' "\$1" >> "$home/opened"
EOF
  chmod +x "$home/opener"
  ask "$home" add --kind question --title "Install 0.8.0?" \
    --context "Rollback commands are in the script: $script. Nothing is deleted." \
    --option "Done" >/dev/null || fail "add"
  ask "$home" add --kind question --title "Other" --context "See $other" >/dev/null || fail "add other"
  url=$(FM_DASHBOARD_OPENER="$home/opener" start "$home") || fail "start: $url"
  code=$(post_open "$url" "{\"id\":\"Q1\",\"path\":\"$script\"}" "http://evil.example")
  assert_equals 403 "$code" "another origin cannot open files"
  code=$(post_open "$url" "{\"id\":\"Q1\",\"path\":\"$other\"}")
  assert_equals 403 "$code" "a path another ask names is not opened for this one"
  code=$(post_open "$url" '{"id":"Q1","path":"/etc/hosts"}')
  assert_equals 403 "$code" "a path the ask does not name is refused"
  code=$(post_open "$url" '{"id":"Q9","path":"/etc/hosts"}')
  assert_equals 404 "$code" "an unknown ask opens nothing"
  code=$(post_open "$url" '{"id":"Q1","path":"relative.md"}')
  assert_equals 400 "$code" "a relative path is refused"
  [ ! -e "$home/opened" ] || fail "nothing opened yet: $(cat "$home/opened")"
  code=$(post_open "$url" "{\"id\":\"Q1\",\"path\":\"$script\"}")
  assert_equals 200 "$code" "the named file opens: $(cat "$POST_OUT")"
  wait_for test -s "$home/opened" || fail "the opener ran"
  assert_equals "$script" "$(cat "$home/opened")" "the opener got exactly that path"
  mv "$script" "$script.moved"
  code=$(post_open "$url" "{\"id\":\"Q1\",\"path\":\"$script\"}")
  assert_equals 404 "$code" "a named file that no longer exists is not opened"
  pass "local paths in an ask open in their default app, and nothing else does"
}

test_file_chips_in_an_ask_open_when_clicked_in_the_page() {
  local home url uid log
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home chips)
  mkdir -p "$home/files"
  echo "# r" > "$home/files/report.md"
  # shellcheck disable=SC2016
  printf '#!/bin/sh\nprintf "%%s\\n" "$1" >> "%s/opened.log"\n' "$home" > "$home/opener.sh"
  chmod +x "$home/opener.sh"
  ask "$home" add --kind question --title "Look at the report" --context "Read $home/files/report.md first." --option Ship >/dev/null || fail "add"
  url=$(FM_DASHBOARD_OPENER="$home/opener.sh" start "$home") || fail "start: $url"
  log="$home/opened.log"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-chips-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  uid=$(chrome-devtools-axi snapshot 2>&1 | sed -n 's/.*uid=\([^ ]*\) button "report.md".*/\1/p' | head -1)
  [ -n "$uid" ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page shows the file chip"; }
  chrome-devtools-axi click "@$uid" >/dev/null 2>&1
  wait_for file_has "$log" "$home/files/report.md" || { chrome-devtools-axi stop >/dev/null 2>&1; fail "clicking the chip opens the file"; }
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "a file chip in an ask's context opens the file when clicked"
}

test_done_feed_and_wait_links() {
  local home url body now old
  home=$(dash_home donefeed)
  now=$(date +%s)
  old=$((now - 40 * 86400))
  {
    printf 'working [at=%s]: still going\n' "$now"
    printf 'done [corr=abc] [at=%s]: [pr=https://github.com/o/r/pull/9] corr=abc shipped the fix\n' "$now"
    printf 'done [at=%s]: far too old\n' "$old"
    printf 'done: no stamp at all\n'
  } > "$home/state/mate-a.status"
  ask "$home" add --kind question --title "Settled" >/dev/null || fail "add"
  ask "$home" close Q1 --outcome "Merged it" >/dev/null || fail "close"
  cat > "$home/state/captain-view.json" <<'EOF'
{"schema":"fm-captain-view.v1","cards":[
 {"key":"(main)/infra-5678","state":"waiting-on","waiting_on":"Carol","title":"acme-infra 5678","reason":"approved",
  "links":[{"label":"acme-infra 5678","url":"https://github.com/o/acme-infra/pull/5678"},{"label":"bad","url":"javascript:x"}]}]}
EOF
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "GET /api/state"
  assert_equals off "$(jq -r .sources.github <<<"$body")" "GitHub reads are off in tests"
  assert_equals "report ask" "$(jq -r '[.done[].source] | unique | sort | reverse | join(" ")' <<<"$body")" "status lines and closed asks feed done"
  assert_equals "shipped the fix|https://github.com/o/r/pull/9|mate-a" \
    "$(jq -r '.done[] | select(.source == "report") | [.title, .url, .who] | join("|")' <<<"$body")" "a done line keeps its PR and drops its tags"
  assert_not_contains "$body" "far too old" "lines past the window are left out"
  assert_not_contains "$body" "no stamp at all" "lines without a time are left out"
  assert_equals "Merged it" "$(jq -r '.done[] | select(.source == "ask") | .detail' <<<"$body")" "a closed ask carries its outcome"
  assert_equals "https://github.com/o/acme-infra/pull/5678" "$(jq -r '.waiting_holds[0].links | map(.url) | join(",")' <<<"$body")" \
    "a waiting hold carries only its http links"
  pass "the done feed merges reports and closed asks, and waits carry links"
}

test_backlog_and_work_on_this_now() {
  local home url body code nid
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "backlog and work on this now # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home workq)
  add_notifier "$home"
  tasks_in "$home" add queued-one "Audit the ECR tags" >/dev/null || fail "add queued"
  tasks_in "$home" add busy-one "Already running" --start >/dev/null || fail "add in flight"
  cat > "$home/state/captain-view.json" <<'EOF'
{"schema":"fm-captain-view.v1","cards":[
 {"key":"mate-a/cache-cost","state":"needs-you","waiting_on":null,"title":"Cache cost direction","reason":"pick A, B or C"}]}
EOF
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "GET /api/state"
  assert_equals true "$(jq -r .backlog.available <<<"$body")" "the backlog is readable"
  assert_equals "busy-one:in_flight cache-cost:held queued-one:queued" \
    "$(jq -r '[.backlog.items[] | "\(.id):\(.state)"] | sort | join(" ")' <<<"$body")" "in-flight, held and queued items are listed"
  assert_equals mate-a "$(jq -r '.backlog.items[] | select(.id == "cache-cost") | .owner' <<<"$body")" "a held card names its home"
  code=$(post_work "$url" '{"task":"queued-one","request":"abc123"}' "http://evil.example")
  assert_equals 403 "$code" "a foreign Origin is refused"
  code=$(post_work "$url" '{"task":"busy-one","request":"abc123"}')
  assert_equals 409 "$code" "an item already in flight is refused"
  code=$(post_work "$url" '{"task":"nope","request":"abc123"}')
  assert_equals 404 "$code" "an unknown item is refused"
  code=$(post_work "$url" '{"task":"queued-one","request":"x"}')
  assert_equals 400 "$code" "a missing request id is refused"
  [ ! -d "$home/state/inbox" ] || [ -z "$(find "$home/state/inbox" -name '*.note')" ] || fail "refusals send nothing"
  code=$(post_work "$url" '{"task":"queued-one","request":"abc123","note":"after lunch"}')
  assert_equals 200 "$code" "work on this now is accepted: $(cat "$POST_OUT")"
  nid=$(jq -r '.["queued-one"].note_id' "$home/state/dashboard/work.json")
  assert_contains "$(cat "$home/state/inbox/$nid.note")" \
    "Captain from the dashboard: work on this now [backlog queued-one] Audit the ECR tags | comment: after lunch" \
    "firstmate gets the request in one line"
  [ -s "$home/state/.wake-queue" ] || fail "the request wakes firstmate"
  code=$(post_work "$url" '{"task":"queued-one","request":"abc123","note":"after lunch"}')
  assert_equals 200 "$code" "a retried click is accepted"
  assert_equals "$nid" "$(jq -r .work.note_id "$POST_OUT")" "a retried click replays the same note"
  assert_equals 1 "$(find "$home/state/inbox" -maxdepth 1 -name '*.note' | wc -l | tr -d ' ')" "no second note"
  assert_equals false "$(curl -sf "${url}api/state" | jq -r '.backlog.items[] | select(.id == "queued-one") | .work.acknowledged')" \
    "not yet acknowledged"
  mkdir -p "$home/state/inbox/handled" "$home/state/inbox/.replies"
  mv "$home/state/inbox/$nid.note" "$home/state/inbox/handled/"
  printf 'id=%s\nat=2026-12-08T03:00:00Z\nseq=1\n--\nProject is at capacity; starting it next.\n' "$nid" > "$home/state/inbox/.replies/$nid"
  body=$(curl -sf "${url}api/state")
  assert_equals "true|Project is at capacity; starting it next." \
    "$(jq -r '.backlog.items[] | select(.id == "queued-one") | "\(.work.acknowledged)|\(.work.reply)"' <<<"$body")" \
    "the row shows firstmate has it and its reply"
  pass "the backlog lists open items and work on this now reaches firstmate"
}

test_wake_brings_a_snoozed_ask_back_without_sending() {
  local home url code notes
  home=$(dash_home wake)
  ask "$home" add --kind question --title "Cache cost follow-up" --option "Run it" >/dev/null || fail "add Q1"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"wake"}')
  assert_equals 409 "$code" "an open ask has nothing to bring back"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"later","until":"+2h"}')
  assert_equals 200 "$code" "later is accepted: $(cat "$POST_OUT")"
  notes=$(find "$home/state/inbox" -name '*.note' | wc -l | tr -d ' ')
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"wake"}')
  assert_equals 409 "$code" "a stale revision cannot bring it back"
  code=$(post "$url" '{"id":"Q1","revision":2,"action":"wake"}')
  assert_equals 200 "$code" "bring back is accepted: $(cat "$POST_OUT")"
  assert_equals "open null" "$(field "$home" Q1 '[.status, (.until | tostring)] | join(" ")')" "the ask is open again with no wake time"
  assert_equals null "$(jq -r .warning "$POST_OUT")" "bringing it back carries no delivery warning"
  assert_equals "$notes" "$(find "$home/state/inbox" -name '*.note' | wc -l | tr -d ' ')" "nothing new is sent to firstmate"
  code=$(post "$url" '{"id":"Q1","revision":3,"action":"answer","choice":"Run it"}')
  assert_equals 200 "$code" "the woken ask can be answered"
  pass "bring back wakes a snoozed ask without sending anything"
}

post_nudge() {  # <url> <json>; prints the status code, body in $POST_OUT
  curl -s -o "$POST_OUT" -w '%{http_code}' -H "Origin: ${1%/}" \
    -H "Content-Type: application/json" --data "$2" "${1}api/work/nudge"
}

pending_notes() {  # <home>
  find "$1/state/inbox" -maxdepth 1 -name '*.note' | wc -l | tr -d ' '
}

test_one_start_request_per_task_and_nudge() {
  local home url code nid
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "one start request per task and nudge # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home nudge)
  add_notifier "$home"
  tasks_in "$home" add queued-one "Audit the ECR tags" >/dev/null || fail "add queued"
  url=$(start "$home") || fail "start: $url"
  code=$(post_nudge "$url" '{"task":"queued-one"}')
  assert_equals 404 "$code" "nothing to nudge before a start request"
  code=$(post_work "$url" '{"task":"queued-one","request":"first1"}')
  assert_equals 200 "$code" "the first start is accepted: $(cat "$POST_OUT")"
  nid=$(jq -r .work.note_id "$POST_OUT")
  code=$(post_work "$url" '{"task":"queued-one","request":"second2","note":"again"}')
  assert_equals 200 "$code" "a second start is accepted"
  assert_equals "true $nid" "$(jq -r '"\(.work.reused) \(.work.note_id)"' "$POST_OUT")" "a second start returns the open request"
  assert_equals 1 "$(pending_notes "$home")" "a second start sends nothing"
  code=$(post_nudge "$url" '{"task":"queued-one"}')
  assert_equals 200 "$code" "a nudge is accepted: $(cat "$POST_OUT")"
  assert_equals "reminded 1" "$(jq -r '"\(.work.how) \(.work.nudges)"' "$POST_OUT")" "an alerted request gets a reminder"
  assert_equals 2 "$(pending_notes "$home")" "the reminder is one short note"
  grep -rqF "reminder, still waiting on the start request for [backlog queued-one] (inbox note $nid). It is the same request" \
    "$home/state/inbox" || fail "the reminder names the same request"
  code=$(post_nudge "$url" '{"task":"queued-one"}')
  assert_equals 429 "$code" "a second nudge inside a minute is refused"
  assert_equals 1 "$(curl -sf "${url}api/state" | jq -r '.backlog.items[] | select(.id == "queued-one") | .work.nudges')" \
    "the page sees the nudge count"
  mkdir -p "$home/state/inbox/handled"
  mv "$home/state/inbox/$nid.note" "$home/state/inbox/handled/"
  code=$(post_nudge "$url" '{"task":"queued-one"}')
  assert_equals 409 "$code" "an acknowledged request is not nudged"
  code=$(post_work "$url" '{"task":"queued-one","request":"third3"}')
  assert_equals 200 "$code" "after firstmate has it, a new start can be sent"
  assert_equals false "$(jq -r .work.reused "$POST_OUT")" "that start is a new request"
  [ "$(jq -r .work.note_id "$POST_OUT")" != "$nid" ] || fail "the new request is a new note"
  pass "a task holds one start request, and a nudge reminds without starting twice"
}

test_state_passes_option_who_through() {
  local home url body
  home=$(dash_home who)
  ask "$home" add --kind question --title "Pick a plan" --option "Small fixes" --who firstmate --detail "opens draft PRs" --option "Not now" >/dev/null || fail "add"
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "GET /api/state"
  assert_equals "firstmate|null" "$(jq -r '.asks[0].options | map(.who | tostring) | join("|")' <<<"$body")" "state carries each option's who unchanged"
  pass "the state passes option who through"
}

test_check_and_stop_requests_on_waits() {
  local home url body code nid
  home=$(dash_home waitreq)
  ask "$home" add --title "Sam reviews example-repo 12" --kind wait --waiting-on Sam >/dev/null || fail "add wait Q1"
  ask "$home" add --kind question --title "A question" --option Yes >/dev/null || fail "add question Q2"
  cat > "$home/state/captain-view.json" <<'JSON'
{"schema":"fm-captain-view.v1","cards":[
 {"key":"(main)/vendor-review","state":"waiting-on","waiting_on":"Alex","title":"Vendor review PROJ-123","reason":"approved"}]}
JSON
  url=$(start "$home") || fail "start: $url"
  code=$(post_work "$url" '{"task":"Q1","request":"abc123","verb":"bogus"}')
  assert_equals 400 "$code" "an unknown verb is refused"
  code=$(post_work "$url" '{"task":"Q2","request":"abc123","verb":"check"}')
  assert_equals 409 "$code" "a question is not a wait"
  code=$(post_work "$url" '{"task":"Q9","request":"abc123","verb":"check"}')
  assert_equals 404 "$code" "an unknown wait is refused"
  code=$(post_work "$url" '{"task":"Q1","request":"abc123","verb":"check"}' "http://evil.example")
  assert_equals 403 "$code" "a foreign Origin is refused"
  [ ! -d "$home/state/inbox" ] || assert_equals 0 "$(pending_notes "$home")" "refusals send nothing"
  code=$(post_work "$url" '{"task":"Q1","request":"abc123","verb":"check"}')
  assert_equals 200 "$code" "check is accepted: $(cat "$POST_OUT")"
  nid=$(jq -r '.["check:Q1"].note_id' "$home/state/dashboard/work.json")
  assert_contains "$(cat "$home/state/inbox/$nid.note")" "Captain from the dashboard: check this wait now [Q1] Sam reviews example-repo 12" "firstmate gets the check request in one line"
  body=$(curl -sf "${url}api/state")
  assert_equals "check|false|false" "$(jq -r '.asks[] | select(.id == "Q1") | .request | "\(.verb)|\(.acknowledged)|\(.checked)"' <<<"$body")" \
    "the wait carries its open request"
  code=$(post_work "$url" '{"task":"Q1","request":"def456","verb":"check"}')
  assert_equals "true $nid" "$(jq -r '"\(.work.reused) \(.work.note_id)"' "$POST_OUT")" "a second check replays the open request"
  assert_equals 1 "$(pending_notes "$home")" "a second check sends nothing"
  mkdir -p "$home/state/inbox/handled" "$home/state/inbox/.replies"
  mv "$home/state/inbox/$nid.note" "$home/state/inbox/handled/"
  printf 'id=%s\nat=2026-12-08T03:00:00Z\nseq=1\n--\nStill open: approved, waiting on Sam.\n' "$nid" > "$home/state/inbox/.replies/$nid"
  body=$(curl -sf "${url}api/state")
  assert_equals "true|false|Still open: approved, waiting on Sam." \
    "$(jq -r '.asks[] | select(.id == "Q1") | .request | "\(.acknowledged)|\(.checked)|\(.reply)"' <<<"$body")" \
    "a reply without a fresh read is not counted as checked"
  sleep 0.1
  ask "$home" update Q1 --checked-at now >/dev/null || fail "update checked-at"
  assert_equals true "$(curl -sf "${url}api/state" | jq -r '.asks[] | select(.id == "Q1") | .request.checked')" \
    "checked turns true once checked_at moves past the request"
  code=$(post_work "$url" '{"task":"Q1","request":"ghi789","verb":"check"}')
  assert_equals "false" "$(jq -r .work.reused "$POST_OUT")" "after firstmate has it, a new check is a new request"
  code=$(post_nudge "$url" '{"task":"Q1","verb":"check"}')
  assert_equals 200 "$code" "a nudge on a check is accepted: $(cat "$POST_OUT")"
  grep -rqF "still waiting on the check request for [Q1]" "$home/state/inbox" || fail "the reminder names the check request"
  code=$(post_nudge "$url" '{"task":"Q1","verb":"stop"}')
  assert_equals 404 "$code" "there is nothing to nudge for a stop that was never sent"
  code=$(post_work "$url" '{"task":"Q1","request":"jkl012","verb":"stop"}')
  assert_equals 200 "$code" "stop is accepted: $(cat "$POST_OUT")"
  nid=$(jq -r '.["stop:Q1"].note_id' "$home/state/dashboard/work.json")
  assert_contains "$(cat "$home/state/inbox/$nid.note")" "Captain from the dashboard: stop waiting [Q1] Sam reviews example-repo 12" "firstmate gets the stop request"
  assert_equals stop "$(curl -sf "${url}api/state" | jq -r '.asks[] | select(.id == "Q1") | .request.verb')" "the newest request is shown"
  ask "$home" close Q1 --outcome "Stopped" >/dev/null || fail "close"
  code=$(post_work "$url" '{"task":"Q1","request":"mno345","verb":"check"}')
  assert_equals 409 "$code" "a closed wait cannot be checked"
  code=$(post_work "$url" '{"task":"vendor-review","request":"pqr678","verb":"check"}')
  assert_equals 200 "$code" "a waiting hold can be checked: $(cat "$POST_OUT")"
  nid=$(jq -r '.["check:vendor-review"].note_id' "$home/state/dashboard/work.json")
  assert_contains "$(cat "$home/state/inbox/$nid.note")" "Captain from the dashboard: check this wait now [backlog vendor-review] Vendor review PROJ-123" "a hold is named by its backlog id"
  code=$(post_work "$url" '{"task":"(main)/vendor-review","request":"stu901","verb":"check"}')
  assert_equals "true $nid" "$(jq -r '"\(.work.reused) \(.work.note_id)"' "$POST_OUT")" "the card key and the id name the same wait"
  body=$(curl -sf "${url}api/state")
  assert_equals "vendor-review|check|null" "$(jq -r '.waiting_holds[0] | "\(.id)|\(.request.verb)|\(.request.checked)"' <<<"$body")" \
    "the hold carries its request"
  pass "check and stop requests reach firstmate and show on the wait"
}

test_decide_request_on_a_held_item() {
  local home url body code nid
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "decide request on a held item # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home decide)
  add_notifier "$home"
  tasks_in "$home" add queued-one "Audit the example-repo tags" >/dev/null || fail "add queued"
  cat > "$home/state/captain-view.json" <<'JSON'
{"schema":"fm-captain-view.v1","cards":[
 {"key":"example-mate/pick-colour","state":"needs-you","waiting_on":null,"title":"Pick a colour","reason":"red or blue",
  "options":[{"label":"Red","recommended":true},{"label":"Blue","recommended":false}]},
 {"key":"example-mate/no-choices","state":"needs-you","waiting_on":null,"title":"Name the thing","reason":"open question"}]}
JSON
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "GET /api/state"
  assert_equals 2 "$(jq -r '.backlog.items[] | select(.id == "pick-colour") | .question.options' <<<"$body")" \
    "a held item reports how many choices are written"
  assert_equals null "$(jq -r '.backlog.items[] | select(.id == "no-choices") | .question' <<<"$body")" "no written choices means no question"
  code=$(post_work "$url" '{"task":"queued-one","request":"abc123","verb":"decide"}')
  assert_equals 409 "$code" "a queued item has no decision to make"
  code=$(post_work "$url" '{"task":"pick-colour","request":"abc123","verb":"decide","note":"by Friday"}')
  assert_equals 200 "$code" "decide is accepted: $(cat "$POST_OUT")"
  nid=$(jq -r '.["pick-colour"].note_id' "$home/state/dashboard/work.json")
  assert_contains "$(cat "$home/state/inbox/$nid.note")" "Captain from the dashboard: make this a question now [backlog pick-colour] Pick a colour | comment: by Friday" "firstmate gets the decide request in one line"
  assert_equals decide "$(jq -r '.["pick-colour"].verb' "$home/state/dashboard/work.json")" "the record names its verb"
  code=$(post_work "$url" '{"task":"pick-colour","request":"def456","verb":"decide"}')
  assert_equals "true $nid" "$(jq -r '"\(.work.reused) \(.work.note_id)"' "$POST_OUT")" "a second decide replays the open request"
  assert_equals 1 "$(pending_notes "$home")" "a second decide sends nothing"
  assert_equals decide "$(curl -sf "${url}api/state" | jq -r '.backlog.items[] | select(.id == "pick-colour") | .work.verb')" "the row carries the verb"
  code=$(post_work "$url" '{"task":"queued-one","request":"ghi789"}')
  assert_equals 200 "$code" "start still works with no verb: $(cat "$POST_OUT")"
  assert_equals start "$(curl -sf "${url}api/state" | jq -r '.backlog.items[] | select(.id == "queued-one") | .work.verb')" "an item with no verb is a start"
  mkdir -p "$home/state/inbox/handled"
  mv "$home/state/inbox/$nid.note" "$home/state/inbox/handled/"
  ask "$home" add --kind question --title "Pick a colour" --task pick-colour --option Red --who captain >/dev/null || fail "add the question"
  code=$(post_work "$url" '{"task":"pick-colour","request":"jkl012","verb":"decide"}')
  assert_equals 409 "$code" "an item that already has a question is refused"
  assert_contains "$(cat "$POST_OUT")" "already has a question, Q1" "the refusal names the question"
  pass "decide turns a held item into a question request"
}

page_eval() {  # <js>; prints the result line
  chrome-devtools-axi eval "$1" 2>&1
}

test_page_shows_who_and_sends_wait_and_decide_requests() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "page who, wait and decide requests # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home pagereq)
  add_notifier "$home"
  cat > "$home/state/captain-view.json" <<'JSON'
{"schema":"fm-captain-view.v1","cards":[
 {"key":"example-mate/pick-colour","state":"needs-you","waiting_on":null,"title":"Pick a colour","reason":"red or blue",
  "options":[{"label":"Red","recommended":true},{"label":"Blue","recommended":false}]}]}
JSON
  ask "$home" add --kind question --title "Pick a plan" --option "Small fixes" --who firstmate --detail "opens draft PRs" --option "Not now" >/dev/null || fail "add question"
  ask "$home" add --title "Sam reviews example-repo 12" --kind wait --waiting-on Sam >/dev/null || fail "add wait"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-v3req-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  out=$(page_eval "JSON.stringify([...document.querySelectorAll('.opt')].map((o) => o.textContent.replace(/\\s+/g, ' ').trim()))")
  assert_contains "$out" "Firstmate" "an option with who names the actor"
  assert_contains "$out" "opens draft PRs" "and keeps its detail"
  assert_contains "$out" "2Not now" "the second option is listed"
  for who in Firstmate You Nobody; do
    assert_not_contains "$out" "Not now$who" "an option that names nobody shows no actor ($who)"
  done
  page_eval "document.querySelector('[data-f=\"check\"]').click()" >/dev/null
  sleep 1
  out=$(page_eval "document.querySelector('.wait__req')?.textContent || ''")
  assert_contains "$out" "Check asked at" "Check now shows the request on the wait"
  grep -rqF "check this wait now [Q2] Sam reviews example-repo 12" "$home/state/inbox" || { chrome-devtools-axi stop >/dev/null 2>&1; fail "Check now reaches firstmate"; }
  page_eval "setView('backlog')" >/dev/null
  sleep 1
  page_eval "document.querySelector('[data-f=\"act\"]').click()" >/dev/null
  out=$(page_eval "document.querySelector('.startbox')?.textContent || ''")
  assert_contains "$out" "Turn this into a question?" "Decide now offers the written choices"
  page_eval "document.querySelector('.startbox .btn--primary').click()" >/dev/null
  sleep 1
  out=$(page_eval "document.querySelector('.track ol.steps')?.textContent || ''")
  assert_contains "$out" "Question ready" "the row tracks the question to ready"
  grep -rqF "make this a question now [backlog pick-colour] Pick a colour" "$home/state/inbox" || { chrome-devtools-axi stop >/dev/null 2>&1; fail "Decide now reaches firstmate"; }
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the page shows who acts and sends check and decide requests"
}

test_backlog_rows_carry_plain_fields() {
  local home url body long
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "backlog rows carry plain fields # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home plainrows)
  add_notifier "$home"
  long="Finish acme-notes on local branch acme-notes (repo: acme-plugins). Three steps left: refresh the explainer and republish it, then restart the sessions so they load 0.9.0. Plan in $home/data/plan.md and ENG-1234."
  tasks_in "$home" add om-finish "$long" >/dev/null || fail "add long"
  tasks_in "$home" update om-finish --pr https://github.com/o/acme-plugins/pull/42 >/dev/null || fail "link a PR"
  tasks_in "$home" add after-om "Retest after acme-notes lands" >/dev/null || fail "add gated"
  tasks_in "$home" block after-om --by om-finish >/dev/null || fail "block"
  tasks_in "$home" add nat-call "Decide the NAT direction" >/dev/null || fail "add held"
  tasks_in "$home" hold nat-call --reason "pick A, B or C" --kind captain >/dev/null || fail "hold"
  tasks_in "$home" add remeasure "Re-measure runner cost" >/dev/null || fail "add dated"
  tasks_in "$home" hold remeasure --reason "after the cut-over settles" --until 2099-12-19 >/dev/null || fail "date gate"
  run_captain "$home" hold infra-merge --title "acme-infra 5678 node pool" --waiting-on Carol --reason "approved, Carol merges" >/dev/null \
    || fail "hold waiting on someone"
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "GET /api/state"
  assert_equals "false|Finish acme-notes on local branch acme-notes" \
    "$(jq -r '.backlog.items[] | select(.id == "om-finish") | "\(.truncated)|\(.headline)"' <<<"$body")" "a long note keeps its full text and gets a headline"
  assert_contains "$(jq -r '.backlog.items[] | select(.id == "om-finish") | .title' <<<"$body")" "ENG-1234." "the title is no longer cut"
  assert_not_contains "$(jq -r '.backlog.items[] | select(.id == "om-finish") | .title + .summary' <<<"$body")" "pull/86" \
    "the PR tasks-axi prints after the title is a link, not text"
  assert_equals "acme-plugins" "$(jq -r '.backlog.items[] | select(.id == "om-finish") | .project' <<<"$body")" "the repo aside becomes the project"
  assert_contains "$(jq -r '.backlog.items[] | select(.id == "om-finish") | .summary' <<<"$body")" "Three steps left" "the rest is the summary"
  assert_equals "https://github.com/o/acme-plugins/pull/42|$home/data/plan.md|ENG-1234" \
    "$(jq -r '[.backlog.items[] | select(.id == "om-finish") | .links[] | (.url // .path // .ticket)] | join("|")' <<<"$body")" \
    "links come from the PR, the path and the ticket key"
  assert_equals "work om-finish Finish acme-notes on local branch acme-notes" \
    "$(jq -r '.backlog.items[] | select(.id == "after-om") | .waiting_on | "\(.kind) \(.items[0].id) \(.items[0].title)"' <<<"$body")" \
    "a blocked item waits on the other work by name"
  assert_equals "captain pick A, B or C" \
    "$(jq -r '.backlog.items[] | select(.id == "nat-call") | .waiting_on | "\(.kind) \(.text)"' <<<"$body")" "a captain hold waits on the captain"
  assert_equals "person Carol approved, Carol merges|null" \
    "$(jq -r '.backlog.items[] | select(.id == "infra-merge") | "\(.waiting_on | "\(.kind) \(.who) \(.text)")|\(.summary)"' <<<"$body")" \
    "a hold waiting on someone names them, and the hold's own body lines stay out of the summary"
  assert_equals "date 2099-12-19" \
    "$(jq -r '.backlog.items[] | select(.id == "remeasure") | .waiting_on | "\(.kind) \(.until)"' <<<"$body")" "a date gate waits on the date"
  [ -n "$(jq -r '.backlog.items[] | select(.id == "om-finish") | .created' <<<"$body")" ] || fail "rows carry their created date"
  pass "backlog rows carry the full title, headline, project, waits and links"
}

test_backlog_notes_carry_labelled_fields() {
  local home url body
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "backlog notes carry labelled fields # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home notefields)
  add_notifier "$home"
  cat > "$home/body-plain.md" <<'NOTE'
Some older history that is not the summary.

Summary: The audit script was patched; a full weekday fills its tag section.
Waiting on: nothing; ready when you are.
Then: a worker re-runs the audit, see https://github.com/acme/web/pull/7.
May be done: mate-a reported the tag section done on 2026-12-01.
Updated: 2026-12-09
Summary: a second summary line is ignored
NOTE
  cat > "$home/body-held.md" <<'NOTE'
Captain hold resolved: answered in chat.

Summary: Held item with its block below the hold lines.
Choices: A, B or C
Updated: 12 December
NOTE
  printf 'Just a paragraph of history with no labels.\n' > "$home/body-legacy.md"
  tasks_in "$home" add plain-fields "Re-run the patched audit" --repo acme/web --body-file "$home/body-plain.md" >/dev/null || fail "add plain"
  tasks_in "$home" add held-fields "Pick a direction" --body-file "$home/body-held.md" >/dev/null || fail "add held"
  tasks_in "$home" add legacy-note "Older item" --body-file "$home/body-legacy.md" >/dev/null || fail "add legacy"
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "GET /api/state"
  assert_equals "nothing; ready when you are.|2026-12-09|a worker re-runs the audit, see https://github.com/acme/web/pull/7." \
    "$(jq -r '.backlog.items[] | select(.id == "plain-fields") | [.fields.waiting_on, .fields.updated, .fields.then] | join("|")' <<<"$body")" \
    "labelled lines become fields"
  assert_equals "The audit script was patched; a full weekday fills its tag section." \
    "$(jq -r '.backlog.items[] | select(.id == "plain-fields") | .summary' <<<"$body")" "a Summary field replaces the summary read from the body, and the first one wins"
  assert_equals "https://github.com/acme/web/pull/7" \
    "$(jq -r '[.backlog.items[] | select(.id == "plain-fields") | .links[] | .url // empty] | join(",")' <<<"$body")" "a link in a field is a chip"
  assert_equals "Held item with its block below the hold lines.|A, B or C|null" \
    "$(jq -r '.backlog.items[] | select(.id == "held-fields") | "\(.fields.summary)|\(.fields.choices)|\(.fields.updated)"' <<<"$body")" \
    "a hold resolution block above the fields does not hide them, and a malformed date is dropped"
  assert_equals "null|Just a paragraph of history with no labels." \
    "$(jq -r '.backlog.items[] | select(.id == "legacy-note") | "\(.fields)|\(.summary)"' <<<"$body")" "a note without the block has no fields and keeps the older summary"
  pass "backlog notes carry labelled plain fields"
}

test_close_request_on_a_backlog_item() {
  local home url code nid
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "close request on a backlog item # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home closereq)
  add_notifier "$home"
  tasks_in "$home" add queued-one "Audit the example-repo tags" >/dev/null || fail "add queued"
  tasks_in "$home" add busy-one "Already running" --start >/dev/null || fail "add in flight"
  tasks_in "$home" add held-one "Waiting on the captain" >/dev/null || fail "add held"
  tasks_in "$home" hold held-one --reason "pick A or B" --kind captain >/dev/null || fail "hold"
  url=$(start "$home") || fail "start: $url"
  code=$(post_work "$url" '{"task":"busy-one","request":"abc123","verb":"close"}')
  assert_equals 409 "$code" "an item being worked on cannot be closed from the page"
  code=$(post_work "$url" '{"task":"nope","request":"abc123","verb":"close"}')
  assert_equals 404 "$code" "an unknown item is refused"
  code=$(post_work "$url" '{"task":"queued-one","request":"abc123","verb":"close","note":"it shipped"}')
  assert_equals 200 "$code" "close on a queued item is accepted: $(cat "$POST_OUT")"
  nid=$(jq -r '.["queued-one"].note_id' "$home/state/dashboard/work.json")
  assert_contains "$(cat "$home/state/inbox/$nid.note")" \
    "Captain from the dashboard: close this if it is already done [backlog queued-one] Audit the example-repo tags | comment: it shipped" \
    "firstmate gets the close request in one line"
  assert_equals close "$(jq -r '.["queued-one"].verb' "$home/state/dashboard/work.json")" "the record names its verb"
  code=$(post_work "$url" '{"task":"queued-one","request":"def456","verb":"close"}')
  assert_equals "true $nid" "$(jq -r '"\(.work.reused) \(.work.note_id)"' "$POST_OUT")" "a second close replays the open request"
  assert_equals 1 "$(pending_notes "$home")" "a second close sends nothing"
  code=$(post_work "$url" '{"task":"held-one","request":"ghi789","verb":"close"}')
  assert_equals 200 "$code" "close on a held item is accepted: $(cat "$POST_OUT")"
  assert_equals close "$(curl -sf "${url}api/state" | jq -r '.backlog.items[] | select(.id == "held-one") | .work.verb')" "the row carries the verb"
  pass "close asks firstmate to close a queued or held item"
}

test_done_lines_carry_a_first_sentence() {
  local home url body now long
  home=$(dash_home donesentence)
  now=$(date +%s)
  long="Moved the audit to the new runner. $(printf 'More detail about the change and why it was needed. %.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14)"
  {
    printf 'done [at=%s]: [pr=https://github.com/acme/web/pull/9] corr=abc The web PR is ready to merge: approved and green.\n' "$now"
    printf 'done [at=%s]: [report=/tmp/acme/report.md] %s\n' "$((now - 60))" "$long"
    printf 'done [at=%s]: Short note with no stop\n' "$((now - 120))"
    printf 'done [at=%s]: %s\n' "$((now - 180))" "$(printf 'x%.0s' $(seq 1 400))"
  } > "$home/state/mate-a.status"
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "GET /api/state"
  assert_equals "The web PR is ready to merge: approved and green.|null" \
    "$(jq -r '.done[] | select(.title | startswith("The web PR")) | "\(.sentence)|\(.more)"' <<<"$body")" "a plain line is its own sentence with nothing more"
  assert_equals "Moved the audit to the new runner.|true" \
    "$(jq -r '.done[] | select(.title | startswith("Moved the audit")) | "\(.sentence)|\(.more | startswith("More detail"))"' <<<"$body")" "a long legacy note is cut at its first sentence and keeps the rest"
  assert_equals "/tmp/acme/report.md" "$(jq -r '.done[] | select(.title | startswith("Moved the audit")) | .report' <<<"$body")" "an absolute report tag stays on the row"
  assert_equals "Short note with no stop|null" \
    "$(jq -r '.done[] | select(.title | startswith("Short note")) | "\(.sentence)|\(.more)"' <<<"$body")" "a short note with no sentence end is whole"
  assert_equals "true|true" \
    "$(jq -r '.done[] | select(.title | startswith("xxxx")) | "\((.sentence | length) <= 241)|\(.more != null)"' <<<"$body")" "a note with no sentence end is cut near 240 characters"
  pass "done lines carry a first sentence and the rest"
}

test_page_shows_plain_fields_close_and_no_project() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "page plain fields # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home pagefields)
  add_notifier "$home"
  cat > "$home/body-fields.md" <<'NOTE'
Summary: The audit script was patched and is ready to re-run.
Waiting on: nothing; ready when you are.
Then: a worker re-runs the audit.
May be done: mate-a reported the section done.
Updated: 2026-01-02
NOTE
  tasks_in "$home" add with-fields "Re-run the patched audit" --repo acme/web --body-file "$home/body-fields.md" >/dev/null || fail "add fields"
  tasks_in "$home" add no-project "Tidy the notes" >/dev/null || fail "add no project"
  printf 'done [at=%s]: %s\n' "$(date +%s)" "Shipped the audit. $(printf 'Extra detail here. %.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20)" > "$home/state/mate-a.status"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-fields-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  page_eval "setView('backlog')" >/dev/null
  sleep 1
  out=$(page_eval "document.querySelector('#bl-with-fields')?.textContent.replace(/\\s+/g, ' ') || ''")
  assert_contains "$out" "The audit script was patched and is ready to re-run." "the Summary field is the row's summary"
  assert_contains "$out" "Then" "a Then line is shown"
  assert_contains "$out" "This may already be done." "a May be done field raises the hint"
  assert_contains "$out" "Ask Firstmate to close it" "with a button to ask for the close"
  out=$(page_eval "document.querySelector('#bl-no-project')?.textContent.replace(/\\s+/g, ' ') || ''")
  assert_contains "$out" "Filed before plain notes" "a row without fields says so quietly"
  out=$(page_eval "document.querySelector('#blRail')?.textContent.replace(/\\s+/g, ' ') || ''")
  assert_contains "$out" "No project" "items without a project are listed as No project"
  assert_contains "$out" "All projects" "the filter that shows everything keeps its name"
  page_eval "document.querySelector('[data-f=\"close\"]').click()" >/dev/null
  out=$(page_eval "document.querySelector('.startbox')?.textContent || ''")
  assert_contains "$out" "Close this as already done?" "Ask Firstmate to close it opens its box"
  page_eval "document.querySelector('.startbox .btn--primary').click()" >/dev/null
  sleep 1
  out=$(page_eval "document.querySelector('.track ol.steps')?.textContent || ''")
  assert_contains "$out" "Closed or updated" "the row tracks the close request"
  grep -rqF "close this if it is already done [backlog with-fields] Re-run the patched audit" "$home/state/inbox" || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the close request reaches firstmate"; }
  page_eval "setView('done')" >/dev/null
  sleep 1
  out=$(page_eval "document.querySelector('.log__more summary')?.textContent || ''")
  assert_contains "$out" "The rest of the worker" "a long done note is folded to its first sentence"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the page shows plain fields, asks to close, labels No project and folds long done notes"
}

test_done_feed_hides_tests_and_repeats_and_links_finished_items() {
  local home url body now
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "done feed tidy # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home donetidy)
  add_notifier "$home"
  now=$(date +%s)
  printf 'done [at=%s]: [report=%s/data/r.md] audit written\n' "$now" "$home" > "$home/state/mate-a.status"
  printf 'report\n' > "$home/data/r.md"
  tasks_in "$home" add ship-it "Ship the lint rule" >/dev/null || fail "add"
  tasks_in "$home" "done" ship-it --pr https://github.com/o/r/pull/5 >/dev/null || fail "done"
  ask "$home" add --kind question --title "[TEST] seeded ask" >/dev/null || fail "add Q1"
  ask "$home" close Q1 --outcome "test" >/dev/null || fail "close Q1"
  ask "$home" add --kind question --title "Merge web 1234?" --option "Merge it" >/dev/null || fail "add Q2"
  ask "$home" add --kind question --title "Merge web 1234?" --option "Merge it" >/dev/null || fail "add Q3"
  tasks_in "$home" add pick-colour "Pick a colour" >/dev/null || fail "add held"
  tasks_in "$home" hold pick-colour --reason "which colour" --kind captain >/dev/null || fail "hold"
  ask "$home" add --kind question --title "Which colour?" --task pick-colour >/dev/null || fail "add Q4"
  tasks_in "$home" "done" pick-colour >/dev/null || fail "settle the hold"
  url=$(start "$home") || fail "start: $url"
  [ "$(post "$url" '{"id":"Q3","revision":1,"action":"answer","choice":"Merge it","note":"go"}')" = 200 ] || fail "answer Q3"
  ask "$home" close Q2 --outcome "Merged" >/dev/null || fail "close Q2"
  ask "$home" close Q3 --outcome "Merged" >/dev/null || fail "close Q3"
  wait_for state_has "$url" '"ask":"Q3"' || fail "Q3 reaches the done feed"
  body=$(curl -sf "${url}api/state") || fail "GET /api/state"
  assert_not_contains "$(jq -c .done <<<"$body")" "[TEST] seeded ask" "test asks are hidden"
  assert_equals "Q3" "$(jq -r '[.done[] | select(.source == "ask") | .ask] | join(" ")' <<<"$body")" "a same-day repeat shows once"
  assert_equals "answer|Merge it|go" \
    "$(jq -r '.done[] | select(.source == "ask") | .answer | "\(.action)|\(.choice)|\(.note)"' <<<"$body")" "a decision carries the captain's answer"
  assert_equals "https://github.com/o/r/pull/5" \
    "$(jq -r '.done[] | select(.source == "backlog") | .url' <<<"$body")" "a finished backlog item links its PR"
  assert_not_contains "$(jq -c '[.done[] | select(.source == "backlog") | .task]' <<<"$body")" "pick-colour" \
    "a held item an ask settled is a decision, not a finished job"
  assert_equals "$home/data/r.md" "$(jq -r '.done[] | select(.source == "report") | .report' <<<"$body")" "a done line keeps its report path"
  pass "the done feed hides test asks and repeats, carries answers and links finished items"
}

test_files_the_page_shows_open_without_an_ask() {
  local home url code plan report
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "files the page shows open # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home openany)
  add_notifier "$home"
  plan="$home/data/plan.md"
  report="$home/data/audit.md"
  printf 'plan\n' > "$plan"
  printf 'audit\n' > "$report"
  printf 'secret\n' > "$home/data/secret.md"
  cat > "$home/opener" <<EOF
#!/bin/sh
printf '%s\n' "\$1" >> "$home/opened"
EOF
  chmod +x "$home/opener"
  tasks_in "$home" add om-finish "Finish acme-notes, plan in $plan" >/dev/null || fail "add"
  printf 'done [at=%s]: [report=%s] audit written\n' "$(date +%s)" "$report" > "$home/state/mate-a.status"
  url=$(FM_DASHBOARD_OPENER="$home/opener" start "$home") || fail "start: $url"
  code=$(post_open "$url" "{\"path\":\"$home/data/secret.md\"}")
  assert_equals 403 "$code" "a path the page does not show is refused"
  code=$(post_open "$url" "{\"path\":\"$plan\"}" "http://evil.example")
  assert_equals 403 "$code" "another origin cannot open files"
  code=$(post_open "$url" "{\"path\":\"$plan\"}")
  assert_equals 200 "$code" "a path in a backlog note opens: $(cat "$POST_OUT")"
  code=$(post_open "$url" "{\"path\":\"$report\"}")
  assert_equals 200 "$code" "a finished job's report opens: $(cat "$POST_OUT")"
  wait_for file_has "$home/opened" "$report" || fail "the opener ran for the report"
  wait_for file_has "$home/opened" "$plan" || fail "the opener ran for the plan"
  assert_equals 2 "$(wc -l < "$home/opened" | tr -d ' ')" "the opener got exactly those paths"
  pass "files the page shows open without naming an ask, and nothing else does"
}

test_surface_switch_starts_and_stops_the_server() {
  local home out
  home=$(dash_home surface)
  printf '%s\n' "$home" >> "$STARTED"
  assert_equals lavish "$(dash "$home" surface)" "absent file means lavish"
  printf '# chosen surface\nbogus\n' > "$home/config/captain-surface"
  assert_equals lavish "$(dash "$home" surface)" "an unrecognized value means lavish"
  assert_equals dashboard "$(FM_CAPTAIN_SURFACE=dashboard dash "$home" surface)" "the environment overrides the file"
  printf 'dashboard\n' > "$home/config/captain-surface"
  assert_equals dashboard "$(dash "$home" surface)" "dashboard opts in"
  out=$(dash "$home" ensure) || fail "ensure on: $out"
  dash "$home" status >/dev/null || fail "ensure starts the server in dashboard mode"
  printf 'lavish\n' > "$home/config/captain-surface"
  assert_equals stopped "$(dash "$home" ensure)" "ensure stops the server in lavish mode"
  dash "$home" status >/dev/null && fail "the server is stopped"
  printf 'dashboard\n' > "$home/config/captain-surface"
  printf 'mate\n' > "$home/.fm-secondmate-home"
  assert_equals lavish "$(dash "$home" surface)" "a secondmate home is always lavish"
  pass "the surface switch starts and stops the server"
}

test_internal_host_label_follows_the_private_config() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home internalhost)
  ask "$home" add --kind question --title "Read the pages" --option Ship \
    --context "See https://tools.example.com/page and https://other.example.org/page for details." >/dev/null || fail "add"
  url=$(start "$home") || fail "start: $url"
  assert_equals "" "$(curl -s "${url}api/state" | jq -r '.sources.internal_host')" "unset means no internal host"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-inthost-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  out=$(page_eval "[...document.querySelectorAll('a[target=_blank]')].map((a) => a.textContent).join('|')")
  assert_contains "$out" "tools.example.com" "unset: the host shows as itself"
  assert_not_contains "$out" "internal page" "unset: no internal page label"
  chrome-devtools-axi stop >/dev/null 2>&1
  printf 'Tools.Example.com\n' > "$home/config/dashboard-internal-host"
  wait_for state_has "$url" '"internal_host":"tools.example.com"' || fail "the state carries the configured host"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page reopens"; }
  sleep 1
  out=$(page_eval "[...document.querySelectorAll('a[target=_blank]')].map((a) => a.textContent).join('|')")
  assert_contains "$out" "internal page" "set: the matching host is labelled"
  assert_contains "$out" "other.example.org" "set: a non-matching host keeps its name"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the internal page label follows config/dashboard-internal-host"
}

note_text() {  # <home> <note id>; the delivered note body
  cat "$1/state/inbox/$2.note" "$1/state/inbox/handled/$2.note" 2>/dev/null
}

add_stack() {  # <home>; a three-PR sign-off, Q1
  ask "$1" add --kind signoff --subject pr --title "Page uploads" --key page-uploads \
    --context $'Inline video, one-write uploads and version labels.\nMerge order: acme-infra 41 deploys before acme/web 53 merges.' \
    --item "acme-infra 41" --item-repo acme/acme-infra --item-number 41 --item-url https://github.com/acme/acme-infra/pull/41 \
    --item "acme/web 53" --item-repo acme/web --item-number 53 --item-url https://github.com/acme/web/pull/53 \
    --item "acme/web 54" --item-repo acme/web --item-number 54 --item-url https://github.com/acme/web/pull/54 >/dev/null
}

test_signoff_press_goes_to_firstmate_per_item_and_settles() {
  local home url code nid
  home=$(dash_home signoff-press)
  add_stack "$home" || fail "add"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"Make it live","item":"acme/web#53","note":"after 41"}')
  assert_equals 200 "$code" "one item is signed off: $(cat "$POST_OUT")"
  assert_equals "open 2" "$(field "$home" Q1 '[.status, .revision] | join(" ")')" "the ask stays open with a new revision"
  assert_equals "go after 41" "$(field "$home" Q1 '.items[1].answer | [.verb, .note] | join(" ")')" "the item holds its answer"
  nid=$(field "$home" Q1 '.items[1].answer.note_id')
  assert_contains "$(note_text "$home" "$nid")" \
    "Captain sign-off from the dashboard [page-uploads] Q1 acme/web 53: Make it live | comment: after 41" "firstmate reads the press in one line"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"Make it live","item":"acme/web#54"}')
  assert_equals 409 "$code" "a stale revision is refused"
  code=$(post "$url" '{"id":"Q1","revision":2,"action":"answer","choice":"Make it live","item":"acme/web#53"}')
  assert_equals 409 "$code" "an item already answered is refused"
  code=$(post "$url" '{"id":"Q1","revision":2,"action":"answer","choice":"Nope"}')
  assert_equals 409 "$code" "a label that is not an action is refused"
  code=$(post "$url" '{"id":"Q1","revision":2,"action":"answer","choice":"Make it live","item":"a b"}')
  assert_equals 400 "$code" "a malformed item key is refused"
  code=$(post "$url" '{"id":"Q1","revision":2,"action":"later","until":"+1h"}')
  assert_equals 400 "$code" "a sign-off is not snoozed with a time"
  code=$(post "$url" '{"id":"Q1","revision":2,"action":"answer","choice":"Make the other 2 live"}')
  assert_equals 409 "$code" "the page's plural wording is display only, never a choice"
  code=$(post "$url" '{"id":"Q1","revision":2,"action":"answer","choice":"Make it live"}')
  assert_equals 200 "$code" "the rest are signed off together: $(cat "$POST_OUT")"
  assert_equals "answered dashboard" "$(field "$home" Q1 '[.status, .answer.via] | join(" ")')" "every item answered settles the ask"
  assert_equals "go go go" "$(field "$home" Q1 '[.items[].answer.verb] | join(" ")')" "the press covered the items without an answer"
  assert_contains "$(note_text "$home" "$(field "$home" Q1 .answer.note_id)")" "Q1 acme/acme-infra 41, acme/web 54: Make it live" "the last note names the items it covered"
  code=$(post "$url" '{"id":"Q1","revision":3,"action":"answer","choice":"Make it live"}')
  assert_equals 409 "$code" "a settled sign-off is not answered again"
  pass "a sign-off press reaches firstmate per item and settles when every item has an answer"
}

test_signoff_on_a_held_task_uses_the_hold_intake_once() {
  local home url code
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "signoff on a held task # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home signoff-hold-task)
  add_notifier "$home"
  run_captain "$home" hold export-plan --title "Export plan" --reason "Approve the plan?" --repo sample >/dev/null || fail "hold"
  ask "$home" add --kind signoff --subject plan --title "Export plan" --key export-plan --task export-plan --release \
    --item "Plan" --item-path "$home/plan.md" >/dev/null || fail "add"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"Approve, not yet"}')
  assert_equals 200 "$code" "hold: $(cat "$POST_OUT")"
  assert_equals "sleeping later null" "$(field "$home" Q1 '[.status, .answer.action, (.until | tostring)] | join(" ")')" "a held sign-off sleeps with no wake time"
  assert_equals 1 "$(jq -r .counts.total "$home/state/captain-view.json")" "holding does not lift the task hold"
  code=$(post "$url" '{"id":"Q1","revision":2,"action":"wake"}')
  assert_equals 200 "$code" "wake: $(cat "$POST_OUT")"
  assert_equals "open null" "$(field "$home" Q1 '[.status, (.items[0].answer | tostring)] | join(" ")')" "waking asks again"
  code=$(post "$url" '{"id":"Q1","revision":3,"action":"answer","choice":"Approve: build it"}')
  assert_equals 200 "$code" "go: $(cat "$POST_OUT")"
  assert_contains "$(note_of "$home" Q1)" "Captain answered held task export-plan from the dashboard (Q1)" "the keyed answer reaches firstmate"
  assert_equals 0 "$(jq -r .counts.total "$home/state/captain-view.json")" "go on a release ask lifts the hold"
  pass "a sign-off on a held task uses the hold intake once, when it settles"
}

test_a_design_sign_off_press_on_one_option_names_only_that_option() {
  local home url code note
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "design option press # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home design-option-press)
  add_notifier "$home"
  run_captain "$home" hold pick-design --title "Pick a design" --reason "Which design?" --repo sample >/dev/null || fail "hold"
  ask_design_fixture "$home" add --kind signoff --subject design --title "Dashboard redesign" --task pick-design --release \
    --item "A Bridge" --item-key opt-a --item-path "$home/a.html" --item "B Voyage" --item-key opt-b --item-path "$home/b.html" \
    --item "C Logbook" --item-key opt-c --item-path "$home/c.html" >/dev/null || fail "add"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"answer","choice":"Go with this design","item":"opt-a"}')
  assert_equals 200 "$code" "go on A: $(cat "$POST_OUT")"
  assert_equals "go null null" "$(field "$home" Q1 '[.items[].answer.verb] | map(tostring) | join(" ")')" "only A has an answer"
  assert_equals open "$(field "$home" Q1 .status)" "the ask stays open for the others"
  note=$(note_text "$home" "$(field "$home" Q1 '.items[0].answer.note_id')")
  assert_contains "$note" "A Bridge" "the note names the pressed option"
  assert_not_contains "$note" "B Voyage" "the note does not name B"
  assert_not_contains "$note" "C Logbook" "the note does not name C"
  assert_equals 1 "$(jq -r .counts.total "$home/state/captain-view.json")" "the hold stays until the ask settles"
  code=$(post "$url" '{"id":"Q1","revision":2,"action":"answer","choice":"Go with this design"}')
  assert_equals 409 "$code" "a go on the whole card is refused, it would approve the unpicked designs: $(cat "$POST_OUT")"
  assert_equals "go null null" "$(field "$home" Q1 '[.items[].answer.verb] | map(tostring) | join(" ")')" "B and C are still unanswered"
  pass "a design sign-off press on one option names only that option"
}

merge_question() {  # <home> <task>; a held task and the merge question naming it
  run_captain "$1" hold "$2" --title "Merge acme/web#12" --reason "Merge acme/web#12?" --repo sample >/dev/null || fail "hold $2"
  ask "$1" add --kind question --source github-mergeable --source-ref 'acme/web#12@aaaaaaa' --title "Merge acme/web#12: Faster search" \
    --link "acme/web#12=https://github.com/acme/web/pull/12" --task "$2" --release \
    --option "Merge it" --verb go --who firstmate --option "Needs changes" --verb changes --who firstmate --json | jq -r .id
}

test_a_merge_question_releases_its_task_only_on_the_merge_option() {
  local home url code id
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "merge question release # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home merge-question)
  add_notifier "$home"
  id=$(merge_question "$home" merge-a) || fail "file merge-a"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" "{\"id\":\"$id\",\"revision\":1,\"action\":\"answer\",\"choice\":\"Needs changes\",\"note\":\"rename it\"}")
  assert_equals 200 "$code" "changes: $(cat "$POST_OUT")"
  assert_contains "$(note_of "$home" "$id")" "Captain answered held task merge-a from the dashboard" "a keyed answer"
  assert_not_contains "$(note_of "$home" "$id")" ", released:" "a non-merge answer does not release the hold"
  id=$(merge_question "$home" merge-b) || fail "file merge-b"
  code=$(post "$url" "{\"id\":\"$id\",\"revision\":1,\"action\":\"answer\",\"choice\":\"Merge it\"}")
  assert_equals 200 "$code" "merge: $(cat "$POST_OUT")"
  assert_contains "$(note_of "$home" "$id")" ", released: Merge it" "the merge option releases the hold"
  pass "a merge question releases its task only on the merge option"
}

test_the_server_keeps_serving_while_an_answer_is_delivered() {
  local home url id t0 t1 code
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "serving during delivery # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home slow-delivery)
  add_notifier "$home"
  id=$(merge_question "$home" merge-c) || fail "file merge-c"
  url=$(start "$home") || fail "start: $url"
  POST_OUT="$home/first.out" post "$url" "{\"id\":\"$id\",\"revision\":1,\"action\":\"answer\",\"choice\":\"Merge it\"}" > "$home/first.code" &
  sleep 0.3
  t0=$(perl -MTime::HiRes=time -e 'printf "%d", time * 1000')
  curl -sf "${url}api/state" >/dev/null || fail "the state reads during delivery"
  t1=$(perl -MTime::HiRes=time -e 'printf "%d", time * 1000')
  [ $((t1 - t0)) -lt 1000 ] || fail "the state read waited $((t1 - t0)) ms on the delivery"
  code=$(post "$url" "{\"id\":\"$id\",\"revision\":1,\"action\":\"answer\",\"choice\":\"Needs changes\"}")
  assert_equals 409 "$code" "a second answer while the first is sending: $(cat "$POST_OUT")"
  wait
  assert_equals 200 "$(cat "$home/first.code")" "the first answer lands"
  assert_equals "answered Merge it" "$(field "$home" "$id" '"\(.status) \(.answer.choice)"')" "and only it is recorded"
  pass "the server keeps serving while an answer is delivered, and refuses a second one meanwhile"
}

test_an_open_branch_sign_off_becomes_a_land_question_once() {
  local home url code rev
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "branch sign-off migration # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home branch-migrate)
  add_notifier "$home"
  run_captain "$home" hold land-a --title "Land fm/footer" --reason "Land it?" --repo sample >/dev/null || fail "hold"
  ask "$home" add --kind signoff --subject branch --title "Footer links" --context "- tests pass" --task land-a --release \
    --item "Footer links" --item-branch fm/footer >/dev/null || fail "add open"
  ask "$home" add --kind signoff --subject branch --title "Held branch" --item fm/held --item-branch fm/held >/dev/null || fail "add held"
  ask "$home" answer Q2 --via chat --choice "Looks good, hold" >/dev/null || fail "hold Q2"
  ask "$home" add --kind signoff --subject branch --title "Landed branch" --item fm/landed --item-branch fm/landed >/dev/null || fail "add answered"
  ask "$home" answer Q3 --via chat --choice "Land it on main" >/dev/null || fail "answer Q3"
  url=$(start "$home") || fail "start: $url"
  wait_for state_has "$url" '"title":"Land fm/footer on main: Footer links"' || fail "the page shows the land question"
  assert_equals "question|Land fm/footer on main: Footer links|land-a|true|Land it on main:go Needs changes:changes" \
    "$(field "$home" Q1 '[.kind, .title, .task, (.release | tostring), ([.options[] | "\(.label):\(.verb)"] | join(" "))] | join("|")')" "an open branch sign-off becomes the land question"
  assert_contains "$(field "$home" Q1 .context)" "Footer links: fm/footer" "and keeps what it lands"
  assert_equals "signoff signoff" "$(field "$home" Q2 .kind) $(field "$home" Q3 .kind)" "held and answered sign-offs stay as they are"
  rev=$(field "$home" Q1 .revision)
  ask "$home" add --kind question --title "Nudge a refresh" --option Ok >/dev/null || fail "nudge"
  sleep 1.5
  assert_equals "$rev" "$(field "$home" Q1 .revision)" "a later refresh changes nothing"
  code=$(post "$url" "{\"id\":\"Q1\",\"revision\":$rev,\"action\":\"answer\",\"choice\":\"Land it on main\"}")
  assert_equals 200 "$code" "land: $(cat "$POST_OUT")"
  assert_contains "$(note_of "$home" Q1)" ", released: Land it on main" "landing releases the held task"
  pass "an open branch sign-off becomes the land question once; held and answered ones stay"
}

test_a_sign_off_press_shows_sending_at_once_and_sends_once() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  if [ -z "$TASKS_AXI_BIN" ]; then
    pass "sign-off pending state # SKIP tasks-axi not found"
    return 0
  fi
  home=$(make_home signoff-pending)
  add_notifier "$home"
  run_captain "$home" hold plan-it --title "Sample plan" --reason "Build it?" --repo sample >/dev/null || fail "hold"
  ask "$home" add --kind signoff --subject plan --title "Sample plan" --task plan-it --release \
    --item "Sample plan" --item-path "$home/plan.md" >/dev/null || fail "add"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-pending-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  out=$(page_eval "(() => { const c = () => document.getElementById('Q1'); const go = () => [...c().querySelectorAll('button')].find((b) => /^Approve: build it/.test(b.innerText)); go().click(); go().click(); c().querySelectorAll('button.abtn').forEach((b) => b.click()); const b = go(); return [b.innerText.replace(/\\s+/g, ' '), b.getAttribute('aria-busy'), [...c().querySelectorAll('button.abtn')].every((x) => x.disabled)].join('|'); })()")
  assert_contains "$out" "Sending to Firstmate…|true|true" "the pressed button says it is sending and every action waits"
  wait_for state_has "$url" '"status":"answered"' || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the answer lands"; }
  sleep 0.5
  out=$(page_eval "document.getElementById('Q1').innerText")
  assert_contains "$out" "Sent." "the card then says it was sent"
  assert_equals 1 "$(find "$home/state/inbox" -name '*.note' | wc -l | tr -d ' ')" "repeated presses send one answer"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "a sign-off press shows sending at once and sends once"
}

test_signoffs_have_their_own_count_order_and_never_alert() {
  local home url sum
  home=$(dash_home signoff-order)
  ask "$home" add --kind question --title "A question" --option A >/dev/null || fail "add question"
  add_stack "$home" || fail "add stack"
  ask "$home" add --kind signoff --subject plan --title "Token rule" --item "Token rule plan" --item-path "$home/plan.md" >/dev/null || fail "add plan"
  ask_design_fixture "$home" add --kind signoff --subject design --title "Held design" --item "Mockup" --item-path "$home/m.html" >/dev/null || fail "add design"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" '{"id":"Q4","revision":1,"action":"answer","choice":"Like it, not yet"}')
  assert_equals 200 "$code" "hold the design: $(cat "$POST_OUT")"
  sum=$(curl -sf "${url}api/state?view=summary") || fail "GET summary"
  assert_equals '["Q2","Q3"]' "$(jq -c .signoff <<<"$sum")" "open sign-offs, oldest first"
  assert_equals '["Q1"]' "$(jq -c .now <<<"$sum")" "sign-offs are not questions"
  assert_equals '{"needs_you":1,"waiting":0,"snoozed":0,"handed_over":0,"review":0,"signoff":2}' "$(jq -c '.counts | {needs_you, waiting, snoozed, handed_over, review, signoff}' <<<"$sum")" "their own count, and a held one is not snoozed"
  sleep 0.5
  assert_not_contains "$(cat "$home/notified" 2>/dev/null)" "Page uploads" "a sign-off never raises a desktop alert"
  pass "sign-offs have their own count and order and never alert"
}

test_signoff_row_requests_reach_firstmate_without_answering() {
  local home url code first second third
  home=$(dash_home signoff-request)
  add_stack "$home" || fail "add"
  ask "$home" add --kind question --title "A question" --option A >/dev/null || fail "add question"
  url=$(start "$home") || fail "start: $url"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"request","item":"acme/web#54","request":"fix"}')
  assert_equals 200 "$code" "fix request: $(cat "$POST_OUT")"
  first=$(jq -r .ask.request.note_id "$POST_OUT")
  assert_contains "$(note_text "$home" "$first")" "[page-uploads] Q1 acme/web 54: Have Firstmate fix it" "firstmate gets the request"
  assert_equals "open" "$(field "$home" Q1 .status)" "a request does not answer the ask"
  assert_equals "false" "$(jq -r .ask.request.repeat "$POST_OUT")" "a first press is not a repeat"
  assert_equals "pending" "$(curl -sf "${url}api/state" | jq -r '.asks[] | select(.id == "Q1") | .items[] | select(.key == "acme/web#54") | .requests.fix.state')" \
    "the server record says the request is waiting"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"request","item":"acme/web#54","request":"fix"}')
  second=$(jq -r .ask.request.note_id "$POST_OUT")
  assert_equals "$first" "$second" "pressing again while it is pending replays the same request"
  assert_equals "false" "$(jq -r .ask.request.repeat "$POST_OUT")" "a press while pending is not a repeat"
  assert_equals 1 "$(grep -rlF "acme/web 54: Have Firstmate fix it" "$home/state/inbox" | wc -l | tr -d ' ')" "a pending press files no second note"
  mkdir -p "$home/state/inbox/handled"
  mv "$home/state/inbox/$first.note" "$home/state/inbox/handled/"
  assert_equals "handled" "$(curl -sf "${url}api/state" | jq -r '.asks[] | select(.id == "Q1") | .items[] | select(.key == "acme/web#54") | .requests.fix.state')" \
    "the record shows the request handled after a reload"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"request","item":"acme/web#54","request":"fix"}')
  assert_equals 200 "$code" "press after handled: $(cat "$POST_OUT")"
  third=$(jq -r .ask.request.note_id "$POST_OUT")
  [ "$third" != "$first" ] || fail "a press after it was handled files a new note"
  assert_equals "true" "$(jq -r .ask.request.repeat "$POST_OUT")" "that press is reported as a repeat"
  assert_contains "$(note_text "$home" "$third")" "asked again" "firstmate is told it is a repeat"
  assert_equals "pending" "$(curl -sf "${url}api/state" | jq -r '.asks[] | select(.id == "Q1") | .items[] | select(.key == "acme/web#54") | .requests.fix.state')" \
    "the new request is waiting"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"request","item":"acme/web#54","request":"comments"}')
  assert_equals 200 "$code" "comments request"
  assert_contains "$(note_text "$home" "$(jq -r .ask.request.note_id "$POST_OUT")")" "Have Firstmate answer them" "the comments request has its own words"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"request","item":"acme/web#54","request":"other"}')
  assert_equals 400 "$code" "an unknown request is refused"
  code=$(post "$url" '{"id":"Q1","revision":1,"action":"request","item":"nope","request":"fix"}')
  assert_equals 404 "$code" "an unknown item is refused"
  code=$(post "$url" '{"id":"Q2","revision":1,"action":"request","item":"x","request":"fix"}')
  assert_equals 409 "$code" "an ordinary question takes no row request"
  pass "sign-off row requests reach firstmate without answering"
}

# A fake gh whose search answers come from $home/gh-nodes.json, counting its calls.
fake_gh_drafts() {  # <home> <nodes-json>
  local home=$1
  mkdir -p "$home/fakebin"
  printf '%s\n' "$2" > "$home/gh-nodes.json"
  cat > "$home/fakebin/gh" <<EOF
#!/bin/sh
echo "\$*" >> "$home/gh-calls"
printf '{"data":{"search":{"nodes":%s}}}\n' "\$(cat "$home/gh-nodes.json")"
EOF
  chmod +x "$home/fakebin/gh"
}

draft_node() {  # <number> <repo> <base> <head> <draft> [head-oid]
  jq -nc --argjson n "$1" --arg repo "$2" --arg base "$3" --arg head "$4" --argjson d "$5" --arg oid "${6:-aaaaaaaaaaaaaaaa}" '
    {number:$n,title:("Change "+($n|tostring)),url:("https://github.com/"+$repo+"/pull/"+($n|tostring)),state:"OPEN",isDraft:$d,
     createdAt:"2026-11-20T00:00:00Z",updatedAt:"2026-11-30T00:00:00Z",headRefOid:$oid,baseRefName:$base,headRefName:$head,
     mergeable:"MERGEABLE",mergeStateStatus:"CLEAN",reviewDecision:null,repository:{nameWithOwner:$repo},author:{login:"alice"},
     assignees:{nodes:[]},baseRef:null,reviewRequests:{nodes:[]},timelineItems:{nodes:[]},reviews:{nodes:[]},
     reviewThreads:{nodes:[{isResolved:false,comments:{nodes:[{author:{login:"bob"}}]}}]},
     commits:{nodes:[{commit:{statusCheckRollup:{state:"FAILURE",contexts:{nodes:[{__typename:"CheckRun",name:"lint",conclusion:"FAILURE"}]}}}}]}}'
}

drafts_nodes() {
  jq -sc . <(draft_node 10 acme/web main feat-a true) <(draft_node 11 acme/web feat-a feat-b true) \
    <(draft_node 20 acme/acme-cli main solo true) <(draft_node 30 acme/web main ready false) <(draft_node 40 acme/hidden main h true)
}

draft_asks() {  # <home>; the open draft-source records, one per line
  local f
  for f in "$1"/state/asks/Q*.json; do
    [ -f "$f" ] && jq -r 'select(.source == "github-drafts" and .status != "closed") | "\(.id) \(.source_ref) \([.items[].url | split("/") | .[-1]] | join(","))"' "$f"
  done
}

draft_asks_exist() { [ -n "$(draft_asks "$1")" ]; }
draft_asks_gone() { [ -z "$(draft_asks "$1")" ]; }

test_draft_prs_are_off_until_configured() {
  local home url
  home=$(dash_home drafts-off)
  fake_gh_drafts "$home" "$(drafts_nodes)"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  curl -sf "${url}api/state" >/dev/null || fail "GET state"
  sleep 1
  assert_equals "" "$(draft_asks "$home")" "no draft records without config/dashboard-draft-prs"
  assert_equals off "$(curl -sf "${url}api/state" | jq -r .sources.drafts)" "the source reports off"
  pass "draft PRs are off until configured"
}

test_draft_prs_become_sign_offs_by_stack_on_the_cache() {
  local home url first
  home=$(dash_home drafts-on)
  printf 'on\n' > "$home/config/dashboard-draft-prs"
  printf '# left out here\nacme/hidden\n' > "$home/config/dashboard-draft-prs-ignore"
  fake_gh_drafts "$home" "$(drafts_nodes)"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  curl -sf "${url}api/state" >/dev/null || fail "GET state"
  wait_for draft_asks_exist "$home" || fail "no draft record appeared"
  sleep 0.5
  assert_equals $'Q1 acme/web#10 10,11\nQ2 acme/acme-cli#20 20' "$(draft_asks "$home")" "one record per stack in merge order; ready and ignored PRs left out"
  first=$(curl -sf "${url}api/state")
  assert_equals "fail lint" "$(jq -r '.asks[] | select(.id == "Q1") | .items[0].live | "\(.checks) \(.failing[0])"' <<<"$first")" "live checks are overlaid"
  assert_equals "1 bob" "$(jq -r '.asks[] | select(.id == "Q1") | .items[1].live | "\(.comments) \(.commenter)"' <<<"$first")" "live comments are overlaid"
  assert_equals null "$(field "$home" Q1 '.items[0].live')" "live facts are never stored in the record"
  assert_equals 1 "$(field "$home" Q1 .revision)" "a fact refresh does not bump the revision"
  curl -sf "${url}api/state" >/dev/null
  curl -sf "${url}api/state?view=summary" >/dev/null
  sleep 1
  assert_equals 2 "$(grep -c '^api graphql' "$home/gh-calls")" "one GitHub read, your PRs and the reviews asked of you, inside the two-minute cache"
  assert_equals on "$(jq -r .sources.drafts <<<"$first")" "the source reports on"
  pass "draft PRs become sign-offs by stack on the existing cache"
}

test_a_stack_firstmate_filed_is_not_duplicated_and_closed_drafts_close() {
  local home url
  home=$(dash_home drafts-filed)
  printf 'on\n' > "$home/config/dashboard-draft-prs"
  ask "$home" add --kind signoff --subject pr --title "Filed stack" \
    --item "Change 10" --item-url https://github.com/acme/web/pull/10 \
    --item "Change 11" --item-url https://github.com/acme/web/pull/11 >/dev/null || fail "add"
  fake_gh_drafts "$home" "$(drafts_nodes)"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  curl -sf "${url}api/state" >/dev/null || fail "GET state"
  wait_for draft_asks_exist "$home" || fail "no draft record appeared"
  assert_equals $'Q2 acme/acme-cli#20 20\nQ3 acme/hidden#40 40' "$(draft_asks "$home")" "the filed stack is left to its own ask"
  fake_gh_drafts "$home" "$(jq -sc . <(draft_node 20 acme/acme-cli main solo false))"
  dash "$home" stop >/dev/null
  url=$(FM_TEST_GITHUB=on start "$home") || fail "restart: $url"
  curl -sf "${url}api/state" >/dev/null
  wait_for draft_asks_gone "$home" || fail "the record stayed open after the PR left draft"
  assert_equals closed "$(field "$home" Q2 .status)" "out of draft closes the record"
  assert_equals open "$(field "$home" Q1 .status)" "the filed ask is untouched"
  pass "a stack firstmate filed is not duplicated and closed drafts close"
}

pr_node() {  # <number> <draft> <rollup|-> <decision|-> [author] [merge-queue position]
  jq -nc --argjson n "$1" --argjson d "$2" --arg ro "$3" --arg dec "$4" --arg au "${5:-me}" --argjson mq "${6:-0}" '
    {number:$n,title:("Change "+($n|tostring)),url:("https://github.com/acme/web/pull/"+($n|tostring)),state:"OPEN",isDraft:$d,
     createdAt:"2026-11-20T00:00:00Z",updatedAt:"2026-11-30T00:00:00Z",headRefOid:"aaaaaaaaaaaaaaaa",baseRefName:"main",headRefName:("b"+($n|tostring)),
     mergeable:"MERGEABLE",mergeStateStatus:"CLEAN",reviewDecision:(if $dec == "-" then "REVIEW_REQUIRED" else $dec end),
     repository:{nameWithOwner:"acme/web"},author:{login:$au},assignees:{nodes:[]},baseRef:null,
     reviewRequests:{nodes:[]},timelineItems:{nodes:[]},reviewThreads:{nodes:[]},
     reviews:{nodes:(if $dec == "APPROVED" then [{state:"APPROVED",submittedAt:"2026-11-25T00:00:00Z",author:{login:"alice"},commit:{oid:"aaaaaaaaaaaaaaaa"}}]
       elif $dec == "CHANGES_REQUESTED" then [{state:"CHANGES_REQUESTED",submittedAt:"2026-11-25T00:00:00Z",author:{login:"frank"},commit:{oid:"aaaaaaaaaaaaaaaa"}}] else [] end)},
     mergeQueueEntry:(if $mq > 0 then {position:$mq,state:"QUEUED"} else null end),
     commits:{nodes:[{commit:{statusCheckRollup:(if $ro == "-" then null else {state:$ro,contexts:{nodes:(if $ro == "FAILURE" then [{__typename:"CheckRun",name:"lint",conclusion:"FAILURE"}] else [] end)}} end)}}]}}'
}

fake_gh_prs() {  # <home>; GitHub answers from gh-mine.json, gh-review.json and gh-merged.json in the home
  local home=$1
  mkdir -p "$home/fakebin"
  [ -f "$home/gh-merged.json" ] || printf '[]\n' > "$home/gh-merged.json"
  cat > "$home/fakebin/gh" <<EOF
#!/bin/sh
echo "\$*" >> "$home/gh-calls"
case "\$*" in
  "search prs"*) cat "$home/gh-merged.json" ;;
  *review-requested*) printf '{"data":{"search":{"nodes":%s}}}\n' "\$(cat "$home/gh-review.json")" ;;
  *) printf '{"data":{"search":{"nodes":%s}}}\n' "\$(cat "$home/gh-mine.json")" ;;
esac
EOF
  chmod +x "$home/fakebin/gh"
}

prs_home() {  # <name>; a fleet with one live worker on PR 2, six open PRs of the captain's, one review asked and one merged today
  local home now
  home=$(dash_home "$1")
  now=$(date +%s)
  jq -n --arg gen "$(iso_ago 20)" --argjson now "$now" '{generated:$gen,valid:true,workers:[
      {id:"fm-fix-2",kind:"ship",project:"acme/web",title:"Fix change 2",state:"working",detail:"Fixing lint",since:($now-600),last_event_at:($now-60),pr:"https://github.com/acme/web/pull/2"}]}' \
    > "$home/state/home-summary.json"
  jq -sc . <(pr_node 1 false FAILURE -) <(pr_node 2 false FAILURE -) <(pr_node 3 false SUCCESS APPROVED) \
    <(pr_node 4 false SUCCESS CHANGES_REQUESTED) <(pr_node 5 true FAILURE -) <(pr_node 6 false SUCCESS APPROVED me 2) > "$home/gh-mine.json"
  jq -sc . <(pr_node 7 false SUCCESS - bob) > "$home/gh-review.json"
  jq -nc --arg at "$(iso_ago 60)" '[{repository:{name:"api",nameWithOwner:"acme/api"},number:9,title:"Retry webhooks",url:"https://github.com/acme/api/pull/9",closedAt:$at}]' > "$home/gh-merged.json"
  fake_gh_prs "$home"
  printf '%s\n' "$home"
}

prs_listed() {  # <url> <PR number>; true once the prs block lists that PR of the captain's
  curl -sf "${1}api/state" | jq -e --argjson n "$2" '.prs.mine | any(.number == $n)' >/dev/null
}

prs_ready() {  # <url>
  [ "$(curl -sf "${1}api/state" | jq -r '[.prs.status, (.prs.merged_today | length)] | join(" ")')" = "ok 1" ]
}

test_prs_block_shows_your_prs_what_needs_you_and_reviews_asked() {
  local home url body sum calls
  home=$(prs_home prs-block)
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes: $(curl -sf "${url}api/state" | jq -c '.prs | {status, error}')"
  body=$(curl -sf "${url}api/state") || fail "state"
  assert_equals 'acme/web#1:review:bad acme/web#2:review:- acme/web#3:approved:warn acme/web#4:changes:warn acme/web#5:draft:- acme/web#6:queue:-' \
    "$(jq -r '[.prs.mine | sort_by(.number)[] | "\(.ref):\(.stage):\(.need.level // "-")"] | join(" ")' <<<"$body")" "each PR has its stage, and only the ones nobody is moving need the captain"
  assert_equals 'check "lint" failing; nobody is on it|approved; ready for your merge call|frank asked for changes; nobody is on it' \
    "$(jq -r '[.prs.mine | sort_by(.number)[] | .need.text // empty] | join("|")' <<<"$body")" "each says why it needs the captain"
  assert_equals 'true|fm-fix-2' "$(jq -r '.prs.mine[] | select(.number == 2) | [.live, .worker.id] | join("|")' <<<"$body")" "a failing PR a live worker owns names that worker and is not flagged"
  assert_equals 2 "$(jq -r '.prs.mine[] | select(.number == 6) | .merge_queue.position' <<<"$body")" "a queued PR carries its place in the merge queue"
  assert_equals 'acme/web#7 bob' "$(jq -r '.prs.asked[] | "\(.ref) \(.author)"' <<<"$body")" "reviews asked of the captain are listed apart"
  assert_equals 'acme/api#9 Retry webhooks' "$(jq -r '.prs.merged_today[] | "\(.ref) \(.title)"' <<<"$body")" "merged today comes from the done feed's read"
  assert_equals 120 "$(jq -r .prs.refresh_s <<<"$body")" "the read refreshes every two minutes"
  sum=$(curl -sf "${url}api/state?view=summary") || fail "summary"
  assert_equals '{"prs_open":6,"prs_need":3,"prs_need_bad":1,"prs_asked":1,"prs_merged_today":1}' \
    "$(jq -c '.counts | {prs_open, prs_need, prs_need_bad, prs_asked, prs_merged_today}' <<<"$sum")" "the summary counts PRs for the header"
  calls=$(grep -c '^api graphql' "$home/gh-calls")
  jq -c '. + [$n]' --argjson n "$(pr_node 8 false SUCCESS -)" "$home/gh-mine.json" > "$home/gh-mine.next" && mv "$home/gh-mine.next" "$home/gh-mine.json"
  curl -sf "${url}api/state" >/dev/null
  sleep 2.5
  assert_equals "$calls" "$(grep -c '^api graphql' "$home/gh-calls")" "no new GitHub read inside the two-minute cache"
  printf 'working [at=%s]: opened the PR pr=https://github.com/acme/web/pull/8\n' "$(date +%s)" >> "$home/state/fm-fix-8.status"
  wait_for prs_listed "$url" 8 || fail "a status line naming a new PR refreshes the read at once"
  pass "the prs block shows the captain's PRs, what needs them and the reviews asked of them"
}

test_github_off_says_so_and_hides_the_pr_counters() {
  local home url sum out
  home=$(prs_home prs-off)
  url=$(start "$home") || fail "start: $url"
  sum=$(curl -sf "${url}api/state?view=summary") || fail "summary"
  assert_equals 'off|0|null|null' "$(jq -r '[.prs.status, (.prs.mine | length), .counts.prs_open, .counts.prs_need] | map(tostring) | join("|")' <<<"$sum")" "with the GitHub read off there is no PR block and no PR count"
  assert_equals "" "$(cat "$home/gh-calls" 2>/dev/null)" "and GitHub is never called"
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "github off: skip page check, chrome-devtools-axi not found"; return 0; }
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-prsoff-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  out=$(page_js "return [[...document.querySelectorAll('#ctrs .ctr')].map((b) => b.dataset.go).join(), document.querySelector('#prBody').textContent, document.querySelectorAll('#crewBody .hm:not(.hm--look)').length, 'end'].join('|')")
  assert_not_contains "$out" "prs" "the header has no PR counters"
  assert_contains "$out" "The GitHub read is off, so your pull requests are not shown here." "the PR pane says the read is off"
  assert_contains "$out" "|1|end" "an install with no second mates shows one crew group"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "with the GitHub read off the PR pane says so and the PR counters hide"
}

prs_status_is() {  # <url> <status>
  [ "$(curl -sf "${1}api/state" | jq -r '.prs.status')" = "$2" ]
}

test_a_restart_or_a_failed_read_keeps_the_last_known_prs() {
  local home url sum
  home=$(prs_home prs-steady)
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the first PR read finishes"
  dash "$home" stop >/dev/null 2>&1 || fail "stop"
  mv "$home/fakebin/gh" "$home/fakebin/gh-real"
  printf '#!/bin/sh\nsleep 6\nexec "%s" "$@"\n' "$home/fakebin/gh-real" > "$home/fakebin/gh"
  chmod +x "$home/fakebin/gh"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "restart: $url"
  sum=$(curl -sf "${url}api/state?view=summary") || fail "summary"
  assert_equals 'ok|3|1|true' "$(jq -r '[.prs.status, .counts.prs_need, .counts.prs_asked, (.prs.read_at != null)] | map(tostring) | join("|")' <<<"$sum")" \
    "right after a restart, while GitHub is still being read, the last good read shows with its PR counters"
  printf '#!/bin/sh\necho "gh: API rate limit exceeded" >&2\nexit 1\n' > "$home/fakebin/gh"
  dash "$home" stop >/dev/null 2>&1 || fail "stop again"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start with a failing read: $url"
  wait_for prs_status_is "$url" error || fail "the failing read reports an error"
  sum=$(curl -sf "${url}api/state?view=summary") || fail "summary"
  assert_equals 'error|3|1' "$(jq -r '[.prs.status, .counts.prs_need, .counts.prs_asked] | map(tostring) | join("|")' <<<"$sum")" \
    "a failed read keeps the last known PR counters rather than hiding them and bringing them back"
  pass "a restart or a failed GitHub read keeps the last known PRs and their counters steady"
}

test_a_failed_first_read_still_hides_the_pr_counters() {
  local home url sum
  home=$(prs_home prs-firstfail)
  printf '#!/bin/sh\necho "gh: not logged in" >&2\nexit 1\n' > "$home/fakebin/gh"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_status_is "$url" error || fail "the failing read reports an error"
  sum=$(curl -sf "${url}api/state?view=summary") || fail "summary"
  assert_equals 'null|null' "$(jq -r '[.counts.prs_open, .counts.prs_need] | map(tostring) | join("|")' <<<"$sum")" "with no read ever answered there is no PR count to show"
  pass "a failed first GitHub read still hides the PR counters"
}

post_pr() {  # <url> <dismiss|restore|send> <json>; prints the status code, body in $POST_OUT
  curl -s -o "$POST_OUT" -w '%{http_code}' -H "Origin: ${1%/}" -H "Content-Type: application/json" --data "$3" "${1}api/pr/$2"
}

inbox_notes() {  # <home>; how many notes firstmate has been sent, handled ones included
  find "$1/state/inbox" -name '*.note' 2>/dev/null | wc -l | tr -d ' '
}

pr_counts() {  # <url>; the summary's PR counters, joined
  curl -sf "${1}api/state?view=summary" | jq -r '[.counts.prs_open, .counts.prs_need, .counts.prs_need_bad, .counts.prs_asked] | map(tostring) | join("|")'
}

dismissal_gone() {  # <file> <key>
  ! jq -e --arg k "$2" '.items[$k]' "$1" >/dev/null 2>&1
}

test_pr_dismiss_restore_and_send_reach_firstmate_once() {
  local home url code n id file pr1 pr3 pr5
  pr1=https://github.com/acme/web/pull/1 pr3=https://github.com/acme/web/pull/3 pr5=https://github.com/acme/web/pull/5
  home=$(prs_home pr-dismiss)
  file="$home/data/dashboard/pr-dismissals.json"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  assert_equals '6|3|1|1' "$(pr_counts "$url")" "before any dismissal the header counts every PR"

  mkdir -p "$home/state/inbox"
  chmod 500 "$home/state/inbox"
  code=$(post_pr "$url" dismiss "{\"url\":\"$pr1\",\"scope\":\"pr\",\"reason\":\"not-mine\",\"request\":\"dis0001\"}")
  chmod 700 "$home/state/inbox"
  assert_equals 502 "$code" "a dismissal firstmate could not be told about fails: $(cat "$POST_OUT")"
  assert_equals 'none' "$([ -e "$file" ] && echo stored || echo none)" "a failed note stores no dismissal"

  code=$(post_pr "$url" dismiss "{\"url\":\"$pr1\",\"scope\":\"pr\",\"reason\":\"not-mine\",\"request\":\"dis0001\"}")
  assert_equals 200 "$code" "the retried dismissal goes through: $(cat "$POST_OUT")"
  code=$(post_pr "$url" dismiss "{\"url\":\"$pr1\",\"scope\":\"pr\",\"reason\":\"not-mine\",\"request\":\"dis0001\"}")
  assert_equals '200 true 1' "$code $(jq -r .result.reused "$POST_OUT") $(inbox_notes "$home")" "a replayed dismissal reuses the record and firstmate gets one note"
  assert_contains "$(cat "$home"/state/inbox/*.note)" "Captain dismissed $pr1 (" "the note names the PR"
  assert_contains "$(cat "$home"/state/inbox/*.note)" "Not mine to act on (this PR)" "the note gives the reason and the scope"
  assert_equals "$file" "$(find "$file" -maxdepth 0 -perm 600)" "the dismissals file is private"
  assert_equals 'not-mine|pr|null' "$(jq -r --arg u "$pr1" '.items[$u] | [.reason, .scope, (.note // "null")] | join("|")' "$file")" "the dismissal is kept under the PR's URL"
  assert_equals '5|2|0|1' "$(pr_counts "$url")" "a dismissed PR leaves every PR count"
  assert_equals 'not-mine|null' "$(curl -sf "${url}api/state" | jq -r '.prs.mine[] | select(.number == 1) | [.dismissed.reason, (.need | tostring)] | join("|")')" "the row carries its dismissal and no need"

  assert_equals 409 "$(post_pr "$url" dismiss '{"url":"https://github.com/acme/web/pull/99","scope":"pr","reason":"other","request":"dis0002"}')" "a PR the read does not list cannot be dismissed"
  assert_equals 400 "$(post_pr "$url" dismiss "{\"url\":\"$pr3\",\"scope\":\"pr\",\"reason\":\"bored\",\"request\":\"dis0003\"}")" "only the offered reasons are taken"
  assert_equals 403 "$(curl -s -o /dev/null -w '%{http_code}' -H 'Origin: http://evil.example' -H 'Content-Type: application/json' --data "{\"url\":\"$pr3\",\"scope\":\"pr\",\"reason\":\"other\",\"request\":\"dis0004\"}" "${url}api/pr/dismiss")" "a foreign page cannot dismiss"

  n=$(inbox_notes "$home")
  code=$(post_pr "$url" send "{\"url\":\"$pr3\",\"note\":\"Fix the conflicts\",\"request\":\"snd0001\"}")
  assert_equals 200 "$code" "a PR is sent to firstmate: $(cat "$POST_OUT")"
  post_pr "$url" send "{\"url\":\"$pr3\",\"note\":\"Fix the conflicts\",\"request\":\"snd0001\"}" >/dev/null
  assert_equals "$((n + 1))" "$(inbox_notes "$home")" "a retried send gives one note"
  post_pr "$url" send "{\"url\":\"$pr3\",\"note\":\"Close it\",\"request\":\"snd0002\"}" >/dev/null
  id=$(jq -r .result.note_id "$POST_OUT")
  assert_equals "$((n + 2))" "$(inbox_notes "$home")" "a second send with another note is a second instruction"
  assert_contains "$(cat "$home/state/inbox/$id.note")" "Captain from the dashboard: about PR $pr3 (" "the note names the PR"
  assert_contains "$(cat "$home/state/inbox/$id.note")" "): Close it" "the note carries the captain's words"
  assert_equals 'Close it|false' "$(curl -sf "${url}api/state" | jq -r '.prs.mine[] | select(.number == 3) | [.with_firstmate.note, .with_firstmate.acknowledged] | map(tostring) | join("|")')" "the row shows the latest send, not yet picked up"
  assert_equals '5|1|0|1' "$(pr_counts "$url")" "a PR with Firstmate leaves the PRs-need-you count"
  mkdir -p "$home/state/inbox/handled"
  mv "$home/state/inbox/$id.note" "$home/state/inbox/handled/"
  assert_equals '5|2|0|1' "$(pr_counts "$url")" "once Firstmate picks it up, a PR that still needs the captain comes back"

  code=$(post_pr "$url" dismiss "{\"url\":\"$pr5\",\"scope\":\"repo\",\"reason\":\"personal\",\"request\":\"dis0005\"}")
  assert_equals 200 "$code" "a whole repo is dismissed: $(cat "$POST_OUT")"
  assert_equals 'personal|repo' "$(jq -r '.items["repo:acme/web"] | [.reason, .scope] | join("|")' "$file")" "a repo dismissal is kept under the lower-cased repo"
  assert_equals '0|0|0|0' "$(pr_counts "$url")" "a repo dismissal covers the captain's PRs and the reviews asked alike"
  assert_contains "$(cat "$home/state/inbox/$(jq -r .result.note_id "$POST_OUT").note")" "Captain dismissed every PR in acme/web from the dashboard: Personal repo" "firstmate is told to remember the repo"

  code=$(post_pr "$url" restore '{"key":"repo:acme/web","request":"res0001"}')
  assert_equals 200 "$code" "the repo is restored: $(cat "$POST_OUT")"
  assert_contains "$(cat "$home/state/inbox/$(jq -r .result.note_id "$POST_OUT").note")" 'Captain restored acme/web on the dashboard; drop any preference recorded from that dismissal' "a repo restore tells firstmate to drop the preference"
  assert_equals '5|2|0|1' "$(pr_counts "$url")" "a restore brings the repo's PRs back"

  dash "$home" stop >/dev/null 2>&1 || fail "stop"
  mv "$home/state/dashboard" "$home/state/dashboard.wiped"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "restart: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes after the restart"
  assert_equals '5|2|0|1' "$(pr_counts "$url")" "a dismissal survives a restart and a wipe of the dashboard's state"
  dash "$home" stop >/dev/null 2>&1 || fail "stop again"
  mv "$home/fakebin/gh" "$home/fakebin/gh-real"
  printf '#!/bin/sh\necho "gh: API rate limit exceeded" >&2\nexit 1\n' > "$home/fakebin/gh"
  chmod +x "$home/fakebin/gh"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start with a failing read: $url"
  wait_for prs_status_is "$url" error || fail "the failing read reports an error"
  assert_equals 'not-mine' "$(jq -r --arg u "$pr1" '.items[$u].reason' "$file")" "a failed read keeps every dismissal"
  dash "$home" stop >/dev/null 2>&1 || fail "stop a third time"
  mv "$home/fakebin/gh-real" "$home/fakebin/gh"
  jq -c 'map(select(.number != 1))' "$home/gh-mine.json" > "$home/gh-mine.next" && mv "$home/gh-mine.next" "$home/gh-mine.json"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start with PR 1 closed: $url"
  wait_for dismissal_gone "$file" "$pr1" || fail "a dismissal ends once a whole read no longer lists its PR: $(cat "$file")"

  code=$(post_pr "$url" dismiss "{\"url\":\"$pr3\",\"scope\":\"pr\",\"reason\":\"closing\",\"request\":\"dis0006\"}")
  assert_equals 200 "$code" "another PR is dismissed: $(cat "$POST_OUT")"
  code=$(post_pr "$url" restore "{\"key\":\"$pr3\",\"request\":\"res0002\"}")
  assert_equals '200 none' "$code $(jq -r --arg u "$pr3" 'if .items[$u] then "kept" else "none" end' "$file")" "Restore puts one PR back"
  assert_contains "$(cat "$home/state/inbox/$(jq -r .result.note_id "$POST_OUT").note")" "Captain restored $pr3 on the dashboard" "a PR restore tells firstmate too"
  pass "PR dismiss, restore and send reach firstmate once, and a dismissal is remembered"
}

test_page_pr_rows_dismiss_and_send_in_place() {
  local home url out row
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(prs_home pr-page)
  jq -c 'map(if .number == 4 then .mergeable = "CONFLICTING" | .mergeStateStatus = "DIRTY" else . end)' "$home/gh-mine.json" > "$home/gh-mine.next" && mv "$home/gh-mine.next" "$home/gh-mine.json"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-pr-acts-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  row="((n) => document.querySelector('#prBody .pr[data-pr\$=\"/pull/' + n + '\"]'))"
  out=$(page_js "const r = $row(1); const h0 = r.getBoundingClientRect().height, w0 = r.getBoundingClientRect().width; r.querySelector('.pr__a').focus(); const b = r.getBoundingClientRect(); const meta = getComputedStyle(document.querySelector('#prBody .pr__m')).color; const foot = document.querySelector('#prFoot span'); return [b.height === h0 && b.width === w0, getComputedStyle(r.querySelector('.pr__acts')).opacity, document.querySelector('#prsSub').textContent || 'none', [...document.querySelectorAll('#prBody .pr .age')].every((e) => getComputedStyle(e).color === meta), foot.scrollWidth <= foot.clientWidth, r.querySelector('[data-f=pr-send]').title].join('|')")
  assert_contains "$out" "true|1|none|true|true|Send this PR to Firstmate with a note" "focusing a PR shows its actions without resizing the row, ages are neutral, there is no open-count subtitle and the footer fits"
  out=$(page_js "const r = $row(1).getBoundingClientRect(), a = $row(1).querySelector('.pr__acts').getBoundingClientRect(); return [a.top - r.top <= 2, r.bottom - a.bottom <= 2, r.right - a.right <= 2].join('|')")
  assert_contains "$out" "true|true|true" "the shown actions cover the pill and checks under them, so no text shows through"

  page_js "$row(1).querySelector('[data-f=pr-dismiss]').click(); return 1" >/dev/null
  page_js "[...document.querySelectorAll('#prBody .pr__comp .chip')].find((b) => b.textContent === 'Personal repo').click(); return 1" >/dev/null
  out=$(page_js "const c = document.querySelector('#prBody .pr__comp'); const labels = [...c.querySelectorAll('.pr__scope')]; return [c.querySelector('input[name=pr-scope]:checked').value, labels.map((l) => l.textContent).join('/'), labels.every((l) => l.getBoundingClientRect().height < 26), getComputedStyle($row(1).querySelector('.pr__acts')).opacity].join('|')")
  assert_contains "$out" "repo|Just this PR/Every PR in acme/web|true|1" "Personal repo picks the whole repo, both scopes read on one line each, and the row keeps its actions while the composer is open"
  page_js "[...document.querySelectorAll('#prBody .pr__comp .chip')].find((b) => b.textContent === 'Not mine to act on').click(); return 1" >/dev/null
  assert_contains "$(page_js "return document.querySelector('#prBody .pr__comp input[name=pr-scope]:checked').value")" "pr" "any other reason picks just this PR"
  page_js "document.querySelector('#prBody .pr__comp [data-f=pr-go]').click(); return 1" >/dev/null
  sleep 1.5
  out=$(page_js "return [document.querySelector('.prg--need .n').textContent, document.querySelector('#prTabs [data-prtab=mine]').textContent, document.querySelector('#prStages [data-stage=review] b').textContent, document.querySelector('#ctrs [data-go=prs] b').textContent, !!$row(1), document.querySelector('#prBody .prd summary').textContent, document.querySelector('#prBody .prd li').textContent].join('|')")
  assert_contains "$out" "2|Yours 5|1|2|false|Dismissed 1|acme/web#1 Change 1 · Not mine to act onRestore" "a dismissed PR leaves Needs you, the tab count, the stage bar and the header, and waits under Dismissed with its reason"
  page_js "document.querySelector('#prBody .prd li button').click(); return 1" >/dev/null
  sleep 1.5
  out=$(page_js "return [document.querySelector('.prg--need .n').textContent, document.querySelector('#prTabs [data-prtab=mine]').textContent, !!$row(1), !!document.querySelector('#prBody .prd')].join('|')")
  assert_contains "$out" "3|Yours 6|true|false" "Restore puts it back everywhere"

  page_js "$row(5).querySelector('[data-f=pr-send]').click(); return 1" >/dev/null
  out=$(page_js "return [...document.querySelectorAll('#prBody .pr__comp .chip')].map((b) => b.textContent).join(',')")
  assert_contains "$out" "Take it out of draft,Close it" "a draft offers to take it out of draft"
  assert_not_contains "$out" "Fix the conflicts" "a draft without conflicts does not offer to fix them"
  page_js "$row(4).querySelector('[data-f=pr-send]').click(); return 1" >/dev/null
  out=$(page_js "return [...document.querySelectorAll('#prBody .pr__comp .chip')].map((b) => b.textContent).join(',')")
  assert_contains "$out" "Fix the conflicts,Close it" "a conflicted PR offers to fix the conflicts"
  assert_not_contains "$out" "merge" "no quick note merges"
  page_js "[...document.querySelectorAll('#prBody .pr__comp .chip')].find((b) => b.textContent === 'Fix the conflicts').click(); return 1" >/dev/null
  page_js "document.querySelector('#prBody .pr__comp [data-f=pr-go]').click(); return 1" >/dev/null
  sleep 1.5
  out=$(page_js "return [$row(4).querySelector('.tag--fm')?.textContent.split(' · ')[0], document.querySelector('.prg--need').textContent.replace(/\\s+/g, ' ').trim(), document.querySelector('#ctrs [data-go=prs] b').textContent, !!document.querySelector('#prBody .pr__comp')].join('|')")
  assert_contains "$out" "With Firstmate|Needs you 2 · 1 with Firstmate|2|false" "a sent PR stays in place with its tag and leaves the PRs-need-you count"
  assert_contains "$(cat "$home"/state/inbox/*.note)" "about PR https://github.com/acme/web/pull/4 (Change 4): Fix the conflicts" "firstmate gets the PR with the captain's note"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "PR rows dismiss and send in place"
}

test_page_a_dismissed_pr_shows_its_reason() {
  local home url out size
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(prs_home prwhy)
  jq -c 'map(if .number == 1 then .title = "Deploy the search service through the shared deploy workflow in every region" else . end)' "$home/gh-mine.json" > "$home/gh-mine.next" && mv "$home/gh-mine.next" "$home/gh-mine.json"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  assert_equals 200 "$(post_pr "$url" dismiss '{"url":"https://github.com/acme/web/pull/1","scope":"pr","reason":"not-mine","note":"","request":"why0001"}')" "dismiss a PR with a long title"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-prwhy-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  for size in "1440 900" "1280 800"; do
    # shellcheck disable=SC2086
    chrome-devtools-axi resize $size >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
    chrome-devtools-axi open "$url" >/dev/null 2>&1
    sleep 1.5
    out=$(page_js "document.querySelector('#prBody .prd').open = true; const li = document.querySelector('#prBody .prd li'), w = document.createTreeWalker(li, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode()) && !n.data.includes('Not mine to act on')); const r = document.createRange(), at = n.data.indexOf('Not mine'); r.setStart(n, at); r.setEnd(n, n.data.length); const why = r.getBoundingClientRect(), back = li.querySelector('button').getBoundingClientRect(), g = li.querySelector('.grow'); return [why.right <= back.left, back.right <= li.getBoundingClientRect().right + 0.5, g.scrollWidth > g.clientWidth].join('|')")
    assert_contains "$out" "true|true|true" "at ${size/ /x} a long title is cut short and the reason beside it is not"
  done
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "a dismissed PR shows its reason beside a long title"
}

test_page_an_open_pr_composer_stays_put_through_a_refresh() {
  local home url out row
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(prs_home prhold)
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-prhold-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  row="document.querySelector('#prBody [data-pr=\"https://github.com/acme/web/pull/5\"]')"
  page_js "window.__top = $row.getBoundingClientRect().top; $row.querySelector('[data-f=pr-dismiss]').click(); return 1" >/dev/null
  jq -c '. + [$n]' --argjson n "$(pr_node 8 false FAILURE -)" "$home/gh-mine.json" > "$home/gh-mine.next" && mv "$home/gh-mine.next" "$home/gh-mine.json"
  printf 'working [at=%s]: opened the PR pr=https://github.com/acme/web/pull/8\n' "$(date +%s)" >> "$home/state/fm-fix-8.status"
  wait_for prs_listed "$url" 8 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the status line refreshes the read"; }
  sleep 1.5
  out=$(page_js "return [Math.abs($row.getBoundingClientRect().top - window.__top) < 0.5, !!document.querySelector('#prBody .pr__comp'), !!document.querySelector('#prBody [data-pr=\"https://github.com/acme/web/pull/8\"]')].join('|')")
  assert_contains "$out" "true|true|false" "a refresh that adds a PR above waits while the composer is open: the row and its composer stay put"
  page_js "document.querySelector('#prBody .pr__comp').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.activeElement.blur(); return 1" >/dev/null
  sleep 0.5
  out=$(page_js "return [!!document.querySelector('#prBody .pr__comp'), !!document.querySelector('#prBody [data-pr=\"https://github.com/acme/web/pull/8\"]')].join('|')")
  assert_contains "$out" "false|true" "closing the composer and leaving the list applies the refresh"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "an open PR composer stays put through a refresh"
}

crew_home() {  # <name>; this home's summary carries stage, last sign of life and status lines
  local home now
  home=$(dash_home "$1")
  now=$(date +%s)
  jq -n --arg gen "$(iso_ago 20)" --argjson now "$now" '{generated:$gen,valid:true,workers:[
      {id:"fm-export",kind:"ship",project:"acme/web",title:"Stream large exports",state:"working",detail:"Checking: tests 4 of 6",source:"run-step",since:($now-3600),last_event_at:($now-300),
       stage:"checking",active_at:($now-60),notes:[{state:"working",note:"pipeline running",at:($now-180)},{state:"working",note:"tests pass",at:($now-900)},{state:"working",note:"reproduced it",at:($now-1800)}]},
      {id:"fm-quiet",kind:"scout",project:"acme/web",title:"Plan the gateway move",state:"working",detail:"Reading config",since:($now-7200),last_event_at:($now-2700),
       stage:"researching",active_at:($now-2700),notes:[{state:"working",note:"reading config",at:($now-2700)}]}]}' > "$home/state/home-summary.json"
  printf '%s\n' "$home"
}

test_crew_shows_each_workers_stage_last_sign_of_life_and_status_lines() {
  local home url body sum out
  home=$(crew_home crew)
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "state"
  assert_equals 'fm-export:checking:3:pipeline running' "$(jq -r '.fleet.homes[0].workers[] | select(.id == "fm-export") | "\(.id):\(.stage):\(.notes | length):\(.notes[0].note)"' <<<"$body")" "a worker carries its stage and its last three status lines, newest first"
  jq -e '.fleet.homes[0].workers[] | select(.id == "fm-export") | (.active_at | test("^[0-9]{4}-")) and (.notes[0].at | test("^[0-9]{4}-"))' <<<"$body" >/dev/null || fail "last sign of life and line times are ISO times"
  sum=$(curl -sf "${url}api/state?view=summary") || fail "summary"
  assert_equals '{"running":1,"stuck":1,"workers_blocked":0}' "$(jq -c '.counts | {running, stuck, workers_blocked}' <<<"$sum")" "a worker silent for over half an hour counts as stuck, not running"
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "crew: skip page check, chrome-devtools-axi not found"; return 0; }
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-crew-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  out=$(page_js "const r = (id) => document.querySelector('#crewBody [data-w=' + id + ']'); return [document.querySelector('#crewBody .hm--check') ? 'check' : 'none', r('fm-quiet').classList.contains('look-silent'), r('fm-quiet').querySelector('.state').textContent, r('fm-export').querySelectorAll('.step i.d').length, r('fm-export').querySelector('.step').getAttribute('aria-label'), r('fm-export').querySelector('.wk__line').textContent].join('|')")
  assert_contains "$out" "none|true|Quiet|2|Step 3 of 6: Checking|Checking: tests 4 of 6" "the crew pane keeps a quiet worker in its own home, marked Quiet, and shows each one's step and what it is doing"
  page_js "document.querySelector('#crewBody [data-w=fm-export] .wk__hit').click(); return 1" >/dev/null
  out=$(page_js "return document.querySelector('#crewBody [data-w=fm-export] .tl')?.textContent || 'none'")
  assert_contains "$out" "working: pipeline running" "a click shows its last status lines"
  assert_contains "$out" "working: reproduced it" "all three of them"
  page_js "document.querySelector('#crewSeg [data-crew=running]').click(); return 1" >/dev/null
  out=$(page_js "return '[' + [...document.querySelectorAll('#crewBody .wk')].map((e) => e.dataset.w).join() + ']'")
  assert_contains "$out" "[fm-export]" "Running shows only the workers that are running"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the crew pane shows each worker's stage, last sign of life and status lines"
}

noisy_crew_home() {  # <name>; workers that have ended, sit idle, wait on a declared pause, are snagged, are quiet or wait on the captain (one of them exited), a merge question's record, and a mate whose workers have all ended
  local home mate now
  home=$(dash_home "$1")
  mate="$TMP_ROOT/$1-mate-a"
  mkdir -p "$mate/state"
  now=$(date +%s)
  printf -- '- mate-a - crew (home: %s; scope: acme/web front end; projects: acme/web; added 2026-01-02)\n' "$mate" > "$home/data/secondmates.md"
  jq -n --arg gen "$(iso_ago 20)" --argjson now "$now" '
    def ep($id; $st; $t): {id:$id, endpoint:{target:$t, exists:($st != "absent"), status:$st}};
    def wk($id; $st; $o): {id:$id, kind:"ship", project:"acme/web", title:("Task " + $id), state:$st, detail:"", since:($now-7200),
      last_event_at:($now-600), open:{backend:"tmux", target:("fm:" + $id)}, notes:[]} + $o;
    {generated:$gen, valid:true,
     endpoints:[ep("fm-live";"alive";"fm:fm-live"), ep("fm-exited";"absent";"fm:fm-exited"), {id:"fm-torn",endpoint:{target:null,exists:null,status:"unknown"}},
       {id:"merge-acme-web-7",endpoint:{target:null,exists:null,status:"unknown"}}, ep("fm-idle";"alive";"fm:fm-idle"), ep("fm-parked";"alive";"fm:fm-parked"),
       ep("fm-snag-done";"dead";"fm:fm-snag-done"), ep("fm-snag-live";"alive";"fm:fm-snag-live"), ep("fm-quiet";"alive";"fm:fm-quiet"),
       ep("fm-asks";"alive";"fm:fm-asks"), ep("fm-exit-asked";"absent";"fm:fm-exit-asked"), {id:"mate-a",endpoint:{target:"fm:mate-a",status:"alive"}}],
     workers:[
       wk("fm-live"; "working"; {detail:"harness busy", activity:{state:"busy",at:($now-30)}, active_at:($now-30)}),
       wk("fm-exited"; "unknown"; {detail:"backend target gone: fm:fm-exited"}),
       wk("fm-torn"; "unknown"; {detail:"worktree gone (torn down?)", open:{backend:"tmux",target:null}}),
       wk("merge-acme-web-7"; "unknown"; {kind:"pr-merge", detail:"worktree gone (torn down?)", open:{backend:null,target:null}}),
       wk("fm-idle"; "working"; {detail:"opened the branch", activity:{state:"idle",at:($now-7000)}, active_at:($now-7000), last_event_at:($now-7000)}),
       wk("fm-parked"; "paused"; {detail:"waiting on CI until it finishes"}),
       wk("fm-snag-done"; "blocked"; {detail:"local-only done head could not be recorded"}),
       wk("fm-snag-live"; "blocked"; {detail:"named head is unreachable outside the worker copy", activity:{state:"busy",at:($now-60)}, active_at:($now-60)}),
       wk("fm-quiet"; "working"; {detail:"reading config", activity:{state:"busy",at:($now-2700)}, active_at:($now-2700), last_event_at:($now-2700)}),
       wk("fm-asks"; "working"; {question:"Which rounding rule?"}),
       wk("fm-exit-asked"; "blocked"; {detail:"named head cannot be verified"})]}' > "$home/state/home-summary.json"
  jq -n --arg gen "$(iso_ago 20)" --argjson now "$now" '{generated:$gen, valid:true,
     endpoints:[{id:"mate-one",endpoint:{target:"fm:mate-one",exists:false,status:"absent"}},{id:"mate-two",endpoint:{target:"fm:mate-two",exists:false,status:"absent"}},
       {id:"mate-snag",endpoint:{target:"fm:mate-snag",exists:true,status:"alive"}}],
     workers:[{id:"mate-one",kind:"ship",title:"Mate task one",state:"unknown",detail:"backend target gone: fm:mate-one",open:{backend:"tmux",target:"fm:mate-one"}},
       {id:"mate-two",kind:"scout",title:"Mate task two",state:"blocked",detail:"named head cannot be verified: worktree missing",open:{backend:"tmux",target:"fm:mate-two"}},
       {id:"mate-snag",kind:"ship",title:"Mate snag",state:"blocked",detail:"daemon socket down",open:{backend:"tmux",target:"fm:mate-snag"},activity:{state:"busy",at:($now-60)},active_at:($now-60)}]}' \
    > "$mate/state/home-summary.json"
  ask "$home" add --kind question --title "Which rounding rule for acme/web?" --task fm-asks --option "Round half up" --option "Bankers rounding" >/dev/null || fail "crew ask"
  ask "$home" add --kind question --title "Retry the exited task?" --task fm-exit-asked --option "Retry it" --option "Drop it" >/dev/null || fail "crew ask for an exited worker"
  printf '%s\n' "$home"
}

test_an_exited_worker_an_open_question_names_waits_on_the_captain() {
  local home url body now
  home=$(dash_home exitasked)
  now=$(date +%s)
  jq -n --arg gen "$(iso_ago 20)" --argjson now "$now" '
    def wk($id): {id:$id, kind:"ship", project:"acme/web", title:("Task " + $id), state:"unknown", detail:("backend target gone: fm:" + $id), since:($now-7200),
      last_event_at:($now-600), open:{backend:"tmux", target:("fm:" + $id)}, notes:[]};
    {generated:$gen, valid:true, workers:[wk("fm-gone-asked"), wk("fm-gone")],
     endpoints:[["fm-gone-asked","fm-gone"][] | {id:., endpoint:{target:("fm:" + .), exists:false, status:"absent"}}]}' > "$home/state/home-summary.json"
  ask "$home" add --kind question --title "Retry the exited task?" --task fm-gone-asked --option "Retry it" --option "Drop it" >/dev/null || fail "add question"
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "state"
  assert_equals 'fm-gone-asked|blocked|false|Q1 fm-gone|waiting|true|none' \
    "$(jq -r '[.fleet.homes[0].workers[] | [.id, .state, .ended, .ask // "none"] | map(tostring) | join("|")] | sort | join(" ")' <<<"$body")" \
    "an exited worker that an open question names waits on the captain, and any other exited one is ended"
  assert_equals '1|1' "$(jq -r '.fleet.counts | [.blocked, .ended] | map(tostring) | join("|")' <<<"$body")" "the counts say the same"
  pass "an exited worker an open question names waits on the captain"
}

test_crew_counts_only_crew_that_need_the_captain() {
  local home url body sum out
  home=$(noisy_crew_home noisy-crew)
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "state"
  assert_equals '' "$(jq -r '[.fleet.homes[].workers[] | select(.id | startswith("merge-")) | .id] | join(" ")' <<<"$body")" "a merge question's record is not a worker"
  assert_equals 'fm-exited fm-snag-done fm-torn mate-one mate-two' "$(jq -r '[.fleet.homes[].workers[] | select(.ended) | .id] | sort | join(" ")' <<<"$body")" "a worker whose session has closed is ended, a closed one with a refused done claim included"
  assert_equals 'fm-idle' "$(jq -r '[.fleet.homes[].workers[] | select(.idle) | .id] | join(" ")' <<<"$body")" "a worker idle at its prompt says so"
  assert_equals 'Tangled in the rigging: mate-a is untangling it.' "$(jq -r '.fleet.homes[1].workers[] | select(.id == "mate-snag") | .detail' <<<"$body")" "a mate's snagged worker is the mate's to untangle"
  assert_equals '{"workers":13,"working":5,"running":1,"waiting":1,"blocked":2,"ended":5}' "$(jq -c '.fleet.counts | {workers, working, running, waiting, blocked, ended}' <<<"$body")" "ended workers are counted apart, not as waiting, and running is the one meaning"
  assert_equals 'blocked|false' "$(jq -r '.fleet.homes[0].workers[] | select(.id == "fm-exit-asked") | [.state, .ended] | join("|")' <<<"$body")" "an exited worker that an open question names still waits on the captain"
  sum=$(curl -sf "${url}api/state?view=summary") || fail "summary"
  assert_equals '{"running":1,"stuck":3,"workers_blocked":2}' "$(jq -c '.counts | {running, stuck, workers_blocked}' <<<"$sum")" "only the snagged and the quiet are being checked, and two workers wait on the captain"
  assert_equals "$(jq -r '.fleet.counts.running' <<<"$body")" "$(jq -r '.counts.running' <<<"$sum")" "the fleet's running count is the header's"
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "noisy crew: skip page check, chrome-devtools-axi not found"; return 0; }
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-noisy-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  out=$(page_js "return [...document.querySelectorAll('#ctrs .ctr')].map((b) => b.dataset.go + ':' + (b.querySelector('b')?.textContent || '')).join(' ')")
  assert_contains "$out" "running:1 crew:2" "the header counts the workers waiting on the captain, and no stuck-or-silent counter"
  out=$(page_js "return document.querySelector('#flSub').textContent + '|' + document.querySelector('#crewSub').textContent")
  assert_contains "$out" "1 running" "the Fleet line's running is the header's"
  assert_contains "$out" "|8 workers" "the crew subtitle counts live workers only"
  assert_not_contains "$out" "stuck" "no stuck counter"
  out=$(page_js "const g = (sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent.trim().replace(/\\s+/g, ' ')).join(' / '); return g('#crewBody .hm')")
  assert_contains "$out" "Needs you 2" "two workers need the captain, an exited one included"
  assert_not_contains "$out" "Being checked" "a snagged or quiet worker is not pinned"
  assert_contains "$out" "Ended 5" "the ended ones are listed last, folded"
  out=$(page_js "const r = (id) => document.querySelector('#crewBody [data-w=' + id + ']'); const g = (e) => { let x = e.previousElementSibling; while (x && !x.classList.contains('hm')) x = x.previousElementSibling; return x ? x.querySelector('.hm__l').textContent.trim() : ''; }; return [g(r('fm-snag-live')), getComputedStyle(r('fm-snag-live')).boxShadow, g(r('mate-snag')), g(r('fm-exit-asked'))].join('|')")
  assert_contains "$out" 'Firstmate|none|mate-a|Needs you 2' "a snagged worker sits in its own home with no accent bar; only Needs you is pinned"
  out=$(page_js "const r = (id) => document.querySelector('#crewBody [data-w=' + id + ']'); return [r('fm-exited') ? 'shown' : 'folded', r('fm-idle').querySelector('.state').textContent, r('fm-idle').querySelector('.state').title, r('fm-idle').querySelector('.wk__line').textContent, r('fm-snag-live').querySelector('.state').textContent, r('fm-snag-live').querySelector('.wk__line').textContent, r('fm-quiet').querySelector('.state').textContent].join('|')")
  assert_contains "$out" "folded|Idle|Sitting at its prompt between turns: nothing is running, nothing needed from you|Idle at its prompt|Snagged|named head is unreachable outside the worker copy · Firstmate is untangling it|Quiet" "each state word says what it means"
  page_js "document.querySelector('#crewBody .hm--ended').click(); return 1" >/dev/null
  out=$(page_js "const r = document.querySelector('#crewBody [data-w=fm-exited]'); return r ? [r.querySelector('.state').textContent, r.querySelector('.wk__line').textContent].join('|') : 'none'")
  assert_contains "$out" "Ended|Its session has closed" "unfolded, an ended worker says its session has closed"
  out=$(page_js "const r = document.querySelector('#crewBody [data-w=fm-snag-done]'); return r ? r.querySelector('.wk__line').textContent : 'none'")
  assert_contains "$out" 'Closed with a snag: local-only done head could not be recorded' "an ended worker keeps the snag it ended with"
  page_js "document.querySelector('#crewSeg [data-crew=look]').click(); return 1" >/dev/null
  out=$(page_js "return '[' + [...document.querySelectorAll('#crewBody .wk')].map((e) => e.dataset.w).sort().join() + ']'")
  assert_contains "$out" "[fm-asks,fm-exit-asked]" "Needs you lists only the workers waiting on the captain"
  out=$(page_js "return document.querySelector('#crewSeg [data-crew=look]').textContent")
  assert_contains "$out" 'Needs you' "the filter is named for what it shows"
  page_js "document.querySelector('#crewSeg [data-crew=running]').click(); return 1" >/dev/null
  out=$(page_js "return '[' + [...document.querySelectorAll('#crewBody .wk')].map((e) => e.dataset.w).sort().join() + ']'")
  assert_contains "$out" "[fm-live]" "Running shows exactly the running workers"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the crew counts only what needs the captain, and every state says what it means"
}

test_a_crate_on_the_band_ship_names_its_crew_in_place() {
  local home url out n
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(noisy_crew_home band-crate)
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-crate-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  out=$(page_js "const ids = [...document.querySelectorAll('#flDeckBand .dk-hit.dk-crew')].map((b) => b.dataset.id); return '[' + ['fm-exited', 'fm-torn', 'fm-snag-done', 'mate-one', 'mate-two'].filter((id) => ids.includes(id)).join() + ']'")
  assert_contains "$out" "[]" "the ship draws no ended worker"
  out=$(page_js "const b = [...document.querySelectorAll('#flDeckBand .dk-hit.dk-crate')].find((x) => /more crew/.test(x.getAttribute('aria-label'))); if (!b) return 'none'; b.click(); return 'n=' + b.querySelector('.dk-chip').textContent.slice(1)")
  assert_contains "$out" "n=" "the band ship folds some crew into a crate"
  n=$(sed -n 's/.*n=\([0-9]*\).*/\1/p' <<<"$out")
  out=$(page_js "const p = document.querySelector('#flDeckBand .dk-pop'); if (!p) return 'no-pop'; const s = document.querySelector('#flDeckBand').getBoundingClientRect(), r = p.getBoundingClientRect(); return ['rows=' + p.querySelectorAll('.dk-pop__w').length, document.querySelector('#flModal').hidden ? 'band' : 'full', r.left >= s.left - 0.5 && r.right <= s.right + 0.5 && r.top >= s.top - 0.5 && r.bottom <= s.bottom + 0.5 ? 'inside' : 'outside', p.textContent.includes('Show only this mate') ? 'only' : 'no-only', [...p.querySelectorAll('.dk-pop__w span:last-child')].map((e) => e.textContent).join(',')].join('|')")
  assert_contains "$out" "rows=$n|band|inside|no-only" "the crate opens a pop-up in the band listing each folded worker, inside the scene, with no full screen"
  assert_not_contains "$out" "Running,Running,Running" "the pop-up uses Crew's words, not the raw state"
  chrome-devtools-axi press Escape >/dev/null 2>&1
  out=$(page_js "return (document.querySelector('#flDeckBand .dk-pop') ? 'open' : 'closed') + '|' + (document.activeElement.classList.contains('dk-crate') ? 'crate' : document.activeElement.className)")
  assert_contains "$out" "closed|crate" "Esc closes it and puts focus back on the crate"
  out=$(page_js "const b = [...document.querySelectorAll('#flDeckBand .dk-hit.dk-crate')].find((x) => /more crew/.test(x.getAttribute('aria-label'))); b.click(); const w = document.querySelector('#flDeckBand .dk-pop .dk-pop__w'); const id = w.dataset.id; w.click(); const row = document.querySelector('#crewBody [data-w=\"' + id + '\"]'); return [row ? 'row' : 'no-row', row && row.classList.contains('is-open') ? 'open' : 'shut', document.querySelector('#flModal').hidden ? 'band' : 'full'].join('|')")
  assert_contains "$out" "row|open|band" "a worker in the pop-up opens its Crew row"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "a crate on the band ship names its crew in place"
}

# The page's type scale: five size tokens and two weights. The static check stops new literals; the
# page check catches sizes an element inherits.
test_the_stylesheet_uses_only_the_type_tokens() {
  local out
  # shellcheck disable=SC2016
  out=$(node -e '
    const css = require("fs").readFileSync(process.argv[1], "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // Text that sizes itself against its surroundings, on purpose.
    const allow = { "code": "0.88em", ".linkbtn": "inherit", ".inline-file": "0.86em" };
    const bad = [];
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const sel = m[1].trim();
      if (sel.includes(":root")) continue;
      for (const d of m[2].matchAll(/font-size\s*:\s*([^;]+)/g)) {
        const v = d[1].trim();
        if (!/^var\(--t-(xs|sm|md|lg|xl)\)$/.test(v) && allow[sel] !== v) bad.push(`${sel} font-size: ${v}`);
      }
      for (const d of m[2].matchAll(/font-weight\s*:\s*([^;]+)/g)) {
        const v = d[1].trim();
        if (!/^(500|600|var\(--[\w-]+\))$/.test(v)) bad.push(`${sel} font-weight: ${v}`);
      }
    }
    console.log(bad.length ? bad.join("\n") : "ok");
  ' "$ROOT/bin/fm-dashboard-ui/style.css")
  assert_equals "ok" "$out" "every font size outside :root is one of the five type tokens and every weight is 500 or 600"
  pass "the stylesheet uses only the type tokens"
}

test_page_text_uses_only_the_type_tokens() {
  local home url out size check
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(prs_home type)
  ask "$home" add --kind question --title "Merge acme/web 2231?" --option "Merge it" --option "Needs changes" --context "The change adds a retry to the webhook sender." >/dev/null || fail "add question"
  ask "$home" add --kind signoff --subject plan --title "CI move plan" --item "CI plan" >/dev/null || fail "add sign-off"
  ask "$home" add --kind wait --title "alice reviews" --waiting-on alice >/dev/null || fail "add wait"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-type-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  check="(() => { const sizes = new Set(['11px', '12.5px', '13.5px', '15px', '20px']); const bad = new Set(); let seen = 0;
    for (const sel of ['#ctrs', '#moveBody', '#prBody', '#crewBody']) {
      const root = document.querySelector(sel);
      if (!root) { bad.add(sel + ' missing'); continue; }
      for (const el of root.querySelectorAll('*')) {
        if (!(el instanceof HTMLElement) || !el.offsetParent) continue;
        if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
        const cs = getComputedStyle(el); seen++;
        if (!sizes.has(cs.fontSize) || !['500', '600'].includes(cs.fontWeight)) bad.add(sel + ' ' + el.tagName.toLowerCase() + [...el.classList].map((c) => '.' + c).join('') + ' ' + cs.fontSize + '/' + cs.fontWeight);
      }
    }
    return (seen > 20 ? 'seen' : 'only ' + seen) + '|' + (bad.size ? [...bad].slice(0, 12).join(' ; ') : 'ok'); })()"
  for size in "1440 900" "1280 800"; do
    # shellcheck disable=SC2086
    chrome-devtools-axi resize $size >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
    chrome-devtools-axi open "$url" >/dev/null 2>&1
    sleep 1.5
    out=$(page_js "return $check")
    assert_contains "$out" "seen|ok" "at ${size/ /x} every visible text in the header, Your move, PRs and Crew uses a type token at weight 500 or 600"
  done
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "page text uses only the type tokens"
}

test_page_your_move_footer_opens_a_drawer_over_the_pane() {
  local home url out size
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(prs_home drawer)
  ask "$home" add --kind question --title "Merge acme/web 2231?" --option "Merge it" --option "Needs changes" >/dev/null || fail "add question"
  ask "$home" add --kind signoff --subject plan --title "CI move plan" --item "CI plan" >/dev/null || fail "add sign-off"
  ask "$home" add --kind wait --title "alice reviews the plan" --waiting-on alice >/dev/null || fail "add wait"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-drawer-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  for size in "1440 900" "1280 800"; do
    # shellcheck disable=SC2086
    chrome-devtools-axi resize $size >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
    chrome-devtools-axi open "$url" >/dev/null 2>&1
    sleep 1.5
    out=$(page_js "const f = document.querySelector('#moveFoot'); const rail = document.querySelector('#moveRail'); return [[...f.querySelectorAll('button')].map((b) => b.textContent).join('/'), getComputedStyle(rail).display, document.querySelector('#paneMove').innerText.toLowerCase().includes('nothing for you to do'), document.querySelector('#grp-review .qgroup__h').innerText.replace(/\\s+/g, ' ').trim()].join('|')")
    assert_contains "$out" "With Firstmate 0/Waiting on others 1|none|false|To review 0 Nothing to review" "at ${size/ /x} the footer is two counts, the drawer starts closed, and an empty group is one quiet line"
    out=$(page_js "const rect = (e) => JSON.stringify(e.getBoundingClientRect()); const cards = () => [...document.querySelectorAll('#moveBody .q, #moveBody article.so')].map(rect).join(); const before = cards(); const tab = document.querySelector('#mf-wait'); tab.focus(); tab.click(); const rail = document.querySelector('#moveRail'); const r = rail.getBoundingClientRect(), p = document.querySelector('#paneMove').getBoundingClientRect(); const open = [getComputedStyle(rail).display !== 'none', rail.querySelector('#waits').innerText.includes('Alice'), cards() === before, r.top >= p.top && r.bottom <= p.bottom && r.height <= p.height * 0.4 + 0.5, document.activeElement && document.activeElement.id, document.querySelector('#mf-wait').getAttribute('aria-expanded')]; rail.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return [...open, getComputedStyle(rail).display, document.activeElement && document.activeElement.id].join('|')")
    assert_contains "$out" "true|true|true|true|mf-wait|" "at ${size/ /x} Waiting on others opens a drawer over the pane, within 40% of it, without moving a card"
    assert_contains "$out" "|true|none|mf-wait" "at ${size/ /x} Esc closes the drawer and puts focus back on its toggle"
  done
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "Your move's footer opens a drawer over the pane"
}

test_page_the_question_title_has_its_own_line() {
  local home url out size
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home titleline)
  ask "$home" add --kind question --title "Discard all 10 superseded task branches now that the widgets stack has landed?" --context "Ten branches were re-applied onto main." \
    --option "Discard all 10" --option "Keep them" >/dev/null || fail "add question"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-titleline-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  for size in "1440 900" "1280 800"; do
    # shellcheck disable=SC2086
    chrome-devtools-axi resize $size >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
    chrome-devtools-axi open "$url" >/dev/null 2>&1
    sleep 1.5
    out=$(page_js "const q = document.querySelector('#stage .q'), b = (s) => q.querySelector(s).getBoundingClientRect(), t = q.querySelector('.q__title'), r = document.createRange(); r.selectNodeContents(t); const lines = new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size; const pane = document.querySelector('#paneMove'); const wide = b('.q__title').width > q.clientWidth - 30, under = b('.q__title').top >= b('.q__head .kind').bottom; const order = ['2', '3'].map((f) => { pane.dataset.fit = f; return b('.q__title').bottom <= b('.answer').top; }); pane.removeAttribute('data-fit'); return [wide, under, lines <= 2, ...order].join('|') + ' in ' + lines + ' lines'")
    assert_contains "$out" "true|true|true|true|true" "at ${size/ /x} the title takes the card's full width under its chip, in at most two lines, and stays above the answer when the stage tightens (got: $out)"
  done
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the question title has its own full-width line"
}

# A question whose card reaches under the drawer, six answers firstmate has, and one PR just sent to it.
drawer_home() {  # <name>
  local home i id
  home=$(prs_home "$1")
  ask "$home" add --kind question --title "Discard all 10 superseded task branches now that the widgets stack has landed?" --context $'Ten branches were re-applied onto main.\n- The copies are clean\n- Nobody is using them' \
    --option "Discard all 10" --detail "Removes the ten copies" --option "Discard the merged ones" --detail "Leaves three" --option "Keep them for a week" --detail "Asks again then" --option "Keep them" --detail "Nothing changes" >/dev/null || fail "add question"
  for i in 1 2 3 4 5 6; do
    id=$(ask "$home" add --kind question --title "Land part $i on main?" --option "Land it" --option "Needs changes") || fail "add part $i"
    ask "$home" answer "$id" --via chat --choice "Land it" >/dev/null || fail "answer part $i"
  done
  printf '%s\n' "$home"
}

test_page_a_pr_just_sent_leads_the_drawer() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(drawer_home drawerpr)
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  assert_equals 200 "$(post_pr "$url" send '{"url":"https://github.com/acme/web/pull/4","note":"Fix the conflicts","request":"lead0001"}')" "send a PR"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-drawerpr-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  chrome-devtools-axi resize 1280 800 >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  out=$(page_js "document.querySelector('#mf-fm').click(); const rail = document.querySelector('#moveRail').getBoundingClientRect(), pr = document.querySelector('#trayPrs li').getBoundingClientRect(); return [document.querySelectorAll('#tray li').length, pr.top >= rail.top && pr.bottom <= rail.bottom, pr.bottom <= document.querySelector('#tray li').getBoundingClientRect().top + 0.5].join('|')")
  assert_contains "$out" "|true|true" "the PR just sent shows without scrolling, above the answers (got: $out)"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "a PR just sent to Firstmate leads the drawer"
}

test_page_send_can_be_reached_with_the_drawer_open() {
  local home url out size
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(drawer_home drawersend)
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-drawersend-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  for size in "1440 700" "1280 700"; do
    # shellcheck disable=SC2086
    chrome-devtools-axi resize $size >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
    chrome-devtools-axi open "$url" >/dev/null 2>&1
    sleep 1.5
    page_js "document.querySelector('#stage .opt').click(); document.querySelector('#mf-fm').click(); return 1" >/dev/null
    sleep 0.3
    out=$(page_js "const body = document.querySelector('#moveBody'), rail = document.querySelector('#moveRail'), send = document.querySelector('#stage .send'); const hit = () => { const r = send.getBoundingClientRect(); return send.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); }; body.scrollTop = 0; const covered = !hit(); body.scrollTop = body.scrollHeight; const clear = hit(); body.scrollTop = 0; send.focus(); const focused = hit(); const page = document.documentElement.scrollHeight <= innerHeight; return ['covered ' + covered, 'scrolls clear ' + clear, 'focus shows it ' + focused, 'page still ' + page].join('|')")
    assert_contains "$out" "covered true|scrolls clear true|focus shows it true|page still true" "at ${size/ /x} Send scrolls clear of the open drawer, and focusing it brings it into view (got: $out)"
    out=$(page_js "document.querySelector('#mf-fm').click(); return new Promise((res) => setTimeout(() => res('padding ' + (document.querySelector('#moveBody').style.paddingBottom || 'none')), 200))")
    assert_contains "$out" "padding none" "closing the drawer takes the extra room away"
  done
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "Send can be reached with the drawer open"
}

test_page_picking_with_the_drawer_open_leaves_the_send_bar_where_it_is() {
  local home url out size w h n REAL_PORT REAL_URL
  local -x CHROME_DEVTOOLS_AXI_CHROME_ARGS=""
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(drawer_home drawerpick)
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  for size in "1280 800 1" "1440 900 2"; do
    read -r w h n <<< "$size"
    real_page "fm-dash-drawerpick-$w" "$url" "$w" "$h"
    # The pointer goes to the middle of the part of the option that shows above the drawer.
    out=$(real_input "await click('#mf-fm'); await sleep(400);
      const bar = () => js(\"document.querySelector('#stage .actions').getBoundingClientRect().top\");
      const at = await js(\"(() => { const o = document.querySelectorAll('#stage .opt')[$n - 1].getBoundingClientRect(), rail = document.querySelector('#moveRail').getBoundingClientRect(); return [o.left + o.width / 2, (o.top + Math.min(o.bottom, rail.top)) / 2]; })()\");
      const under = () => js(\"[...document.querySelectorAll('#stage .opt')].indexOf(document.elementFromPoint(\" + at + \")?.closest('.opt')) + 1\");
      const picked = () => js(\"document.querySelectorAll('#stage .q.has-pick').length\");
      const before = [await picked(), await under()], top = await bar();
      await click(at); await sleep(400);
      return ['picked ' + before[0] + ' then ' + await picked(), 'option ' + before[1] + ' then ' + await under(), 'bar moved ' + Math.round(await bar() - top)].join('|');")
    [ "$out" = "picked 0 then 1|option $n then $n|bar moved 0" ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "at ${w}x$h picking option $n with the drawer open moves nothing under the pointer (got: $out)"; }
    chrome-devtools-axi stop >/dev/null 2>&1
  done
  pass "picking an option with the drawer open leaves the Send bar where it is"
}

test_page_a_sign_off_button_says_what_it_does_at_1280() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home golabel)
  ask "$home" add --kind signoff --subject plan --title "Gate A, preview deploy to the shared cluster" --item "Gate A plan" >/dev/null || fail "add sign-off"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-golabel-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  chrome-devtools-axi resize 1280 800 >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  out=$(page_js "return [document.querySelector('#Q1 .so__go').innerText.trim(), $GO_LABELS_CUT, document.querySelector('#Q1 .so__t').getBoundingClientRect().width > 120].join('|')")
  assert_contains "$out" "Approve: build it|0/1|true" "at 1280 a sign-off button shows its whole label and the title keeps its room"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "a sign-off button says what it does at 1280"
}

# Each closed Your move row's shape: height, borders, chip word shown, title size, button height, age shown, all on one line.
ROW_SHAPES="[...document.querySelectorAll('#moveBody article.so, #moveBody .onhold li')].map((r) => { const q = (s) => r.querySelector(s), g = getComputedStyle, b = (e) => e.getBoundingClientRect(), mid = (e) => (b(e).top + b(e).bottom) / 2, seen = (e) => Boolean(e && e.offsetParent); return [Math.round(b(r).height), g(r).borderTopWidth, g(r).borderLeftWidth, seen(q('.kind__w')) ? 'word' : 'icon', g(q('.so__t')).fontSize, b(q('.so__go')).height, seen(q('.so__ago')) ? 'age' : 'no age', Math.abs(mid(q('.so__t')) - mid(q('.so__go'))) < 2 ? 'one line' : 'two lines'].join(' '); })"

test_page_every_closed_row_in_your_move_has_one_shape() {
  local home url out size want
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  [ -n "$TASKS_AXI_BIN" ] || { pass "skip: tasks-axi not found"; return 0; }
  home=$(make_home rowshape)
  add_notifier "$home"
  run_captain "$home" hold call-a --title "Pick the retry limit" --reason "Three or five?" --repo sample >/dev/null || fail "hold a backlog call"
  ask "$home" add --kind signoff --subject plan --title "CI move plan" --item "CI plan" >/dev/null || fail "add sign-off"
  ask "$home" add --kind signoff --subject plan --title "Token rotation plan" --item "Token plan" >/dev/null || fail "add the held sign-off"
  ask "$home" later Q2 --until "$(iso_ago -86400)" >/dev/null || fail "hold Q2"
  ask "$home" add --kind review --title "Review the design of the one-way sync mode for the customer records page (front end)" --requested-by alice >/dev/null || fail "add the parked review"
  ask "$home" later Q3 --until "$(iso_ago -86400)" >/dev/null || fail "park Q3"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-rowshape-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  for size in "1440 900" "1280 800"; do
    [ "$size" = "1440 900" ] && want=word || want=icon
    # shellcheck disable=SC2086
    chrome-devtools-axi resize $size >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
    chrome-devtools-axi open "$url" >/dev/null 2>&1
    sleep 1.5
    out=$(page_js "document.querySelectorAll('#moveBody .onhold').forEach((d) => { d.open = true; }); const s = $ROW_SHAPES; return [s.length, new Set(s).size, s[0], s.length === 4 && new Set(s).size === 1 ? 'same' : s.join(' / ')].join('|')")
    case $out in *"4|1|"*" $want "*" age one line|same"*) ;; *) chrome-devtools-axi stop >/dev/null 2>&1; fail "at ${size/ /x} a sign-off, a held one, a parked review and a backlog call share one row shape (got: $out)" ;; esac
    out=$(page_js "document.querySelectorAll('#moveBody .onhold').forEach((d) => { d.open = true; }); const edge = document.querySelector('#Q1').getBoundingClientRect().right + 0.5; return 'past the edge: ' + [...document.querySelectorAll('#moveBody .so__go')].filter((b) => b.offsetParent && b.getBoundingClientRect().right > edge).length")
    assert_contains "$out" "past the edge: 0" "at ${size/ /x} a long title is cut short, so every row's button stays inside the pane"
  done
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "every closed row in Your move has one shape"
}

# Samples every frame for 800 ms after <action> runs: the open card's height and the top of the
# To sign off header, as "max height change|max header move|last header move".
MOVE_FRAMES='(action) => new Promise((res) => {
  const card = () => document.querySelector("#stage > *"), head = () => document.querySelector("#grp-signoff .qgroup__h");
  const h0 = card().getBoundingClientRect().height, y0 = head().getBoundingClientRect().top;
  let dh = 0, dy = 0, last = 0; const t0 = performance.now();
  action();
  const step = () => { const c = card(), hd = head(); if (c) dh = Math.max(dh, Math.abs(c.getBoundingClientRect().height - h0)); if (hd) { last = hd.getBoundingClientRect().top - y0; dy = Math.max(dy, Math.abs(last)); } if (performance.now() - t0 < 800) requestAnimationFrame(step); else res([dh.toFixed(1), dy.toFixed(1), last.toFixed(1)].join("|")); };
  requestAnimationFrame(step);
})'

test_page_answering_never_moves_what_is_under_the_pointer() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(prs_home noshift)
  ask "$home" add --kind question --title "Discard the ten old branches now that the stack has landed?" --option "Discard all ten" --option "Keep them" \
    --context "Ten task branches were re-applied onto the new main. Nobody is using the old ones, and each still holds a local copy." >/dev/null || fail "add question"
  ask "$home" add --kind signoff --subject plan --title "CI move plan" --item "CI plan" >/dev/null || fail "add sign-off"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-noshift-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  out=$(page_js "return ($MOVE_FRAMES)(() => document.querySelectorAll('#stage .opt')[1].click())")
  case $out in *'"0.'[0-5]'|0.'[0-5]'|'*) ;; *) chrome-devtools-axi stop >/dev/null 2>&1; fail "picking an option changes only colour: the card and the header under it stay put (got: $out)" ;; esac
  page_js "const q = document.querySelector('#stage .q'); q.querySelector('.note__add').click(); return document.activeElement.tagName" >/dev/null
  ask "$home" add --kind question --title "Ship the footer fix?" --option "Ship it" --option "Wait" >/dev/null || fail "add a second question"
  sleep 3
  out=$(page_js "return [document.querySelectorAll('#moveBody .q, #moveBody .qrow, #moveBody .qchip').length, (document.querySelector('#moveNew') || {}).textContent || 'no pill', document.activeElement.tagName].join('|')")
  assert_contains "$out" "1|1 new|TEXTAREA" "a question that arrives while a note has focus waits behind a 1 new pill"
  page_js "document.activeElement.blur(); return 1" >/dev/null
  sleep 1
  out=$(page_js "return [document.querySelectorAll('#moveBody .q, #moveBody .qrow, #moveBody .qchip').length, !document.querySelector('#moveNew') || document.querySelector('#moveNew').hidden].join('|')")
  assert_contains "$out" "2|true" "blurring the note applies the waiting question once"
  page_js "document.querySelector('#paneMove').dispatchEvent(new PointerEvent('pointerenter')); return 1" >/dev/null
  out=$(page_js "return ($MOVE_FRAMES)(() => document.querySelector('#stage .send').click())")
  case $out in *'|0.'[0-5]'|'*) ;; *) chrome-devtools-axi stop >/dev/null 2>&1; fail "sending with the pointer in the pane keeps the header under it still (got: $out)" ;; esac
  out=$(page_js "return ($MOVE_FRAMES)(() => document.querySelector('#paneMove').dispatchEvent(new PointerEvent('pointerleave')))")
  case $out in *'|-'[1-9]*) ;; *) chrome-devtools-axi stop >/dev/null 2>&1; fail "the space closes once the pointer leaves the pane (got: $out)" ;; esac
  page_js "document.querySelector('#paneMove').dispatchEvent(new PointerEvent('pointerenter')); document.querySelector('#stage .opt').click(); return 1" >/dev/null
  out=$(page_js "return ($MOVE_FRAMES)(() => document.querySelector('#stage .send').click())")
  case $out in *'"0.'[0-5]'|0.'[0-5]'|'*) ;; *) chrome-devtools-axi stop >/dev/null 2>&1; fail "the last answer's receipt holds the card's exact height (got: $out)" ;; esac
  out=$(page_js "const r = document.querySelector('#stage .receipt'); return r ? [r.innerText.replace(/\\s+/g, ' '), getComputedStyle(r).borderTopStyle].join('|') : 'no receipt'")
  assert_contains "$out" "Sending in" "the receipt counts down to the send"
  assert_contains "$out" "Undo|solid" "the receipt offers Undo and keeps the card's normal border"
  sleep 5
  out=$(page_js "return document.querySelector('#stage .receipt').innerText")
  case $out in *Sent*|*'Firstmate has it'*) ;; *) chrome-devtools-axi stop >/dev/null 2>&1; fail "the receipt moves on to Sent once the undo window ends (got: $out)" ;; esac
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "answering never moves what is under the pointer"
}

real_page() {  # <session> <url> <w> <h>; opens the page so real_input can reach it. The caller declares REAL_PORT, REAL_URL and an exported CHROME_DEVTOOLS_AXI_CHROME_ARGS local.
  REAL_URL=$2
  REAL_PORT=$(node -e 'const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')
  CHROME_DEVTOOLS_AXI_CHROME_ARGS="--mute-audio --remote-debugging-port=$REAL_PORT"
  export CHROME_DEVTOOLS_AXI_SESSION="$1-$$"
  chrome-devtools-axi open "$2" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  chrome-devtools-axi resize "$3" "$4" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
  chrome-devtools-axi open "$2" >/dev/null 2>&1
  sleep 1.5
}

real_input() {  # <script>; real mouse and key input (tests/fm-dashboard-real-input.mjs), printing what the script returns
  node "$ROOT/tests/fm-dashboard-real-input.mjs" "$REAL_PORT" "$REAL_URL" "$1" 2>&1
}

# Answers the open question with real clicks and waits until its receipt can be acted on.
ANSWER_BY_MOUSE="await click('#stage .opt'); await click('#stage .send'); await until(\"document.querySelector('#stage .receipt .btn')\"); await sleep(400);"

test_page_undo_takes_back_the_last_answer_by_mouse_and_keys() {
  local home url out route act REAL_PORT REAL_URL
  local -x CHROME_DEVTOOLS_AXI_CHROME_ARGS=""
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home undolast)
  ask "$home" add --kind question --title "Discard the ten old branches?" --option "Discard all ten" --option "Keep them" >/dev/null || fail "add question"
  ask "$home" add --kind signoff --subject plan --title "CI move plan" --item "CI plan" >/dev/null || fail "add sign-off"
  url=$(start "$home") || fail "start: $url"
  real_page fm-dash-undo "$url" 1440 900
  for route in "a press on the receipt's Undo" "a held press on the receipt's Undo" "the U key" "Tab and Enter" "the dock's Undo"; do
    case $route in
      "a press"*) act="await click('#stage .receipt .btn', 0);" ;;
      "a held"*) act="await click('#stage .receipt .btn', 90);" ;;
      "the U key") act="await key('u');" ;;
      "Tab and Enter") act="await key('Tab'); await key('Enter');" ;;
      *) act="await click('#dock .btn');" ;;
    esac
    out=$(real_input "$ANSWER_BY_MOUSE $act await sleep(1200); return js(\"[!!document.querySelector('#stage .q[data-id=Q1]'), !!document.querySelector('#stage .receipt'), document.querySelector('#stage').inert, document.querySelector('#nowTitle').textContent].join('|')\")")
    [ "$out" = "true|false|false|1 needs your answer" ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "$route brings the last question back, with no receipt left (got: $out)"; }
    sleep 4
    [ "$(field "$home" Q1 .status) $(inbox_notes "$home")" = "open 0" ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "$route sends nothing (got: $(field "$home" Q1 .status) $(inbox_notes "$home"))"; }
  done
  out=$(real_input "$ANSWER_BY_MOUSE await until(\"document.querySelector('#stage .receipt__wait').textContent === 'Sent'\"); return 'sent'")
  assert_equals "sent answered" "$out $(field "$home" Q1 .status)" "an answer brought back can be sent again"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "Undo takes back the last answer by mouse, U, Tab and Enter, and the dock"
}

test_page_the_first_click_below_an_answered_card_lands() {
  local home url out REAL_PORT REAL_URL
  local -x CHROME_DEVTOOLS_AXI_CHROME_ARGS=""
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home firstclick)
  ask "$home" add --kind question --title "Discard the ten old branches?" --option "Discard all ten" --option "Keep them" >/dev/null || fail "add question"
  ask "$home" add --kind signoff --subject plan --title "CI move plan" --item "CI plan" >/dev/null || fail "add sign-off"
  url=$(start "$home") || fail "start: $url"
  real_page fm-dash-firstclick "$url" 1440 900
  out=$(real_input "$ANSWER_BY_MOUSE
    const top = () => js(\"document.querySelector('#Q2').getBoundingClientRect().top\");
    await move('#Q2 .so__go'); const y0 = await top(); await down(); await sleep(150); const y1 = await top(); await up();
    return Math.abs(y1 - y0) < 0.5 ? 'still' : 'moved ' + (y1 - y0);")
  [ "$out" = still ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "Approve stays under the pointer while it is pressed (got: $out)"; }
  sleep 1.5
  [ "$(field "$home" Q2 '.items[0].answer.verb')" = go ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "one press on Approve below an answered card approves it (got: $(field "$home" Q2 '.items[0].answer'))"; }
  out=$(page_js "return [!!document.querySelector('#stage .receipt'), !!document.querySelector('#clearCard')].join('|')")
  assert_contains "$out" "false|true" "the space closes once that press has landed"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the first click below an answered card lands"
}

# Cuts off the reply to the next <n> PR requests after the server has handled them.
LOSE_REPLIES='((n) => { window.__lose = n; if (window.__cut) return; window.__cut = true; const f = window.fetch; window.fetch = async (u, o) => { const r = await f(u, o); if (window.__lose > 0 && String(u).includes("/api/pr/")) { window.__lose--; throw new TypeError("cut off"); } return r; }; })'

test_page_changed_words_after_a_lost_reply_reach_firstmate() {
  local home url out file row REAL_PORT REAL_URL
  local -x CHROME_DEVTOOLS_AXI_CHROME_ARGS=""
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(prs_home prlost)
  file="$home/data/dashboard/pr-dismissals.json"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  real_page fm-dash-prlost "$url" 1440 900
  row="const row = '#prBody [data-pr=\"https://github.com/acme/web/pull/"
  out=$(real_input "await js('$LOSE_REPLIES(2)'); $row""4\"]'; const failed = () => until(\"document.querySelector('#prBody .pr__err')\");
    await move(row); await click(row + ' [data-f=pr-send]'); await type('Fix the conflicts'); await key('Enter'); await failed();
    await key('Enter'); await until('window.__lose === 0'); await failed(); return 'ok'")
  [ "$out $(inbox_notes "$home")" = "ok 1" ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "an unchanged retry after a lost reply gives firstmate one note (got: $out $(inbox_notes "$home"))"; }
  out=$(real_input "await type(' today'); await key('Enter'); await until(\"!document.querySelector('#prBody .pr__comp')\"); return 'sent'")
  [ "$out $(inbox_notes "$home") $(cat "$home"/state/inbox/*.note | grep -c 'Fix the conflicts today')" = "sent 2 1" ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "a note changed after a lost reply reaches firstmate (got: $out $(inbox_notes "$home"))"; }

  out=$(real_input "await js('$LOSE_REPLIES(1)'); $row""3\"]'; await move(row); await click(row + ' [data-f=pr-dismiss]');
    await click('#prBody .pr__comp .chip :: Not mine to act on'); await click('#prBody .pr__comp [data-f=pr-go]'); await until(\"document.querySelector('#prBody .pr__err')\"); return 'failed'")
  [ "$out $(jq -r '.items | keys | join(" ")' "$file")" = "failed https://github.com/acme/web/pull/3" ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the first dismissal lands though its reply is lost (got: $out)"; }
  sleep 1.5
  out=$(real_input "await click('#prBody .pr__comp .chip :: Personal repo'); await click('#prBody .pr__comp [data-f=pr-go]'); await until(\"!document.querySelector('#prBody .pr__comp')\"); return 'sent'")
  [ "$out $(jq -r '.items | to_entries | map(.key + " " + .value.reason) | join(" ")' "$file")" = "sent repo:acme/web personal" ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "a reason and scope changed after a lost reply replace the first dismissal (got: $out $(cat "$file"))"; }
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "words changed after a lost reply reach firstmate, and an unchanged retry is one note"
}

test_page_closing_a_pr_composer_returns_focus_to_its_button() {
  local home url out kind way acts REAL_PORT REAL_URL
  local -x CHROME_DEVTOOLS_AXI_CHROME_ARGS=""
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(prs_home prfocus)
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  real_page fm-dash-prfocus "$url" 1440 900
  acts="(() => { const g = getComputedStyle(document.querySelector('#prBody [data-pr=\\\"https://github.com/acme/web/pull/4\\\"] .pr__acts')); return g.visibility + ' ' + g.opacity + ' ' + g.pointerEvents; })()"
  for kind in dismiss send; do
    for way in Escape Cancel; do
      out=$(real_input "await move([4, 4]); await js(\"document.querySelector('#prBody [data-pr=\\\"https://github.com/acme/web/pull/4\\\"] .pr__a').focus()\");
        const on = () => js(\"document.activeElement === document.body ? 'the page body' : document.activeElement.dataset.f || document.activeElement.textContent\");
        for (let i = 0; i < 4 && await on() !== 'pr-$kind'; i++) await key('Tab');
        await key('Enter'); await until(\"document.querySelector('#prBody .pr__comp')\");
        if ('$way' === 'Escape') await key('Escape');
        else { for (let i = 0; i < 12 && await on() !== 'Cancel'; i++) await key('Tab'); await key('Enter'); }
        await until(\"!document.querySelector('#prBody .pr__comp')\"); await sleep(200);
        return await on() + ' ' + await js(\"$acts\")")
      [ "$out" = "pr-$kind visible 1 auto" ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "$way in the $kind composer puts focus back on the button that opened it (got: $out)"; }
    done
  done
  out=$(real_input "await move([4, 4]); await js('document.activeElement.blur()'); await sleep(200); return js(\"$acts\")")
  [ "$out" = "visible 0 none" ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "a PR at rest hides its actions, and they take no clicks (got: $out)"; }
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "closing a PR composer returns focus to its button"
}

waits_shown() {  # <count>; true once the page's Your move footer counts that many waits
  page_js "return 'waits ' + document.querySelector('#mf-wait b').textContent" | grep -qF "waits $1"
}

test_page_typing_a_pr_note_survives_a_live_update() {
  local home url out kind n=0 opened note REAL_PORT REAL_URL
  local -x CHROME_DEVTOOLS_AXI_CHROME_ARGS=""
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(prs_home prtype)
  ask "$home" add --kind question --title "Discard the ten old branches?" --option "Discard all ten" --option "Keep them" >/dev/null || fail "add question"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  real_page fm-dash-prtype "$url" 1440 900
  note="document.querySelector('#prBody .pr__comp [data-f=pr-note]')"
  for kind in send dismiss; do
    n=$((n + 1))
    opened=""
    [ "$kind" = send ] || opened="await click('#prBody .pr__comp .chip :: Other…');"
    real_input "const row = '#prBody [data-pr=\"https://github.com/acme/web/pull/4\"]'; await move(row); await click(row + ' [data-f=pr-$kind]'); $opened await type('it now');  await key('Home'); return 'ok'" >/dev/null
    ask "$home" add --kind wait --title "alice reviews part $n" --waiting-on alice >/dev/null || fail "add wait"
    wait_for waits_shown "$n" || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the unrelated wait reaches the page"; }
    real_input "await type('option 1 closes '); return 'ok'" >/dev/null
    out=$(page_js "return [$note.value, document.activeElement === $note, document.querySelector('#stage .note textarea').value || 'no note', document.querySelectorAll('#stage .opt[aria-checked=true]').length].join('|')")
    case $out in *'option 1 closes it now|true|no note|0'*) ;; *) chrome-devtools-axi stop >/dev/null 2>&1; fail "typing a $kind note goes on across an unrelated live update, at the caret (got: $out)" ;; esac
    real_input "await key('Escape'); return 'ok'" >/dev/null
  done
  ask "$home" add --kind question --title "Ship the footer fix?" --option "Ship it" --option "Wait" >/dev/null || fail "add a second question"
  out=$(real_input "await until(\"document.querySelector('#queue [data-id=Q4]')\"); await click('.seg [data-mode=all]'); await until(\"document.querySelectorAll('#stage .q').length === 2\"); const row = '#prBody [data-pr=\"https://github.com/acme/web/pull/4\"]'; await move(row); await click(row + ' [data-f=pr-send]'); await type('close '); return js(\"$note.value\")")
  [ "$out" = "close " ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "a PR note opens with every question showing (got: $out)"; }
  ask "$home" answer Q1 --via chat --choice "Keep them" >/dev/null || { chrome-devtools-axi stop >/dev/null 2>&1; fail "answer Q1 in the terminal"; }
  out=$(real_input "await until(\"!document.querySelector('#stage .q[data-id=Q1]')\"); await sleep(800); await type('it now'); return js(\"$note.value\")")
  [ "$out" = "close it now" ] || { chrome-devtools-axi stop >/dev/null 2>&1; fail "with every question showing, one answered in the terminal leaves the PR note its focus (got: $out)"; }
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "typing a PR note survives a live update in both composers"
}

test_page_a_held_card_answered_elsewhere_shows_the_refusal_and_the_hold_lapses() {
  local home url out notes
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home heldrefusal)
  ask "$home" add --kind question --title "Discard the ten old branches?" --option "Discard all ten" --option "Keep them" >/dev/null || fail "add question"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-heldref-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  page_js "document.querySelector('#paneMove').dispatchEvent(new PointerEvent('pointerenter')); return 1" >/dev/null
  ask "$home" answer Q1 --via chat --choice "Keep them" >/dev/null || { chrome-devtools-axi stop >/dev/null 2>&1; fail "answer Q1 in the terminal"; }
  sleep 2
  out=$(page_js "return [!!document.querySelector('#stage .q[data-id=Q1]'), document.querySelector('#moveNew').textContent].join('|')")
  assert_contains "$out" "true|1 new" "a question answered in the terminal stays on the page while the pointer is in the pane"
  notes=$(inbox_notes "$home")
  page_js "document.querySelectorAll('#stage .opt')[0].click(); document.querySelector('#stage .send').click(); return 1" >/dev/null
  sleep 7
  out=$(page_js "return document.querySelector('#stage .receipt').innerText.replace(/\\s+/g, ' ')")
  assert_contains "$out" "already answered" "the held card shows the server's refusal"
  assert_contains "$out" "Didn’t go through" "a refused answer is never called sent"
  assert_not_contains "$out" "Undo" "a refused answer has nothing to undo"
  assert_equals "Keep them" "$(field "$home" Q1 '.answer.choice')" "the terminal's answer stands"
  assert_equals "$notes" "$(inbox_notes "$home")" "the page does not resend the refused answer"
  page_js "document.querySelector('#paneMove').dispatchEvent(new PointerEvent('pointermove')); return 1" >/dev/null
  ask "$home" add --kind question --title "Ship the footer fix?" --option "Ship it" --option "Wait" >/dev/null || { chrome-devtools-axi stop >/dev/null 2>&1; fail "add a second question"; }
  sleep 3
  out=$(page_js "return [!!document.querySelector('#stage .q[data-id=Q2]'), document.querySelector('#moveNew').textContent].join('|')")
  assert_contains "$out" "false|1 new" "a new question waits while the pointer rests in the pane"
  sleep 30
  out=$(page_js "return [!!document.querySelector('#stage .q[data-id=Q2]'), document.querySelector('#moveNew').hidden].join('|')")
  assert_contains "$out" "true|true" "30 s with no input applies it, though the pointer never left"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "a held card answered elsewhere shows the refusal, and the hold lapses after 30 s"
}

# Page checks: how many sign-offs sit wholly inside the move pane's visible part, and how many PR stage
# labels and header counters are cut off.
SIGNOFFS_IN_VIEW="((b, so) => so.filter((a) => { const r = a.getBoundingClientRect(); return r.top >= b.top - 0.5 && r.bottom <= b.bottom + 0.5; }).length + '/' + so.length)(document.querySelector('#moveBody').getBoundingClientRect(), [...document.querySelectorAll('#grp-signoff article.so')])"
# The default widget layout: Your move takes the left column top to bottom, the fleet the top of the right,
# and the PR and crew panes share the rest of the right side by side.
DEFAULT_LAYOUT="((r) => { const m = r('#paneMove'), f = r('#flBand'), p = r('#panePrs'), c = r('#paneCrew'), near = (a, b) => Math.abs(a - b) < 1.5; return [near(m.top, f.top) && near(m.bottom, c.bottom) && m.right < f.left ? 'move-left-full' : 'move?', near(f.left, p.left) && near(f.right, c.right) && f.bottom < p.top ? 'fleet-top-right' : 'fleet?', near(p.top, c.top) && p.right < c.left && near(p.bottom, c.bottom) ? 'prs-crew-below' : 'prs?'].join(); })((q) => document.querySelector(q).getBoundingClientRect())"
# Sign-off row buttons whose label is cut off or ends in an ellipsis, as a count.
GO_LABELS_CUT="[...document.querySelectorAll('#grp-signoff .so__go')].filter((b) => b.offsetParent && (b.scrollWidth > b.clientWidth + 0.5 || b.innerText.trim().endsWith('…'))).length + '/' + document.querySelectorAll('#grp-signoff .so__go').length"
LABELS_CLIPPED="[[...document.querySelectorAll('#prStages .stg em')].filter((e) => e.scrollWidth > e.clientWidth).length, [...document.querySelectorAll('#ctrs .ctr')].filter((b) => b.offsetParent && b.getBoundingClientRect().right > document.querySelector('#ctrs').getBoundingClientRect().right + 0.5).length].join('|')"

test_page_now_fits_one_screen_with_every_sign_off_in_view_and_pr_tabs() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(prs_home bridge)
  ask "$home" add --kind question --title "Merge acme/k8s 2231?" --option "Merge it" --option "Needs changes" >/dev/null || fail "add question"
  ask "$home" add --kind question --title "Which rounding rule?" --option "Half up" --option "Bankers" >/dev/null || fail "add question 2"
  ask "$home" add --kind signoff --subject plan --title "CI move plan" --item "CI plan" >/dev/null || fail "add sign-off"
  ask_design_fixture "$home" add --kind signoff --subject design --title "Hammock design" --item "Rope hammocks" --item "Bunks" >/dev/null || fail "add sign-off 2"
  ask "$home" add --kind signoff --subject plan --title "Token rotation plan" --item "Token plan" >/dev/null || fail "add sign-off 3"
  ask "$home" add --kind wait --title "Carol reviews" --waiting-on Carol >/dev/null || fail "add wait"
  age_ask "$home" Q3 90000
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-bridge-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  out=$(page_js "return [innerWidth, document.documentElement.scrollHeight <= innerHeight, $SIGNOFFS_IN_VIEW, $DEFAULT_LAYOUT].join('|')")
  assert_contains "$out" "1440|true|3/3|move-left-full,fleet-top-right,prs-crew-below" "at 1440x900 the Now view fits the screen with every sign-off in view, Your move down the left, the fleet top right and the PR and crew panes side by side under it"
  page_js "document.querySelector('#Q3 .so__more').click(); return 1" >/dev/null
  out=$(page_js "return [...document.querySelectorAll('#Q3 .so__menu button')].map((b) => b.firstChild.textContent).join(',')")
  assert_contains "$out" "Add a note,Open the full card" "a sign-off row keeps its other choices behind its menu"
  page_js "[...document.querySelectorAll('#Q3 .so__menu button')].pop().click(); return 1" >/dev/null
  assert_contains "$(page_js "return document.querySelector('#Q3').dataset.open")" "true" "the menu opens the full card"
  out=$(page_js "const b = document.querySelector('#Q4 .so__go'); const t = b.innerText; b.click(); return [t.startsWith('Pick one'), document.querySelector('#Q4').dataset.open].join('|')")
  assert_contains "$out" "true|true" "a sign-off with designs to choose between offers Pick one on its row, which opens the card"
  sleep 0.5
  assert_equals "0 true" "$(find "$home/state/inbox" -name '*.note' 2>/dev/null | wc -l | tr -d ' ') $(field "$home" Q4 '[.items[] | .answer == null] | all')" "Pick one sends nothing and answers no design"
  out=$(page_js "return [...document.querySelectorAll('#ctrs .ctr')].map((b) => b.dataset.go + ':' + b.querySelector('b').textContent + (b.classList.contains('bad') ? '!' : '')).join(' ')")
  assert_contains "$out" "answer:2! signoff:3! prs:3! asked:1 running:1" "the header counts what waits on the captain, PRs included"
  out=$(page_js "return [document.querySelector('#grp-signoff').querySelector('.age')?.textContent, document.querySelector('#Q3').classList.contains('so--old')].join('|')")
  assert_contains "$out" "oldest 1d|true" "the sign-off group says how old the oldest is and marks a day-old one"
  out=$(page_js "return [document.querySelectorAll('#prStages .stg').length, document.querySelector('.prg--need .n').textContent, [...document.querySelectorAll('#prBody .pr.need')].map((e) => e.dataset.pr.split('/').pop()).sort().join()].join('|')")
  assert_contains "$out" "6|3|1,3,4" "the PR pane shows the stage bar and pins the PRs that need the captain"
  page_js "document.querySelector('#prTabs [data-prtab=asked]').click(); return 1" >/dev/null
  out=$(page_js "return '[' + [...document.querySelectorAll('#prBody .pr')].map((e) => e.dataset.pr.split('/').pop()).join() + ']'")
  assert_contains "$out" '[7]' "Asked of you lists the reviews asked of the captain"
  page_js "document.querySelector('#prTabs [data-prtab=merged]').click(); return 1" >/dev/null
  out=$(page_js "return document.querySelector('#prBody').textContent")
  assert_contains "$out" "Retry webhooks" "Merged lists what merged today"
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  assert_contains "$(page_js "return document.querySelector('#prTabs [aria-pressed=true]').dataset.prtab")" "merged" "the tab is remembered across a reload"
  assert_contains "$(page_js "return $SIGNOFFS_IN_VIEW")" "3/3" "cards opened on the last visit start folded again, so every sign-off is back in view"
  chrome-devtools-axi open "${url}#Q3" >/dev/null 2>&1
  sleep 1.5
  assert_contains "$(page_js "return document.querySelector('#Q3').dataset.open")" "true" "the day-old nudge link opens its card"
  chrome-devtools-axi open about:blank >/dev/null 2>&1
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  assert_contains "$(page_js "return $SIGNOFFS_IN_VIEW")" "3/3" "after following the nudge link, the next visit has every sign-off in view"
  page_js "document.querySelector('#ctrs [data-go=prs]').click(); return 1" >/dev/null
  assert_contains "$(page_js "return document.querySelector('#prTabs [aria-pressed=true]').dataset.prtab")" "mine" "the PR counter opens your PRs"
  chrome-devtools-axi resize 1280 800 >/dev/null 2>&1
  sleep 0.5
  assert_contains "$(page_js "return $LABELS_CLIPPED")" "0|0" "at 1280 no PR stage label or header counter is cut off"
  assert_contains "$(page_js "return $GO_LABELS_CUT + '|' + document.querySelector('#Q4 .so__go').innerText.trim()")" "0/3|Pick" "at 1280 every sign-off row button shows its whole label, the design pick included"
  chrome-devtools-axi resize 1200 900 >/dev/null 2>&1
  sleep 0.5
  out=$(page_js "return [getComputedStyle(document.querySelector('#paneMove > .pane__h')).display, document.querySelector('#panePrs').getBoundingClientRect().top > document.querySelector('#nowMain').getBoundingClientRect().bottom, [...document.querySelectorAll('#ctrs .ctr')].filter((b) => b.offsetParent).map((b) => b.dataset.go).join()].join('|')")
  assert_contains "$out" "none|true|answer,signoff" "below 1280 the old stacked layout returns with the PR and crew panes below, and the header keeps the two counters that are the captain's move"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the Now view fits one screen with every sign-off in view, and the PR tabs switch"
}

test_page_every_sign_off_fits_beside_six_questions_and_thirty_prs() {
  local home url out i
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(prs_home bridge-many)
  for i in $(seq 1 30); do
    case $((i % 6)) in
      0) pr_node "$i" true - - ;;
      1) pr_node "$i" false SUCCESS - ;;
      2) pr_node "$i" false SUCCESS CHANGES_REQUESTED ;;
      3) pr_node "$i" false SUCCESS APPROVED ;;
      4) pr_node "$i" false SUCCESS APPROVED me "$i" ;;
      5) pr_node "$i" false FAILURE - ;;
    esac
  done | jq -sc . > "$home/gh-mine.json"
  for i in 1 2 3 4 5 6; do
    ask "$home" add --kind question --title "Question $i about the release" --option "Yes" --option "No" >/dev/null || fail "add question $i"
  done
  for i in 1 2 3 4 5 6 7 8 9; do
    ask "$home" add --kind signoff --subject plan --title "Plan $i for the platform move" --item "Plan $i" >/dev/null || fail "add sign-off $i"
  done
  age_ask "$home" Q7 90000
  age_ask "$home" Q8 20000
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-bridge-many-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  out=$(page_js "return [document.documentElement.scrollHeight <= innerHeight, $SIGNOFFS_IN_VIEW, document.querySelector('#soJump').hidden].join('|')")
  assert_contains "$out" "true|9/9|true" "at 1440x900 all nine sign-offs show beside six questions, with nothing to jump to"
  chrome-devtools-axi resize 1280 800 >/dev/null 2>&1
  sleep 0.5
  assert_contains "$(page_js "return $SIGNOFFS_IN_VIEW + '|' + $LABELS_CLIPPED + '|' + $GO_LABELS_CUT")" "9/9|0|0|0/9" "at 1280x800 all nine sign-offs still show with their buttons whole, and with thirty PRs no stage label or header counter is cut off"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "every sign-off fits beside six questions, and thirty PRs keep their stage labels whole"
}

test_page_a_question_keeps_its_context_beside_nine_sign_offs() {
  local home url out i size ctx
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home bridge-ctx)
  for i in 1 2 3 4 5 6; do
    ask "$home" add --kind question --title "Question $i about the node pool" --option "Yes" --option "No" \
      --context $'The node pool change adds three runners for CI.\nIt costs about $310 a month.\nRollback is one revert.' >/dev/null || fail "add question $i"
  done
  for i in 1 2 3 4 5 6 7 8 9; do
    ask "$home" add --kind signoff --subject plan --title "Plan $i for the platform move" --item "Plan $i" >/dev/null || fail "add sign-off $i"
  done
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-bridge-ctx-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  ctx="((c) => { const b = c && c.nextElementSibling && c.nextElementSibling.querySelector('button'); return [!!c && c.getBoundingClientRect().height > 0, c && c.scrollHeight <= c.clientHeight + 1 ? 'whole' : !!b && !!b.offsetParent && b.textContent].join('|'); })(document.querySelector('#stage .ctx'))"
  for size in "1440 900" "1280 800"; do
    # shellcheck disable=SC2086
    chrome-devtools-axi resize $size >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
    chrome-devtools-axi open "$url" >/dev/null 2>&1
    sleep 1.5
    out=$(page_js "return $SIGNOFFS_IN_VIEW + '|' + $ctx")
    case $out in
      *'9/9|true|whole'*|*'9/9|true|Read the rest'*) ;;
      *) fail "at ${size/ /x} the question keeps its whole context, or a line of it and a control to read the rest, beside all nine sign-offs (got: $out)" ;;
    esac
  done
  page_js "FmLayout.apply({ d: 'row', k: [{ f: 0.5, n: { d: 'col', k: [{ f: 0.62, n: 'move' }, { f: 0.38, n: 'crew' }] } }, { f: 0.5, n: { d: 'col', k: [{ f: 0.4, n: 'fleet' }, { f: 0.6, n: 'prs' }] } }] }); return 1" >/dev/null
  sleep 0.5
  out=$(page_js "return document.querySelector('#paneMove').dataset.fit + '|' + $ctx")
  assert_contains "$out" "3|true|Read the rest" "in a short Your move the question keeps one line of its context and a control to read the rest"
  page_js "document.querySelector('#stage .ctx + .ctx__more button').click(); return 1" >/dev/null
  out=$(page_js "const c = document.querySelector('#stage .ctx'); return [c.classList.contains('ctx--full'), c.getBoundingClientRect().height > 40, c.nextElementSibling.querySelector('button').textContent].join('|')")
  assert_contains "$out" "true|true|Show less" "the control opens the whole context"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "a question keeps its context beside nine sign-offs"
}

noisy_home() {  # <name>; a busy fleet: rows that need a look with long reasons, progress lines with PR links, long titles, sign-offs and two held ones
  local home now
  home=$(prs_home "$1")
  now=$(date +%s)
  jq -n --arg gen "$(iso_ago 20)" --argjson now "$now" '{generated:$gen,valid:true,workers:([
      {id:"fm-landing",kind:"ship",project:"acme/web",title:"Self-audit fix #1: A released held-task answer reaches the owning second mate",state:"blocked",
       detail:"local-only done head could not be recorded or differs from the branch tip; Firstmate is untangling the branch before it lands",since:($now-3600),last_event_at:($now-500)},
      {id:"fm-reap",kind:"ship",project:"acme/web",title:"Self-audit fix #8: Reap leaked browser bridges between teardowns",state:"working",detail:"suites running",since:($now-7200),last_event_at:($now-2820),active_at:($now-2820)},
      {id:"fm-pr",kind:"ship",project:"acme/web",title:"Contact export: stream large CSVs",state:"working",detail:"[pr=https://github.com/acme/web/pull/5412] PR open, waiting on review",
       since:($now-3600),last_event_at:($now-60),active_at:($now-60),pr:"https://github.com/acme/web/pull/5412"},
      {id:"fm-k8s",kind:"ship",project:"acme/k8s",title:"k8s: stop demo pods reaching the host role",state:"working",detail:"draft PR https://github.com/acme/k8s/pull/2417 is up; javascript:alert(1) stays text",
       since:($now-3600),last_event_at:($now-60),active_at:($now-60)},
      {id:"fm-report",kind:"scout",project:"acme/web",title:"Audit setup docs",state:"working",detail:"wrote it [report=data/fm-report/report.md]",since:($now-3600),last_event_at:($now-60),active_at:($now-60)},
      {id:"fm-long",kind:"ship",project:"acme/k8s",title:"ACME-21589: Gate A, preview the sample web apps on every pull request in the garden repository and its sibling repositories",
       state:"working",detail:"Checking: tests 4 of 6",since:($now-3600),last_event_at:($now-60),active_at:($now-60)}]
      + [range(1; 9) | {id:("fm-row-"+tostring),kind:"ship",project:"acme/web",title:("Background chore number "+tostring+" for the web app"),state:"working",detail:"Reading the code",
       since:($now-3600),last_event_at:($now-60),active_at:($now-60)}])}' > "$home/state/home-summary.json"
  ask "$home" add --kind question --title "Merge acme/k8s 2231 (bigger cache for runners)?" --option "Merge it" --option "Needs changes" >/dev/null || fail "add question"
  ask "$home" add --kind question --title "Which rounding rule for cart totals?" --option "Half up" --option "Bankers" >/dev/null || fail "add question 2"
  ask "$home" add --kind signoff --subject plan --title "Firstmate: deliver answers as notes to the worker that asked" --item "Answer notes change" >/dev/null || fail "add sign-off"
  ask "$home" add --kind signoff --subject plan --title "CI move: steps 2-4 plan" --item "CI plan" >/dev/null || fail "add sign-off 2"
  ask "$home" add --kind signoff --subject plan --title "ACME-21589: Gate A, preview the sample web apps on every pull request" --item "Gate A plan" >/dev/null || fail "add sign-off 3"
  ask "$home" add --kind signoff --subject plan --title "Held plan one" --item "Held one" >/dev/null || fail "add held sign-off"
  ask "$home" add --kind signoff --subject plan --title "Held plan two" --item "Held two" >/dev/null || fail "add held sign-off 2"
  hold_ask "$home" Q6
  hold_ask "$home" Q7
  age_ask "$home" Q3 90000
  printf '%s\n' "$home"
}

hold_ask() {  # <home> <id>; parks a sign-off as signed off and held
  jq '.status = "sleeping"' "$1/state/asks/$2.json" > "$1/state/asks/$2.next" && mv "$1/state/asks/$2.next" "$1/state/asks/$2.json"
}

# Overlap sweep: with every element of Now hit-testable, scrolls the crew and PR panes 0-300 px in 4 px
# steps and counts sticky headers drawn over by rows, row labels drawn over by something else, labels
# in one row that meet, an On hold line that meets or sits under a sign-off, answer buttons that meet,
# and widgets that meet. Prints the count, then the first few cases.
OVERLAPS=$(cat <<'JSEOF'
(() => {
  const sheet = document.styleSheets[0];
  const at = sheet.insertRule('#view-now * { pointer-events: auto !important; }', sheet.cssRules.length);
  const bad = [];
  const inside = (r, x, y) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  const cross = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
  const LABELS = '.wk__t, .wk__r, .wk__st, .pr__t, .pr__m, .pr__r, .hm__l, .hm__r, .prg';
  const check = (body, where) => {
    const br = body.getBoundingClientRect();
    const heads = [...body.querySelectorAll('.hm, .prg')].filter((e) => e.offsetParent);
    const hr = heads.map((e) => e.getBoundingClientRect());
    heads.forEach((head, i) => {
      const r = hr[i];
      if (r.bottom <= br.top || r.top >= br.bottom || r.height < 4) return;
      for (const fx of [0.08, 0.3, 0.5, 0.7, 0.92]) for (const fy of [0.3, 0.7]) {
        const x = r.left + r.width * fx, y = r.top + r.height * fy;
        if (y <= br.top || y >= br.bottom) continue;
        const el = document.elementFromPoint(x, y);
        if (!el || head.contains(el) || heads.some((o, j) => j !== i && o.contains(el))) continue;
        bad.push(where + ': header ' + head.textContent.slice(0, 20) + ' under ' + (el.textContent || el.className).slice(0, 20));
      }
    });
    for (const lab of body.querySelectorAll(LABELS)) {
      if (!lab.offsetParent || lab.matches('.hm *, .prg')) continue;
      const r = lab.getBoundingClientRect();
      const x = r.left + Math.min(r.width / 2, 24), y = r.top + r.height / 2;
      if (r.width < 2 || y <= br.top + 1 || y >= br.bottom - 1 || hr.some((h) => inside(h, x, y))) continue;
      const el = document.elementFromPoint(x, y);
      if (el && !lab.contains(el) && !el.contains(lab) && !el.closest('.wk, .pr')?.contains(lab)) bad.push(where + ': label ' + lab.textContent.slice(0, 20) + ' under ' + el.className);
    }
    for (const row of body.querySelectorAll('.wk, .pr')) {
      const kids = [...row.children].filter((k) => k.matches(LABELS) && k.offsetParent).map((k) => [k, k.getBoundingClientRect()]);
      for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++) if (cross(kids[i][1], kids[j][1])) bad.push(where + ': ' + kids[i][0].className + ' meets ' + kids[j][0].className);
    }
  };
  for (const id of ['#crewBody', '#prBody']) {
    const body = document.querySelector(id);
    const top = Math.min(300, body.scrollHeight - body.clientHeight);
    for (let s = 0; s <= top; s += 4) { body.scrollTop = s; check(body, id + '@' + s); }
    body.scrollTop = 0;
  }
  const hold = document.querySelector('#paneMove .onhold > summary');
  if (hold && hold.offsetParent) {
    const r = hold.getBoundingClientRect(), mb = document.querySelector('#moveBody').getBoundingClientRect();
    for (const so of document.querySelectorAll('#grp-signoff article.so')) if (cross(r, so.getBoundingClientRect())) bad.push('On hold line meets ' + so.id);
    const el = r.bottom <= mb.bottom && r.top >= mb.top ? document.elementFromPoint(r.left + 30, r.top + r.height / 2) : hold;
    if (!hold.contains(el)) bad.push('On hold line under ' + (el && el.className));
  }
  for (const row of document.querySelectorAll('#paneMove .q .actions, #paneMove .so__head')) {
    const kids = [...row.children].filter((k) => k.offsetParent && !k.matches('.grow')).map((k) => [k, k.getBoundingClientRect()]);
    for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++) if (cross(kids[i][1], kids[j][1])) bad.push('move: ' + kids[i][0].textContent.slice(0, 12) + ' meets ' + kids[j][0].textContent.slice(0, 12));
  }
  const panes = ['#paneMove', '#flBand', '#panePrs', '#paneCrew'].map((q) => [q, document.querySelector(q)]).filter(([, e]) => e && !e.hidden).map(([q, e]) => [q, e.getBoundingClientRect()]);
  for (let i = 0; i < panes.length; i++) for (let j = i + 1; j < panes.length; j++) if (cross(panes[i][1], panes[j][1])) bad.push(panes[i][0] + ' meets ' + panes[j][0]);
  sheet.deleteRule(at);
  return bad.length + (bad.length ? ': ' + [...new Set(bad)].slice(0, 4).join(' ; ') : '');
})()
JSEOF
)

test_page_rows_never_overlap_and_progress_lines_show_short_links() {
  local home url out size n
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(noisy_home noisy)
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-noisy-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  n=0
  for size in "1440 900" "1280 800"; do
    n=$((n + 1))
    # shellcheck disable=SC2086
    chrome-devtools-axi resize $size >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
    chrome-devtools-axi open "${url}?fresh=$n" >/dev/null 2>&1
    sleep 1.5
    out=$(page_js "return [document.querySelectorAll('#crewBody .wk').length, $SIGNOFFS_IN_VIEW, !!document.querySelector('#paneMove .onhold'), document.documentElement.scrollHeight <= innerHeight].join('|')")
    assert_contains "$out" "14|3/3|true|true" "at ${size/ /x} the busy fleet shows every crew row and every sign-off on the first screen, with the held ones grouped"
    assert_equals "0" "$(page_js "return $OVERLAPS" | sed -n 's/^result: "\\"\(.*\)\\""$/\1/p')" "at ${size/ /x} no header, row label, On hold line, answer button or widget is drawn over another"
  done
  out=$(page_js "const r = (id) => document.querySelector('#crewBody [data-w=' + id + ']'); const t = [...document.querySelectorAll('#crewBody .wk__line')].map((e) => e.textContent).join(' '); return [t.includes('http://') || t.includes('https://'), t.includes('[pr='), r('fm-pr').querySelectorAll('.wk__line a').length, r('fm-pr').querySelector('.wk__st > .ref').textContent, r('fm-k8s').querySelector('.wk__line a').textContent, r('fm-k8s').querySelector('.wk__line a').href, document.querySelectorAll('a[href^=javascript]').length, r('fm-k8s').querySelector('.wk__line').textContent.includes('javascript:alert(1)'), r('fm-report').querySelector('.wk__line .inline-file').title].join('|')")
  assert_contains "$out" "false|false|0|acme/web#5412|acme/k8s#2417|https://github.com/acme/k8s/pull/2417|0|true|data/fm-report/report.md" "progress lines show no raw URL or PR marker: a link becomes a short chip, the row's own PR is not chipped twice, a report becomes a file chip, and a script URL stays plain text"
  out=$(page_js "const c = document.querySelector('#crewBody [data-w=fm-long] .wk__t .cut'); const rest = c.querySelector('.cut__rest'); const full = c.title; const vis = c.textContent.slice(0, c.textContent.length - (rest ? rest.textContent.length : 0)); return [!!c.dataset.cut, full.startsWith('ACME-21589: Gate A'), full.slice(0, vis.length) === vis, ' ,;:'.includes(full.charAt(vis.length)), vis + (rest ? rest.textContent : '') === full].join('|')")
  assert_contains "$out" "true|true|true|true|true" "a long title is cut at a whole word, keeps the rest for screen readers and shows the whole title on hover"
  out=$(page_js "const w = document.querySelector('#crewBody [data-w=fm-landing]'); return [w.classList.contains('look-stuck'), w.querySelector('.wk__why').textContent.startsWith('local-only done head')].join('|')")
  assert_contains "$out" "true|true" "a row that needs a look says why on its second line"
  for size in 0.6 0.5; do
    page_js "FmLayout.apply({ d: 'row', k: [{ f: 0.5, n: { d: 'col', k: [{ f: $size, n: 'move' }, { f: $(awk "BEGIN { print 1 - $size }"), n: 'crew' }] } }, { f: 0.5, n: { d: 'col', k: [{ f: 0.4, n: 'fleet' }, { f: 0.6, n: 'prs' }] } }] }); return 1" >/dev/null
    sleep 0.5
    out=$(page_js "return (document.querySelector('#paneMove').dataset.fit || 0) + '|' + ($OVERLAPS)" | sed -n 's/^result: "\\"\(.*\)\\""$/\1/p')
    case $out in [0-3]'|0') ;; *) fail "a squeezed Your move keeps its On hold line clear of the sign-offs (got: $out)" ;; esac
  done
  assert_equals '3|0' "$out" "at the tightest fit the On hold line and the rows still keep clear of each other"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "rows never overlap at either size, and progress lines show short links instead of raw URLs"
}

test_page_widgets_move_resize_reset_and_stack_below_1280() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(noisy_home widgets)
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-widgets-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  page_js "localStorage.setItem('fm-dash-layout', JSON.stringify({ v: 99, tree: 'from a newer page' })); return 1" >/dev/null
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  assert_contains "$(page_js "return FmLayout.state.isDefault + '|' + (localStorage.getItem('fm-dash-layout') === JSON.stringify({ v: 99, tree: 'from a newer page' }))")" 'true|true' "a layout saved by a newer page shows the default and is left as it was"
  page_js "localStorage.removeItem('fm-dash-layout'); return 1" >/dev/null
  out=$(page_js "return [FmLayout.state.on, FmLayout.state.isDefault, document.querySelector('#layoutReset').hidden, document.querySelectorAll('.w-gut').length, getComputedStyle(document.querySelector('#flFold')).display, [...document.querySelectorAll('.w-gut')].map((g) => g.getAttribute('aria-label')).join(',')].join('|')")
  assert_contains "$out" "true|true|true|3|none|Resize Your move and Fleet and Pull requests and Crew,Resize Fleet and Pull requests and Crew,Resize Pull requests and Crew" "at 1440 the panes are widgets in the default layout, with a labelled gap between each pair, no fold on the fleet and no Reset until something moves"
  out=$(page_js "const g = document.querySelector('#paneCrew .w-grip'); g.focus(); g.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); return [document.querySelector('#paneCrew').getBoundingClientRect().left < document.querySelector('#panePrs').getBoundingClientRect().left, document.activeElement === g, document.querySelector('#layoutReset').hidden].join('|')")
  assert_contains "$out" "true|true|false" "the Move Crew button swaps Crew with its left neighbour by keyboard, keeps focus, and Reset appears"
  sleep 0.2
  assert_contains "$(page_js "return document.querySelector('#sr').textContent")" "Crew swapped with Pull requests" "the swap is announced"
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  assert_contains "$(page_js "return document.querySelector('#paneCrew').getBoundingClientRect().left < document.querySelector('#panePrs').getBoundingClientRect().left")" "true" "the swap survives a reload"
  chrome-devtools-axi resize 1280 800 >/dev/null 2>&1
  sleep 0.5
  assert_contains "$(page_js "return !document.querySelector('#layoutReset').hidden + '|' + $LABELS_CLIPPED")" "true|0|0" "at 1280 with Reset layout in the header, no PR stage label or header counter is cut off"
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1
  sleep 0.5
  out=$(page_js "const g = document.querySelector('.w-gut[data-d=row]'); const r = g.getBoundingClientRect(); const y = r.top + 200; const P = (t, x) => g.dispatchEvent(new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' })); let writes = 0; const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'fm-dash-layout') writes++; return set.call(this, k, v); }; P('pointerdown', r.left + 4); for (let i = 1; i <= 20; i++) P('pointermove', r.left + 4 - i * 30); P('pointerup', r.left - 600); Storage.prototype.setItem = set; return [Math.round(document.querySelector('#paneMove').getBoundingClientRect().width), writes].join('|')")
  assert_contains "$out" "360|1" "dragging the gap past Your move's minimum stops at 360 px and saves once, at the end"
  out=$(page_js "const g = document.querySelector('.w-gut[data-d=row]'); const r = g.getBoundingClientRect(); const y = r.top + 200; const P = (t, x) => g.dispatchEvent(new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' })); const w = () => Math.round(document.querySelector('#paneMove').getBoundingClientRect().width); const before = w(); const saved = localStorage.getItem('fm-dash-layout'); P('pointerdown', r.left + 4); P('pointermove', r.left + 120); return new Promise((res) => requestAnimationFrame(() => { const moved = w() !== before; document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); P('pointermove', r.left + 200); P('pointerup', r.left + 200); requestAnimationFrame(() => res([moved, w() === before, localStorage.getItem('fm-dash-layout') === saved].join('|'))); }))")
  assert_contains "$out" "true|true|true" "Esc during a gap drag puts the gap back and keeps it there as the pointer keeps moving, saving nothing"
  page_js "FmLayout.apply({ d: 'row', k: [{ f: 0.3, n: 'move' }, { f: 0.4, n: 'fleet' }, { f: 0.3, n: { d: 'col', k: [{ f: 0.5, n: 'prs' }, { f: 0.5, n: 'crew' }] } }] }); return 1" >/dev/null
  sleep 0.4
  out=$(page_js "const g = [...document.querySelectorAll('.w-gut[data-d=row]')].find((e) => e.getAttribute('aria-controls').includes('flBand') && e.getAttribute('aria-controls').includes('panePrs')); const r = g.getBoundingClientRect(); const y = r.top + 100; const P = (t, x) => g.dispatchEvent(new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' })); P('pointerdown', r.left + 4); for (let i = 1; i <= 20; i++) P('pointermove', r.left + 4 - i * 40); P('pointerup', r.left - 800); return new Promise((res) => setTimeout(() => { const bar = document.querySelector('#flBand .fl-band__bar').getBoundingClientRect(); const out = [...document.querySelectorAll('#flBand .fl-band__bar > *')].filter((c) => c.offsetParent && getComputedStyle(c).display !== 'none' && c.getBoundingClientRect().right > bar.right + 0.5).map((c) => c.id); res([Math.round(FmLayout.state.rects.fleet.w) >= 480, Math.round(bar.height) <= 44, out.join() || 'none'].join('|')); }, 400))")
  assert_contains "$out" "true|true|none" "squeezing the fleet stops at the width its one-line header needs, with every control inside it"
  page_js "FmLayout.apply({ d: 'row', k: [{ f: 0.5, n: { d: 'col', k: [{ f: 0.75, n: 'move' }, { f: 0.25, n: 'crew' }] } }, { f: 0.5, n: { d: 'col', k: [{ f: 0.4, n: 'fleet' }, { f: 0.6, n: 'prs' }] } }] }); return 1" >/dev/null
  sleep 0.5
  out=$(page_js "const before = document.querySelector('#paneMove').dataset.fit || '0'; const g = [...document.querySelectorAll('.w-gut[data-d=col]')].find((e) => e.getAttribute('aria-controls').includes('paneMove')); const r = g.getBoundingClientRect(); const x = r.left + 100; const P = (t, y) => g.dispatchEvent(new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' })); P('pointerdown', r.top + 4); P('pointermove', r.top - 100); P('pointermove', r.top - 200); P('pointerup', r.top - 200); return new Promise((res) => setTimeout(() => res(before + '>' + (document.querySelector('#paneMove').dataset.fit || '0') + '|' + innerWidth), 400))")
  case $out in *'0>'[123]'|1440'*|*'1>'[23]'|1440'*|*'2>3|1440'*) ;; *) fail "a gap drag that makes Your move shorter tightens its rows with no window resize (got: $out)" ;; esac
  out=$(page_js "const h = document.querySelector('#paneCrew .pane__t'); const r = h.getBoundingClientRect(); const t = document.querySelector('#panePrs').getBoundingClientRect(); const P = (el, ty, x, y, buttons) => el.dispatchEvent(new PointerEvent(ty, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons, pointerType: 'mouse' })); const off = (a, b) => Math.max(...[a.left - b.left, a.top - b.top, a.width - b.width, a.height - b.height].map(Math.abs)) < 1.5; const drop = () => document.querySelector('.w-drop').getBoundingClientRect(); P(h, 'pointerdown', r.left + 5, r.top + 5, 1); P(document.body, 'pointermove', t.left + t.width / 2, t.top + t.height / 2, 1); const centre = off(drop(), t); P(document.body, 'pointermove', t.left + 8, t.top + t.height / 2, 1); const edge = off(drop(), { left: t.left, top: t.top, width: t.width / 2, height: t.height }); const label = document.querySelector('.w-drop').textContent; document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); P(document.body, 'pointerup', t.left + 8, t.top + 8, 0); return [centre, edge, label].join('|')")
  assert_contains "$out" "true|true|Put Crew left of Pull requests" "the drop outline covers the widget a swap would replace, and the half an edge drop would take"
  out=$(page_js "const h = document.querySelector('#paneCrew .pane__t'); const r = h.getBoundingClientRect(); const m = document.querySelector('#paneMove').getBoundingClientRect(); const P = (t, x, y) => h.dispatchEvent(new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' })); const before = localStorage.getItem('fm-dash-layout'); P('pointerdown', r.left + 5, r.top + 5); P('pointermove', r.left + 12, r.top + 8); P('pointermove', m.left + m.width / 2, m.top + m.height / 2); const label = document.querySelector('.w-drop').textContent; const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }); document.activeElement.dispatchEvent(esc); P('pointermove', m.left + m.width / 2 + 6, m.top + m.height / 2 + 6); const afterMove = !!FmLayout.state.dragging; P('pointerup', m.left + m.width / 2 + 6, m.top + m.height / 2 + 6); return [label, afterMove, localStorage.getItem('fm-dash-layout') === before, !document.querySelector('.w-drop:not([hidden])'), document.documentElement.classList.contains('is-wdrag'), FmFleet.state.modal].join('|')")
  assert_contains "$out" "Swap with Your move|false|true|true|false|false" "dragging a header shows a labelled drop target, and Esc cancels the move for good, even as the pointer keeps moving, without closing anything else"
  out=$(page_js "const h = document.querySelector('#paneCrew .pane__t'); const r = h.getBoundingClientRect(); const P = (el, t, x, y, buttons) => el.dispatchEvent(new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons, pointerType: 'mouse' })); P(h, 'pointerdown', r.left + 5, r.top + 5, 1); P(document.body, 'pointerup', r.left + 5, r.top - 40, 0); P(h, 'pointermove', r.left + 15, r.top + 5, 0); const hover = [!!FmLayout.state.dragging, document.documentElement.classList.contains('is-wdrag')].join(); const g = document.querySelector('.w-gut[data-d=row]').getBoundingClientRect(); P(h, 'pointerdown', r.left + 5, r.top + 5, 1); P(document.body, 'pointermove', g.left - 200, g.top + 300, 1); const dragging = !!FmLayout.state.dragging; P(document.body, 'pointerup', g.left - 200, g.top + 300, 0); return [hover, dragging, !!FmLayout.state.dragging, document.documentElement.classList.contains('is-wdrag')].join('|')")
  assert_contains "$out" "false,false|true|false|false" "a header press released off the header leaves no drag behind for a later hover, and a drag released over another widget ends there"
  out=$(page_js "const h = document.querySelector('#paneCrew .pane__t'); const r = h.getBoundingClientRect(); const m = document.querySelector('#paneMove').getBoundingClientRect(); const P = (t, x, y) => h.dispatchEvent(new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' })); P('pointerdown', r.left + 5, r.top + 5); P('pointermove', r.left + 12, r.top + 8); P('pointermove', m.left + 8, m.top + m.height / 2); const label = document.querySelector('.w-drop').textContent; P('pointerup', m.left + 8, m.top + m.height / 2); const s = FmLayout.state.rects; return [label, Math.round(s.crew.x) < Math.round(s.move.x), Math.round(s.crew.w) >= 320, Math.round(s.move.w) >= 360].join('|')")
  assert_contains "$out" "Put Crew left of Your move|true|true|true" "dropping on an edge puts the widget beside the target, each at least its minimum size"
  out=$(page_js "document.querySelector('#panePrs').hidden = true; return new Promise((res) => setTimeout(() => { const s = FmLayout.state.rects; res([!s.prs, Math.round(s.fleet.h + 12 + (s.prs ? s.prs.h : 0)) > 0, document.querySelector('#flBand').getBoundingClientRect().bottom > 700].join('|')); document.querySelector('#panePrs').hidden = false; }, 200))")
  assert_contains "$out" "true|true|true" "a hidden widget gives its room to its neighbour"
  sleep 0.3
  page_js "localStorage.setItem('fm-dash-fleet-zoom', JSON.stringify({ v: 1, z: 2, cx: 0.5, cy: 0.5 })); document.querySelector('#layoutReset').click(); return 1" >/dev/null
  sleep 0.4
  out=$(page_js "return [FmLayout.state.isDefault, localStorage.getItem('fm-dash-layout'), localStorage.getItem('fm-dash-fleet-zoom'), document.querySelector('#layoutReset').hidden, [...document.querySelectorAll('#toasts .toast')].map((t) => t.textContent).join()].join('|')")
  assert_contains "$out" "true|||true|Layout resetUndo" "Reset layout puts every widget back, clears the saved layout and zoom, hides itself and offers Undo"
  out=$(page_js "const h = document.querySelector('#flBand .w-head'); const t = document.querySelector('#flTitle').getBoundingClientRect(); const m = document.querySelector('#paneMove').getBoundingClientRect(); const said = []; const sr = document.querySelector('#sr'); const mo = new MutationObserver(() => said.push(sr.textContent)); mo.observe(sr, { childList: true, characterData: true, subtree: true }); const P = (el, ty, x, y, buttons) => el.dispatchEvent(new PointerEvent(ty, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons, pointerType: 'mouse' })); const before = JSON.stringify(FmLayout.state.rects); const saved = localStorage.getItem('fm-dash-layout'); P(h, 'pointerdown', t.left + 4, t.top + 4, 1); P(document.body, 'pointermove', m.right - 8, m.top + m.height / 2, 1); const g = document.querySelector('.w-drop'); const shown = [g.textContent, g.classList.contains('is-no')].join(); P(document.body, 'pointerup', m.right - 8, m.top + m.height / 2, 0); return new Promise((res) => setTimeout(() => { mo.disconnect(); res([innerWidth, shown, JSON.stringify(FmLayout.state.rects) === before, localStorage.getItem('fm-dash-layout') === saved, said.includes('Move cancelled')].join('|')); }, 300))")
  assert_contains "$out" "1440|No room for Fleet there,true|true|true|true" "at 1440 a drop that would squeeze widgets below their minimums is marked as having no room and changes nothing"
  chrome-devtools-axi resize 1280 800 >/dev/null 2>&1
  sleep 0.6
  out=$(page_js "const h = document.querySelector('#flBand .w-head'); const t = document.querySelector('#flTitle').getBoundingClientRect(); const m = document.querySelector('#paneMove').getBoundingClientRect(); const said = []; const sr = document.querySelector('#sr'); const mo = new MutationObserver(() => said.push(sr.textContent)); mo.observe(sr, { childList: true, characterData: true, subtree: true }); const P = (el, ty, x, y, buttons) => el.dispatchEvent(new PointerEvent(ty, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons, pointerType: 'mouse' })); const before = JSON.stringify(FmLayout.state.rects); const saved = localStorage.getItem('fm-dash-layout'); P(h, 'pointerdown', t.left + 4, t.top + 4, 1); P(document.body, 'pointermove', m.right - 8, m.top + m.height / 2, 1); const g = document.querySelector('.w-drop'); const shown = [g.textContent, g.classList.contains('is-no')].join(); P(document.body, 'pointerup', m.right - 8, m.top + m.height / 2, 0); return new Promise((res) => setTimeout(() => { mo.disconnect(); res([innerWidth, shown, JSON.stringify(FmLayout.state.rects) === before, localStorage.getItem('fm-dash-layout') === saved, said.includes('Move cancelled')].join('|')); }, 300))")
  assert_contains "$out" "1280|No room for Fleet there,true|true|true|true" "at 1280 a drop that would squeeze widgets below their minimums is marked as having no room and changes nothing"
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1
  sleep 0.6
  page_js "document.querySelector('#paneCrew .w-grip').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); return 1" >/dev/null
  chrome-devtools-axi resize 1200 900 >/dev/null 2>&1
  sleep 0.6
  out=$(page_js "return [FmLayout.state.on, document.querySelectorAll('.w-gut').length, document.querySelector('#panePrs').getBoundingClientRect().top > document.querySelector('#nowMain').getBoundingClientRect().bottom, !!localStorage.getItem('fm-dash-layout'), getComputedStyle(document.querySelector('#paneCrew')).position].join('|')")
  assert_contains "$out" "false|0|true|true|static" "below 1280 the stacked layout returns unchanged and the saved layout is kept"
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1
  sleep 0.6
  assert_contains "$(page_js "return document.querySelector('#paneCrew').getBoundingClientRect().left < document.querySelector('#panePrs').getBoundingClientRect().left")" "true" "back at 1440 the saved layout returns"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "widgets move by drag and keyboard, resize within their minimums, reset, and stack below 1280"
}

test_page_ship_zooms_in_whole_steps_without_moving_the_page() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(noisy_home zoom)
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  wait_for prs_ready "$url" || fail "the PR read finishes"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-zoom-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the window resizes"; }
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 2
  out=$(page_js "const s = document.querySelector('#flDeckBand .dk-scene'); const ev = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true, clientX: 900, clientY: 200 }); s.dispatchEvent(ev); const z = document.querySelector('#flBandZoom'); return [ev.defaultPrevented, z.hidden, z.querySelector('[data-bz=\"-1\"]').disabled, z.querySelector('[data-bz=\"1\"]').disabled].join('|')")
  assert_contains "$out" "false|false|true|false" "at Fit a plain scroll over the ship is left to the page, and only zoom in is offered"
  out=$(page_js "const rect = (q) => { const b = document.querySelector(q).getBoundingClientRect(); return [b.x, b.y, b.width, b.height].map(Math.round).join(','); }; const qs = ['#paneMove', '#panePrs', '#paneCrew', '#flBand']; const before = qs.map(rect).join(' '); const k = FmFleet.geometry().k; document.querySelector('#flBandZoom [data-bz=\"1\"]').click(); return [document.querySelector('#flDeckBand .dk-zoom').style.transform, FmFleet.zoom().z, FmFleet.geometry().k === k, qs.map(rect).join(' ') === before].join('|')")
  assert_contains "$out" "scale(2)|2|true|true" "zoom in doubles the ship in a whole step, over the same fitted scale, and moves nothing else on the page"
  out=$(page_js "const s = document.querySelector('#flDeckBand .dk-scene'); const ev = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true, clientX: 900, clientY: 200 }); s.dispatchEvent(ev); const cs = getComputedStyle(s); return [cs.overflowX, cs.overflowY, s.scrollWidth > s.clientWidth && s.scrollHeight > s.clientHeight, ev.defaultPrevented].join('|')")
  assert_contains "$out" "auto|auto|true|false" "zoomed past Fit the ship scrolls itself, so a plain wheel, a trackpad or touch pans it"
  out=$(page_js "const s = document.querySelector('#flDeckBand .dk-scene'); const r = s.getBoundingClientRect(); const px = 200, py = 80; const z0 = FmFleet.zoom().z; const a = [(s.scrollLeft + px) / z0, (s.scrollTop + py) / z0]; const ev = new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true, clientX: r.left + px, clientY: r.top + py }); s.dispatchEvent(ev); const z1 = FmFleet.zoom().z; const b = [(s.scrollLeft + px) / z1, (s.scrollTop + py) / z1]; return [ev.defaultPrevented, z1, Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])) * z1 * devicePixelRatio <= 1].join('|')")
  assert_contains "$out" "true|3|true" "Ctrl with the wheel zooms about the pointer, keeping the spot under it within a device pixel"
  out=$(page_js "const s = document.querySelector('#flDeckBand .dk-scene'); const r = s.getBoundingClientRect(); const P = (el, t, x, y, buttons) => el.dispatchEvent(new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons, pointerType: 'mouse' })); const at = () => s.scrollLeft + ',' + s.scrollTop; const before = at(); P(s, 'pointerdown', r.left + 2, r.top + 40, 1); P(document.body, 'pointerup', r.left - 30, r.top + 40, 0); P(s, 'pointermove', r.left + 200, r.top + 90, 0); const hover = [at() === before, s.classList.contains('is-pan')].join(); P(s, 'pointerdown', r.left + 300, r.top + 60, 1); P(document.body, 'pointermove', r.left + 200, r.top + 30, 1); const panned = at() !== before; P(document.body, 'pointerup', r.left + 200, r.top + 30, 0); return [hover, panned, s.classList.contains('is-pan')].join('|')")
  assert_contains "$out" "true,false|true|false" "a press on the zoomed ship released off it leaves no pan behind for a later hover, and a pan that leaves the ship still ends on release"
  sleep 0.5
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 2
  assert_contains "$(page_js "return FmFleet.zoom().z + '|' + document.querySelector('#flDeckBand .dk-zoom').style.transform")" "3|scale(3)" "the zoom survives a reload"
  out=$(page_js "document.querySelector('#flBandZoom [data-bz=\"0\"]').click(); return new Promise((res) => setTimeout(() => res([FmFleet.zoom().z, document.querySelector('#flDeckBand .dk-zoom').style.transform || 'none', localStorage.getItem('fm-dash-fleet-zoom')].join('|')), 500))")
  assert_contains "$out" "1|none|" "Fit puts the ship back to its fitted frame and forgets the zoom"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the ship zooms in whole steps about the pointer, keeps the rest of the page still, and remembers its zoom"
}

test_saved_layouts_load_safely() {
  local out
  out=$(node -e '
    const L = require(process.argv[1]);
    const show = (raw) => { const r = L.load(raw); return (r.saved ? "saved:" : "default:") + L.leaves(r.tree).sort().join(","); };
    const tree = (n) => ({ v: 1, tree: n });
    const deep = { d: "row", k: [{ f: 1, n: { d: "col", k: [{ f: 1, n: { d: "row", k: [{ f: 1, n: { d: "col", k: [{ f: 1, n: { d: "row", k: [{ f: 1, n: "move" }, { f: 1, n: "crew" }] } }, { f: 1, n: "prs" }] } }, { f: 1, n: "fleet" }] } }] } }] };
    console.log([
      show(null), show("x"), show({ v: 99, tree: L.DEFAULT }), show({ v: "1", tree: L.DEFAULT }),
      show(tree({ d: "row", k: [{ f: -1, n: "move" }, { f: 1, n: "crew" }] })),
      show(tree(deep)),
      show(tree({ d: "row", k: [{ f: 1, n: "move" }, { f: 1, n: "move" }, { f: 1, n: "crew" }] })),
      show(tree({ d: "row", k: [{ f: 1, n: "move" }, { f: 1, n: "chat" }, { f: 1, n: "crew" }, { f: 1, n: "prs" }] })),
      L.same(L.load(tree({ d: "row", k: [{ f: 0.4, n: "move" }, { f: 0.6, n: { d: "row", k: [{ f: 0.5, n: "prs" }, { f: 0.5, n: "crew" }] } }] })).tree, L.DEFAULT),
    ].join(" "));
    const small = { x: 0, y: 0, w: 1256, h: 711 }, big = { x: 0, y: 0, w: 1408, h: 812 }, four = L.moveTo(L.DEFAULT, "fleet", "move", "right");
    console.log(["fits", L.fits(L.DEFAULT, small), L.fits(L.DEFAULT, big), L.fits(four, small), L.fits(four, big), L.fits(four, small, { hidden: ["prs", "crew"] })].join(" "));
  ' "$ROOT/bin/fm-dashboard-ui/layout.js") || fail "layout.js loads under node"
  assert_equals "default:crew,fleet,move,prs default:crew,fleet,move,prs default:crew,fleet,move,prs default:crew,fleet,move,prs default:crew,fleet,move,prs default:crew,fleet,move,prs default:crew,fleet,move,prs saved:crew,fleet,move,prs false" \
    "$(head -1 <<<"$out")" "null, junk, a newer or untyped version, a bad share, five levels deep and a repeated widget all load the default; an unknown widget is dropped and a missing one is added back"
  assert_equals "fits true true false false true" "$(tail -1 <<<"$out")" "the default layout holds every minimum at 1280 and 1440, four widgets in one row holds them at neither, and hidden widgets give up their room"
  pass "saved layouts load safely"
}

nudges() {  # <home>; the day-old sign-off nudges raised so far
  grep -c 'sign-off' "$1/notified" 2>/dev/null || true
}

nudged() {  # <home> <count>
  [ "$(nudges "$1")" = "$2" ]
}

age_ask() {  # <home> <id> <seconds ago>; backdates when the ask was filed
  jq --arg at "$(iso_ago "$3")" '.created_at = $at' "$1/state/asks/$2.json" > "$1/state/asks/$2.next" && mv "$1/state/asks/$2.next" "$1/state/asks/$2.json"
}

test_a_sign_off_a_day_old_raises_one_desktop_nudge() {
  local home url
  home=$(dash_home nudge)
  ask "$home" add --kind signoff --subject plan --title "One token rule" --item "Token rule plan" >/dev/null || fail "add Q1"
  ask "$home" add --kind signoff --subject plan --title "Fresh plan" --item "Fresh plan" >/dev/null || fail "add Q2"
  age_ask "$home" Q1 90000
  url=$(start "$home") || fail "start: $url"
  wait_for nudged "$home" 1 || fail "a day-old sign-off raises a nudge: $(cat "$home/notified" 2>/dev/null)"
  assert_contains "$(cat "$home/notified")" "Firstmate: Q1 has waited a day for your sign-off|One token rule|${url}#Q1" "the nudge names the sign-off and opens it"
  dash "$home" stop >/dev/null
  url=$(start "$home") || fail "restart: $url"
  curl -sf "${url}api/state" >/dev/null
  sleep 2.5
  assert_equals 1 "$(nudges "$home")" "a restart does not nudge about it again"
  ask "$home" add --kind signoff --subject plan --title "Third plan" --item "Third plan" >/dev/null || fail "add Q3"
  age_ask "$home" Q2 90000
  age_ask "$home" Q3 100000
  wait_for nudged "$home" 2 || fail "two more passing a day together raise one nudge: $(cat "$home/notified")"
  assert_contains "$(tail -1 "$home/notified")" "Firstmate: 2 sign-offs have waited over a day|Fresh plan · Third plan" "several at once share one nudge"
  pass "a sign-off a day old raises one desktop nudge, once"
}

test_an_answered_draft_is_not_filed_again_until_its_head_changes() {
  local home url
  home=$(dash_home drafts-refile)
  printf 'on\n' > "$home/config/dashboard-draft-prs"
  fake_gh_drafts "$home" "$(jq -sc . <(draft_node 20 acme/acme-cli main solo true))"
  url=$(FM_TEST_GITHUB=on start "$home") || fail "start: $url"
  curl -sf "${url}api/state" >/dev/null || fail "GET state"
  wait_for draft_asks_exist "$home" || fail "no draft record appeared"
  ask "$home" answer Q1 --via chat --choice "Make it live" >/dev/null || fail "answer Q1"
  ask "$home" close Q1 --outcome "Answered" >/dev/null || fail "close Q1"
  dash "$home" stop >/dev/null
  url=$(FM_TEST_GITHUB=on start "$home") || fail "restart: $url"
  curl -sf "${url}api/state" >/dev/null
  sleep 1.5
  assert_equals "" "$(draft_asks "$home")" "an answered then closed draft is not filed again at the same head"
  [ ! -e "$home/state/asks/Q2.json" ] || fail "a second record was written"
  fake_gh_drafts "$home" "$(jq -sc . <(draft_node 20 acme/acme-cli main solo true bbbbbbbbbbbbbbbb))"
  dash "$home" stop >/dev/null
  url=$(FM_TEST_GITHUB=on start "$home") || fail "restart 2: $url"
  curl -sf "${url}api/state" >/dev/null
  wait_for draft_asks_exist "$home" || fail "a new head was not filed again"
  assert_equals "Q2 acme/acme-cli#20 20" "$(draft_asks "$home")" "a new head files a fresh record"
  pass "an answered draft is not filed again until its head changes"
}

test_signoff_plan_path_opens_from_its_card() {
  local home url code
  home=$(dash_home signoff-open)
  printf 'plan\n' > "$home/plan.md"
  # shellcheck disable=SC2016
  printf '#!/bin/sh\nprintf "%%s\\n" "$1" >> "%s/opened"\n' "$home" > "$home/opener"
  chmod +x "$home/opener"
  ask "$home" add --kind signoff --subject plan --title "Plan" --item "Open the plan" --item-path "$home/plan.md" >/dev/null || fail "add"
  url=$(FM_DASHBOARD_OPENER="$home/opener" start "$home") || fail "start: $url"
  code=$(post_open "$url" "{\"path\":\"$home/plan.md\"}")
  assert_equals 200 "$code" "an item path opens: $(cat "$POST_OUT")"
  wait_for test -s "$home/opened" || fail "the opener ran"
  code=$(post_open "$url" "{\"id\":\"Q1\",\"path\":\"$home/other.md\"}")
  assert_equals 403 "$code" "only the item's own path opens"
  pass "a sign-off plan path opens from its card"
}

test_page_shows_the_signoff_section_folds_and_signs_off_one_item() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home signoff-page)
  ask "$home" add --kind question --title "Keep the export on?" --option Yes --option No >/dev/null || fail "add question"
  add_stack "$home" || fail "add stack"
  ask_design_fixture "$home" add --kind signoff --subject design --title "One token rule" --context "Every command reads the same token." \
    --chip "tests pass" --item "Token mockup" --item-path "$home/mockup.html" >/dev/null || fail "add design"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-signoff-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  out=$(page_eval "[document.querySelector('#h-queue')?.textContent, document.querySelector('#h-signoff')?.textContent].join(' / ')")
  assert_contains "$out" "Your queue / To sign off" "the queue section and its sign-off group are named for the act"
  out=$(page_eval "document.querySelector('#soSec .fold__h .count')?.textContent || ''")
  assert_contains "$out" "2" "the header counts what waits"
  out=$(page_eval "[...document.querySelectorAll('#Q2 .acts .abtn')].map((b) => b.textContent.replace(/\\s+/g, ' ').trim()).join(' || ')")
  assert_contains "$out" "Make all 3 live" "a stack's go button says how many go live"
  assert_contains "$out" "Firstmate takes them out of draft in merge order. You are still asked before each merges." "every button says what happens next"
  assert_contains "$out" "Looks good, keep in draft" "the hold button"
  out=$(page_eval "[...document.querySelectorAll('#Q3 .acts .abtn')].map((b) => b.firstChild.textContent).join(' | ')")
  assert_contains "$out" "Go with this design | Like it, not yet | Another round… | Not needed…" "a design has its own words"
  out=$(page_eval "document.querySelector('#grp-signoff').innerText")
  assert_not_contains "$(printf '%s' "$out" | tr '[:upper:]' '[:lower:]')" "review" "the sign-off group never calls finished work a review"
  page_eval "document.querySelector('#Q2 .so__items .it:nth-child(2) .tick').click()" >/dev/null
  sleep 1
  assert_equals "open 2" "$(field "$home" Q2 '[.status, .revision] | join(" ")')" "ticking one PR answers only that item"
  out=$(page_eval "document.querySelector('#Q2 .so__items .it:nth-child(2) .signed')?.textContent.replace(/\\s+/g, ' ') || ''")
  assert_contains "$out" "Signed off · goes live after 41" "a ticked PR says what it waits for"
  out=$(page_eval "[...document.querySelectorAll('#Q2 .acts .abtn')][0].firstChild.textContent")
  assert_contains "$out" "Make the other 2 live" "the card button counts what is left"
  page_eval "document.querySelector('#soSec .fold__h').click()" >/dev/null
  page_eval "document.querySelector('#qFold').click()" >/dev/null
  page_eval "document.querySelector('.panel__fold').click()" >/dev/null
  out=$(page_eval "[document.querySelector('#soSec .fold__b').hidden, document.querySelector('#qBody').hidden, document.querySelector('.panel').classList.contains('is-folded')].join()")
  assert_contains "$out" "true,true,true" "sections fold from their headers"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page reopens"; }
  sleep 1
  out=$(page_eval "[document.querySelector('#soSec .fold__b').hidden, document.querySelector('#qBody').hidden, document.querySelector('.panel').classList.contains('is-folded')].join()")
  assert_contains "$out" "true,true,true" "folds are remembered across a reload"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the page shows the sign-off section, folds it, and signs off one item"
}

add_media() {  # <dir>; an image, a two-file mockup with a stylesheet and script, and a folder of pages
  local d=$1
  mkdir -p "$d/mockup" "$d/pages"
  printf '%s' 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAFklEQVR4nGNgYPj/n4GBgYmBgYGBAQAjBAIBEtkU7gAAAABJRU5ErkJggg==' | base64 --decode > "$d/shot.png"
  cat > "$d/mockup/index.html" <<'EOF'
<!doctype html><meta charset="utf-8"><title>Mockup</title><link rel="stylesheet" href="style.css">
<button id="expand">Expand</button><p id="state"></p><div id="panel">Expanded panel</div><script src="app.js"></script>
EOF
  printf '%s\n' 'body { background: rgb(1, 2, 3); color: #fff; } #panel { display: none; } .expanded #panel { display: block; }' > "$d/mockup/style.css"
  cat > "$d/mockup/app.js" <<'EOF'
const show = () => { document.getElementById('state').textContent = 'state=' + (new URLSearchParams(location.search).get('state') || 'none') + ' hash=' + (location.hash.slice(1) || 'none') + ' expanded=' + document.body.classList.contains('expanded'); };
document.getElementById('expand').addEventListener('click', () => { document.body.classList.toggle('expanded'); show(); });
show();
EOF
  printf '<!doctype html><title>A</title><p>Page A</p>\n' > "$d/pages/a.html"
  printf '<!doctype html><title>B</title><p>Page B</p>\n' > "$d/pages/b <&> c.html"
}

files_code() {  # <url> <raw path after /files>; prints the status code, body in $POST_OUT
  curl -s --path-as-is -o "$POST_OUT" -w '%{http_code}' "${1}files$2"
}

test_signoff_media_is_served_from_data_folders_only() {
  local home url body code d mate stranger img page folder headers
  home=$(dash_home files)
  d="$home/data/fm-media"
  add_media "$d"
  mate="$TMP_ROOT/files-mate"
  stranger="$TMP_ROOT/files-stranger"
  mkdir -p "$mate/data" "$stranger/data" "$home/data/.hidden"
  printf '<p>mate</p>\n' > "$mate/data/mate.html"
  printf '<p>stranger</p>\n' > "$stranger/data/stranger.html"
  printf -- '- mate-f - files (home: %s; scope: files; projects: acme/web; added 2026-01-02)\n' "$mate" > "$home/data/secondmates.md"
  printf '<p>secret</p>\n' > "$home/state/secret.html"
  printf '<p>config</p>\n' > "$home/config/x.html"
  printf 'TOKEN=1\n' > "$home/data/.env"
  printf '<p>hidden</p>\n' > "$home/data/.hidden/x.html"
  printf 'notes\n' > "$home/data/notes.md"
  ln -s "$home/state/secret.html" "$d/escape.html"
  ln -s "$home/state" "$d/statelink"
  ln -s "$d/mockup/index.html" "$d/alias.html"
  ask_design_fixture "$home" add --kind signoff --subject design --title "Pick a layout" \
    --item "shot.png" --item-path "$d/shot.png" \
    --item "The mockup" --item-path "$d/mockup/index.html" \
    --item "Every page" --item-path "$d/pages" \
    --item "Notes" --item-path "$home/data/notes.md" \
    --item "Outside" --item-path "$home/state/secret.html" >/dev/null || fail "add"
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "state"
  img=$(jq -r '.asks[0].items[0].view | "\(.kind) \(.bytes) \(.url)"' <<<"$body")
  assert_contains "$img" "image $(wc -c < "$d/shot.png" | tr -d ' ') /files$d/shot.png" "an image item carries an inline view"
  page=$(jq -r '.asks[0].items[1].view | "\(.kind) \(.url)"' <<<"$body")
  assert_equals "page /files$d/mockup/index.html" "$page" "an html item carries a live page view"
  folder=$(jq -r '.asks[0].items[2].view | "\(.kind) \(.pages) \(.url)"' <<<"$body")
  assert_equals "folder 2 /files$d/pages/" "$folder" "a folder of pages carries a folder view"
  assert_equals "null null" "$(jq -r '[.asks[0].items[3].view, .asks[0].items[4].view] | map(tostring) | join(" ")' <<<"$body")" "a markdown file and a path outside data/ keep the open-in-app path"

  headers=$(curl -s -D - -o "$POST_OUT" "${url}files$d/shot.png")
  assert_contains "$headers" "Content-Type: image/png" "the image is served as an image"
  cmp -s "$POST_OUT" "$d/shot.png" || fail "the image bytes are served unchanged"
  headers=$(curl -s -D - -o "$POST_OUT" "${url}files$d/mockup/index.html?state=open#tab2")
  assert_contains "$headers" "Content-Type: text/html; charset=utf-8" "the page is served as html"
  assert_contains "$headers" "Content-Security-Policy: sandbox allow-scripts" "a served page runs sandboxed, away from the dashboard's origin"
  assert_contains "$(cat "$POST_OUT")" 'href="style.css"' "a query string still serves the page"
  headers=$(curl -s -D - -o "$POST_OUT" "${url}files$d/mockup/style.css")
  assert_contains "$headers" "Content-Type: text/css" "a relative stylesheet resolves and is served as css"
  code=$(files_code "$url" "$d/mockup/app.js")
  assert_equals 200 "$code" "a relative script resolves"
  code=$(files_code "$url" "$d/alias.html")
  assert_equals 200 "$code" "a symlink that stays inside data/ is served"
  code=$(files_code "$url" "$mate/data/mate.html")
  assert_equals 200 "$code" "a registered local secondmate's data/ is served"

  headers=$(curl -s -D - -o /dev/null "${url}files$d/pages?x=1")
  assert_contains "$headers" "301" "a folder without its slash redirects"
  assert_contains "$headers" "Location: /files$d/pages/?x=1" "to the folder with its slash, keeping the query"
  code=$(files_code "$url" "$d/pages/")
  assert_equals 200 "$code" "a folder with no index lists its pages"
  body=$(cat "$POST_OUT")
  assert_contains "$body" '<a href="a.html">a.html</a>' "the list links each page relatively"
  assert_contains "$body" '<a href="b%20%3C%26%3E%20c.html">b &#60;&#38;&#62; c.html</a>' "a page name is encoded in the link and escaped in the text"
  code=$(files_code "$url" "$d/mockup/")
  assert_equals 200 "$code" "a folder with an index serves it"
  assert_contains "$(cat "$POST_OUT")" '<title>Mockup</title>' "the folder's index.html is the page"

  code=$(files_code "$url" "$home/state/secret.html")
  assert_equals 403 "$code" "a file in state/ is refused"
  code=$(files_code "$url" "$home/config/x.html")
  assert_equals 403 "$code" "a file in config/ is refused"
  code=$(files_code "$url" "$home/data/../state/secret.html")
  assert_equals 403 "$code" "a dot-dot path cannot climb out of data/"
  code=$(files_code "$url" "$home/data/%2e%2e/state/secret.html")
  assert_equals 403 "$code" "an encoded dot-dot cannot climb out of data/"
  code=$(files_code "$url" "$home/data/fm-media%2F..%2F..%2Fstate/secret.html")
  assert_equals 403 "$code" "an encoded slash cannot smuggle a dot-dot"
  code=$(files_code "$url" "/../../etc/hosts")
  [ "$code" = 403 ] || [ "$code" = 404 ] || fail "a dot-dot from the files root is refused, got $code"
  code=$(files_code "$url" "$d/escape.html")
  assert_equals 403 "$code" "a symlink out of data/ is refused"
  code=$(files_code "$url" "$d/statelink/secret.html")
  assert_equals 403 "$code" "a symlinked folder out of data/ is refused"
  code=$(files_code "$url" "$stranger/data/stranger.html")
  assert_equals 403 "$code" "a home the dashboard does not read is refused"
  code=$(files_code "$url" "$home/data/.env")
  assert_equals 403 "$code" ".env is never served"
  code=$(files_code "$url" "$home/data/.hidden/x.html")
  assert_equals 403 "$code" "a hidden folder is never served"
  code=$(files_code "$url" "$home/data/notes.md")
  assert_equals 403 "$code" "a type that is not a page, script, style or image is refused"
  code=$(files_code "$url" "$home/data/missing.html")
  assert_equals 404 "$code" "a missing file is not found"
  code=$(files_code "$url" "$home/data/fm-media/%ZZ.html")
  assert_equals 400 "$code" "a broken escape is refused"
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "${url}files$d/shot.png")
  assert_equals 405 "$code" "files are GET only"
  code=$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: evil.example' "${url}files$d/shot.png")
  assert_equals 403 "$code" "a foreign Host cannot read files"
  pass "sign-off media is served from data/ folders only, with relative assets and folders"
}

test_page_shows_signoff_images_inline_and_opens_live_pages() {
  local home url out d
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home media-page)
  d="$home/data/fm-media"
  add_media "$d"
  ask_design_fixture "$home" add --kind signoff --subject design --title "Pick a layout" \
    --item "shot.png" --item-path "$d/shot.png" \
    --item "The mockup" --item-path "$d/mockup/index.html" \
    --item "Every page" --item-path "$d/pages" \
    --item "Report" --item-path "$home/report.md" >/dev/null || fail "add design"
  ask_design_fixture "$home" add --kind signoff --subject design --title "One mockup" \
    --item "index.html" --item-path "$d/mockup/index.html" >/dev/null || fail "add single"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-media-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  out=$(page_js "const i = document.querySelector('#Q1 .it:nth-child(1) .thumb img'); return i ? [i.complete, i.naturalWidth, i.getAttribute('loading'), i.closest('a').target, i.closest('a').getAttribute('href')].join(' ') : 'none';")
  assert_contains "$out" "true 4 lazy _blank /files$d/shot.png" "an image item shows a loaded thumbnail that opens full size in a new tab"
  out=$(page_js "return [...document.querySelectorAll('#Q1 .it')].map((li) => (li.querySelector('.it__sub')?.textContent || '-')).join(' | ');")
  assert_contains "$out" "image · " "the image's sub-line says what it is and its size"
  assert_not_contains "$out" "shot.png" "the sub-line never repeats the label"
  assert_contains "$out" "index.html · live page · " "a page's sub-line names its file and says it is live"
  assert_contains "$out" "folder of 2 pages" "a folder says how many pages"
  assert_contains "$out" "in media-page/" "a file that is not served says which folder it is in"
  out=$(page_js "const a = document.querySelector('#Q1 .it:nth-child(2) .it__t a'); return a ? [a.target, a.rel, a.getAttribute('href')].join(' ') : 'none';")
  assert_contains "$out" "_blank noopener /files$d/mockup/index.html" "a page item opens the live page in a new tab"
  out=$(page_js "return document.querySelector('#Q1 .it:nth-child(4) .it__t button.inline-file') ? 'button' : 'none';")
  assert_contains "$out" button "a file outside data/ still opens in its default app"
  out=$(page_js "return document.querySelector('#Q2 .thing__p')?.textContent ?? 'no sub-line';")
  assert_not_contains "$out" "index.html" "a single item's sub-line does not repeat its label"
  assert_contains "$out" "live page · " "and says what it opens"
  chrome-devtools-axi open "${url}files$d/mockup/index.html?state=open#tab2" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the live page opens"; }
  sleep 1
  out=$(page_js "return [document.getElementById('state').textContent, getComputedStyle(document.body).backgroundColor, getComputedStyle(document.getElementById('panel')).display].join(' | ');")
  assert_contains "$out" "state=open hash=tab2 expanded=false | rgb(1, 2, 3) | none" "the live page runs its script and stylesheet and reads its query and hash"
  page_js "document.getElementById('expand').click(); return 1;" >/dev/null
  out=$(page_js "return [document.getElementById('state').textContent, getComputedStyle(document.getElementById('panel')).display].join(' | ');")
  assert_contains "$out" "state=open hash=tab2 expanded=true | block" "a state change works in the live page"
  out=$(page_js "return fetch('/api/state').then(() => 'read', () => 'refused');")
  assert_contains "$out" refused "a served page cannot read the dashboard's state"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the page shows sign-off images inline and opens html items as live pages"
}

iso_ago() {  # <seconds ago>; UTC ISO time
  node -e "console.log(new Date(Date.now() - $1 * 1000).toISOString())"
}

fleet_home() {  # <name>; a home with this home's summary, one local mate and two remote ones
  local home mate now gen old key
  home=$(dash_home "$1")
  mate="$TMP_ROOT/$1-mate-a"
  mkdir -p "$mate/state" "$home/state/secondmate-summary-cache"
  now=$(date +%s)
  gen=$(iso_ago 30)
  old=$(iso_ago 3600)
  cat > "$home/data/secondmates.md" <<EOF
# Secondmates
- mate-a - front end (home: $mate; scope: acme/web front end; projects: acme/web; added 2026-01-02)
- mate-b - infra (host: build-box; root: /srv/fm; home: /srv/fm/homes/mate-b; scope: acme-infra and CI; projects: acme-infra; added 2026-01-02)
- mate-c - mobile (host: phone-box; root: /srv/fm; home: /srv/fm/homes/mate-c; scope: acme/mobile; projects: acme/mobile; added 2026-01-02)
EOF
  jq -n --arg gen "$gen" --argjson now "$now" '{generated:$gen,valid:true,
    endpoints:[{id:"fm-login-fix",state:"working"},{id:"mate-a",state:"working"}],
    open:[{id:"mate-a",backend:"tmux",target:"fm:mate-a"}],
    workers:[
      {id:"fm-login-fix",kind:"ship",project:"acme/web",title:"Fix the login redirect loop",state:"working",source:"pane",detail:"Running tests",harness:"claude",model:"opus",effort:"low",since:($now-600),last_event_at:($now-60),pr:null,report:false,waiting_on:null,question:null,open:{backend:"tmux",target:"fm:login"}},
      {id:"fm-cart",kind:"scout",project:"acme/web",title:"Cart totals round wrongly",state:"working",source:"status-log",detail:"",harness:"pi",model:null,effort:null,since:($now-900),last_event_at:($now-30),pr:null,report:false,waiting_on:null,question:"Which rounding rule?",open:null},
      {id:"fm-docs",kind:"ship",project:"acme/docs",title:"Audit setup docs",state:"paused",source:"status-log",detail:"Waiting on CI",harness:"codex",model:null,effort:null,since:($now-300),last_event_at:null,pr:"https://github.com/acme/docs/pull/7",report:false,waiting_on:"CI",question:null,open:null}]}' \
    > "$home/state/home-summary.json"
  jq -n --arg gen "$gen" '{generated:$gen,valid:true,endpoints:[{id:"web-search",state:"done"},{id:"web-footer",state:"unknown"}]}' > "$mate/state/home-summary.json"
  key=$(printf 'mate-c\nphone-box\n/srv/fm/homes/mate-c\n' | shasum -a 256 | awk '{print $1}')
  jq -n --arg gen "$old" '{generated:$gen,valid:true,workers:[{id:"mobile-push",kind:"ship",project:"acme/mobile",title:"Push alerts",state:"failed",detail:"Tests failed"}]}' \
    > "$home/state/secondmate-summary-cache/$key.json"
  ask "$home" add --kind question --title "Which rounding rule for acme/web?" --task fm-cart --option "Round half up" --option "Bankers rounding" >/dev/null || fail "fleet ask"
  printf '%s\n' "$home"
}

test_fleet_is_built_from_each_homes_published_summary() {
  local home url body sum
  home=$(fleet_home fleet)
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "state"
  assert_equals 'main mate-a mate-b mate-c' "$(jq -r '[.fleet.homes[].id] | join(" ")' <<<"$body")" "this home first, then each registered mate"
  assert_equals '{"homes":4,"workers":6,"working":1,"running":1,"waiting":2,"blocked":1,"done":1,"failed":1,"ended":0,"idle_homes":2,"unreachable":2}' "$(jq -c .fleet.counts <<<"$body")" "counts"
  assert_equals 'fm-cart:blocked fm-login-fix:working fm-docs:waiting' "$(jq -r '[.fleet.homes[0].workers[] | "\(.id):\(.state)"] | join(" ")' <<<"$body")" "a worker with an open dashboard question is blocked, paused is waiting, sorted by urgency, mates left out"
  assert_equals Q1 "$(jq -r '.fleet.homes[0].workers[0].ask' <<<"$body")" "and it names that question"
  assert_equals 'Which rounding rule?|scout|Fix the login redirect loop|acme/web|opus|fm:login' \
    "$(jq -r '.fleet.homes[0].workers as $w | [$w[0].detail, $w[0].kind, $w[1].title, $w[1].project, $w[1].model, $w[1].open.target] | join("|")' <<<"$body")" "worker fields come through"
  jq -e '.fleet.homes[0].workers[1].since | test("^[0-9]{4}-")' <<<"$body" >/dev/null || fail "since is an ISO time"
  assert_equals 'true|local-ledger|fm:mate-a|acme/web front end|web-footer:waiting:State unknown web-search:done:' \
    "$(jq -r '.fleet.homes[1] | [.reachable, .source, .open.target, .scope, ([.workers[] | "\(.id):\(.state):\(.detail)"] | join(" "))] | join("|")' <<<"$body")" "an older summary without workers[] falls back to its endpoints"
  assert_equals 'false|0' "$(jq -r '.fleet.homes[2] | [.reachable, (.workers | length)] | join("|")' <<<"$body")" "a remote mate with no cached copy is not answering"
  assert_contains "$(jq -r '.fleet.homes[2].reason' <<<"$body")" "has not published a summary yet" "with a plain reason"
  assert_equals 'false|remote-ledger-cache|mobile-push:failed' "$(jq -r '.fleet.homes[3] | [.reachable, .source, (.workers[] | "\(.id):\(.state)")] | join("|")' <<<"$body")" "a stale cached copy keeps its workers"
  assert_contains "$(jq -r '.fleet.homes[3].reason' <<<"$body")" "last published 60 min ago" "and says how old it is"
  sum=$(curl -sf "${url}api/state?view=summary") || fail "summary"
  assert_equals "$(jq -c .fleet <<<"$body")" "$(jq -c .fleet <<<"$sum")" "the summary view carries the same fleet"
  jq --arg gen "$(iso_ago 1)" '.generated = $gen | .endpoints[0].state = "blocked"' "$TMP_ROOT/fleet-mate-a/state/home-summary.json" > "$TMP_ROOT/fleet-mate-a.json"
  mv "$TMP_ROOT/fleet-mate-a.json" "$TMP_ROOT/fleet-mate-a/state/home-summary.json"
  wait_for mate_worker_is "$url" web-search "working|true|Tangled in the rigging: mate-a is untangling it." || fail "a mate's new summary reaches the page on the change poll, and a stuck worker with no question is the mate's to untangle"
  pass "the fleet is built from each home's published summary"
}

mate_worker_is() {  # <url> <worker> <state|tangled|detail>
  [ "$(curl -sf "${1}api/state" | jq -r --arg id "$2" '.fleet.homes[1].workers[] | select(.id == $id) | [.state, .tangled, .detail] | join("|")')" = "$3" ]
}

mate_reachable() {  # <url> <true|false>
  [ "$(curl -sf "${1}api/state" | jq -r '.fleet.homes[1].reachable')" = "$2" ]
}

mate_seen() {  # <home> <status>; the parent's last liveness reading of mate-a
  jq --arg s "$2" '.generated = (now | todate) | .endpoints = [.endpoints[] | if .id == "mate-a" then .endpoint = {target:"fm:mate-a",status:$s} else . end]' \
    "$1/state/home-summary.json" > "$1/state/home-summary.next" && mv "$1/state/home-summary.next" "$1/state/home-summary.json"
}

test_an_idle_mate_stays_on_deck_and_only_a_down_one_greys_out() {
  local home url mate body
  home=$(fleet_home idlemate)
  mate="$TMP_ROOT/idlemate-mate-a"
  jq --arg gen "$(iso_ago 1500)" '.generated = $gen | .endpoints[0].state = "blocked"' "$mate/state/home-summary.json" > "$mate/next.json"
  mv "$mate/next.json" "$mate/state/home-summary.json"
  url=$(start "$home") || fail "start: $url"
  body=$(curl -sf "${url}api/state") || fail "state"
  assert_equals 'false' "$(jq -r '.fleet.homes[1].reachable' <<<"$body")" "an old summary with no liveness reading is still not answering"
  mate_seen "$home" alive
  wait_for mate_reachable "$url" true || fail "the alive reading reaches the page"
  body=$(curl -sf "${url}api/state") || fail "state"
  assert_equals 'true|null' "$(jq -r '.fleet.homes[1] | [.reachable, .reason] | join("|") | sub("\\|$"; "|null")' <<<"$body")" "an idle mate the parent sees alive stays on deck despite its old summary"
  assert_equals 'working|true|Tangled in the rigging: mate-a is untangling it.' \
    "$(jq -r '.fleet.homes[1].workers[] | select(.id == "web-search") | [.state, .tangled, .detail] | join("|")' <<<"$body")" "its stuck worker with no question is the mate's to untangle"
  assert_equals 1 "$(jq -r '.fleet.counts.blocked' <<<"$body")" "and only the worker with a question counts as needing the captain"
  mate_seen "$home" dead
  wait_for mate_reachable "$url" false || fail "the down reading reaches the page"
  body=$(curl -sf "${url}api/state") || fail "state"
  assert_equals 'false' "$(jq -r '.fleet.homes[1].reachable' <<<"$body")" "a mate the parent sees down greys out"
  assert_contains "$(jq -r '.fleet.homes[1].reason' <<<"$body")" "its session is not running" "and says why"
  pass "an idle mate stays on deck, only a down one greys out, and a stuck worker with no question is its mate's"
}

page_js() {  # <function body>; runs it in the page and prints its result line
  chrome-devtools-axi eval "(() => { $1 })()" 2>&1
}

test_page_fleet_band_folds_switches_style_and_expands() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(fleet_home fleetpage)
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-fleet-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1.5
  out=$(page_js "return [document.querySelector('#flSub').textContent, FmFleet.state.style, document.querySelector('#flSceneBand').hidden, document.querySelector('#flDeckBand').hidden, document.querySelectorAll('#flDeckBand [data-id=fm-login-fix], #flDeckBand [data-id=fm-cart]').length, document.querySelector('#flStrip').getAttribute('aria-label'), FmFleet.stats().running].join('|')")
  assert_contains "$out" "1 needs you · 1 running · 2 waiting · 1 ready · 1 stopped|ship|true|false|2|Fleet: 1 needs you" "the band shows the fleet on the one Ship by default, and the strip the same summary"
  assert_contains "$out" "|true" "the band animates"
  out=$(page_js "return [document.querySelectorAll('[data-fl-style=harbour]').length, [...document.querySelectorAll('#flBand [data-fl-style]')].map((b) => b.dataset.flStyle).join()].join('|')")
  assert_contains "$out" "0|ship,muster,list" "the style switcher no longer offers the Harbour scene"
  page_js "document.querySelector('#flSub .fl-need').click(); return 1" >/dev/null
  out=$(page_js "return [document.querySelector('#flDrTitle').textContent, document.querySelector('.fl-drawer__why').textContent].join('|')")
  assert_contains "$out" "Cart totals round wrongly|Which rounding rule?" "N need you steps to the worker that needs the captain"
  chrome-devtools-axi press Escape >/dev/null 2>&1
  out=$(page_js "return [document.querySelector('#flDrawer').hidden, document.querySelector('#flPop').hidden].join()")
  assert_contains "$out" "true,true" "Escape closes the details panel"
  page_js "document.querySelector('#flExpand').click(); return 1" >/dev/null
  sleep 0.5
  page_js "[...document.querySelectorAll('#flModalFilters .fl-chip')].find((b) => b.textContent.startsWith('Running')).click(); return 1" >/dev/null
  page_js "document.querySelector('#flDeckModal [data-id=fm-login-fix]').click(); return 1" >/dev/null
  out=$(page_js "const s = FmFleet.state; return [s.modal, s.open, s.states.join(), document.querySelector('#flDeckModal').hidden].join('|')")
  assert_contains "$out" "true|fm-login-fix|working|false" "the full fleet opens on the Ship, filters and opens a worker"
  chrome-devtools-axi press Escape >/dev/null 2>&1
  out=$(page_js "return [FmFleet.state.modal, FmFleet.state.open].join('|')")
  assert_contains "$out" "true|" "the first Escape closes only the details panel"
  chrome-devtools-axi press Escape >/dev/null 2>&1
  out=$(page_js "return [FmFleet.state.modal, document.activeElement.id, FmFleet.stats().running].join('|')")
  assert_contains "$out" "false|flExpand|true" "the second closes the full fleet, focus returns to Expand and the band runs again"
  page_js "document.querySelector('#flExpand').click(); return 1" >/dev/null
  sleep 0.5
  out=$(page_js "const s = FmFleet.state; return [s.modal, s.states.join()].join('|')")
  assert_contains "$out" "true|working" "reopening keeps the filters"
  chrome-devtools-axi press Escape >/dev/null 2>&1
  page_js "document.querySelector('[data-fl-style=list]').click(); document.querySelector('#flFold').click(); return 1" >/dev/null
  out=$(page_js "return [document.querySelector('#flBody').hidden, FmFleet.stats().running].join('|')")
  assert_contains "$out" "true|false" "the band folds to its bar and its animation stops"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page reopens"; }
  sleep 1.5
  out=$(page_js "return [document.querySelector('#flBody').hidden, FmFleet.state.style, FmFleet.stats().running].join('|')")
  assert_contains "$out" "true|list|false" "the fold and the List style are remembered across a reload"
  page_js "document.querySelector('#flFold').click(); return 1" >/dev/null
  out=$(page_js "return [document.querySelector('#flListBand').hidden, document.querySelectorAll('#flListBand .fl-lrow').length, FmFleet.stats().running].join('|')")
  assert_contains "$out" "false|6|false" "unfolded, the List style lists every worker with no animation"
  page_js "localStorage.setItem('fm-dash-fleet-style', JSON.stringify('harbour')); return 1" >/dev/null
  chrome-devtools-axi open "about:blank" >/dev/null 2>&1
  chrome-devtools-axi open "${url}#motion=reduced" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens with reduced motion"; }
  sleep 1.5
  page_js "FmFleet.resetStats(); return 1" >/dev/null
  sleep 1
  out=$(page_js "const s = FmFleet.stats(); return [FmFleet.state.style, document.querySelector('#flSceneBand').hidden, s.running, s.frames].join('|')")
  assert_contains "$out" "ship|true|false|0" "a remembered Harbour style opens as the Ship, and reduced motion draws it still with no animation loop"
  out=$(page_js "document.querySelector('#flStrip').click(); return [document.querySelector('#flPop').hidden, document.querySelectorAll('#flPop li').length].join('|')")
  assert_contains "$out" "false|6" "the header strip opens the fleet pop-up"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the fleet band folds, switches style, expands and keeps its state"
}

deck_home() {  # <name> <mates>; this home runs three workers, and each local mate two
  local home now gen i mate
  home=$(dash_home "$1")
  now=$(date +%s)
  gen=$(iso_ago 30)
  jq -n --arg gen "$gen" --argjson now "$now" '{generated:$gen,valid:true,workers:[
      {id:"fm-login-fix",kind:"ship",project:"acme/web",title:"Fix the login redirect loop",state:"working",detail:"",since:($now-600),last_event_at:($now-60)},
      {id:"fm-cart",kind:"scout",project:"acme/web",title:"Cart totals round wrongly",state:"working",detail:"",question:"Which rounding rule?",since:($now-900),last_event_at:($now-30)},
      {id:"fm-docs",kind:"ship",project:"acme/docs",title:"Audit setup docs",state:"paused",detail:"Waiting on CI",since:($now-300)}]}' > "$home/state/home-summary.json"
  ask "$home" add --kind question --title "Which rounding rule for acme/web?" --task fm-cart --option "Round half up" --option "Bankers rounding" >/dev/null || fail "deck ask"
  printf '# Secondmates\n' > "$home/data/secondmates.md"
  for ((i = 0; i < $2; i++)); do
    mate="$TMP_ROOT/$1-mate-$i"
    mkdir -p "$mate/state"
    printf -- '- mate-%s - crew %s (home: %s; scope: acme/web part %s; projects: acme/web; added 2026-01-02)\n' "$i" "$i" "$mate" "$i" >> "$home/data/secondmates.md"
    jq -n --arg gen "$gen" --arg m "mate-$i" '{generated:$gen,valid:true,workers:[
        {id:"\($m)-a",kind:"ship",project:"acme/web",title:"Search tweak \($m)",state:"working",detail:""},
        {id:"\($m)-b",kind:"ship",project:"acme/web",title:"Footer audit \($m)",state:"done",detail:""}]}' > "$mate/state/home-summary.json"
  done
  printf '%s\n' "$home"
}

deck_room() {  # gives the band the room of the old tall band, so the scene tests see the whole fleet rather than the slim strip's crates
  page_js "if (FmLayout.state.on) { const h = document.querySelector('#view-now').clientHeight; FmLayout.apply({ d: 'col', k: [{ f: 392 / h, n: 'fleet' }, { f: 1 - 392 / h, n: { d: 'row', k: [{ f: 0.4, n: 'move' }, { f: 0.3, n: 'prs' }, { f: 0.3, n: 'crew' }] } }] }); } else document.querySelector('#flBand').style.height = '380px'; return 1" >/dev/null
  sleep 0.3
}

deck_open() {  # <home> <style>; opens the page, picks the style, gives the band room and prints the URL
  local url
  url=$(start "$1") || fail "start: $url"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1.5
  page_js "document.querySelector('#flBand [data-fl-style=$2]').click(); return 1" >/dev/null
  deck_room
  printf '%s\n' "$url"
}

deck_geo() {  # <expression over g, the scene's geometry>; prints the result line
  page_js "const g = FmFleet.geometry(); return $1"
}

test_page_ship_and_muster_put_the_fleet_on_one_ship() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-deck-$$"
  home=$(deck_home deck-ten 10)
  url=$(deck_open "$home" ship)
  out=$(page_js "const b = document.querySelector('#flDeckBand'); const g = FmFleet.geometry(); const folded = b.querySelector('[data-k=\"more:mates\"]'); const n = folded ? Number(folded.textContent.slice(1)) : 0; return [document.querySelector('#flSceneBand').hidden, b.hidden, b.querySelectorAll('canvas.dk-cv').length, g.masts + n, b.querySelectorAll('.dk-hit[data-home]').length + n, b.querySelectorAll('[data-k=captain]').length, FmFleet.stats().style, FmFleet.stats().running].join('|')")
  assert_contains "$out" "true|false|1|10|11|1|ship|true" "Ship draws one canvas with a mast per working second mate (the rest counted in a crate), every mate, the captain, and animates"
  out=$(page_js "const b = document.querySelector('#flDeckBand'); const shown = b.querySelectorAll('.dk-hit[data-id]').length; let crated = 0; for (const c of b.querySelectorAll('.dk-crate')) crated += Number(c.textContent.slice(1)) * (c.dataset.k === 'more:mates' ? 2 : 1); return [shown + crated, b.querySelector('[data-k=captain]').getAttribute('aria-label')].join('|')")
  assert_contains "$out" "23|Captain (you): 1 waiting on you" "every worker is on deck or counted in a crate, and the captain counts what needs them"
  assert_contains "$(deck_geo "[g.problems.length, g.scroll[0] === g.scroll[1], g.scroll[2] === g.scroll[3], g.scroll[4] === g.scroll[5], Number.isInteger(g.k)].join('|')")" "0|true|true|true|true" "the crowded ship is whole, in frame and drawn at a whole number of pixels, with nothing to scroll"
  page_js "document.querySelector('#flDeckBand [data-id=fm-cart]').click(); return 1" >/dev/null
  assert_contains "$(page_js "return [FmFleet.state.open, document.querySelector('#flDrTitle').textContent].join('|')")" "fm-cart|Cart totals round wrongly" "clicking a crew member opens their details"
  chrome-devtools-axi press Escape >/dev/null 2>&1

  page_js "document.querySelector('#flDeckBand .dk-hit[data-home=mate-0]').click(); return 1" >/dev/null
  out=$(page_js "const p = document.querySelector('#flDeckBand .dk-pop'); return [!!p, p && p.getAttribute('role'), p && p.querySelector('h3').textContent, p && p.querySelectorAll('.dk-pop__w').length, p && p.contains(document.activeElement), FmFleet.state.homes.length].join('|')")
  assert_contains "$out" "true|dialog|mate-0second mate|2|true|0" "clicking a second mate opens a pop-up of its crew, takes focus there, and does not filter the fleet"
  chrome-devtools-axi press Escape >/dev/null 2>&1
  out=$(page_js "return [!!document.querySelector('#flDeckBand .dk-pop'), document.activeElement.dataset.home, FmFleet.state.open, FmFleet.state.homes.length].join('|')")
  assert_contains "$out" "false|mate-0||0" "Escape closes only the pop-up and returns focus to the mate"
  page_js "document.querySelector('#flDeckBand .dk-hit[data-home=mate-0]').click(); document.querySelector('#flDeckBand .dk-pop__w[data-id=mate-0-a]').click(); return 1" >/dev/null
  assert_contains "$(page_js "const r = document.querySelector('#crewBody [data-w=mate-0-a]'); return [FmFleet.state.open || 'none', !!document.querySelector('#flDeckBand .dk-pop'), r && r.classList.contains('is-open'), document.querySelector('#flModal').hidden].join('|')")" "none|false|true|true" "a crew member in the band's pop-up opens their Crew row, not the full fleet"
  page_js "document.querySelector('#flDeckBand .dk-hit[data-home=mate-0]').click(); return 1" >/dev/null
  assert_contains "$(page_js "return String([...document.querySelectorAll('#flDeckBand .dk-pop button')].some((b) => b.textContent === 'Show only this mate'))")" "false" "the band's pop-up does not filter the fleet"
  chrome-devtools-axi press Escape >/dev/null 2>&1
  page_js "document.querySelector('#flExpand').click(); return 1" >/dev/null
  sleep 0.5
  page_js "document.querySelector('#flDeckModal .dk-hit[data-home=mate-0]').click(); [...document.querySelectorAll('#flDeckModal .dk-pop button')].find((b) => b.textContent === 'Show only this mate').click(); return 1" >/dev/null
  assert_contains "$(page_js "return FmFleet.state.homes.join()")" "mate-0" "the full fleet's pop-up can still show only that mate"
  page_js "document.querySelector('#flDeckModal .dk-hit[data-home=mate-0]').click(); [...document.querySelectorAll('#flDeckModal .dk-pop button')].find((b) => b.textContent === 'Show only this mate').click(); return 1" >/dev/null
  chrome-devtools-axi press Escape >/dev/null 2>&1

  out=$(page_js "const a = Deck.placeLooks(['mate-b', 'mate-a', 'mate-c']); const b = Deck.placeLooks(['mate-c', 'mate-a', 'mate-b']); return ['mate-a', 'mate-b', 'mate-c'].every((n) => a.get(n).coat === b.get(n).coat) && Deck.baseLook('alice').hue === Deck.baseLook('alice').hue")
  assert_contains "$out" "true" "a mate's colour comes from the set of names alone"
  out=$(page_js "const names = Array.from({ length: 400 }, (_, i) => 'mate-' + i); let pair = null; for (let i = 0; i < names.length && !pair; i++) for (let j = i + 1; j < names.length && !pair; j++) if (Deck.hueDist(Deck.baseLook(names[i]).hue, Deck.baseLook(names[j]).hue) < 6) pair = [names[i], names[j]]; const L = Deck.placeLooks(pair); return [pair.length, Deck.hueDist(L.get(pair[0]).hue, L.get(pair[1]).hue) >= 6, L.get(pair[0]).shifted + L.get(pair[1]).shifted > 0].join('|')")
  assert_contains "$out" "2|true|true" "two names whose hues land together are turned apart"
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  deck_room
  assert_contains "$(page_js "return FmFleet.state.style")" "ship" "the Ship style is remembered across a reload"
  page_js "document.querySelector('#flBand [data-fl-style=muster]').click(); return 1" >/dev/null
  out=$(page_js "return [document.querySelectorAll('#flDeckBand .dk-card').length, document.querySelectorAll('#flDeckBand .dk-cv').length, FmFleet.stats().style].join('|')")
  assert_contains "$out" "12|0|muster" "Muster shows the captain's card and a card per mate"
  page_js "document.querySelector('#flDeckBand .dk-card .dk-mate[data-home=mate-1]').click(); return 1" >/dev/null
  assert_contains "$(page_js "return [document.querySelectorAll('#flDeckBand .dk-pop').length, FmFleet.state.homes.length].join('|')")" "1|0" "in Muster a mate opens the same pop-up rather than filtering"
  chrome-devtools-axi press Escape >/dev/null 2>&1
  chrome-devtools-axi open "$url" >/dev/null 2>&1
  sleep 1.5
  deck_room
  assert_contains "$(page_js "return [FmFleet.state.style, document.querySelectorAll('#flDeckBand .dk-card').length].join('|')")" "muster|12" "Muster is remembered across a reload"
  page_js "document.querySelector('#flExpand').click(); return 1" >/dev/null
  sleep 0.5
  out=$(page_js "return [FmFleet.state.modal, document.querySelector('#flDeckModal').hidden, document.querySelectorAll('#flDeckModal .dk-card').length, document.querySelector('#flZoom').hidden].join('|')")
  assert_contains "$out" "true|false|12|true" "the full fleet shows Muster too, with no zoom"
  chrome-devtools-axi press Escape >/dev/null 2>&1

  home=$(deck_home deck-none 0)
  url=$(deck_open "$home" ship)
  out=$(deck_geo "[g.masts, Object.keys(g.sails).join(), ['fm-login-fix', 'fm-cart'].map((id) => g.zones['w:' + id]).join(), g.zones['w:fm-docs'], g.zones['home:main']].join('|')")
  assert_contains "$out" "1|own,mizzen|climb,nest|hold|quarter" "with no second mates Firstmate's crew work their own mast on the main deck (one up the shrouds, one in the crow's nest needing the captain) and Firstmate stands alone on the quarterdeck"

  home=$(deck_home deck-one 1)
  if ! jq --arg gen "$(iso_ago 1800)" '.generated = $gen' "$TMP_ROOT/deck-one-mate-0/state/home-summary.json" > "$TMP_ROOT/deck-one-mate-0/state/next.json" ||
    ! mv "$TMP_ROOT/deck-one-mate-0/state/next.json" "$TMP_ROOT/deck-one-mate-0/state/home-summary.json"; then
    fail "age mate-0's summary"
  fi
  url=$(deck_open "$home" ship)
  out=$(page_js "const b = document.querySelector('#flDeckBand'); const labels = [...b.querySelectorAll('.dk-hit')].map((x) => x.getAttribute('aria-label')); return [labels.length > 6, labels.filter((l) => !l || /undefined|NaN/.test(l)).length, b.querySelector('[data-home=mate-0]').getAttribute('aria-label').includes('not answering'), b.querySelector('[data-id=mate-0-a]').getAttribute('aria-label')].join('|')")
  assert_contains "$out" "true|0|true|Search tweak mate-0: Last seen running (mate-0, acme/web)" "every character has a spoken label, and a mate not answering says so for itself and its crew"
  out=$(deck_geo "[g.masts, Object.keys(g.sails).join(), ['fm-login-fix', 'fm-cart'].map((id) => g.zones['w:' + id]).join(), g.zones['w:fm-docs'], g.zones['home:mate-0'], g.problems.length].join('|')")
  assert_contains "$out" "1|mate-0,mizzen|quarter,nest|hold|deck|0" "with one second mate Firstmate keeps its own crew aft, and waiting crew sleep below"

  chrome-devtools-axi open "about:blank" >/dev/null 2>&1
  chrome-devtools-axi open "${url}#motion=reduced" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens with reduced motion"; }
  sleep 1.5
  deck_room
  page_js "FmFleet.resetStats(); return 1" >/dev/null
  sleep 1
  out=$(page_js "const s = FmFleet.stats(); const b = document.querySelector('#flDeckBand'); return [s.style, s.running, s.frames, document.getAnimations().filter((a) => b.contains(a.effect?.target)).length, b.querySelectorAll('[data-id]').length].join('|')")
  assert_contains "$out" "ship|false|0|0|5" "reduced motion draws every character still with no animation"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "Ship and Muster put the fleet on one ship, open a mate's pop-up, keep the style and draw still for reduced motion"
}

test_ship_layout_holds_together_for_every_fleet() {
  local out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-layout-$$"
  deck_open "$(deck_home deck-layout 0)" ship >/dev/null
  out=$(page_js "let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648); const ST = ['working', 'waiting', 'blocked', 'done', 'failed']; const bad = []; let n = 0; for (let f = 0; f < 160; f++) { const homes = []; const mates = Math.floor(rnd() * 9); for (let h = 0; h <= mates; h++) { const ws = Array.from({ length: Math.floor(rnd() * (rnd() < 0.3 ? 9 : 4)) }, (_, i) => ({ id: 'w' + f + '-' + h + '-' + i, title: 't', state: ST[Math.floor(rnd() * 5)] })); homes.push({ id: h ? 'mate-' + h : 'main', kind: h ? 'secondmate' : 'main', label: h ? 'mate-' + h : 'Firstmate', reachable: rnd() > 0.15, workers: ws }); } for (const mode of ['band', 'modal']) for (const [w, hh] of [[1400, 300], [700, 260], [1440, 800], [390, 220]]) { const L = Deck.layout(homes, { mode }); const F = Deck.frame(L, w, hh, 1 + (f % 2)); n++; for (const p of Deck.check(L, F.k >= 1 && F.fits ? F : null)) bad.push(mode + ' ' + w + ': ' + p); } } return [n, bad.length, bad.slice(0, 3).join(' / ')].join('|')")
  assert_contains "$out" "1280|0|" "every part of the ship is attached and every character stands on its deck, for 160 fleets in both views"
  out=$(page_js "const L = Deck.layout([{ id: 'main', kind: 'main', label: 'Firstmate', reachable: true, workers: [] }, ...['mate-a', 'mate-b', 'mate-c'].map((id) => ({ id, kind: 'secondmate', label: id, reachable: true, workers: [] }))], { mode: 'band' }); const ward = L.chars.filter((c) => c.zone === 'wardroom'); return [L.masts.length, ward.length, ward.every((c) => c.sprite === 'berth' && c.x > L.poopX && c.x + c.w < L.sternX), L.chars.filter((c) => c.zone === 'hold').length].join('|')")
  assert_contains "$out" "0|3|true|0" "mates with no crew sleep in their own hammocks in the wardroom under the poop deck, apart from the crew's hold"
  out=$(chrome-devtools-axi eval "(async () => { const errs = []; const on = (e) => errs.push(e.message); addEventListener('error', on); const host = document.createElement('div'); host.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:260px'; document.body.append(host); const d = Deck.create(host, { mode: 'band', ago: () => '1m', word: (w) => w, reduced: () => false, active: () => true, onWorker() {}, onHome() {}, onMore() {}, onCaptain() {} }); const homes = [{ id: 'main', kind: 'main', label: 'Firstmate', reachable: true, workers: [{ id: 'w1', title: 't', state: 'working' }] }, ...['mate-a', 'mate-b', 'mate-c', 'mate-d', 'mate-e', 'mate-f'].map((id) => ({ id, kind: 'secondmate', label: id, reachable: true, workers: [] }))]; d.setData({ homes }, homes, null, 'ship'); await new Promise((r) => setTimeout(r, 500)); const g = d.geometry(); removeEventListener('error', on); host.remove(); return [g.zones['more:wardroom'], g.resting, g.problems.length, errs.length, errs[0] || ''].join('|'); })()" 2>&1)
  assert_contains "$out" "wardroom|6|0|0|" "more resting mates than the band has hammocks share a crate in the wardroom, and the scene draws them without error"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the Ship's layout holds together for every fleet"
}

deck_mate() {  # <mate home> <workers JSON array>; republishes that mate's summary with these workers
  jq --arg gen "$(iso_ago 1)" --argjson ws "$2" '.generated = $gen | .workers = $ws' "$1/state/home-summary.json" > "$1/state/next.json" &&
    mv "$1/state/next.json" "$1/state/home-summary.json"
}

deck_watch() {  # starts recording, every 30 ms, which masts are raised and struck on the band, anything out of place (a walker off the decks or through the captain, wheel or bell), who walks and how long departed crew fade
  page_js "clearInterval(window.__deckT); window.__deck = { raised: [], struck: [], bad: [], walked: 0, fadeFrom: 0, fadeTo: 0 }; window.__deckT = setInterval(() => { const g = FmFleet.geometry(); if (!g) return; for (const id of g.raising) if (!__deck.raised.includes(id)) __deck.raised.push(id); for (const id of g.striking) if (!__deck.struck.includes(id)) __deck.struck.push(id); for (const p of g.problems) if (!__deck.bad.includes(p)) __deck.bad.push(p); for (const w of g.walkers) if (w.stray && !__deck.bad.includes(w.key + ' off the decks')) __deck.bad.push(w.key + ' off the decks'); if (g.strays && !__deck.bad.includes('strays')) __deck.bad.push('strays'); if (g.walkHits && !__deck.bad.includes('walked through the captain, wheel or bell')) __deck.bad.push('walked through the captain, wheel or bell'); __deck.walked = Math.max(__deck.walked, g.walkers.length); if (g.fading) { __deck.fadeFrom = __deck.fadeFrom || performance.now(); __deck.fadeTo = performance.now(); } }, 30); return 1" >/dev/null
}

deck_settled() {  # <mast count>; true once the band has that many masts and none is moving
  deck_geo "'n=' + g.masts + ' moving=' + (g.raising.length + g.striking.length + g.walking.length)" | grep -q "n=$1 moving=0"
}

test_page_muster_never_calls_a_filtered_fleet_quiet() {
  local home cap="document.querySelector('#flDeckModal .is-cap .dk-cnt').textContent"
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-muster-$$"
  home=$(deck_home muster-filter 1)
  deck_mate "$home" '[]' || fail "rest the main home"
  deck_open "$home" muster >/dev/null
  page_js "document.querySelector('#flExpand').click(); return 1" >/dev/null
  sleep 0.5
  assert_contains "$(page_js "return $cap")" "1 running · 1 ready" "the captain's card counts a second mate's crew"
  page_js "[...document.querySelectorAll('#flModal button[aria-pressed]')].find((b) => /^Firstmate/.test(b.textContent)).click(); return 1" >/dev/null
  assert_contains "$(page_js "return [FmFleet.state.homes.join(), $cap].join('|')")" "main|Filtered out" "with only Firstmate shown, the card does not say nothing is running"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "Muster never calls the fleet quiet when a filter hides its crew"
}

test_page_ship_sails_sky_and_size_follow_the_fleet() {
  local home url out tod
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-sails-$$"
  home=$(deck_home deck-sails 3)
  deck_mate "$TMP_ROOT/deck-sails-mate-1" '[]' || fail "rest mate-1"
  deck_mate "$TMP_ROOT/deck-sails-mate-2" '[{"id":"m2-a","kind":"ship","project":"acme/web","title":"Wait on review","state":"paused","detail":"Waiting on CI"}]' || fail "pause mate-2"
  url=$(deck_open "$home" ship)

  out=$(page_js "const s = (...st) => Deck.sailState(st.map((state) => ({ state }))); return [s('working'), s('blocked', 'done'), s('waiting', 'done'), s('done'), s()].join('|')")
  assert_contains "$out" "full|full|reef|furl|furl" "sails are set while crew run, reefed while they only wait, and furled otherwise"
  out=$(page_js "return [[3, 0], [6, 30], [13, 0], [18, 45], [21, 0]].map(([h, m]) => { const t = Deck.timeOfDay(new Date(2026, 0, 1, h, m)); return t.phase + ':' + t.body; }).join('|')")
  assert_contains "$out" "night:moon|dawn:sun|day:sun|dusk:sun|night:moon" "the sky follows the local hour"

  out=$(deck_geo "[g.sails['mate-0'], g.sails['mate-2'], g.sails['mate-1'] || 'none', g.zones['home:mate-1'], g.resting].join('|')")
  assert_contains "$out" "full|reef|none|wardroom|1" "a working mate sets full sail, a waiting mate reefs, and a mate with no crew sleeps in the wardroom with no mast"
  out=$(page_js "const sc = document.querySelector('#flDeckBand .dk-ship-scene'); return [sc.dataset.sky, sc.dataset.orb, !!sc.querySelector('canvas')].join('|')")
  assert_contains "$out" "$(page_js "const t = Deck.timeOfDay(new Date()); return [t.phase, t.body, true].join('|')" | sed -n 's/^result: "\(.*\)"$/\1/p')" "the ship shows the sky for the browser's local time"

  out=$(chrome-devtools-axi eval "(async () => { const b = document.querySelector('#flDeckBand'); const out = []; for (const w of [1400, 900, 600, 400, 1100, 1400]) { b.style.width = w + 'px'; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); const g = FmFleet.geometry(); out.push(g); } b.style.width = ''; const ks = out.map((g) => g.k); return [ks[3] <= ks[2] && ks[2] <= ks[1] && ks[1] <= ks[4] && ks[4] <= ks[5], ks[0] === ks[5], out.every((g) => Number.isInteger(g.k) && g.k >= 1), out.every((g) => !g.problems.length), out.every((g) => g.scroll[0] === g.scroll[1] && g.scroll[2] === g.scroll[3]), new Set(ks).size > 1].join('|'); })()" 2>&1)
  assert_contains "$out" "true|true|true|true|true|true" "resizing picks the largest whole-pixel scale that holds the whole ship, never scrolls, and returns to the same size"

  for tod in dawn day dusk night; do
    chrome-devtools-axi open "about:blank" >/dev/null 2>&1
    chrome-devtools-axi open "${url}#tod=$tod" >/dev/null 2>&1
    sleep 1.2
    deck_room
    out=$(page_js "const g = FmFleet.geometry(); const sc = document.querySelector('#flDeckBand .dk-ship-scene'); return [sc.dataset.sky, g.problems.length, g.scroll[0] === g.scroll[1] && g.scroll[2] === g.scroll[3] && g.scroll[4] === g.scroll[5]].join('|')")
    assert_contains "$out" "$tod|0|true" "at $tod the ship is whole and in frame with nothing to scroll"
  done

  deck_watch
  deck_mate "$TMP_ROOT/deck-sails-mate-1" '[{"id":"m1-a","kind":"ship","project":"acme/web","title":"Wake up","state":"working","detail":""}]' || fail "wake mate-1"
  sleep 0.4
  page_js "document.querySelector('#flDeckBand').style.width = '700px'; setTimeout(() => { document.querySelector('#flDeckBand').style.width = ''; }, 500); return 1" >/dev/null
  wait_for deck_settled 3 || fail "a waking mate gets a mast: $(deck_geo "JSON.stringify(g)")"
  out=$(deck_geo "[__deck.raised.join(), __deck.struck.join(), g.resting, g.zones['home:mate-1'], __deck.walked > 0, __deck.bad.join()].join('|')")
  assert_contains "$out" "mate-1||0|deck|true|" "a mate whose crew start climbs out of the wardroom over the decks and ladders and its mast is raised whole, even when the band is resized meanwhile"
  deck_watch
  deck_mate "$TMP_ROOT/deck-sails-mate-0" '[]' || fail "rest mate-0"
  wait_for deck_settled 2 || fail "a mate whose crew finish loses its mast"
  out=$(deck_geo "[__deck.raised.join(), __deck.struck.join(), g.zones['home:mate-0'], __deck.walked > 0, __deck.fadeTo - __deck.fadeFrom >= 300, g.fading, __deck.bad.join()].join('|')")
  assert_contains "$out" "|mate-0|wardroom|true|true|0|" "a mate whose crew all finish has its mast struck whole, its crew fade out over a moment rather than vanish, and it walks below to the wardroom"

  chrome-devtools-axi resize 1280 720 >/dev/null 2>&1
  page_js "document.querySelector('#flExpand').click(); return 1" >/dev/null
  sleep 0.5
  page_js "if (document.querySelector('#flModalKey').hidden) document.querySelector('#flKeyBtn').click(); return 1" >/dev/null
  sleep 0.8
  out=$(page_js "const key = document.querySelector('#flModalKey'); const cv = document.querySelector('#flDeckModal canvas.dk-cv'); const g = FmFleet.geometry(); const top = cv.getBoundingClientRect().top + (g.wl + g.top) * g.css; return [key.hidden, top >= key.getBoundingClientRect().bottom, g.problems.length].join('|')")
  assert_contains "$out" "false|true|0" "with the key open the full fleet frames the whole ship below it"
  chrome-devtools-axi press Escape >/dev/null 2>&1

  chrome-devtools-axi open "about:blank" >/dev/null 2>&1
  chrome-devtools-axi open "${url}#motion=reduced&tod=dusk" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens with reduced motion"; }
  sleep 1.5
  deck_room
  deck_watch
  deck_mate "$TMP_ROOT/deck-sails-mate-0" '[{"id":"m0-c","kind":"ship","project":"acme/web","title":"Back to work","state":"working","detail":""}]' || fail "wake mate-0"
  wait_for deck_settled 3 || fail "with reduced motion the mast still appears"
  page_js "FmFleet.resetStats(); return 1" >/dev/null
  sleep 1
  out=$(page_js "const s = FmFleet.stats(); const b = document.querySelector('#flDeckBand'); const sc = b.querySelector('.dk-ship-scene'); return [s.running, s.frames, document.getAnimations().filter((a) => b.contains(a.effect?.target)).length, __deck.raised.length, sc.dataset.sky].join('|')")
  assert_contains "$out" "false|0|0|0|dusk" "reduced motion keeps the sky still and changes the fleet with no mast animation"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the Ship's sails, sky, size and masts follow the fleet"
}

deck_scale() {  # starts recording, on every frame, each scale the ship is drawn at and whether walking mates ever overlap
  page_js "cancelAnimationFrame(window.__ksT); window.__ks = []; window.__met = 0; const f = () => { const g = FmFleet.geometry(); if (g) { if (__ks[__ks.length - 1] !== g.k) __ks.push(g.k); const ws = g.walkers.filter((w) => w.pose !== 'wait'); for (let i = 0; i < ws.length; i++) for (let j = i + 1; j < ws.length; j++) if (Math.abs(ws[i].x - ws[j].x) < 16 && Math.abs(ws[i].y - ws[j].y) < 22) __met++; } window.__ksT = requestAnimationFrame(f); }; f(); return 1" >/dev/null
}

deck_quiet() {  # <mate> <zone>; true once that mate is in that zone and nothing on the ship moves
  deck_geo "g.zones['home:$1'] + ' moving=' + (g.raising.length + g.striking.length + g.walking.length)" | grep -q "$2 moving=0"
}

test_ship_holds_its_scale_through_a_change() {
  local home url out size view w h
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-scale-$$"
  local -x CHROME_DEVTOOLS_AXI_CHROME_ARGS="--force-device-scale-factor=2"
  home=$(deck_home deck-scale 3)
  deck_mate "$TMP_ROOT/deck-scale-mate-2" '[]' || fail "rest mate-2"
  url=$(deck_open "$home" ship)
  for size in modal:1440:900 modal:1920:1080 band:1920:1080 band:900:800 band:1440:900; do
    IFS=: read -r view w h <<<"$size"
    chrome-devtools-axi resize "$w" "$h" >/dev/null 2>&1
    sleep 0.5
    if [ "$view" = modal ]; then page_js "if (!FmFleet.state.modal) document.querySelector('#flExpand').click(); return 1" >/dev/null; else chrome-devtools-axi press Escape >/dev/null 2>&1; fi
    sleep 0.8
    deck_watch
    deck_scale
    # each pair rests one mate before waking the other: published apart, the ship in between is never wider than at either end
    deck_mate "$TMP_ROOT/deck-scale-mate-1" '[]' || fail "rest mate-1"
    deck_mate "$TMP_ROOT/deck-scale-mate-2" '[{"id":"m2-a","kind":"ship","project":"acme/web","title":"Wake up","state":"working","detail":""},{"id":"m2-b","kind":"ship","project":"acme/web","title":"Second job","state":"working","detail":""}]' || fail "wake mate-2"
    wait_for deck_quiet mate-1 wardroom || wait_for deck_quiet mate-1 wardroom || fail "$size: mate-1 goes below and mate-2 comes up: $(deck_geo "JSON.stringify(g.zones)")"
    sleep 1.2
    deck_mate "$TMP_ROOT/deck-scale-mate-2" '[]' || fail "rest mate-2"
    deck_mate "$TMP_ROOT/deck-scale-mate-1" '[{"id":"m1-a","kind":"ship","project":"acme/web","title":"Back again","state":"working","detail":""}]' || fail "wake mate-1"
    wait_for deck_quiet mate-2 wardroom || wait_for deck_quiet mate-2 wardroom || fail "$size: mate-2 goes below and mate-1 comes up"
    sleep 1.2
    out=$(page_js "return [devicePixelRatio, FmFleet.state.modal, __ks.length, __met, __deck.bad.join(), __ks.join('>')].join('|')")
    assert_contains "$out" "2|$([ "$view" = modal ] && echo true || echo false)|1|0||" "at ${w}x$h in the $view view a mate waking and another resting, and back, never change the ship's scale, and walking mates never pass through each other"
  done

  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1
  sleep 0.8
  deck_watch
  page_js "cancelAnimationFrame(window.__ksT); window.__ks = []; const b = document.querySelector('#flDeckBand'); const f = () => { const g = FmFleet.geometry(); if (g) { if (g.raising.length + g.striking.length + g.walking.length && __ks[__ks.length - 1] !== g.k) __ks.push(g.k); if (g.raising.length && !window.__shrink) { let n = 0; window.__shrink = setInterval(() => { b.style.width = (b.getBoundingClientRect().width - 40) + 'px'; if (++n === 12) clearInterval(__shrink); }, 50); } } window.__ksT = requestAnimationFrame(f); }; f(); return 1" >/dev/null
  deck_mate "$TMP_ROOT/deck-scale-mate-2" '[{"id":"m2-c","kind":"ship","project":"acme/web","title":"Up again","state":"working","detail":""}]' || fail "wake mate-2 again"
  deck_mate "$TMP_ROOT/deck-scale-mate-1" '[]' || fail "rest mate-1 again"
  wait_for deck_quiet mate-1 wardroom || wait_for deck_quiet mate-1 wardroom || fail "mate-2 comes up and mate-1 goes below while the band shrinks"
  out=$(page_js "const ks = __ks; return [ks.length > 1, ks.every((k, i) => !i || k < ks[i - 1]), __deck.bad.join(), ks.join('>')].join('|')")
  assert_contains "$out" "true|true||" "shrinking the band while one mast is raised and another struck steps the ship down one scale at a time, never back up"
  page_js "document.querySelector('#flDeckBand').style.width = ''; return 1" >/dev/null
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the Ship holds its scale through every change of fleet and steps only when the room changes"
}

deck_sight() {  # starts recording, on every frame, each scale the ship is drawn at, any mate who drops out of sight, a new mast rising on someone, and mates on the move touching each other or a mate still at their post
  page_js "cancelAnimationFrame(window.__siT); window.__si = { ks: [], gone: [], onMast: 0, met: 0 }; const keys = Object.keys(FmFleet.geometry().zones).filter((k) => /^home:mate-/.test(k)); const near = (a, b) => Math.abs(a.x - b.x) < 18 && Math.abs(a.y - b.y) < 20; const f = () => { const g = FmFleet.geometry(); if (g) { if (__si.ks[__si.ks.length - 1] !== g.k) __si.ks.push(g.k); for (const k of keys) if (!g.zones[k] && !g.walkers.some((w) => w.key === k) && !__si.gone.includes(k)) __si.gone.push(k); const ws = g.walkers.filter((w) => !(w.dir === 'wake' && w.pose === 'wait')); for (let i = 0; i < ws.length; i++) for (let j = i + 1; j < ws.length; j++) if (near(ws[i], ws[j])) __si.met++; for (const m of g.rising) for (const p of [...ws, ...g.mates]) if (p.key !== 'home:' + m.id && p.x + 18 > m.x0 && p.x + 4 < m.x1) __si.onMast++; } window.__siT = requestAnimationFrame(f); }; f(); return 1" >/dev/null
}

test_ship_change_keeps_every_mate_in_sight_and_settles() {
  local home url out view w
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-sight-$$"
  local -x CHROME_DEVTOOLS_AXI_CHROME_ARGS="--force-device-scale-factor=2"
  home=$(deck_home deck-sight 3)
  deck_mate "$TMP_ROOT/deck-sight-mate-2" '[]' || fail "rest mate-2"
  url=$(deck_open "$home" ship)
  chrome-devtools-axi resize 1440 900 >/dev/null 2>&1
  for view in band modal; do
    sleep 0.5
    if [ "$view" = modal ]; then page_js "if (!FmFleet.state.modal) document.querySelector('#flExpand').click(); return 1" >/dev/null; fi
    sleep 1
    deck_watch
    deck_sight
    # mate-1 goes to rest in the berth mate-2 wakes from, as one change of fleet
    if [ "$view" = band ]; then w=2; else w=1; fi
    deck_mate "$TMP_ROOT/deck-sight-mate-$((3 - w))" '[]' || fail "rest a mate"
    deck_mate "$TMP_ROOT/deck-sight-mate-$w" '[{"id":"up-a","kind":"ship","project":"acme/web","title":"Wake up","state":"working","detail":""},{"id":"up-b","kind":"ship","project":"acme/web","title":"Second job","state":"working","detail":""}]' || fail "wake a mate"
    wait_for deck_quiet "mate-$((3 - w))" wardroom || wait_for deck_quiet "mate-$((3 - w))" wardroom || fail "$view: one mate goes below and the other comes up: $(deck_geo "JSON.stringify(g.zones)")"
    out=$(page_js "return [__si.ks.length, __si.gone.join(), __si.met, __si.onMast, __deck.bad.join(), FmFleet.geometry().zones['home:mate-$w']].join('|')")
    assert_contains "$out" "1||0|0||deck" "in the $view view a mate waking while another rests in their berth stays in sight the whole way, no new mast rises on anyone, and no mates on the move touch"
  done

  out=$(chrome-devtools-axi eval "(async () => { const clip = document.querySelector('#flDeckModal .dk-clip'); const holes = () => { const c = clip.getBoundingClientRect(); const rs = [...clip.querySelectorAll('canvas')].map((e) => e.getBoundingClientRect()); const pts = []; for (let i = 0; i <= 10; i++) pts.push([c.left + 1 + (c.width - 2) * i / 10, c.top + 1], [c.left + 1 + (c.width - 2) * i / 10, c.bottom - 1], [c.left + 1, c.top + 1 + (c.height - 2) * i / 10], [c.right - 1, c.top + 1 + (c.height - 2) * i / 10]); return pts.filter(([x, y]) => !rs.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)).length; }; const out = []; for (let n = 0; n < 2; n++) { document.querySelector('#flKeyBtn').click(); await new Promise((r) => requestAnimationFrame(r)); const an = document.getAnimations().filter((a) => clip.contains(a.effect && a.effect.target)); let h = 0; for (const t of [100, 200, 300, 400]) { for (const a of an) { a.pause(); a.currentTime = t; } await new Promise((r) => requestAnimationFrame(r)); h += holes(); } for (const a of an) a.play(); out.push(an.length > 0, h); await new Promise((r) => setTimeout(r, 900)); } return out.join('|'); })()" 2>&1)
  assert_contains "$out" "true|0|true|0" "as the key opens and closes the ship glides to its new place, and any edge the canvas uncovers on the way shows sky and sea, never the page"

  deck_sight
  chrome-devtools-axi eval "(() => { window.__ez = null; (async () => { const sc = document.querySelector('#flDeckModal'); const cv = sc.querySelector('.dk-cv'); const un = sc.querySelector('.dk-under'); const clip = sc.querySelector('.dk-clip'); const t0 = performance.now(); let a = null; while (!a && performance.now() - t0 < 30000) { await new Promise((r) => requestAnimationFrame(r)); a = cv.getAnimations().find((x) => /scale\\(0\\./.test(x.effect.getKeyframes()[0].transform)); } if (!a) { window.__ez = 'no ease'; return; } const an = document.getAnimations().filter((x) => x.effect && sc.contains(x.effect.target)); let holes = 0; let seam = 0; for (const t of [0, 120, 225, 350]) { for (const x of an) { x.pause(); x.currentTime = t; } await new Promise((r) => requestAnimationFrame(r)); await new Promise((r) => requestAnimationFrame(r)); const c = clip.getBoundingClientRect(); const rs = [cv, un].filter((e) => !e.hidden).map((e) => e.getBoundingClientRect()); for (let i = 0; i <= 20; i++) for (const [x, y] of [[c.left + 1 + (c.width - 2) * i / 20, c.top + 1], [c.left + 1 + (c.width - 2) * i / 20, c.bottom - 1], [c.left + 1, c.top + 1 + (c.height - 2) * i / 20], [c.right - 1, c.top + 1 + (c.height - 2) * i / 20]]) if (!rs.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) holes++; if (un.hidden) { seam = -1; continue; } const p = cv.getBoundingClientRect(); const q = un.getBoundingClientRect(); const px = p.width / cv.width; if (Math.abs(q.width / un.width - px) > 0.01) seam += 1000; const ml = Math.round((p.left - q.left) / px); const mt = Math.round((p.top - q.top) / px); const A = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data; const B = un.getContext('2d').getImageData(0, 0, un.width, un.height).data; for (let y = 0; y < cv.height; y++) for (const x of [0, cv.width - 1]) { const i = (y * cv.width + x) * 4; const j = ((y + mt) * un.width + x + ml) * 4; if (A[i] !== B[j] || A[i + 1] !== B[j + 1] || A[i + 2] !== B[j + 2]) seam++; } } for (const x of an) x.play(); window.__ez = [an.length, holes, seam].join('|'); })(); return 1; })()" >/dev/null 2>&1
  deck_mate "$TMP_ROOT/deck-sight-mate-0" '[]' || fail "rest mate-0"
  deck_mate "$TMP_ROOT/deck-sight-mate-1" '[]' || fail "rest mate-1"
  wait_for deck_quiet mate-0 wardroom || wait_for deck_quiet mate-0 wardroom || fail "every mate goes below"
  sleep 1
  out=$(page_js "return String(window.__ez)")
  assert_contains "$out" '\"3|0|0\"' "as the quiet ship eases back up to full scale the sky and sea run on past the growing canvas at its own scale, so the scene stays edge to edge with no seam"
  out=$(page_js "return ['k' + FmFleet.geometry().k, __si.ks.join('>')].join('|')")
  page_js "document.querySelector('#flDeckModal').style.width = (document.querySelector('#flDeckModal').getBoundingClientRect().width - 1) + 'px'; return 1" >/dev/null
  sleep 0.5
  assert_contains "$out" "$(page_js "return 'k' + FmFleet.geometry().k" | grep -o 'k[0-9]*')|" "once every mate has gone below the quiet ship eases back up to the largest scale that fits it, the same scale a fresh fit picks"
  page_js "document.querySelector('#flDeckModal').style.width = ''; return 1" >/dev/null
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "a change of fleet keeps every mate in sight and apart, the key glides with the scene covered, and a quiet ship settles at its full scale with the scene edge to edge"
}

add_reviews() {  # <home>; Q1 question, Q2 review (older), Q3 urgent review, Q4 sign-off, Q5 wait, Q6 legacy record with no kind
  ask "$1" add --kind question --title "Keep the export on?" --option Yes >/dev/null &&
    ask "$1" add --kind review --title "Re-review acme/web 6079" --key web-6079 --requested-by Bob --requested-at 2026-12-01T09:00:00Z \
      --item "acme/web 6079" --item-repo acme/web --item-number 6079 --item-url https://github.com/acme/web/pull/6079 >/dev/null &&
    ask "$1" add --kind review --title "Review TRD ABC-123" --requested-by Alice --urgent "Alice asked for it before Friday" \
      --item "ABC-123 TRD" --item-url https://example.com/abc-123 >/dev/null &&
    ask "$1" add --kind signoff --subject plan --title "One token rule" --item "Token rule plan" --item-path "$1/plan.md" >/dev/null &&
    ask "$1" add --kind wait --title "Carol reviews" --waiting-on Carol >/dev/null || return 1
  jq 'del(.kind) | .id = "Q6" | .n = 6 | .key = "legacy" | .title = "Legacy ask with no kind"' "$1/state/asks/Q1.json" > "$1/state/asks/Q6.json"
}

test_reviews_have_their_own_order_count_and_press_wording() {
  local home url sum code
  home=$(dash_home review-order)
  add_reviews "$home" || fail "add"
  url=$(start "$home") || fail "start: $url"
  sum=$(curl -sf "${url}api/state?view=summary") || fail "GET summary"
  assert_equals '["Q3","Q2"]' "$(jq -c .review <<<"$sum")" "reviews: urgent first, then longest asked"
  assert_equals '["Q4"]' "$(jq -c .signoff <<<"$sum")" "a review is not a sign-off"
  assert_equals '["Q1","Q6"]' "$(jq -c .now <<<"$sum")" "a review is not a question, and a record with no kind still needs an answer"
  assert_equals '{"needs_you":2,"waiting":1,"snoozed":0,"handed_over":0,"review":2,"signoff":1}' "$(jq -c '.counts | {needs_you, waiting, snoozed, handed_over, review, signoff}' <<<"$sum")" "each section has its own count"
  code=$(post "$url" '{"id":"Q2","revision":1,"action":"answer","choice":"Not yet"}')
  assert_equals 200 "$code" "not yet: $(cat "$POST_OUT")"
  assert_equals "sleeping null" "$(field "$home" Q2 '[.status, (.until | tostring)] | join(" ")')" "not yet parks the review with no wake time"
  assert_contains "$(note_text "$home" "$(field "$home" Q2 .answer.note_id)")" \
    "Captain review from the dashboard [web-6079] Q2 acme/web 6079: Not yet" "firstmate reads a review press as a review"
  code=$(post "$url" '{"id":"Q2","revision":2,"action":"wake"}')
  assert_equals "200 open" "$code $(field "$home" Q2 .status)" "a parked review goes back on the list"
  code=$(post "$url" '{"id":"Q3","revision":1,"action":"answer","choice":"Done","note":"posted"}')
  assert_equals 200 "$code" "done: $(cat "$POST_OUT")"
  assert_equals "answered go" "$(field "$home" Q3 '[.status, .items[0].answer.verb] | join(" ")')" "done settles the review"
  sleep 0.5
  assert_not_contains "$(cat "$home/notified" 2>/dev/null)" "ABC-123" "a review never raises a desktop alert"
  pass "reviews have their own order and count, and a press reaches firstmate as a review"
}

test_page_shows_your_queue_with_reviews_first_and_urgent_marked() {
  local home url out
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home review-page)
  add_reviews "$home" || fail "add"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-review-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  out=$(page_eval "document.querySelector('#nowTitle').textContent")
  assert_contains "$out" "2 need your answer" "the answer section counts questions and the record with no kind"
  out=$(page_eval "[...document.querySelectorAll('#soSec .qgroup__t')].map((e) => e.textContent).join(' | ') + ' / ' + [...document.querySelectorAll('#grp-review article.so')].map((e) => e.id).join(',') + ' / ' + [...document.querySelectorAll('#grp-signoff article.so')].map((e) => e.id).join(',')")
  assert_contains "$out" "To review | To sign off / Q3,Q2 / Q4" "your queue holds reviews then sign-offs, urgent first"
  out=$(page_eval "document.querySelector('#Q3 .urgent')?.textContent + ' / ' + document.querySelector('#Q3 .so__who')?.textContent")
  assert_contains "$out" "Urgent / Asked by Alice · Alice asked for it before Friday" "an urgent review says who asked and why it is urgent"
  out=$(page_eval "[...document.querySelectorAll('#Q2 .acts .abtn')].map((b) => b.firstChild.textContent).join(' | ')")
  assert_contains "$out" "Done | Not yet | Not mine" "a review offers done, not yet and not mine"
  out=$(page_eval "document.querySelector('#Q2 .thing a')?.target + ' ' + document.querySelector('#Q2 .thing a')?.rel")
  assert_contains "$out" "_blank noopener" "the review link opens in a new tab"
  out=$(page_eval "document.querySelector('#waits').innerText")
  assert_contains "$out" "Carol" "a wait stays under waiting on others"
  page_eval "[...document.querySelectorAll('#Q3 .acts .abtn')][0].click()" >/dev/null
  sleep 1
  assert_equals "answered go" "$(field "$home" Q3 '[.status, .items[0].answer.verb] | join(" ")')" "pressing done on the page settles the review"
  chrome-devtools-axi stop >/dev/null 2>&1
  pass "the page shows your queue with reviews first and urgent ones marked"
}

test_page_shows_browser_steps_as_do_this_and_commands_as_terminal() {
  local home url out link opts
  command -v chrome-devtools-axi >/dev/null 2>&1 || { pass "skip: chrome-devtools-axi not found"; return 0; }
  home=$(dash_home doth)
  ask "$home" add --kind action --title "Retry the CI job" --place Buildkite --step "Open the build" --step "Press Retry on the failed apply job" --link "Build 9368=https://buildkite.com/acme/web/builds/9368" >/dev/null || fail "add action"
  ask "$home" add --kind command --title "Run the audit" --command "bin/audit.sh --all" --option "I ran it" --option "Don't run it" >/dev/null || fail "add command"
  ask "$home" add --kind command --title "Old prose ask" --command "true" --link "Build=https://buildkite.com/acme/web/builds/1" --option "I ran it" --option "Don't run it" >/dev/null || fail "add legacy"
  jq '.command = "Retry the failed job in the Buildkite UI"' "$home/state/asks/Q3.json" > "$home/state/asks/Q3.tmp" && mv "$home/state/asks/Q3.tmp" "$home/state/asks/Q3.json"
  url=$(start "$home") || fail "start: $url"
  export CHROME_DEVTOOLS_AXI_SESSION="fm-dash-doth-$$"
  chrome-devtools-axi open "$url" >/dev/null 2>&1 || { chrome-devtools-axi stop >/dev/null 2>&1; fail "the page opens in headless Chrome"; }
  sleep 1
  page_eval "document.querySelector('.seg [data-mode=\"all\"]').click()" >/dev/null
  sleep 1
  out=$(page_eval "[...document.querySelectorAll('.q')].map((q) => q.dataset.id + ':' + (q.querySelector('.cmd__h')?.textContent || '').trim().replace(/Open.*/, '') + ':' + [...q.querySelectorAll('.do__steps li')].map((l) => l.textContent).join('/')).join(' | ')")
  opts=$(page_eval "[...document.querySelectorAll('.q')].map((q) => q.dataset.id + '=' + [...q.querySelectorAll('.opt__label')].map((l) => l.textContent).join(',')).join(' | ')")
  link=$(page_eval "['target', 'rel', 'href'].map((n) => document.querySelector('.cmd--do a.btn').getAttribute(n)).join(' ')")
  chrome-devtools-axi stop >/dev/null 2>&1
  assert_contains "$out" "Q1:Do this in Buildkite:Open the build/Press Retry on the failed apply job" "an action card says where and lists its steps"
  assert_contains "$opts" "Q3=Done,Could not do it" "a legacy prose command's answers read like the action form"
  assert_contains "$opts" "Q2=I ran it,Don't run it" "a real command keeps its own answers"
  assert_contains "$link" "_blank noopener https://buildkite.com/acme/web/builds/9368" "the open button opens a new tab without the opener"
  assert_contains "$out" "Q2:Run this in your terminalCopy:" "a real command keeps the terminal card"
  assert_contains "$out" "Q3:Do this in buildkite.com:Retry the failed job in the Buildkite UI" "a legacy prose command renders as a do-this card"
  assert_equals "1" "$(printf '%s' "$out" | grep -o 'Run this in your terminal' | wc -l | tr -d ' ')" "only the real command gets the terminal card"
  pass "browser steps show as do-this cards and only real commands as terminal cards"
}

fm_test_run \
  test_page_shows_browser_steps_as_do_this_and_commands_as_terminal \
  test_page_fleet_band_folds_switches_style_and_expands \
  test_prs_block_shows_your_prs_what_needs_you_and_reviews_asked \
  test_github_off_says_so_and_hides_the_pr_counters \
  test_a_restart_or_a_failed_read_keeps_the_last_known_prs \
  test_a_failed_first_read_still_hides_the_pr_counters \
  test_pr_dismiss_restore_and_send_reach_firstmate_once \
  test_page_pr_rows_dismiss_and_send_in_place \
  test_page_a_dismissed_pr_shows_its_reason \
  test_page_an_open_pr_composer_stays_put_through_a_refresh \
  test_crew_shows_each_workers_stage_last_sign_of_life_and_status_lines \
  test_an_exited_worker_an_open_question_names_waits_on_the_captain \
  test_crew_counts_only_crew_that_need_the_captain \
  test_a_crate_on_the_band_ship_names_its_crew_in_place \
  test_the_stylesheet_uses_only_the_type_tokens \
  test_page_text_uses_only_the_type_tokens \
  test_page_your_move_footer_opens_a_drawer_over_the_pane \
  test_page_a_pr_just_sent_leads_the_drawer \
  test_page_send_can_be_reached_with_the_drawer_open \
  test_page_picking_with_the_drawer_open_leaves_the_send_bar_where_it_is \
  test_page_a_sign_off_button_says_what_it_does_at_1280 \
  test_page_every_closed_row_in_your_move_has_one_shape \
  test_page_the_question_title_has_its_own_line \
  test_page_answering_never_moves_what_is_under_the_pointer \
  test_page_undo_takes_back_the_last_answer_by_mouse_and_keys \
  test_page_the_first_click_below_an_answered_card_lands \
  test_page_typing_a_pr_note_survives_a_live_update \
  test_page_changed_words_after_a_lost_reply_reach_firstmate \
  test_page_closing_a_pr_composer_returns_focus_to_its_button \
  test_page_a_held_card_answered_elsewhere_shows_the_refusal_and_the_hold_lapses \
  test_a_sign_off_a_day_old_raises_one_desktop_nudge \
  test_page_now_fits_one_screen_with_every_sign_off_in_view_and_pr_tabs \
  test_page_every_sign_off_fits_beside_six_questions_and_thirty_prs \
  test_page_a_question_keeps_its_context_beside_nine_sign_offs \
  test_page_rows_never_overlap_and_progress_lines_show_short_links \
  test_page_widgets_move_resize_reset_and_stack_below_1280 \
  test_page_ship_zooms_in_whole_steps_without_moving_the_page \
  test_saved_layouts_load_safely \
  test_page_ship_and_muster_put_the_fleet_on_one_ship \
  test_page_muster_never_calls_a_filtered_fleet_quiet \
  test_ship_layout_holds_together_for_every_fleet \
  test_page_ship_sails_sky_and_size_follow_the_fleet \
  test_ship_holds_its_scale_through_a_change \
  test_ship_change_keeps_every_mate_in_sight_and_settles \
  test_fleet_is_built_from_each_homes_published_summary \
  test_an_idle_mate_stays_on_deck_and_only_a_down_one_greys_out \
  test_reviews_have_their_own_order_count_and_press_wording \
  test_page_shows_your_queue_with_reviews_first_and_urgent_marked \
  test_signoff_press_goes_to_firstmate_per_item_and_settles \
  test_signoff_on_a_held_task_uses_the_hold_intake_once \
  test_a_design_sign_off_press_on_one_option_names_only_that_option \
  test_a_merge_question_releases_its_task_only_on_the_merge_option \
  test_the_server_keeps_serving_while_an_answer_is_delivered \
  test_an_open_branch_sign_off_becomes_a_land_question_once \
  test_a_sign_off_press_shows_sending_at_once_and_sends_once \
  test_signoffs_have_their_own_count_order_and_never_alert \
  test_signoff_row_requests_reach_firstmate_without_answering \
  test_draft_prs_are_off_until_configured \
  test_draft_prs_become_sign_offs_by_stack_on_the_cache \
  test_a_stack_firstmate_filed_is_not_duplicated_and_closed_drafts_close \
  test_an_answered_draft_is_not_filed_again_until_its_head_changes \
  test_signoff_plan_path_opens_from_its_card \
  test_page_shows_the_signoff_section_folds_and_signs_off_one_item \
  test_signoff_media_is_served_from_data_folders_only \
  test_page_shows_signoff_images_inline_and_opens_live_pages \
  test_lifecycle_start_status_url_stop \
  test_state_api_serves_records_holds_and_refuses_foreign_hosts \
  test_events_push_a_new_ask_live \
  test_alerts_fire_for_new_questions_only \
  test_page_answer_reaches_firstmate_and_is_recorded \
  test_multi_select_answer_lists_every_pick \
  test_page_checkboxes_send_several_picks \
  test_page_keeps_a_single_pick_when_the_question_updates \
  test_answers_are_refused_when_unsafe_or_stale \
  test_summary_view_drops_bulk_and_adds_counts_and_order \
  test_herdr_header_answers_are_recorded_via_herdr \
  test_later_defers_and_drop_answers \
  test_held_ask_answers_through_the_hold_intake \
  test_a_released_mate_hold_steers_the_mate_and_leaves_a_receipt \
  test_an_answer_recorded_after_the_delivery_timeout_still_counts \
  test_local_paths_in_an_ask_open_in_their_default_app \
  test_file_chips_in_an_ask_open_when_clicked_in_the_page \
  test_done_feed_and_wait_links \
  test_backlog_and_work_on_this_now \
  test_wake_brings_a_snoozed_ask_back_without_sending \
  test_one_start_request_per_task_and_nudge \
  test_state_passes_option_who_through \
  test_check_and_stop_requests_on_waits \
  test_decide_request_on_a_held_item \
  test_page_shows_who_and_sends_wait_and_decide_requests \
  test_backlog_rows_carry_plain_fields \
  test_backlog_notes_carry_labelled_fields \
  test_close_request_on_a_backlog_item \
  test_done_lines_carry_a_first_sentence \
  test_page_shows_plain_fields_close_and_no_project \
  test_done_feed_hides_tests_and_repeats_and_links_finished_items \
  test_files_the_page_shows_open_without_an_ask \
  test_surface_switch_starts_and_stops_the_server \
  test_internal_host_label_follows_the_private_config
