#!/usr/bin/env bash
# Tests for the captain ask records (bin/fm-ask.sh, schema fm-ask.v1) that the
# firstmate dashboard renders.
set -u

# shellcheck source=tests/lib.sh
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v node >/dev/null 2>&1 || { echo "skip: node not found"; exit 0; }
command -v jq >/dev/null 2>&1 || { echo "skip: jq not found"; exit 0; }

ASK="$ROOT/bin/fm-ask.sh"
TMP_ROOT=$(fm_test_tmproot fm-ask)

make_home() {  # <name>
  local home="$TMP_ROOT/$1"
  mkdir -p "$home/state" "$home/config" "$home/data"
  printf '%s\n' "$home"
}

ask() {  # <home> <args...>
  local home=$1
  shift
  FM_HOME="$home" FM_STATE_OVERRIDE="$home/state" FM_CONFIG_OVERRIDE="$home/config" "$ASK" "$@"
}

field() {  # <home> <id> <jq>
  jq -r "$3" "$1/state/asks/$2.json"
}

test_add_writes_a_complete_record_with_stable_ids() {
  local home out
  home=$(make_home add)
  out=$(ask "$home" add --title "Merge web 1234?" \
    --link "web#1234=https://github.com/acme/web/pull/1234" --chip approved --chip "checks green" \
    --since "Alice approved at 09:40" --context $'Ready to merge.\n- one nit fixed' \
    --option "Merge now; firstmate watches the deploy" --detail "Squash-merges; the deploy starts" \
    --option "Wait for Bob" --recommend 1) || fail "add: $out"
  assert_equals Q1 "$out" "the first ask is Q1"
  assert_equals fm-ask.v1 "$(field "$home" Q1 .schema)" "schema"
  assert_equals open "$(field "$home" Q1 .status)" "a new ask is open"
  assert_equals 1 "$(field "$home" Q1 .revision)" "first revision"
  assert_equals merge-web-1234 "$(field "$home" Q1 .key)" "key derives from the title"
  assert_equals "https://github.com/acme/web/pull/1234" "$(field "$home" Q1 '.links[0].url')" "link url"
  assert_equals "web#1234" "$(field "$home" Q1 '.links[0].label')" "link label"
  assert_equals "Squash-merges; the deploy starts" "$(field "$home" Q1 '.options[0].detail')" "option detail"
  assert_equals "true false" "$(field "$home" Q1 '[.options[].recommended] | map(tostring) | join(" ")')" "recommended option"
  out=$(ask "$home" add --title "Second") || fail "second add"
  assert_equals Q2 "$out" "ids increase"
  pass "add writes a complete record with stable ids"
}

test_refused_add_writes_nothing_and_keeps_numbering() {
  local home rc out
  home=$(make_home refuse)
  out=$(ask "$home" add --title "Waiting" --kind wait 2>&1)
  rc=$?
  expect_code 1 "$rc" "a wait without --waiting-on"
  assert_contains "$out" "waiting-on" "the refusal names the missing field"
  out=$(ask "$home" add --title "Bad link" --link "javascript:alert(1)" 2>&1)
  expect_code 1 "$?" "a non-http link"
  out=$(ask "$home" add --title "Bad pick" --option a --recommend 3 2>&1)
  expect_code 1 "$?" "a recommend outside the options"
  assert_equals "" "$(find "$home/state/asks" -name 'Q*.json' 2>/dev/null)" "no record from a refused add"
  out=$(ask "$home" add --title "First real") || fail "add after refusals"
  assert_equals Q1 "$out" "refusals do not consume ids"
  pass "a refused add writes nothing and keeps numbering"
}

test_update_replaces_given_fields_and_bumps_revision() {
  local home
  home=$(make_home update)
  ask "$home" add --title "Old title" --chip a --chip b --option x --option y >/dev/null || fail "add"
  ask "$home" update Q1 --title "New title" --chip c >/dev/null || fail "update"
  assert_equals "New title" "$(field "$home" Q1 .title)" "title replaced"
  assert_equals c "$(field "$home" Q1 '.chips | join(",")')" "a list flag replaces the whole list"
  assert_equals "x,y" "$(field "$home" Q1 '[.options[].label] | join(",")')" "absent fields are kept"
  assert_equals 2 "$(field "$home" Q1 .revision)" "revision bumps"
  pass "update replaces given fields and bumps the revision"
}

