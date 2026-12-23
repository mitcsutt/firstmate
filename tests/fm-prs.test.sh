#!/usr/bin/env bash
# Behavioral tests for bin/fm-prs.sh.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

SCRIPT="$ROOT/bin/fm-prs.sh"
TMP_ROOT=$(fm_test_tmproot fm-prs-tests)
FAKEBIN=$(fm_fakebin "$TMP_ROOT")
CALLS="$TMP_ROOT/gh-calls"
HOME_DIR="$TMP_ROOT/home"
mkdir -p "$HOME_DIR/state" "$HOME_DIR/data"
command -v jq >/dev/null 2>&1 || fail "these tests run the script's own jq program with the real jq, which was not found"

# The fake gh answers aliased repository queries by the PR number in each alias
# and search queries with the numbers listed in FM_TEST_SEARCH. PR 6 reports
# UNKNOWN mergeability on its first two reads, the second being the one retry.
# FM_TEST_PAGES ("1 2|5|7") answers a search one |-separated page at a time,
# paging by the cursor the previous page returned.
cat > "$FAKEBIN/gh" <<'SH'
#!/usr/bin/env bash
echo "$*" >> "$FM_TEST_CALLS"
[ "$1 $2" = "api graphql" ] || { echo "unexpected gh call: $*" >&2; exit 91; }
query=
for a in "$@"; do case "$a" in query=*) query=${a#query=} ;; esac; done
H=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
OLD=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
# number state draft mergeable mergeState decision reviewsJson requestedCsv rollup author
pr() {
  jq -n --argjson n "$1" --arg st "$2" --arg d "$3" --arg m "$4" --arg ms "$5" --arg dec "$6" \
    --argjson rv "$7" --arg rq "$8" --arg ro "$9" --arg au "${10}" --arg h "$H" '
    {number:$n,title:("PR "+($n|tostring)),url:("https://github.com/o/r/pull/"+($n|tostring)),state:$st,
     baseRefName:"main",headRefName:("fm/pr-"+($n|tostring)),
     isDraft:($d=="true"),createdAt:"2026-11-20T00:00:00Z",updatedAt:"2026-11-30T00:00:00Z",headRefOid:$h,
     mergeable:$m,mergeStateStatus:$ms,reviewDecision:(if $dec=="" then null else $dec end),
     repository:{nameWithOwner:"o/r"},author:{login:$au},assignees:{nodes:[]},
     baseRef:{branchProtectionRule:{requiredApprovingReviewCount:1,requiresCodeOwnerReviews:false}},
     reviewRequests:{nodes:[($rq|split(",")|map(select(.!=""))[]|{asCodeOwner:false,requestedReviewer:{login:.}})]},
     timelineItems:{nodes:[($rq|split(",")|map(select(.!=""))[]|{createdAt:"2026-11-29T00:00:00Z",requestedReviewer:{login:.}})]},
     reviews:{nodes:$rv},
     reviewThreads:{nodes:[]},
     commits:{nodes:[{commit:{parents:{nodes:[{oid:"1111111222222233333333"},{oid:"9999999aaaaaabbbbbbbbb"}]},statusCheckRollup:(if $ro=="" then null else {state:$ro,contexts:{nodes:(if $ro=="FAILURE" then [{__typename:"CheckRun",name:"lint",conclusion:"FAILURE"},{__typename:"CheckRun",name:"unit",conclusion:"SUCCESS"}] else [] end)}} end)}}]}}'
}
rv_old() { echo "[{\"state\":\"CHANGES_REQUESTED\",\"submittedAt\":\"2026-11-25T00:00:00Z\",\"author\":{\"login\":\"$1\"},\"commit\":{\"oid\":\"$OLD\"}}]"; }
rv_head() { echo "[{\"state\":\"CHANGES_REQUESTED\",\"submittedAt\":\"2026-11-25T00:00:00Z\",\"author\":{\"login\":\"$1\"},\"commit\":{\"oid\":\"$H\"}}]"; }
node() {
  case "$1" in
    1) pr 1 OPEN false MERGEABLE CLEAN APPROVED '[{"state":"APPROVED","submittedAt":"2026-11-25T00:00:00Z","author":{"login":"alice"},"commit":{"oid":"x"}}]' "" SUCCESS me ;;
    2) pr 2 OPEN false MERGEABLE BLOCKED CHANGES_REQUESTED "$(rv_old mike)" "" SUCCESS me ;;
    3) pr 3 OPEN false MERGEABLE BLOCKED CHANGES_REQUESTED "$(rv_old mike)" "mike" SUCCESS me ;;
    4) pr 4 OPEN false MERGEABLE BLOCKED CHANGES_REQUESTED "$(rv_head mike)" "" SUCCESS me ;;
    5) pr 5 OPEN true MERGEABLE CLEAN "" '[]' "" "" me ;;
    6) n=$(cat "$FM_TEST_UNKNOWN_COUNT" 2>/dev/null || echo 0); echo $((n + 1)) > "$FM_TEST_UNKNOWN_COUNT"
       pr 6 OPEN false UNKNOWN UNKNOWN "" '[]' "bob" "" me ;;
    7) pr 7 OPEN false CONFLICTING DIRTY "" '[]' "" SUCCESS me ;;
    8) pr 8 OPEN false MERGEABLE UNSTABLE REVIEW_REQUIRED '[]' "carol" FAILURE me ;;
    9) pr 9 MERGED false UNKNOWN UNKNOWN APPROVED '[]' "" SUCCESS me ;;
    10) pr 10 OPEN false MERGEABLE BLOCKED REVIEW_REQUIRED '[]' "" SUCCESS other ;;
    12) pr 12 OPEN false MERGEABLE CLEAN APPROVED '[]' "" SUCCESS me | jq -c '.mergeQueueEntry = {position: 2, state: "QUEUED"}' ;;
    11) pr 11 OPEN true MERGEABLE CLEAN "" '[]' "" "" me \
          | jq -c '.baseRefName = "fm/pr-5" | .reviewThreads.nodes = [{isResolved:false,comments:{nodes:[{author:{login:"bob"}}]}},{isResolved:false,comments:{nodes:[{author:{login:"me"}}]}},{isResolved:true,comments:{nodes:[{author:{login:"carol"}}]}}]' ;;
    *) return 1 ;;
  esac
}
after=
for a in "$@"; do case "$a" in after=*) after=${a#after=} ;; esac; done
if [ -n "${FM_TEST_PAGES+x}" ] && printf '%s' "$query" | grep -q 'search('; then
  IFS='|' read -r -a pages <<< "$FM_TEST_PAGES"
  i=${after:-0}
  more=false; [ $((i + 1)) -lt ${#pages[@]} ] && more=true
  # shellcheck disable=SC2086
  jq -n --argjson nodes "$(for n in ${pages[$i]}; do node "$n"; done | jq -s .)" --argjson more "$more" --arg next "$((i + 1))" \
    '{data:{search:{pageInfo:{hasNextPage:$more,endCursor:$next},nodes:$nodes}}}'
  exit 0
fi
if [ -n "${FM_TEST_SEARCH+x}" ] && printf '%s' "$query" | grep -q 'search('; then
  jq -n --argjson nodes "$(for n in $FM_TEST_SEARCH; do node "$n"; done | jq -s .)" '{data:{search:{nodes:$nodes}}}'
  exit 0
fi
out='{"data":{}}'
for alias in $(printf '%s' "$query" | grep -o 'p[0-9]*:repository([^)]*){pullRequest(number:[0-9]*)' | sed 's/:.*number:/ /; s/)$//; s/ /:/'); do
  a=${alias%%:*}; n=${alias#*:}
  if json=$(node "$n"); then
    out=$(printf '%s' "$out" | jq -c --arg a "$a" --argjson j "$json" '.data[$a]={pullRequest:$j}')
  else
    out=$(printf '%s' "$out" | jq -c --arg a "$a" '.data[$a]={pullRequest:null}')
  fi
done
printf '%s\n' "$out"
SH
chmod +x "$FAKEBIN/gh"

prs() {
  : > "$CALLS"
  rm -f "$TMP_ROOT/unknown-count"
  FM_HOME="$HOME_DIR" FM_PRS_RETRY_SLEEP=0 FM_TEST_CALLS=$CALLS FM_TEST_UNKNOWN_COUNT="$TMP_ROOT/unknown-count" \
    PATH="$FAKEBIN:$PATH" "$SCRIPT" "$@"
}
field() { jq -r "$1" <<<"$2"; }

test_rerequest_needed() {
  local out
  out=$(prs o/r#2 --json) || fail "exited non-zero"
  assert_equals yours "$(field '.prs[0].lane' "$out")" "lane"
  assert_equals mike "$(field '.prs[0].rerequest_needed[0]' "$out")" "reviewer named"
  assert_contains "$(field '.prs[0].why' "$out")" "mike" "why names the reviewer"
  pass "reviewer with changes requested on an older commit and no pending request is flagged"
}

test_rerequest_not_needed() {
  local out
  out=$(prs o/r#3 o/r#4 --json) || fail "exited non-zero"
  assert_equals '[]' "$(field '[.prs[] | select(.number==3) | .rerequest_needed] | .[0] | tojson' "$out")" "already re-requested"
  assert_equals theirs "$(field '.prs[] | select(.number==3) | .lane' "$out")" "re-requested reviewer means waiting"
  assert_equals '[]' "$(field '[.prs[] | select(.number==4) | .rerequest_needed] | .[0] | tojson' "$out")" "review on current head"
  assert_equals yours "$(field '.prs[] | select(.number==4) | .lane' "$out")" "changes on current head stays yours"
  pass "no rerequest flag when re-requested or when the review is on the current head"
}

test_branches_and_commenters_are_reported() {
  local out
  out=$(prs o/r#5 o/r#11 --json) || fail "exited non-zero"
  assert_equals "main fm/pr-5" "$(field '.prs[] | select(.number==5) | [.base, .head_ref] | join(" ")' "$out")" "a PR names its base and head branches"
  assert_equals "fm/pr-5 fm/pr-11" "$(field '.prs[] | select(.number==11) | [.base, .head_ref] | join(" ")' "$out")" "a stacked PR's base is the branch below it"
  assert_equals '["bob"]' "$(field '.prs[] | select(.number==11) | .commenters | tojson' "$out")" "commenters are the others whose comment is last in an open thread"
  assert_equals '[]' "$(field '.prs[] | select(.number==5) | .commenters | tojson' "$out")" "no open threads, no commenters"
  pass "branches and commenters are reported"
}

test_lanes_and_contract() {
  local out
  out=$(prs o/r#1 o/r#5 o/r#7 o/r#8 --json) || fail "exited non-zero"
  assert_equals fm-prs.v1 "$(field .schema "$out")" "schema"
  assert_equals yours "$(field '.prs[] | select(.number==1) | .lane' "$out")" "approved is yours"
  assert_equals later "$(field '.prs[] | select(.number==5) | .lane' "$out")" "draft is later"
  assert_equals yours "$(field '.prs[] | select(.number==7) | .lane' "$out")" "conflict is yours"
  assert_equals conflict "$(field '.prs[] | select(.number==7) | .sync' "$out")" "conflict sync"
  assert_equals yours "$(field '.prs[] | select(.number==8) | .lane' "$out")" "failing checks with no owner is yours"
  assert_equals later "$(field '.prs[-1].lane' "$out")" "later sorts last"
  assert_equals 1 "$(field '.prs[] | select(.number==1) | .approvals.have' "$out")" "approvals have"
  assert_equals 1 "$(field '.prs[] | select(.number==1) | .approvals.required' "$out")" "approvals required"
  assert_equals false "$(field '.prs[] | select(.number==1) | .approvals.codeowner_missing' "$out")" "code owner not missing"
  assert_equals 'lint' "$(field '.prs[] | select(.number==8) | .failing_checks | join(",")' "$out")" "failing check names"
  assert_equals 'carol' "$(field '.prs[] | select(.number==8) | .requested[0].login' "$out")" "requested reviewer"
  assert_equals 'aaaaaaa' "$(field '.prs[0].head' "$out")" "short head"
  assert_equals 'APPROVED CLEAN' "$(field '.prs[] | select(.number==1) | "\(.review_decision) \(.merge_state)"' "$out")" "raw review decision and merge state"
  assert_equals 'REVIEW_REQUIRED UNSTABLE' "$(field '.prs[] | select(.number==8) | "\(.review_decision) \(.merge_state)"' "$out")" "raw states for a PR still needing review"
  assert_equals 'null' "$(field '.prs[] | select(.number==5) | .review_decision' "$out")" "no review decision is null"
  assert_equals '["1111111","9999999"]' "$(field '.prs[0].head_parents | tojson' "$out")" "the head commit's parents"
  assert_equals 'false' "$(field '.prs[] | select(.number==1) | .codeowner_pending' "$out")" "no code owner request outstanding"
  pass "lanes, sorting and the JSON contract fields"
}

test_unknown_retried_once_never_clean() {
  local out
  out=$(prs o/r#6 --json) || fail "exited non-zero"
  assert_equals unknown "$(field '.prs[0].sync' "$out")" "stays unknown"
  assert_equals 2 "$(cat "$TMP_ROOT/unknown-count")" "read twice, no more"
  pass "UNKNOWN mergeability is retried once and never shown as clean"
}

test_merged_explicit_ref_is_later() {
  local out
  out=$(prs o/r#9 --json) || fail "exited non-zero"
  assert_equals later "$(field '.prs[0].lane' "$out")" "merged lane"
  assert_equals merged "$(field '.prs[0].why' "$out")" "merged why"
  pass "a merged explicit PR is reported in later"
}

test_review_source_and_mine() {
  local out
  out=$(FM_TEST_SEARCH="10" prs review --json) || fail "review exited non-zero"
  assert_equals yours "$(field '.prs[0].lane' "$out")" "review lane"
  assert_contains "$(field '.prs[0].why' "$out")" "review requested from you" "review why"
  out=$(FM_TEST_SEARCH="1 5" prs mine --json) || fail "mine exited non-zero"
  assert_equals 2 "$(field '.prs | length' "$out")" "mine count"
  assert_equals mine "$(field .source "$out")" "source"
  pass "review and mine read the search results"
}

test_combined_sources_dedupe() {
  local out
  printf 'pr=https://github.com/o/r/pull/1\n' > "$HOME_DIR/state/task-a.meta"
  out=$(FM_TEST_SEARCH="1 10" prs mine review fleet o/r#1 --json) || fail "combined exited non-zero"
  assert_equals "mine review fleet explicit" "$(field .source "$out")" "source lists the words"
  assert_equals 2 "$(field '.prs | length' "$out")" "deduplicated"
  assert_equals "explicit,fleet,mine,review" "$(field '.prs[] | select(.number==1) | .sources | sort | join(",")' "$out")" "PR 1 sources"
  assert_equals "mine,review" "$(field '.prs[] | select(.number==10) | .sources | sort | join(",")' "$out")" "PR 10 sources"
  rm -f "$HOME_DIR/state/task-a.meta"
  pass "source words combine, deduplicate, and each row lists every source"
}

test_fleet_owner_from_meta_and_secondmate() {
  local out sm="$TMP_ROOT/sm-home"
  mkdir -p "$sm/state"
  printf 'pr=https://github.com/o/r/pull/1\n' > "$HOME_DIR/state/task-a.meta"
  printf 'pr=https://github.com/o/r/pull/7\n' > "$sm/state/task-b.meta"
  printf 'pr=https://github.com/o/r/pull/9\n' > "$sm/state/task-c.meta"
  printf -- '- mate - charter (home: %s; scope: x; projects: ; added 2026-11-02)\n' "$sm" > "$HOME_DIR/data/secondmates.md"
  out=$(prs fleet --json) || fail "fleet exited non-zero"
  assert_equals task-a "$(field '.prs[] | select(.number==1) | .owner' "$out")" "owner from this home"
  assert_equals theirs "$(field '.prs[] | select(.number==1) | .lane' "$out")" "owned PR waits on others"
  assert_equals task-b "$(field '.prs[] | select(.number==7) | .owner' "$out")" "owner from secondmate home"
  assert_equals 0 "$(field '[.prs[] | select(.number==9)] | length' "$out")" "merged PRs dropped from fleet"
  rm -f "$HOME_DIR/state/task-a.meta" "$HOME_DIR/data/secondmates.md"
  pass "fleet reads pr= from this home and registered secondmate homes"
}

test_owner_does_not_hide_rerequest() {
  local out
  printf 'pr=https://github.com/o/r/pull/2\n' > "$HOME_DIR/state/task-r.meta"
  out=$(prs o/r#2 --json) || fail "exited non-zero"
  assert_equals yours "$(field '.prs[0].lane' "$out")" "rerequest wins over owner"
  assert_equals task-r "$(field '.prs[0].owner' "$out")" "owner still shown"
  rm -f "$HOME_DIR/state/task-r.meta"
  pass "a rerequest_needed PR stays in yours even with a live owner"
}

test_lane_filter_toon_and_write() {
  local out written
  out=$(prs o/r#1 o/r#5 --lane later) || fail "lane filter exited non-zero"
  assert_contains "$out" "prs[1]{lane,pr,why,age,sync,checks,owner,url}:" "TOON header"
  assert_contains "$out" "later,r#5,draft" "later row"
  assert_not_contains "$out" "r#1," "other lane filtered"
  written="$TMP_ROOT/out/prs.json"
  prs o/r#1 o/r#5 --lane later --write "$written" >/dev/null || fail "write exited non-zero"
  assert_equals 2 "$(jq '.prs | length' "$written")" "write is unfiltered"
  assert_equals "" "$(find "$TMP_ROOT/out" -name 'prs.json.*')" "no temp file left"
  pass "--lane filters output, --write stores the full JSON atomically"
}

test_errors_continue_and_exit_nonzero() {
  local out rc=0
  out=$(prs o/r#99 garbage o/r#1 --json 2>"$TMP_ROOT/err") || rc=$?
  assert_equals 1 "$rc" "exit code"
  assert_equals 1 "$(field '.prs | length' "$out")" "good PR still reported"
  assert_contains "$(cat "$TMP_ROOT/err")" "o/r#99 error=not-found-or-unreadable" "not found on stderr"
  assert_contains "$(cat "$TMP_ROOT/err")" "garbage error=unrecognised-ref" "bad ref on stderr"
  pass "unreadable refs go to stderr, exit 1, and do not stop later PRs"
}

test_batched_calls() {
  prs o/r#1 o/r#2 o/r#3 o/r#4 o/r#5 --json >/dev/null || fail "exited non-zero"
  assert_equals 1 "$(grep -c "^api graphql" "$CALLS")" "one gh call for five PRs"
  pass "explicit refs are batched into one query"
}

test_stage_and_merge_queue() {
  local out
  out=$(prs o/r#1 o/r#2 o/r#5 o/r#8 o/r#9 o/r#12 --json) || fail "exited non-zero"
  assert_equals approved "$(field '.prs[] | select(.number==1) | .stage' "$out")" "approved stage"
  assert_equals changes "$(field '.prs[] | select(.number==2) | .stage' "$out")" "changes stage"
  assert_equals '["mike"]' "$(field '.prs[] | select(.number==2) | .changes_requested_by | tojson' "$out")" "who asked for changes"
  assert_equals draft "$(field '.prs[] | select(.number==5) | .stage' "$out")" "draft stage"
  assert_equals review "$(field '.prs[] | select(.number==8) | .stage' "$out")" "review stage"
  assert_equals merged "$(field '.prs[] | select(.number==9) | .stage' "$out")" "merged stage"
  assert_equals queue "$(field '.prs[] | select(.number==12) | .stage' "$out")" "merge queue stage"
  assert_equals '{"position":2,"state":"QUEUED"}' "$(field '.prs[] | select(.number==12) | .merge_queue | tojson' "$out")" "merge queue entry"
  assert_equals null "$(field '.prs[] | select(.number==1) | .merge_queue' "$out")" "no entry outside a queue"
  assert_equals '[]' "$(field '.capped | tojson' "$out")" "nothing capped"
  pass "every PR carries its stage, merge-queue entry and who asked for changes"
}

test_search_pages_past_fifty_and_caps() {
  local out err="$TMP_ROOT/page-err"
  out=$(FM_TEST_PAGES="1 2|5|7" prs mine --json 2>"$err") || fail "paged search exited non-zero"
  assert_equals "1,2,5,7" "$(field '[.prs[].number] | sort | map(tostring) | join(",")' "$out")" "every page read"
  assert_equals 3 "$(grep -c 'search(' "$CALLS")" "one call per page"
  assert_equals '[]' "$(field '.capped | tojson' "$out")" "not capped"
  out=$(FM_PRS_MAX_PAGES=2 FM_TEST_PAGES="1 2|5|7" prs mine --json 2>"$err") || fail "capped search exited non-zero"
  assert_equals "1,2,5" "$(field '[.prs[].number] | sort | map(tostring) | join(",")' "$out")" "stops at the page cap"
  assert_equals '["mine"]' "$(field '.capped | tojson' "$out")" "the capped source is named"
  assert_contains "$(cat "$err")" "mine: more than 100 PRs" "cap warned on stderr"
  pass "searches page past 50 PRs and name a source cut at the page cap"
}

test_help_and_usage() {
  local out rc=0
  out=$("$SCRIPT" --help) || fail "--help failed"
  assert_contains "$out" "Usage: fm-prs.sh" "help text"
  "$SCRIPT" >/dev/null 2>&1 || rc=$?
  assert_equals 2 "$rc" "no-arg exit code"
  pass "help and usage"
}

fm_test_run test_rerequest_needed test_rerequest_not_needed test_branches_and_commenters_are_reported test_lanes_and_contract \
  test_unknown_retried_once_never_clean test_merged_explicit_ref_is_later \
  test_review_source_and_mine test_combined_sources_dedupe test_fleet_owner_from_meta_and_secondmate \
  test_owner_does_not_hide_rerequest test_lane_filter_toon_and_write \
  test_errors_continue_and_exit_nonzero test_batched_calls test_stage_and_merge_queue \
  test_search_pages_past_fifty_and_caps test_help_and_usage
