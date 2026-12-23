#!/usr/bin/env bash
# Behavioral tests for bin/fm-pr-mergeable.sh and bin/fm-pr-mergeable.mjs: the
# periodic check that turns the captain's own mergeable PRs into one merge
# question each and flags PRs whose required reviewers are not requested.
# bin/fm-prs.sh and gh are stubbed; the ask records, the held task and the
# backlog are real.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TMP_ROOT=$(fm_test_tmproot fm-pr-mergeable)
command -v jq >/dev/null 2>&1 || { echo "skip: jq not found"; exit 0; }
command -v node >/dev/null 2>&1 || { echo "skip: node not found"; exit 0; }
command -v tasks-axi >/dev/null 2>&1 || { echo "skip: tasks-axi not found"; exit 0; }

SCRIPT="$ROOT/bin/fm-pr-mergeable.sh"
T0=1800000000

make_home() {  # <name>
  local home="$TMP_ROOT/$1"
  mkdir -p "$home/data" "$home/state" "$home/config" "$home/bin"
  fm_test_tasks_toml "$home/.tasks.toml"
  printf '%s\n' '## In flight' '' '## Queued' '' '## Done' > "$home/data/backlog.md"
  : > "$home/config/pr-mergeable"
  printf '[]\n' > "$home/prs.json"
  cat > "$home/bin/prs" <<'SH'
#!/usr/bin/env bash
echo x >> "$FM_TEST_HOME/prs-calls"
if [ -f "$FM_TEST_HOME/prs-fail" ]; then echo "$(cat "$FM_TEST_HOME/prs-fail")" >&2; exit 1; fi
jq -c '{schema:"fm-prs.v1",prs:.}' "$FM_TEST_HOME/prs.json"
SH
  cat > "$home/bin/gh" <<'SH'
#!/usr/bin/env bash
echo "$*" >> "$FM_TEST_HOME/gh-calls"
case "$*" in
  *--jq\ .default_branch*)
    echo main; exit 0 ;;
  *actions/runs*)
    if [ -f "$FM_TEST_HOME/runs-fail" ]; then echo "gh: boom (HTTP 500)" >&2; exit 1; fi
    if [ -f "$FM_TEST_HOME/runs" ]; then cat "$FM_TEST_HOME/runs"; fi
    exit 0 ;;
  *pulls/*/files*)
    if [ -f "$FM_TEST_HOME/files" ]; then cat "$FM_TEST_HOME/files"; else echo "gh: boom (HTTP 500)" >&2; exit 1; fi
    exit 0 ;;
  *pulls/*/reviews*)
    if [ -f "$FM_TEST_HOME/reviews" ]; then cat "$FM_TEST_HOME/reviews"; else echo "gh: boom (HTTP 500)" >&2; exit 1; fi
    exit 0 ;;
  *memberships/*)
    if [ -f "$FM_TEST_HOME/members-fail" ]; then echo "gh: boom (HTTP 502)" >&2; exit 1; fi
    if all="$*"; printf '%s\n' "${all##*orgs/}" | sed 's#/teams/#/#; s#/memberships/#/#' | grep -qixFf - "$FM_TEST_HOME/members" 2>/dev/null; then echo '{"state":"active"}'; exit 0; fi
    echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  *contents/*)
    if [ -f "$FM_TEST_HOME/codeowners" ]; then cat "$FM_TEST_HOME/codeowners"; else echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
    exit 0 ;;
esac
if [ -f "$FM_TEST_HOME/rules.json" ]; then cat "$FM_TEST_HOME/rules.json"; else echo "[]"; fi
SH
  cat > "$home/bin/reviewers" <<'SH'
#!/usr/bin/env bash
printf 'bob\t3 recent commits\ncarol\t1 recent commit\n'
SH
  chmod +x "$home/bin/prs" "$home/bin/gh" "$home/bin/reviewers"
  printf '%s\n' "$home"
}

# pr <number> [jq filter] -> one fm-prs.v1 row, mergeable by default
pr() {
  jq -nc --argjson n "$1" "{
    lane:\"yours\", pr:(\"web#\(\$n)\"), url:(\"https://github.com/acme/web/pull/\(\$n)\"), title:(\"Change \(\$n)\"),
    author:\"alice\", draft:false, age_days:2, head:\"aaaaaaa\", sync:\"clean\", checks:\"pass\", failing_checks:[],
    review:\"approved\", requested:[], approvals:{have:1,required:null,codeowner_missing:null}, rerequest_needed:[],
    threads_open:0, reply_needed:0, owner:null, repo:\"acme/web\", number:\$n, base:\"main\", head_ref:\"feat-\(\$n)\",
    review_decision:\"APPROVED\", merge_state:\"CLEAN\", head_parents:[\"1111111\"], codeowner_pending:false
  } | ${2:-.}"
}

prs_are() {  # <home> <row>...
  local home=$1
  shift
  printf '%s\n' "$@" | jq -s . > "$home/prs.json"
}

poll() {  # <home> <offset-seconds> [extra env...]; prints wake lines, exit status is the script's
  local home=$1 offset=$2
  shift 2
  env FM_HOME="$home" FM_TEST_HOME="$home" FM_PR_MERGEABLE_NOW=$((T0 + offset)) FM_PR_MERGEABLE_INTERVAL=0 \
    FM_PR_MERGEABLE_PRS="$home/bin/prs" FM_PR_MERGEABLE_GH="$home/bin/gh" FM_PR_MERGEABLE_REVIEWERS="$home/bin/reviewers" \
    "$@" "$SCRIPT" poll
}

asks() {  # <home> <jq filter over the array of records>
  local f
  for f in "$1"/state/asks/Q*.json; do [ -f "$f" ] && cat "$f"; done | jq -s -r "${2:-.}"
}

fmask() { env FM_HOME="$1" "$ROOT/bin/fm-ask.sh" "${@:2}"; }

test_a_mergeable_pr_becomes_one_merge_question_with_a_held_task() {
  local home out
  home=$(make_home mergeable)
  prs_are "$home" "$(pr 12)"
  out=$(poll "$home" 0) || fail "poll failed: $out"
  assert_equals 1 "$(asks "$home" 'length')" "one ask"
  assert_equals "question github-mergeable acme/web#12@aaaaaaa https://github.com/acme/web/pull/12" \
    "$(asks "$home" '.[0] | "\(.kind) \(.source) \(.source_ref) \(.links[0].url)"')" "a question keyed by repo, number and head"
  assert_equals "Merge it|go|firstmate Needs changes|changes|firstmate" \
    "$(asks "$home" '[.[0].options[] | "\(.label)|\(.verb)|\(.who)"] | join(" ")')" "the first option is the merge Firstmate makes"
  assert_equals "answer" "$(node -e 'console.log(require(process.argv[1]).sectionOf(JSON.parse(process.argv[2])))' \
    "$ROOT/bin/fm-dashboard-ui/order.cjs" "$(asks "$home" '.[0] | tojson')")" "it shows under Needs your answer"
  assert_equals "true merge-acme-web-12-aaaaaaa" "$(asks "$home" '.[0] | "\(.release) \(.task)"')" "backed by a released-on-go held task"
  assert_contains "$out" "https://github.com/acme/web/pull/12 is mergeable (aaaaaaa)" "one wake line"
  assert_contains "$(cat "$home/data/backlog.md")" "merge-acme-web-12-aaaaaaa" "the held task is in the backlog"
  assert_contains "$(cat "$home/data/backlog.md")" "hold-kind: captain" "and held for the captain"
  assert_equals "https://github.com/acme/web/pull/12" "$(jq -r .url "$home/data/merge-acme-web-12-aaaaaaa/merge-question.json")" "the sidecar names the PR"
  pass "a mergeable PR becomes one merge question backed by a held task"
}

test_a_failing_deploy_on_main_is_flagged_with_hold_recommended() {
  local home out
  home=$(make_home deployfail)
  printf '%s\t%s\t%s\t%s\t%s\n' 7 Deploy failure https://github.com/acme/web/actions/runs/99 2026-12-23T05:00:00Z \
    7 Deploy success https://github.com/acme/web/actions/runs/50 2026-12-22T05:00:00Z \
    8 CI success https://github.com/acme/web/actions/runs/98 2026-12-23T04:00:00Z > "$home/runs"
  prs_are "$home" "$(pr 12)" "$(pr 13)"
  out=$(poll "$home" 0) || fail "poll failed: $out"
  assert_equals 2 "$(asks "$home" 'length')" "both questions are still filed"
  assert_equals "Hold|hold|true Merge it|go|false Needs changes|changes|false" \
    "$(asks "$home" '[.[0].options[] | "\(.label)|\(.verb)|\(.recommended)"] | join(" ")')" "Hold is first and recommended"
  assert_contains "$(asks "$home" '.[0].context')" "DEPLOY ON MAIN IS FAILING since 2026-12-23 05:00 UTC: https://github.com/acme/web/actions/runs/99" "the warning names the run and start time"
  assert_equals "Deploy on main failing" "$(asks "$home" '.[0].chips[0]')" "a chip marks it"
  assert_equals 1 "$(grep -c 'actions/runs' "$home/gh-calls")" "one runs lookup for two PRs in one repo"
  pass "a failing deploy on main is flagged with Hold recommended"
}

test_a_passing_deploy_or_a_failed_lookup_files_as_before() {
  local home
  home=$(make_home deployok)
  printf '%s\t%s\t%s\t%s\t%s\n' 7 Deploy success https://github.com/acme/web/actions/runs/99 2026-12-23T05:00:00Z > "$home/runs"
  prs_are "$home" "$(pr 12)"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals "Merge it|go" "$(asks "$home" '.[0].options[0] | "\(.label)|\(.verb)"')" "merge stays the first option"
  assert_equals "false" "$(asks "$home" '.[0].context | contains("DEPLOY")')" "no warning when the deploy passes"
  home=$(make_home deployerr)
  : > "$home/runs-fail"
  prs_are "$home" "$(pr 12)"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 1 "$(asks "$home" 'length')" "a lookup error still files the question"
  assert_equals "Merge it" "$(asks "$home" '.[0].options[0].label')" "with merge first"
  assert_contains "$(asks "$home" '.[0].context')" "could not be checked" "and says the deploy could not be checked"
  pass "a passing deploy or a failed lookup files as before"
}

test_a_pr_behind_its_base_is_asked_as_update_then_merge() {
  local home
  home=$(make_home behind)
  prs_are "$home" "$(pr 12 '.sync = "behind" | .merge_state = "BEHIND"')"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals "Update the branch, then merge" "$(asks "$home" '.[0].options[0].label')" "the go button says it updates the branch"
  pass "a PR behind its base is asked as update, then merge"
}

test_answered_threads_do_not_block_but_a_waiting_reviewer_does() {
  local home
  home=$(make_home threads)
  prs_are "$home" "$(pr 12 '.sync = "blocked" | .merge_state = "BLOCKED" | .threads_open = 2 | .reply_needed = 0')"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 1 "$(asks "$home" 'length')" "answered threads: asked"
  assert_contains "$(asks "$home" '.[0].context')" "2 answered review threads are still open" "the question says what is left"
  assert_equals "Merge it once resolved" "$(asks "$home" '.[0].options[0].label')" "the go button says the threads come first"
  home=$(make_home threads-unanswered)
  prs_are "$home" "$(pr 12 '.sync = "blocked" | .merge_state = "BLOCKED" | .threads_open = 2 | .reply_needed = 1')"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "an unanswered thread keeps it out"
  home=$(make_home blocked-no-threads)
  prs_are "$home" "$(pr 12 '.sync = "blocked" | .merge_state = "BLOCKED"')"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "blocked with nothing to resolve is not mergeable"
  pass "answered threads do not block, an unanswered one does"
}

test_a_repo_with_no_required_review_needs_one_approval() {
  local home
  home=$(make_home no-review)
  prs_are "$home" "$(pr 12 '.review_decision = null | .review = "none" | .approvals.have = 0')"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "no approval: not asked"
  prs_are "$home" "$(pr 12 '.review_decision = null | .review = "approved" | .approvals.have = 1')"
  poll "$home" 1 >/dev/null || fail "poll failed"
  assert_equals 1 "$(asks "$home" 'length')" "one approval: asked"
  home=$(make_home no-review-changes)
  prs_are "$home" "$(pr 12 '.review_decision = null | .review = "changes" | .approvals.have = 1')"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "an outstanding change request keeps it out"
  pass "a repo with no required review is asked about only with an approval"
}

test_failing_pending_unapproved_and_draft_prs_are_not_asked() {
  local home
  home=$(make_home not-ready)
  prs_are "$home" \
    "$(pr 1 '.checks = "fail"')" "$(pr 2 '.checks = "pending"')" \
    "$(pr 3 '.review_decision = "REVIEW_REQUIRED" | .review = "pending" | .requested = [{login:"bob",days:1}]')" \
    "$(pr 4 '.draft = true')" "$(pr 5 '.sync = "conflict"')"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "none of them is a merge question"
  pass "failing, pending, unapproved, draft and conflicting PRs are not asked"
}

test_the_same_head_is_asked_once_even_when_checks_flip() {
  local home out
  home=$(make_home dedupe)
  prs_are "$home" "$(pr 12)"
  poll "$home" 0 >/dev/null || fail "poll 1"
  out=$(poll "$home" 1) || fail "poll 2"
  assert_equals "" "$out" "a second read of the same head prints nothing"
  prs_are "$home" "$(pr 12 '.checks = "pending"')"
  poll "$home" 2 >/dev/null || fail "poll 3"
  assert_equals closed "$(asks "$home" '.[0].status')" "a check running closes the question"
  prs_are "$home" "$(pr 12)"
  out=$(poll "$home" 3) || fail "poll 4"
  assert_equals "" "$out" "turning green again at the same head prints nothing"
  assert_equals "1 open" "$(asks "$home" 'length | tostring') $(asks "$home" '.[0].status')" "the same question reopens, no second card"
  pass "the same head is asked once even when checks flip"
}

test_a_new_head_updates_an_unanswered_question_in_place() {
  local home out
  home=$(make_home newhead-open)
  prs_are "$home" "$(pr 12)"
  poll "$home" 0 >/dev/null || fail "poll 1"
  prs_are "$home" "$(pr 12 '.head = "bbbbbbb"')"
  out=$(poll "$home" 1) || fail "poll 2"
  assert_equals "" "$out" "an in-place update does not wake again"
  assert_equals "1 acme/web#12@bbbbbbb" "$(asks "$home" 'length | tostring') $(asks "$home" '.[0].source_ref')" "same card, new head"
  pass "a new head updates an unanswered question in place"
}

test_a_new_head_after_an_answer_asks_again_unless_it_is_only_a_base_merge() {
  local home out
  home=$(make_home newhead-answered)
  prs_are "$home" "$(pr 12)"
  poll "$home" 0 >/dev/null || fail "poll 1"
  fmask "$home" answer Q1 --via chat --choice "Needs changes" >/dev/null || fail "answer Q1"
  prs_are "$home" "$(pr 12 '.head = "bbbbbbb" | .head_parents = ["aaaaaaa","9999999"]')"
  out=$(poll "$home" 1) || fail "poll 2"
  assert_equals "" "$out" "a base-branch merge onto the answered head is not asked again"
  assert_equals 1 "$(asks "$home" 'length')" "still the one record"
  prs_are "$home" "$(pr 12 '.head = "ccccccc" | .head_parents = ["bbbbbbb"]')"
  out=$(poll "$home" 2) || fail "poll 3"
  assert_contains "$out" "is mergeable (ccccccc)" "a real new commit asks again"
  assert_equals "closed open" "$(asks "$home" '.[0].status') $(asks "$home" '.[1].status')" "the answered one is closed and a fresh one is open"
  pass "a new head after an answer asks again unless it is only a base merge"
}

legacy_signoff() {  # <home> <number> <head>
  fmask "$1" add --kind signoff --subject prready --source github-mergeable --source-ref "acme/web#$2" \
    --key "merge-acme/web#$2" --title "Change $2" --item "Change $2" --item-url "https://github.com/acme/web/pull/$2" \
    --item-repo acme/web --item-number "$2" >/dev/null || fail "add legacy sign-off $2"
  jq --arg h "$3" '.items[0].head = $h' "$1/state/asks/Q$(asks "$1" 'length').json" > "$1/q.tmp" \
    && mv "$1/q.tmp" "$1/state/asks/Q$(asks "$1" 'length').json"
}

test_an_open_merge_sign_off_becomes_the_same_question_once() {
  local home out
  home=$(make_home migrate)
  legacy_signoff "$home" 12 aaaaaaa
  legacy_signoff "$home" 13 aaaaaaa
  fmask "$home" answer Q2 --via chat --choice "Looks good, not yet" >/dev/null || fail "hold Q2"
  legacy_signoff "$home" 14 aaaaaaa
  fmask "$home" answer Q3 --via chat --choice "Merge it" >/dev/null || fail "answer Q3"
  prs_are "$home" "$(pr 12)" "$(pr 13)" "$(pr 14)"
  out=$(poll "$home" 0) || fail "poll 1: $out"
  assert_equals "" "$out" "moving it files nothing new"
  assert_equals "3 question acme/web#12@aaaaaaa Merge acme/web#12: Change 12" \
    "$(asks "$home" 'length | tostring') $(asks "$home" '.[0] | "\(.kind) \(.source_ref) \(.title)"')" "the open one becomes a question with the same id"
  assert_equals "Merge it|go Needs changes|changes" "$(asks "$home" '[.[0].options[] | "\(.label)|\(.verb)"] | join(" ")')" "merge first"
  assert_equals "null null" "$(asks "$home" '.[0] | "\(.items) \(.subject)"')" "nothing of the sign-off is left"
  assert_equals "signoff sleeping signoff answered" "$(asks "$home" '"\(.[1].kind) \(.[1].status) \(.[2].kind) \(.[2].status)"')" "held and answered ones stay as they are"
  out=$(poll "$home" 1) || fail "poll 2: $out"
  assert_equals "3 open" "$(asks "$home" 'length | tostring') $(asks "$home" '.[0].status')" "a second run changes nothing"
  pass "an open merge sign-off becomes the same question once"
}

test_filing_the_question_closes_a_stale_wait_for_the_same_pr() {
  local home
  home=$(make_home wait)
  fmask "$home" add --kind wait --title "Waiting on bob" --waiting-on bob --link "PR=https://github.com/acme/web/pull/12" >/dev/null || fail "add wait"
  prs_are "$home" "$(pr 12)"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals "closed" "$(asks "$home" '.[] | select(.kind == "wait") | .status')" "the wait is closed"
  assert_contains "$(asks "$home" '.[] | select(.kind == "wait") | .outcome')" "replaced by Q2" "and says what replaced it"
  pass "filing the question closes a stale wait for the same PR"
}

test_an_open_sign_off_from_another_source_suppresses_the_question() {
  local home
  home=$(make_home other-source)
  fmask "$home" add --kind signoff --subject prready --title "Filed by firstmate" --item "Change 12" --item-url https://github.com/acme/web/pull/12 >/dev/null || fail "add"
  prs_are "$home" "$(pr 12)"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 1 "$(asks "$home" 'length')" "no second card for the same PR"
  pass "an open sign-off from another source suppresses the question"
}

test_a_pr_that_merged_or_stopped_being_mergeable_closes_its_question() {
  local home
  home=$(make_home closes)
  prs_are "$home" "$(pr 12)" "$(pr 13)"
  poll "$home" 0 >/dev/null || fail "poll 1"
  prs_are "$home" "$(pr 12 '.checks = "fail"')"
  poll "$home" 1 >/dev/null || fail "poll 2"
  assert_equals "closed closed" "$(asks "$home" '.[0].status') $(asks "$home" '.[1].status')" "both closed"
  assert_contains "$(asks "$home" '.[0].outcome')" "A check is failing" "the failing PR says why"
  assert_contains "$(asks "$home" '.[1].outcome')" "merged or closed" "the vanished PR says it left GitHub"
  pass "a PR that merged or stopped being mergeable closes its question"
}

test_required_reviewers_not_requested_are_flagged_once() {
  local home out
  home=$(make_home reviewers)
  printf '%s\n' '[{"type":"pull_request","parameters":{"required_approving_review_count":2,"require_code_owner_review":false}}]' > "$home/rules.json"
  prs_are "$home" "$(pr 12 '.review_decision = "REVIEW_REQUIRED" | .review = "pending" | .approvals.have = 1')"
  out=$(poll "$home" 0) || fail "poll failed"
  assert_equals "question" "$(asks "$home" '.[0].kind')" "a question, not a sign-off"
  assert_contains "$(asks "$home" '.[0].title')" "acme/web#12 needs 2 approvals: 1 approved, none requested." "the title says what is missing"
  assert_contains "$(asks "$home" '.[0].context')" "bob, carol" "with read-only reviewer suggestions"
  assert_contains "$out" "needs 2 approvals" "one wake line"
  out=$(poll "$home" 1) || fail "poll 2"
  assert_equals "" "$out" "a second pass does not file it again"
  assert_equals 1 "$(wc -l < "$home/gh-calls" | tr -d ' ')" "the branch rules are read once and cached"
  prs_are "$home" "$(pr 12 '.review_decision = "REVIEW_REQUIRED" | .review = "pending" | .approvals.have = 1 | .requested = [{login:"bob",days:0}]')"
  poll "$home" 2 >/dev/null || fail "poll 3"
  assert_equals closed "$(asks "$home" '.[0].status')" "requesting the reviewer clears the question"
  pass "required reviewers not requested are flagged once"
}

test_review_required_with_nobody_requested_and_no_readable_rule_is_flagged() {
  local home
  home=$(make_home reviewers-unknown)
  prs_are "$home" "$(pr 12 '.review_decision = "REVIEW_REQUIRED" | .review = "pending" | .approvals.have = 0')"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_contains "$(asks "$home" '.[0].title')" "needs a review and nobody is requested" "the unknown-count wording"
  home=$(make_home reviewers-codeowner)
  printf '%s\n' '[{"type":"pull_request","parameters":{"required_approving_review_count":1,"require_code_owner_review":true}}]' > "$home/rules.json"
  printf '%s\n' '# owners' '*.js @acme/web-team' > "$home/codeowners"
  prs_are "$home" "$(pr 12 '.review_decision = "REVIEW_REQUIRED" | .review = "pending" | .approvals.have = 0 | .requested = [{login:"bob",days:0}]')"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_contains "$(asks "$home" '.[0].title')" "no code owner is requested" "a required code owner nobody asked"
  pass "review required with nobody requested, and a missing code owner, are flagged"
}

# codeowners <name> <file content or ->: a repo that requires code owner review, a
# PR with a review required and a bob request but no code owner request
codeowner_home() {
  local home
  home=$(make_home "$1")
  printf '%s\n' '[{"type":"pull_request","parameters":{"required_approving_review_count":1,"require_code_owner_review":true}}]' > "$home/rules.json"
  [ "${2:--}" = "-" ] || printf '%s' "$2" > "$home/codeowners"
  prs_are "$home" "$(pr 12 '.review_decision = "REVIEW_REQUIRED" | .review = "pending" | .approvals.have = 0 | .requested = [{login:"bob",days:0}] | .codeowner_pending = '"${3:-false}")"
  printf '%s\n' "$home"
}

test_a_comment_only_or_missing_codeowners_demands_no_code_owner() {
  local home
  home=$(codeowner_home co-comments $'# Owners go here\n\n   # indented note\n')
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "a comment-only CODEOWNERS asks nothing"
  home=$(codeowner_home co-empty "")
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "an empty CODEOWNERS asks nothing"
  home=$(codeowner_home co-missing -)
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "a missing CODEOWNERS asks nothing"
  pass "a comment-only, empty or missing CODEOWNERS demands no code owner"
}

test_codeowners_with_an_owner_flags_only_until_a_code_owner_is_requested() {
  local home
  home=$(codeowner_home co-owned $'# owners\n*.js @acme/web-team # trailing note\n')
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_contains "$(asks "$home" '.[0].title')" "no code owner is requested" "an owned path with no code owner requested"
  home=$(codeowner_home co-requested $'*.js @acme/web-team\n' true)
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "a requested code owner clears it"
  pass "a CODEOWNERS with an owner flags only until a code owner is requested"
}

# changed <name> <codeowners> <changed files, or - for an unreadable list>
changed_home() {
  local home
  home=$(codeowner_home "$1" "$2")
  [ "$3" = "-" ] || printf '%s\n' "$3" > "$home/files"
  printf '%s\n' "$home"
}

test_code_owner_is_demanded_only_when_a_changed_file_is_owned() {
  local home
  home=$(changed_home co-other-paths $'docs/ @acme/docs-team\n*.rb @acme/ruby-team\n' $'src/app.js\nREADME.md')
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "owners only on other paths ask nothing"
  home=$(changed_home co-owned-file $'docs/ @acme/docs-team\n*.js @acme/web-team\n' $'README.md\nsrc/app.js')
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_contains "$(asks "$home" '.[0].title')" "no code owner is requested" "an owner on a changed file"
  home=$(changed_home co-last-wins $'* @acme/web-team\n/src/\n' $'src/app.js')
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "a later ownerless rule unassigns the file"
  home=$(changed_home co-last-wins-owned $'/src/\n* @acme/web-team\n' $'src/app.js')
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_contains "$(asks "$home" '.[0].title')" "no code owner is requested" "a later owned rule re-assigns the file"
  home=$(changed_home co-unreadable-files $'docs/ @acme/docs-team\n' -)
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_contains "$(asks "$home" '.[0].title')" "no code owner is requested" "an unreadable file list keeps the coarse check"
  pass "a code owner is demanded only when CODEOWNERS owns a changed file"
}

# approved_home <name> <codeowners> <team members file content> [members-fail]: a PR that
# changed only .github/workflows/ci.yml, 1 of 2 approvals in (alice approved), bob requested
approved_home() {
  local home
  home=$(make_home "$1")
  printf '%s\n' '[{"type":"pull_request","parameters":{"required_approving_review_count":2,"require_code_owner_review":true}}]' > "$home/rules.json"
  printf '%s' "$2" > "$home/codeowners"
  printf '%s\n' '.github/workflows/ci.yml' > "$home/files"
  printf 'alice\tAPPROVED\t2026-01-02T00:00:00Z\n' > "$home/reviews"
  printf '%s' "$3" > "$home/members"
  [ -z "${4:-}" ] || : > "$home/members-fail"
  prs_are "$home" "$(pr 12 '.review_decision = "REVIEW_REQUIRED" | .review = "pending" | .approvals.have = 1 | .requested = [{login:"bob",days:0}] | .codeowner_pending = false')"
  printf '%s\n' "$home"
}

test_an_approval_from_an_owning_user_or_team_member_covers_the_code_owner() {
  local home
  home=$(approved_home co-team-member $'/.github/ @acme/platform\n' $'acme/platform/alice\n')
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "an approving member of the owning team covers the code owner"
  home=$(approved_home co-user-owner $'/.github/ @alice\n' "")
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals 0 "$(asks "$home" 'length')" "an approving owning user covers the code owner"
  home=$(approved_home co-not-member $'/.github/ @acme/platform\n' $'acme/platform/carol\n')
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_contains "$(asks "$home" '.[0].title')" "no code owner is requested" "an approver outside the owning team does not cover it"
  home=$(approved_home co-membership-unreadable $'/.github/ @acme/platform\n' "" fail)
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_contains "$(asks "$home" '.[0].title')" "no code owner is requested" "unreadable team membership keeps today's behaviour"
  pass "an approval from an owning user or team member covers the code owner"
}

test_a_github_failure_changes_nothing_and_reports_blindness_twice() {
  local home out
  home=$(make_home blind)
  prs_are "$home" "$(pr 12)"
  poll "$home" 0 >/dev/null || fail "poll 1"
  printf 'HTTP 502 from api.github.com\n' > "$home/prs-fail"
  out=$(poll "$home" 60) || fail "failed read must still exit 0"
  assert_contains "$out" "blind" "the first failure says the check is blind"
  assert_contains "$out" "502" "and names the error"
  assert_equals open "$(asks "$home" '.[0].status')" "the open question is untouched"
  out=$(poll "$home" 1000) || fail "poll 3"
  assert_equals "" "$out" "a repeat failure inside the hour is silent"
  out=$(poll "$home" 4000) || fail "poll 4"
  assert_contains "$out" "still blind after an hour" "an hour later it says so once more"
  out=$(poll "$home" 5000) || fail "poll 5"
  assert_equals "" "$out" "and then stops"
  rm -f "$home/prs-fail"
  prs_are "$home" "$(pr 12 '.checks = "fail"')"
  poll "$home" 6000 >/dev/null || fail "poll 6"
  assert_equals closed "$(asks "$home" '.[0].status')" "a recovered read acts on what it sees"
  printf 'gh: HTTP 401: Bad credentials\n' > "$home/prs-fail"
  home=$(make_home blind-login)
  printf 'gh: HTTP 401: Bad credentials\n' > "$home/prs-fail"
  out=$(poll "$home" 0) || fail "login poll"
  assert_contains "$out" "needs a GitHub login" "an expired login is reported as a needed login"
  pass "a GitHub failure changes nothing and reports blindness twice"
}

test_the_check_reads_once_per_interval_and_is_off_without_its_flag() {
  local home
  home=$(make_home throttle)
  prs_are "$home" "$(pr 12)"
  poll "$home" 0 FM_PR_MERGEABLE_INTERVAL=900 >/dev/null || fail "poll 1"
  poll "$home" 300 FM_PR_MERGEABLE_INTERVAL=900 >/dev/null || fail "poll 2"
  assert_equals 1 "$(wc -l < "$home/prs-calls" | tr -d ' ')" "one read inside the interval"
  poll "$home" 901 FM_PR_MERGEABLE_INTERVAL=900 >/dev/null || fail "poll 3"
  assert_equals 2 "$(wc -l < "$home/prs-calls" | tr -d ' ')" "the next read after it"
  home=$(make_home flag-off)
  rm -f "$home/config/pr-mergeable"
  prs_are "$home" "$(pr 12)"
  poll "$home" 0 >/dev/null || fail "off poll"
  [ ! -e "$home/prs-calls" ] || fail "read GitHub with the flag absent"
  [ ! -e "$home/state/pr-mergeable.json" ] || fail "wrote state with the flag absent"
  pass "the check reads once per interval and is off without its flag"
}

test_arm_binds_a_registered_check_only_with_the_flag() {
  local home
  home=$(make_home arm)
  env FM_HOME="$home" "$SCRIPT" arm >/dev/null || fail "arm failed"
  assert_present "$home/state/pr-mergeable.check.sh" "the check is written"
  assert_present "$home/state/pr-mergeable.check-trust" "and registered"
  rm -f "$home/config/pr-mergeable"
  if env FM_HOME="$home" "$SCRIPT" arm >/dev/null 2>&1; then fail "arm must refuse without the flag"; fi
  pass "arm binds a registered check only with the flag"
}

test_a_hand_filed_question_answered_hold_is_not_asked_again() {
  local home out
  home=$(make_home hand-hold)
  prs_are "$home" "$(pr 7)"
  fmask "$home" add --kind question --title "Merge acme/web#7?" --link "PR=https://github.com/acme/web/pull/7" \
    --option "Merge it" --option "Hold" >/dev/null || fail "add hand-filed question"
  fmask "$home" answer Q1 --via chat --choice "Hold" >/dev/null || fail "answer Q1"
  out=$(poll "$home" 0) || fail "poll failed"
  assert_equals "" "$out" "an answered hand-filed question keeps the PR quiet"
  prs_are "$home" "$(pr 7 '.head = "bbbbbbb" | .head_parents = ["ccccccc"]')"
  out=$(poll "$home" 1) || fail "poll 2 failed"
  assert_equals "1" "$(asks "$home" 'length')" "still only the hand-filed record"
  pass "a hand-filed question answered Hold is not asked again"
}

test_a_check_ask_closed_without_an_answer_stays_closed_until_a_new_head() {
  local home out
  home=$(make_home closed-unanswered)
  prs_are "$home" "$(pr 7 '.head = "abc1234"')"
  poll "$home" 0 >/dev/null || fail "poll 1"
  fmask "$home" close Q1 --outcome "Not for now." >/dev/null || fail "close Q1"
  out=$(poll "$home" 1) || fail "poll 2"
  assert_equals "" "$out" "a closed, unanswered check ask at the same head is not filed again"
  assert_equals "1" "$(asks "$home" 'length')" "no second record"
  prs_are "$home" "$(pr 7 '.head = "def5678" | .head_parents = ["abc1234"]')"
  out=$(poll "$home" 2) || fail "poll 3"
  assert_contains "$out" "is mergeable (def5678)" "a new head asks once"
  out=$(poll "$home" 3) || fail "poll 4"
  assert_equals "" "$out" "and only once"
  assert_equals "2" "$(asks "$home" 'length')" "exactly one new record"
  pass "a check ask closed without an answer stays closed until a new head"
}

test_a_captain_held_backlog_task_naming_the_pr_keeps_it_quiet() {
  local home out
  home=$(make_home held-task)
  prs_are "$home" "$(pr 7)"
  env FM_HOME="$home" "$ROOT/bin/fm-captain-hold.sh" hold alice-web-hold --title "Hold acme web seven" \
    --reason "Waiting on alice before https://github.com/acme/web/pull/7 merges." >/dev/null || fail "hold task"
  out=$(poll "$home" 0) || fail "poll failed"
  assert_equals "" "$out" "a held task naming the PR suppresses the question"
  assert_equals 0 "$(asks "$home" 'length')" "nothing filed"
  home=$(make_home held-task-other)
  prs_are "$home" "$(pr 7)"
  env FM_HOME="$home" "$ROOT/bin/fm-captain-hold.sh" hold alice-web-hold --title "Hold acme web seventy" \
    --reason "Waiting on alice before https://github.com/acme/web/pull/70 merges." >/dev/null || fail "hold other task"
  out=$(poll "$home" 0) || fail "poll 2 failed"
  assert_contains "$out" "pull/7 is mergeable" "a hold on a different PR number does not suppress it"
  pass "a captain-held backlog task naming the PR keeps it quiet"
}

test_prs_in_the_not_mine_list_are_never_filed() {
  local home
  home=$(make_home not-mine)
  printf '%s\n' '# someone else owns these' 'acme/web#7' 'other/*  # a whole org' > "$home/config/pr-not-mine"
  prs_are "$home" "$(pr 7)" "$(pr 8)" "$(pr 9 '.repo = "other/api" | .url = "https://github.com/other/api/pull/9"')"
  poll "$home" 0 >/dev/null || fail "poll failed"
  assert_equals "https://github.com/acme/web/pull/8" "$(asks "$home" '[.[].links[0].url] | join(" ")')" "only the PR not on the list is filed"
  printf '%s\n' 'acme/web' > "$home/config/pr-not-mine"
  prs_are "$home" "$(pr 8)"
  poll "$home" 1 >/dev/null || fail "poll 2 failed"
  assert_equals "closed" "$(asks "$home" '.[0].status')" "listing a PR closes its open question"
  pass "PRs in the not-mine list are never filed"
}

fm_test_run \
  test_a_mergeable_pr_becomes_one_merge_question_with_a_held_task \
  test_a_failing_deploy_on_main_is_flagged_with_hold_recommended \
  test_a_passing_deploy_or_a_failed_lookup_files_as_before \
  test_a_pr_behind_its_base_is_asked_as_update_then_merge \
  test_answered_threads_do_not_block_but_a_waiting_reviewer_does \
  test_a_repo_with_no_required_review_needs_one_approval \
  test_failing_pending_unapproved_and_draft_prs_are_not_asked \
  test_the_same_head_is_asked_once_even_when_checks_flip \
  test_a_new_head_updates_an_unanswered_question_in_place \
  test_a_new_head_after_an_answer_asks_again_unless_it_is_only_a_base_merge \
  test_an_open_merge_sign_off_becomes_the_same_question_once \
  test_filing_the_question_closes_a_stale_wait_for_the_same_pr \
  test_an_open_sign_off_from_another_source_suppresses_the_question \
  test_a_pr_that_merged_or_stopped_being_mergeable_closes_its_question \
  test_required_reviewers_not_requested_are_flagged_once \
  test_review_required_with_nobody_requested_and_no_readable_rule_is_flagged \
  test_a_comment_only_or_missing_codeowners_demands_no_code_owner \
  test_codeowners_with_an_owner_flags_only_until_a_code_owner_is_requested \
  test_code_owner_is_demanded_only_when_a_changed_file_is_owned \
  test_an_approval_from_an_owning_user_or_team_member_covers_the_code_owner \
  test_a_github_failure_changes_nothing_and_reports_blindness_twice \
  test_the_check_reads_once_per_interval_and_is_off_without_its_flag \
  test_arm_binds_a_registered_check_only_with_the_flag \
  test_a_hand_filed_question_answered_hold_is_not_asked_again \
  test_a_check_ask_closed_without_an_answer_stays_closed_until_a_new_head \
  test_a_captain_held_backlog_task_naming_the_pr_keeps_it_quiet \
  test_prs_in_the_not_mine_list_are_never_filed