test_chat_answer_later_close_and_reopen() {
  local home out
  home=$(make_home lifecycle)
  ask "$home" add --title "Post the reply?" --option "Post it" >/dev/null || fail "add"
  ask "$home" add --title "Run the audit" --kind command --command "bin/audit.sh" >/dev/null || fail "add command"
  ask "$home" add --title "Bob's review" --kind wait --waiting-on Bob >/dev/null || fail "add wait"
  ask "$home" answer Q1 --via chat --choice "Post it" >/dev/null || fail "chat answer"
  assert_equals answered "$(field "$home" Q1 .status)" "answered"
  assert_equals chat "$(field "$home" Q1 .answer.via)" "recorded as a chat answer"
  out=$(ask "$home" answer Q3 --via chat --text "ok" 2>&1)
  expect_code 1 "$?" "a wait has nothing to answer"
  out=$(ask "$home" answer Q2 --text "ok" 2>&1)
  expect_code 1 "$?" "answer needs --via chat"
  ask "$home" later Q2 --until +2h >/dev/null || fail "later"
  assert_equals sleeping "$(field "$home" Q2 .status)" "later sleeps the ask"
  [ -n "$(field "$home" Q2 .until)" ] || fail "later records the wake time"
  out=$(ask "$home" later Q2 --until "tea time" 2>&1)
  expect_code 1 "$?" "an unreadable time is refused"
  ask "$home" close Q1 --outcome "Reply posted" >/dev/null || fail "close"
  assert_equals "closed|Reply posted" "$(field "$home" Q1 '.status + "|" + .outcome')" "closed with outcome"
  out=$(ask "$home" answer Q1 --via chat --text again 2>&1)
  expect_code 1 "$?" "a closed ask cannot be answered"
  ask "$home" reopen Q1 --title "Post the shorter reply?" >/dev/null || fail "reopen"
  assert_equals "open|null|Post the shorter reply?" "$(field "$home" Q1 '.status + "|" + (.answer|tostring) + "|" + .title')" "reopen asks again"
  out=$(ask "$home" list)
  assert_contains "$out" "Q1" "list shows open asks"
  ask "$home" close Q3 >/dev/null || fail "close wait"
  assert_not_contains "$(ask "$home" list)" "Q3" "list hides closed asks"
  assert_contains "$(ask "$home" list --all)" "Q3" "list --all shows closed asks"
  pass "chat answer, later, close and reopen"
}

test_next_id_raises_the_floor_only() {
  local home out
  home=$(make_home floor)
  out=$(ask "$home" next-id 104) || fail "next-id"
  assert_equals Q104 "$out" "floor raised"
  assert_equals Q104 "$(ask "$home" add --title one)" "numbering continues from the floor"
  assert_equals Q105 "$(ask "$home" next-id 50)" "a lower floor never lowers numbering"
  pass "next-id raises the floor only"
}

test_concurrent_adds_get_unique_ids() {
  local home i ids
  home=$(make_home concurrent)
  for i in 1 2 3 4 5 6 7 8; do
    ask "$home" add --title "parallel $i" >"$home/out.$i" 2>&1 &
  done
  wait
  ids=$(cat "$home"/out.* | sort -u | wc -l | tr -d ' ')
  assert_equals 8 "$ids" "eight parallel adds, eight distinct ids"
  assert_equals 8 "$(find "$home/state/asks" -name 'Q*.json' | wc -l | tr -d ' ')" "eight records"
  pass "concurrent adds get unique ids"
}

