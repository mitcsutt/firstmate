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
printf '#!/usr/bin/env bash\nexit 0\n' >"$TMP_ROOT/hold-always.sh"

make_home() {  # <name>
  local home="$TMP_ROOT/$1"
  mkdir -p "$home/state" "$home/config" "$home/data"
  printf '%s\n' "$home"
}

ask() {  # <home> <args...>
  local home=$1
  shift
  FM_ASK_CAPTAIN_HOLD_BIN="${FM_ASK_CAPTAIN_HOLD_BIN:-$TMP_ROOT/hold-always.sh}" FM_HOME="$home" FM_STATE_OVERRIDE="$home/state" FM_CONFIG_OVERRIDE="$home/config" "$ASK" "$@"
}

field() {  # <home> <id> <jq>
  jq -r "$3" "$1/state/asks/$2.json"
}

test_add_writes_a_complete_record_with_stable_ids() {
  local home out
  home=$(make_home add)
  out=$(ask "$home" add --kind question --title "Merge web 1234?" \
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
  out=$(ask "$home" add --kind question --title "Second") || fail "second add"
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
  out=$(ask "$home" add --kind question --title "Bad link" --link "javascript:alert(1)" 2>&1)
  expect_code 1 "$?" "a non-http link"
  out=$(ask "$home" add --kind question --title "Bad pick" --option a --recommend 3 2>&1)
  expect_code 1 "$?" "a recommend outside the options"
  assert_equals "" "$(find "$home/state/asks" -name 'Q*.json' 2>/dev/null)" "no record from a refused add"
  out=$(ask "$home" add --kind question --title "First real") || fail "add after refusals"
  assert_equals Q1 "$out" "refusals do not consume ids"
  pass "a refused add writes nothing and keeps numbering"
}

test_update_replaces_given_fields_and_bumps_revision() {
  local home
  home=$(make_home update)
  ask "$home" add --kind question --title "Old title" --chip a --chip b --option x --option y >/dev/null || fail "add"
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
  ask "$home" add --kind question --title "Post the reply?" --option "Post it" >/dev/null || fail "add"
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
  assert_equals Q104 "$(ask "$home" add --kind question --title one)" "numbering continues from the floor"
  assert_equals Q105 "$(ask "$home" next-id 50)" "a lower floor never lowers numbering"
  pass "next-id raises the floor only"
}

test_concurrent_adds_get_unique_ids() {
  local home i ids
  home=$(make_home concurrent)
  for i in 1 2 3 4 5 6 7 8; do
    ask "$home" add --kind question --title "parallel $i" >"$home/out.$i" 2>&1 &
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
  ask "$home" add --kind question --title "Plain question" >/dev/null || fail "add Q2"
  assert_equals "null null" "$(field "$home" Q2 '[.next, .checked_at] | map(tostring) | join(" ")')" "new fields default to null"
  pass "waits record next and checked-at"
}

test_option_who_is_recorded_and_validated() {
  local home out
  home=$(make_home who)
  ask "$home" add --kind question --title "Pick a plan" \
    --option "Small fixes only" --who firstmate --detail "opens draft PRs" \
    --option "Hold" --who nobody --option "I post it" --who captain --option "Unsaid" >/dev/null || fail "add"
  assert_equals "firstmate nobody captain null" "$(field "$home" Q1 '[.options[].who | tostring] | join(" ")')" "each option records who acts"
  out=$(ask "$home" add --kind question --title "Bad" --who firstmate 2>&1)
  expect_code 1 "$?" "--who before any --option is refused"
  assert_contains "$out" "--who must follow the --option" "the refusal names the rule"
  out=$(ask "$home" add --kind question --title "Bad" --option X --who someone 2>&1)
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
  assert_equals question "$(ask "$home" add --kind question --title Q --json | jq -r .kind)" "ordinary asks are unchanged"
  assert_equals null "$(ask "$home" show Q4 | jq -r '.items // null | tostring | if . == "null" then "null" else . end')" "an ordinary ask gets no signoff fields"
  pass "signoff records carry subject, items and default actions"
}

test_a_ready_branch_is_a_question_with_landing_first() {
  local home out
  home=$(make_home ready-branch)
  ask "$home" add --ready-branch fm/token-rule --title "Token rule" --task land-it --release >/dev/null || fail "add ready branch"
  assert_equals "question|land-fm-token-rule|Land fm/token-rule on main: Token rule|fm/token-rule|land-it|true" \
    "$(field "$home" Q1 '[.kind, .key, .title, .source_ref, .task, .release] | map(tostring) | join("|")')" "a ready branch files a question titled for the branch"
  assert_equals "Land it on main:go:firstmate Needs changes:changes:firstmate" \
    "$(field "$home" Q1 '[.options[] | "\(.label):\(.verb):\(.who)"] | join(" ")')" "landing comes first, then changes"
  out=$(ask "$home" add --ready-branch fm/x --title X --option Mine 2>&1)
  expect_code 1 "$?" "a ready branch keeps its own options"
  assert_contains "$out" "sets its own options" "the refusal says why"
  out=$(ask "$home" add --ready-branch fm/x --kind signoff --title X 2>&1)
  expect_code 1 "$?" "a ready branch is never filed as another kind"
  out=$(ask "$home" add --ready-branch fm/x 2>&1)
  expect_code 1 "$?" "a ready branch needs a title"
  pass "a ready branch is a question with landing first"
}

test_a_linked_task_must_be_held_for_the_captain() {
  local home out stub
  home=$(make_home held-task)
  stub="$TMP_ROOT/hold-by-id.sh"
  # shellcheck disable=SC2016
  printf '%s\n' '#!/usr/bin/env bash' '[ "$1" = open ] || exit 2' 'case "$2" in acme-web-held) exit 0 ;; acme-web-gone) exit 3 ;; acme-web-broken) exit 2 ;; *) exit 1 ;; esac' >"$stub"
  out=$(FM_ASK_CAPTAIN_HOLD_BIN="$stub" ask "$home" add --kind question --title "Queued" --task acme-web-x 2>&1)
  expect_code 1 "$?" "an ask on a queued task that is not held is refused"
  assert_contains "$out" "not a task held for the captain" "the refusal says the task is not held"
  assert_contains "$out" "fm-captain-hold.sh hold acme-web-x" "the refusal points at the hold command"
  [ ! -e "$home/state/asks/Q1.json" ] || fail "a refused ask leaves no record"
  out=$(FM_ASK_CAPTAIN_HOLD_BIN="$stub" ask "$home" add --kind question --title "Missing" --task acme-web-gone 2>&1)
  expect_code 1 "$?" "an ask on a task that does not exist is refused"
  assert_contains "$out" "does not exist" "the refusal says the task is absent"
  out=$(FM_ASK_CAPTAIN_HOLD_BIN="$stub" ask "$home" add --kind question --title "Unknown" --task acme-web-broken 2>&1)
  expect_code 1 "$?" "an ask is refused when the hold state cannot be read"
  assert_contains "$out" "could not check" "the refusal says the check failed"
  FM_ASK_CAPTAIN_HOLD_BIN="$stub" ask "$home" add --kind question --title "Held" --task acme-web-held >/dev/null \
    || fail "an ask on a held task is accepted"
  FM_ASK_CAPTAIN_HOLD_BIN="$stub" ask "$home" add --kind question --title "Plain note" >/dev/null \
    || fail "an ask with no task needs no hold"
  out=$(FM_ASK_CAPTAIN_HOLD_BIN="$stub" ask "$home" add --kind question --title "Elsewhere" --task acme-web-x --task-home "$TMP_ROOT/mate-a" 2>&1)
  expect_code 1 "$?" "the check follows --task-home"
  assert_contains "$out" "mate-a" "the refusal names the owning home"
  pass "a linked task must be held for the captain"
}

test_the_real_hold_check_refuses_a_task_with_no_backlog_row() {
  local home out
  home=$(make_home real-hold)
  out=$(FM_ASK_CAPTAIN_HOLD_BIN="$ROOT/bin/fm-captain-hold.sh" ask "$home" add --kind question --title "Orphan" --task acme-web-x 2>&1)
  expect_code 1 "$?" "the real hold script refuses a task its home does not hold"
  assert_contains "$out" "fm-captain-hold.sh hold acme-web-x" "the refusal points at the hold command"
  pass "the real hold check refuses a task with no backlog row"
}

test_a_held_task_takes_one_open_ask_at_a_time() {
  local home out
  home=$(make_home one-ask-per-task)
  ask "$home" add --kind question --title "First" --task web-followups >/dev/null || fail "first linked ask"
  out=$(ask "$home" add --kind question --title "Second" --task web-followups 2>&1)
  expect_code 1 "$?" "a second open ask on the same task is refused"
  assert_contains "$out" "Q1 is already open on held task web-followups" "the refusal names the open ask"
  assert_contains "$out" "without --task" "the refusal says how to file it instead"
  [ ! -e "$home/state/asks/Q2.json" ] || fail "a refused add writes no record"
  ask "$home" add --kind question --title "Unlinked" >/dev/null || fail "an unlinked ask is unaffected"
  ask "$home" add --kind question --title "Other task" --task alice-task >/dev/null || fail "another task is unaffected"
  out=$(ask "$home" update Q3 --task web-followups 2>&1)
  expect_code 1 "$?" "linking an existing ask to a task with an open ask is refused"
  ask "$home" update Q1 --title "First, retitled" >/dev/null || fail "updating the linked ask itself still works"
  ask "$home" update Q1 --task web-followups >/dev/null || fail "re-saving its own link still works"
  ask "$home" close Q1 --outcome 'done' >/dev/null || fail "close the first ask"
  ask "$home" add --kind question --title "Second again" --task web-followups >/dev/null \
    || fail "a task can be linked again once its earlier ask is closed"
  pass "a held task takes one open ask at a time"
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

test_add_requires_a_kind_and_each_kind_maps_to_one_section() {
  local home out
  home=$(make_home kinds)
  out=$(ask "$home" add --title "No kind" 2>&1)
  expect_code 1 "$?" "add without --kind"
  assert_contains "$out" "add needs --kind" "the refusal names the missing kind"
  out=$(ask "$home" add --kind nonsense --title X 2>&1)
  expect_code 1 "$?" "an unknown kind"
  assert_contains "$out" "question, command, action, review, signoff, wait" "the refusal lists the kinds"
  out=$(ask "$home" kinds) || fail "kinds"
  assert_equals $'question\tNeeds your answer\ncommand\tNeeds your answer\naction\tNeeds your answer\nreview\tYour queue: To review\nsignoff\tYour queue: To sign off\nwait\tWaiting on others' "$out" "every kind maps to exactly one section"
  assert_equals "" "$(find "$home/state/asks" -name 'Q*.json' 2>/dev/null)" "no record from a refused add"
  pass "add requires a kind, and each kind maps to one section"
}

test_misfiled_asks_are_refused_and_name_the_right_kind() {
  local home out
  home=$(make_home misfile)
  out=$(ask "$home" add --kind question --title "Review TRD ABC-123: sync mode" --option "Reviewed it" 2>&1)
  expect_code 1 "$?" "a review filed as a question"
  assert_contains "$out" "--kind review --requested-by" "the refusal names the review kind"
  out=$(ask "$home" add --kind signoff --title "Look at ABC-124" --item "ABC-124" --option "Re-reviewed it" --verb go 2>&1)
  expect_code 1 "$?" "a review filed as a signoff with subject other"
  out=$(ask "$home" add --kind command --title "Re-review acme/web 12" --command "true" 2>&1)
  expect_code 1 "$?" "a review filed as a command"
  out=$(ask "$home" add --kind wait --title "Draft PRs" --waiting-on "you: review, take out of draft" 2>&1)
  expect_code 1 "$?" "a wait on the captain"
  assert_contains "$out" "names the captain" "the refusal says a wait is on someone else"
  out=$(ask "$home" add --kind question --title "Merge it?" --waiting-on Bob 2>&1)
  expect_code 1 "$?" "a wait field on a question"
  assert_contains "$out" "--waiting-on belongs to a wait" "the refusal names the field's kind"
  out=$(ask "$home" add --kind question --title "Merge it?" --requested-by Bob 2>&1)
  expect_code 1 "$?" "a review field on a question"
  out=$(ask "$home" add --kind question --title "Merge it?" --urgent "Bob is chasing" 2>&1)
  expect_code 1 "$?" "urgent on a question"
  out=$(ask "$home" add --kind review --title "Review TRD ABC-123" 2>&1)
  expect_code 1 "$?" "a review without who asked"
  assert_contains "$out" "--requested-by" "the refusal names the requester"
  assert_equals "" "$(find "$home/state/asks" -name 'Q*.json' 2>/dev/null)" "no misfiled record was written"
  assert_equals Q1 "$(ask "$home" add --kind question --title "Review-lenses: retest the inbox?" --option Yes)" "a name that starts with review- is not a review"
  assert_equals Q2 "$(ask "$home" add --kind signoff --subject pr --title "Review the CSP draft" --item "acme/web 9")" "finished draft PRs are sign-offs whatever the title says"
  assert_equals Q3 "$(ask "$home" add --kind question --title "Review rule names: keep them?" --not-a-review --option Keep)" "--not-a-review lets a title merely name a review"
  ask "$home" add --kind wait --title "Carol's thread" --waiting-on Carol >/dev/null || fail "a wait on someone else"
  out=$(ask "$home" update Q1 --kind review --requested-by Bob 2>&1)
  expect_code 1 "$?" "update never changes the kind"
  assert_contains "$out" "fm-ask.sh reclassify Q1 --kind review" "the refusal points at reclassify"
  out=$(ask "$home" update Q4 --waiting-on "the captain" 2>&1)
  expect_code 1 "$?" "an update cannot point a wait at the captain"
  pass "misfiled asks are refused and the refusal names the right kind"
}

test_review_records_carry_requester_urgency_and_actions() {
  local home out
  home=$(make_home review)
  out=$(ask "$home" add --kind review --title "Review TRD ABC-123" --requested-by Alice --requested-at 2026-12-14T09:00:00Z \
    --urgent "Alice asked for it before Friday" --item "ABC-123 TRD" --item-url https://example.com/abc-123) || fail "add: $out"
  assert_equals "review|Alice|2026-12-14T09:00:00.000Z|Alice asked for it before Friday" "$(field "$home" Q1 '[.kind, .requested_by, .requested_at, .urgent] | join("|")')" "who asked, when, and why it is urgent"
  assert_equals "go:Done hold:Not yet drop:Not mine" "$(field "$home" Q1 '[.options[] | .verb + ":" + .label] | join(" ")')" "a review's three default actions"
  assert_equals "null" "$(field "$home" Q1 '.subject // null | tostring')" "a review has no sign-off subject"
  ask "$home" add --kind review --title "Re-review acme/web 6079" --requested-by Bob --item "acme/web 6079" >/dev/null || fail "add Q2"
  [ "$(field "$home" Q2 .requested_at)" = "$(field "$home" Q2 .created_at)" ] || fail "requested-at defaults to when it was filed"
  ask "$home" update Q1 --not-urgent >/dev/null || fail "clear urgent"
  assert_equals null "$(field "$home" Q1 '.urgent | tostring')" "--not-urgent clears it"
  out=$(ask "$home" answer Q1 --via chat --text "posted" 2>&1)
  expect_code 1 "$?" "a review is answered with one of its actions"
  ask "$home" answer Q2 --via chat --choice "Not yet" >/dev/null || fail "not yet"
  assert_equals "sleeping null" "$(field "$home" Q2 '[.status, (.until | tostring)] | join(" ")')" "not yet parks it with no wake time"
  ask "$home" answer Q1 --via chat --choice Done --text posted >/dev/null || fail "done"
  assert_equals "answered go" "$(field "$home" Q1 '[.status, .items[0].answer.verb] | join(" ")')" "done settles it"
  pass "review records carry who asked, urgency and their own actions"
}

test_legacy_records_without_a_kind_or_new_fields_still_read_and_update() {
  local home out
  home=$(make_home legacy)
  mkdir -p "$home/state/asks"
  ask "$home" add --kind question --title "Template" >/dev/null || fail "template"
  jq 'del(.kind) | .id = "Q2" | .n = 2 | .title = "Old record with no kind"' "$home/state/asks/Q1.json" > "$home/state/asks/Q2.json"
  jq '.id = "Q3" | .n = 3 | .kind = "signoff" | .subject = "other" | .title = "Review TRD ABC-9: old stopgap" | .items = [{"key":"t","label":"TRD","url":null,"path":null,"branch":null,"repo":null,"number":null,"commits":null,"answer":null}] | .options = [{"label":"Reviewed it","detail":null,"who":"captain","recommended":false,"verb":"go"}] | .source = "firstmate" | .source_ref = null' \
    "$home/state/asks/Q1.json" > "$home/state/asks/Q3.json"
  out=$(ask "$home" list) || fail "list"
  assert_contains "$out" "Old record with no kind" "a record with no kind is listed"
  assert_contains "$out" "Review TRD ABC-9" "a legacy stopgap review is listed"
  ask "$home" update Q3 --chip "Jira: Open" >/dev/null || fail "an old record still takes routine updates"
  ask "$home" update Q2 --chip seen >/dev/null || fail "a record with no kind still takes routine updates"
  out=$(ask "$home" update Q3 --title "Review TRD ABC-9: retitled" 2>&1)
  expect_code 1 "$?" "touching what decides the kind runs the misfiling check"
  pass "legacy records without a kind or new fields still read and update"
}

test_reclassify_moves_open_records_and_refuses_as_a_whole() {
  local home out before
  home=$(make_home reclassify)
  mkdir -p "$home/state/asks"
  ask "$home" add --kind question --title "Template" >/dev/null || fail "template"
  # Q2: a review filed as a signoff stopgap; Q3: a question with a link; Q4: a correct wait; Q5: closed.
  jq '.id = "Q2" | .n = 2 | .kind = "signoff" | .subject = "other" | .title = "Review TRD ABC-123: sync" | .items = [{"key":"ABC-123-TRD","label":"ABC-123 TRD","url":"https://example.com/abc-123","path":null,"branch":null,"repo":null,"number":null,"commits":null,"answer":null}] | .options = [{"label":"Reviewed it","detail":"posted","who":"captain","recommended":false,"verb":"go"},{"label":"Not yet","detail":null,"who":"nobody","recommended":false,"verb":"hold"},{"label":"Not mine","detail":null,"who":"nobody","recommended":false,"verb":"drop"}] | .source = "firstmate" | .source_ref = null' \
    "$home/state/asks/Q1.json" > "$home/state/asks/Q2.json"
  ask "$home" add --kind question --title "Look at acme/web 12 for Bob?" --link "acme/web 12=https://github.com/acme/web/pull/12" --option "I'll look" >/dev/null || fail "Q3"
  ask "$home" add --kind wait --title "Erin to publish" --waiting-on Erin >/dev/null || fail "Q4"
  ask "$home" add --kind question --title "Closed one" >/dev/null || fail "Q5"
  ask "$home" close Q5 >/dev/null || fail "close Q5"
  before=$(cat "$home/state/asks/Q2.json")
  out=$(ask "$home" reclassify Q2 Q5 --kind review --requested-by Alice 2>&1)
  expect_code 1 "$?" "one settled id refuses the whole set"
  assert_contains "$out" "Q5 is already closed" "the refusal names the id"
  assert_equals "$before" "$(cat "$home/state/asks/Q2.json")" "nothing is written when any id is refused"
  out=$(ask "$home" reclassify Q2 --kind review 2>&1)
  expect_code 1 "$?" "a review needs who asked"
  ask "$home" reclassify Q2 --kind review --requested-by Alice --urgent "Alice is chasing" >/dev/null || fail "reclassify Q2"
  assert_equals "review|Alice|Alice is chasing|null" "$(field "$home" Q2 '[.kind, .requested_by, .urgent, (.subject // null | tostring)] | join("|")')" "the stopgap becomes a review"
  assert_equals "Reviewed it Not yet Not mine|ABC-123 TRD" "$(field "$home" Q2 '([.options[].label] | join(" ")) + "|" + .items[0].label')" "its own actions and item are kept"
  [ "$(field "$home" Q2 .requested_at)" = "$(field "$home" Q2 .created_at)" ] || fail "requested-at defaults to when it was filed"
  assert_equals 2 "$(field "$home" Q2 .revision)" "reclassify bumps the revision"
  ask "$home" reclassify Q3 --kind review --requested-by Bob >/dev/null || fail "reclassify Q3"
  assert_equals "Done Not yet Not mine|acme/web 12|https://github.com/acme/web/pull/12" "$(field "$home" Q3 '([.options[].label] | join(" ")) + "|" + .items[0].label + "|" + .items[0].url')" "a question gets the review actions and an item from its first link"
  out=$(ask "$home" reclassify Q4 --kind review --requested-by Erin) || fail "reclassify wait"
  assert_equals "review null" "$(field "$home" Q4 '[.kind, (.waiting_on | tostring)] | join(" ")')" "a wait loses its waiting-on"
  out=$(ask "$home" reclassify Q3 --kind wait 2>&1)
  expect_code 1 "$?" "a wait needs who it waits on"
  ask "$home" reclassify Q3 --kind wait --waiting-on Bob >/dev/null || fail "review back to wait"
  assert_equals "wait Bob 0 null" "$(field "$home" Q3 '[.kind, .waiting_on, (.options | length), (.items // null | tostring)] | join(" ")')" "a wait carries no actions or items"
  out=$(ask "$home" reclassify Q2 --kind review --title "Other" 2>&1)
  expect_code 1 "$?" "reclassify changes only the kind"
  pass "reclassify moves open records and refuses as a whole"
}

test_command_asks_must_read_as_runnable_shell_commands() {
  local home out cmd
  home=$(make_home runnable)
  local runnable=(
    'bin/audit.sh' 'true' 'ls' 'make test' 'FOO=bar make test'
    'gh pr view 12 -R acme/web' 'aws s3 ls s3://acme-bucket' 'cd /tmp/x && ls'
    'cat build.log | grep error' 'git push origin main' 'pnpm add -g acme-cli'
    'open https://acme.test/web' 'go test ./...' 'echo "click here"' './deploy.sh --now'
    $'# apply\nnpm run build\nnpm test' 'node -e "console.log(1)"'
  )
  local prose=(
    "Buildkite build 9368: Retry the failed ':kubernetes: runner Apply (ci)' job"
    'Click Retry on the failed job' 'Retry the failed job in the UI'
    'Open the build page and press Retry' 'Go to the Buildkite page'
    'Approve the request in 1Password.' 'Please run the migration'
    'Select the staging stack' 'Sign in to GitHub and approve the app'
  )
  for cmd in "${runnable[@]}"; do
    out=$(ask "$home" add --kind command --title "Run it" --command "$cmd" 2>&1) || fail "a real command is accepted: $cmd: $out"
  done
  for cmd in "${prose[@]}"; do
    out=$(ask "$home" add --kind command --title "Run it" --command "$cmd" 2>&1)
    expect_code 1 "$?" "prose is refused: $cmd"
    assert_contains "$out" "--kind action --place" "the refusal names the action form: $cmd"
    assert_contains "$out" "--step" "the refusal shows the step flag"
  done
  assert_equals "${#runnable[@]}" "$(find "$home/state/asks" -name 'Q*.json' | wc -l | tr -d ' ')" "only the runnable commands were filed"
  pass "command asks must read as runnable shell commands"
}

test_command_asks_refuse_placeholders_and_unqualified_pulumi() {
  local home out cmd
  home=$(make_home lint)
  local refused=(
    'pulumi stack output certArn --stack production'
    'AWS_PROFILE=<your profile> aws s3 ls'
    'echo <1Password item name>'
    'pulumi up --stack acme/web/prod --cwd <dir>'
    'pulumi stack output certArn --stack acme/web/prod'
  )
  for cmd in "${refused[@]}"; do
    out=$(ask "$home" add --kind command --title "Run it" --command "$cmd" 2>&1)
    expect_code 1 "$?" "refused: $cmd"
  done
  out=$(ask "$home" add --kind command --title "Run it" --command 'AWS_PROFILE=<your profile> aws s3 ls' 2>&1)
  assert_contains "$out" "placeholder" "the refusal names the placeholder"
  out=$(ask "$home" add --kind command --title "Run it" --command 'pulumi stack output certArn --stack production' 2>&1)
  assert_contains "$out" "<org>/<project>/<stack>" "the refusal shows the qualified stack form"
  out=$(ask "$home" add --kind command --title "Run it" --command 'pulumi stack output certArn --stack acme/web/prod' 2>&1)
  assert_contains "$out" "--cwd" "reading outputs needs the project directory"
  for cmd in 'pulumi stack output certArn --stack acme/web/prod --cwd infra' 'pulumi whoami' 'cat <in.txt' 'aws s3 ls --profile acme-prod'; do
    out=$(ask "$home" add --kind command --title "Run it" --command "$cmd" 2>&1) || fail "accepted: $cmd: $out"
  done
  out=$(ask "$home" add --kind command --title "Run it" --command 'make test' --expect "all suites pass" --json 2>&1) || fail "expect accepted: $out"
  assert_equals "all suites pass" "$(printf '%s' "$out" | jq -r .expect)" "the expectation is stored on the record"
  out=$(ask "$home" add --kind question --title "Which one" --expect "x" 2>&1)
  expect_code 1 "$?" "--expect belongs to a command ask"
  pass "command asks refuse placeholders and unqualified pulumi"
}

test_action_asks_carry_place_steps_and_a_link() {
  local home out
  home=$(make_home action)
  out=$(ask "$home" add --kind action --title "Retry the CI job" --step "Open the build" 2>&1)
  expect_code 1 "$?" "an action needs a place"
  assert_contains "$out" "--place" "the refusal names the place flag"
  out=$(ask "$home" add --kind action --title "Retry the CI job" --place Buildkite 2>&1)
  expect_code 1 "$?" "an action needs a step"
  assert_contains "$out" "--step" "the refusal names the step flag"
  out=$(ask "$home" add --kind action --title "Retry the CI job" --place Buildkite --step "Open the build" --step "Press Retry on the failed apply job" --link "Build 9368=https://buildkite.com/acme/web/builds/9368") || fail "add action: $out"
  assert_equals "action|Buildkite|2|Press Retry on the failed apply job" "$(field "$home" "$out" '[.kind, .place, (.steps | length), .steps[1]] | join("|")')" "place and steps are stored"
  assert_equals "https://buildkite.com/acme/web/builds/9368" "$(field "$home" "$out" '.links[0].url')" "the first link is the open button"
  assert_equals "Done|Could not do it" "$(field "$home" "$out" '[.options[].label] | join("|")')" "default answers"
  assert_equals "null" "$(field "$home" "$out" '.command | tostring')" "an action has no command"
  out=$(ask "$home" add --kind question --title "Merge it?" --place Buildkite 2>&1)
  expect_code 1 "$?" "an action field on a question"
  assert_contains "$out" "--place belongs to a action" "the refusal names the field's kind"
  out=$(ask "$home" add --kind question --title "Merge it?" --step "Press Retry" 2>&1)
  expect_code 1 "$?" "a step on a question"
  assert_equals "answer" "$(ask "$home" kinds | awk -F'\t' '$1=="action"{print "answer"}')" "action shows in the answer section"
  pass "action asks carry a place, steps and a link"
}

test_reclassify_turns_a_prose_command_into_an_action() {
  local home out
  home=$(make_home action-reclassify)
  mkdir -p "$home/state/asks"
  ask "$home" add --kind command --title "Retry" --command "true" >/dev/null || fail "template"
  jq '.command = "Retry the failed job in the Buildkite UI"' "$home/state/asks/Q1.json" > "$home/state/asks/Q1.tmp" && mv "$home/state/asks/Q1.tmp" "$home/state/asks/Q1.json"
  ask "$home" update Q1 --title "Retry the CI job again" >/dev/null || fail "a legacy prose command still updates"
  out=$(ask "$home" reclassify Q1 --kind action 2>&1)
  expect_code 1 "$?" "an action needs a place"
  ask "$home" reclassify Q1 --kind action --place Buildkite >/dev/null || fail "reclassify to action"
  assert_equals "action|Buildkite|Retry the failed job in the Buildkite UI|null" "$(field "$home" Q1 '[.kind, .place, .steps[0], (.command | tostring)] | join("|")')" "the old prose becomes the first step"
  pass "reclassify turns a prose command into an action"
}

test_design_signoffs_are_validated_when_filed() {
  local home out
  home=$(make_home design)
  mkdir -p "$home/data/mockups"
  out=$(ask "$home" add --kind signoff --subject design --title "Pick a layout" \
    --item "Layout A" --item-path "$home/data/mockups/a/index.html" \
    --item "Notes" --item-path "$home/data/mockups/report.md" \
    --item "Shots" --item-path "$home/data/mockups/shots" 2>&1)
  expect_code 1 "$?" "three path-only items with no link are refused"
  assert_contains "$out" "not an image" "the refusal says the path is not a viewable image"
  out=$(ask "$home" add --kind signoff --subject design --title "Pick a layout" \
    --item "Notes" --item-path "$home/data/mockups/report.md" --item "Layout B" --item-url https://example.com/b 2>&1)
  expect_code 1 "$?" "an item that links a markdown file is refused"
  assert_contains "$out" "markdown" "the refusal names the markdown link"
  out=$(ask "$home" add --kind signoff --subject design --title "Pick a layout" --item "Layout A" --item-url https://example.com/a 2>&1)
  expect_code 1 "$?" "a single design is refused"
  assert_contains "$out" "at least 2" "the refusal says how many are needed"
  out=$(ask "$home" add --kind signoff --subject design --title "Pick a layout" \
    --item "Layout A" --item-url https://example.com/a --item "Layout B" --item-path "$home/data/mockups/b/index.html" 2>&1)
  expect_code 1 "$?" "an html path with no link is refused"
  assert_contains "$out" "not an image" "the refusal says the path must be an image"
  out=$(ask "$home" add --kind signoff --subject design --title "Pick a layout" \
    --item "Layout A" --item-url https://example.com/a --item "Layout B" --item-path /tmp/elsewhere/b.png 2>&1)
  expect_code 1 "$?" "an image outside a served data folder is refused"
  assert_contains "$out" "outside a data folder" "the refusal says where images must live"
  out=$(ask "$home" add --kind signoff --subject design --title "Pick a layout" \
    --item "Layout A" --item-url https://example.com/a --item "Layout B" --item-url https://example.com/b.md 2>&1)
  expect_code 1 "$?" "a url that links a markdown file is refused"
  [ ! -e "$home/state/asks/Q1.json" ] || fail "no refused design sign-off was written"
  out=$(ask "$home" add --kind signoff --subject design --title "Pick a layout" \
    --item "Layout A" --item-url https://example.com/a --item "Layout B" --item-path "$home/data/mockups/b.png") || fail "a valid design sign-off is accepted: $out"
  assert_equals "go hold changes drop" "$(field "$home" "$out" '[.options[].verb] | join(" ")')" "the default actions are kept"
  ask "$home" update "$out" --context "more words" >/dev/null || fail "an unrelated update does not re-run the design check"
  pass "design sign-offs are validated when filed"
}

test_multi_questions_need_two_options_and_only_a_question() {
  local home out
  home=$(make_home multi)
  out=$(ask "$home" add --kind question --multi --title "Which tickets?" \
    --option "Ticket A" --option "Ticket B" --option "Ticket C") || fail "add multi: $out"
  assert_equals true "$(field "$home" "$out" .multi)" "a multi question records multi"
  out=$(ask "$home" add --kind question --title "Which one?" --option A --option B) || fail "add single: $out"
  assert_equals false "$(field "$home" "$out" .multi)" "a plain question is single-pick"
  out=$(ask "$home" add --kind question --multi --title "Which?" --option A 2>&1) && fail "one option cannot be multi"
  assert_contains "$out" "at least two" "the refusal says why"
  out=$(ask "$home" add --kind command --multi --command "echo hi" --title "Run it" 2>&1) && fail "only a question is multi"
  assert_contains "$out" "belongs to a question ask" "multi on another kind is refused"
  ask "$home" reclassify Q1 --kind wait --waiting-on Alice >/dev/null || fail "reclassify"
  assert_equals false "$(field "$home" Q1 .multi)" "leaving the question kind clears multi"
  pass "multi questions need two options and belong to questions"
}

fm_test_run \
  test_multi_questions_need_two_options_and_only_a_question \
  test_design_signoffs_are_validated_when_filed \
  test_a_linked_task_must_be_held_for_the_captain \
  test_the_real_hold_check_refuses_a_task_with_no_backlog_row \
  test_a_held_task_takes_one_open_ask_at_a_time \
  test_command_asks_must_read_as_runnable_shell_commands \
  test_action_asks_carry_place_steps_and_a_link \
  test_command_asks_refuse_placeholders_and_unqualified_pulumi \
  test_reclassify_turns_a_prose_command_into_an_action \
  test_add_requires_a_kind_and_each_kind_maps_to_one_section \
  test_misfiled_asks_are_refused_and_name_the_right_kind \
  test_review_records_carry_requester_urgency_and_actions \
  test_legacy_records_without_a_kind_or_new_fields_still_read_and_update \
  test_reclassify_moves_open_records_and_refuses_as_a_whole \
  test_signoff_records_carry_subject_items_and_default_actions \
  test_a_ready_branch_is_a_question_with_landing_first \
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