test_wait_next_and_checked_at_fields() {
  local home out
  home=$(make_home waitfields)
  ask "$home" add --title "Carol reviews" --kind wait --waiting-on Carol \
    --next "Merge card once the thread is resolved" --checked-at 2026-12-08T02:10:00Z >/dev/null || fail "add"
  assert_equals "Merge card once the thread is resolved" "$(field "$home" Q1 .next)" "next is recorded"
  assert_equals 2026-12-08T02:10:00.000Z "$(field "$home" Q1 .checked_at)" "checked-at is stored as ISO"
  ask "$home" update Q1 --checked-at now >/dev/null || fail "update checked-at now"
  [ "$(field "$home" Q1 .checked_at)" != 2026-12-08T02:10:00.000Z ] || fail "now restamps checked-at"
  ask "$home" update Q1 --next "" >/dev/null || fail "clear next"
  assert_equals null "$(field "$home" Q1 .next)" "an empty next clears it"
  out=$(ask "$home" update Q1 --checked-at yesterday 2>&1)
  expect_code 1 "$?" "an unreadable checked-at is refused"
  ask "$home" add --title "Plain question" >/dev/null || fail "add Q2"
  assert_equals "null null" "$(field "$home" Q2 '[.next, .checked_at] | map(tostring) | join(" ")')" "new fields default to null"
  pass "waits record next and checked-at"
}

test_option_who_is_recorded_and_validated() {
  local home out
  home=$(make_home who)
  ask "$home" add --title "Pick a plan" \
    --option "Small fixes only" --who firstmate --detail "opens draft PRs" \
    --option "Hold" --who nobody --option "I post it" --who captain --option "Unsaid" >/dev/null || fail "add"
  assert_equals "firstmate nobody captain null" "$(field "$home" Q1 '[.options[].who | tostring] | join(" ")')" "each option records who acts"
  out=$(ask "$home" add --title "Bad" --who firstmate 2>&1)
  expect_code 1 "$?" "--who before any --option is refused"
  assert_contains "$out" "--who must follow the --option" "the refusal names the rule"
  out=$(ask "$home" add --title "Bad" --option X --who someone 2>&1)
  expect_code 1 "$?" "an unknown who is refused"
  assert_contains "$out" "firstmate, captain or nobody" "the refusal lists the allowed values"
  ask "$home" update Q1 --option "Only one" >/dev/null || fail "update"
  assert_equals null "$(field "$home" Q1 '.options[0].who')" "an option given without --who has who null"
  pass "options record who acts and refuse other values"
}

test_signoff_records_carry_subject_items_and_default_actions() {
  local home out
  home=$(make_home signoff)
  out=$(ask "$home" add --kind signoff --subject pr --title "Page uploads" --source github-drafts --source-ref stack-1 \
    --item "acme-infra 41" --item-repo acme/acme-infra --item-number 41 --item-url https://github.com/acme/acme-infra/pull/41 \
    --item "acme/web 53" --item-repo acme/web --item-number 53) || fail "add: $out"
  assert_equals Q1 "$out" "a signoff takes the next id"
  assert_equals "signoff pr github-drafts stack-1" "$(field "$home" Q1 '[.kind, .subject, .source, .source_ref] | join(" ")')" "kind, subject and source"
  assert_equals "acme/acme-infra#41 acme/web#53" "$(field "$home" Q1 '[.items[].key] | join(" ")')" "item keys default to repo#number"
  assert_equals "go hold changes drop" "$(field "$home" Q1 '[.options[].verb] | join(" ")')" "the four default actions"
  assert_equals "Make it live|Make all {n} live" "$(field "$home" Q1 '.options[0] | [.label, .label_all] | join("|")')" "a stack's go option carries its plural words"
  ask "$home" add --kind signoff --subject branch --title "Token rule" --item fm/token-rule --item-branch fm/token-rule --item-commits 3 >/dev/null || fail "add branch"
  assert_equals "Land it on main|Throw it away…" "$(field "$home" Q2 '[.options[0].label, .options[3].label] | join("|")')" "a branch has its own words"
  assert_equals 3 "$(field "$home" Q2 '.items[0].commits')" "the commit count is recorded"
  ask "$home" add --kind signoff --title "Plain" >/dev/null || fail "add other"
  assert_equals "other [] firstmate" "$(field "$home" Q3 '[.subject, (.items | tostring), .source] | join(" ")')" "defaults when nothing is given"
  out=$(ask "$home" add --kind signoff --subject nonsense --title X 2>&1)
  expect_code 1 "$?" "an unknown subject is refused"
  assert_contains "$out" "subject must be" "the refusal lists the subjects"
  out=$(ask "$home" add --kind signoff --title X --item a --item-url ftp://x 2>&1)
  expect_code 1 "$?" "a non-http item url is refused"
  out=$(ask "$home" add --kind signoff --title X --item a --item-path relative.md 2>&1)
  expect_code 1 "$?" "a relative item path is refused"
  out=$(ask "$home" add --kind signoff --title X --option Only --who firstmate 2>&1)
  expect_code 1 "$?" "your own options need a go verb"
  assert_contains "$out" "needs a go option" "the refusal says why"
  assert_equals question "$(ask "$home" add --title Q --json | jq -r .kind)" "ordinary asks are unchanged"
  assert_equals null "$(ask "$home" show Q4 | jq -r '.items // null | tostring | if . == "null" then "null" else . end')" "an ordinary ask gets no signoff fields"
  pass "signoff records carry subject, items and default actions"
}

test_signoff_answers_per_item_and_settles_when_every_item_has_one() {
  local home out
  home=$(make_home signoff-answer)
  ask "$home" add --kind signoff --subject pr --title "Stack" --item "web 1" --item-repo acme/web --item-number 1 \
    --item "web 2" --item-repo acme/web --item-number 2 --item "web 3" --item-repo acme/web --item-number 3 >/dev/null || fail "add"
  ask "$home" answer Q1 --via chat --choice "Make it live" --item "acme/web#1" --text "first" >/dev/null || fail "answer one item"
  assert_equals "open 2" "$(field "$home" Q1 '[.status, .revision] | join(" ")')" "one answered item leaves the ask open"
  assert_equals "go first" "$(field "$home" Q1 '.items[0].answer | [.verb, .note] | join(" ")')" "the item records its verb and note"
  out=$(ask "$home" answer Q1 --via chat --choice "Make it live" --item "acme/web#1" 2>&1)
  expect_code 1 "$?" "an item cannot be answered twice"
  out=$(ask "$home" answer Q1 --via chat --choice "Not an action" 2>&1)
  expect_code 1 "$?" "an unknown action is refused"
  assert_contains "$out" "not one of Q1's sign-off actions" "the refusal names the rule"
  ask "$home" answer Q1 --via chat --choice "Make it live" >/dev/null || fail "answer the rest"
  assert_equals "answered answer" "$(field "$home" Q1 '[.status, .answer.action] | join(" ")')" "every item answered settles the ask"
  assert_equals "go go go" "$(field "$home" Q1 '[.items[].answer.verb] | join(" ")')" "the press covered the unanswered items"
  assert_equals "" "$(ask "$home" reopen Q1 >/dev/null; field "$home" Q1 '[.items[].answer | select(. != null)] | join("")')" "reopen clears the item answers"
  pass "a signoff is answered per item and settles once every item has an answer"
}

test_signoff_hold_sleeps_without_a_wake_time() {
  local home
  home=$(make_home signoff-hold)
  ask "$home" add --kind signoff --subject plan --title "Plan" --item "Export plan" --item-path /tmp/plan.md >/dev/null || fail "add"
  ask "$home" answer Q1 --via chat --choice "Approve, not yet" >/dev/null || fail "hold"
  assert_equals "sleeping later null" "$(field "$home" Q1 '[.status, .answer.action, (.until | tostring)] | join(" ")')" "hold sleeps with no wake time"
  pass "a held signoff sleeps with no wake time"
}

fm_test_run \
  test_signoff_records_carry_subject_items_and_default_actions \
  test_signoff_answers_per_item_and_settles_when_every_item_has_one \
  test_signoff_hold_sleeps_without_a_wake_time \
  test_option_who_is_recorded_and_validated \
  test_wait_next_and_checked_at_fields \
  test_add_writes_a_complete_record_with_stable_ids \
  test_refused_add_writes_nothing_and_keeps_numbering \
  test_update_replaces_given_fields_and_bumps_revision \
  test_chat_answer_later_close_and_reopen \
  test_next_id_raises_the_floor_only \
  test_concurrent_adds_get_unique_ids
