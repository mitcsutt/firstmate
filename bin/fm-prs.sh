#!/usr/bin/env bash
# One PR-state command: read GitHub pull requests, sort them into the captain's
# lanes, and optionally write state/prs.json for the Herdr Captain pane.
# Firstmate runs this in the same turn before stating any PR's status.
#
# Read-only: batched `gh api graphql` queries, no writes to GitHub, no per-check
# calls. A PR whose mergeability GitHub has not computed (UNKNOWN) is re-read
# once and, if still unknown, reported as sync=unknown, never as clean.
#
# Usage: fm-prs.sh mine|review|fleet|<pr-url|owner/repo#N>... [options]
#   source words and explicit refs may be combined in one call
#   mine     open PRs authored by the gh user
#   review   open PRs with a review requested from the gh user directly
#   fleet    every pr= recorded in this home's state/*.meta plus each home
#            registered in data/secondmates.md (merged and closed PRs dropped)
#   <ref>    explicit PRs (full github.com URL or owner/repo#N); merged and
#            closed PRs are shown in the later lane
# Options:
#   --lane yours|theirs|later   show only that lane (--write is never filtered)
#   --json                      print the fm-prs.v1 JSON instead of TOON
#   --write <path>              also write the full JSON atomically (temp + mv)
#   --help
#
# Lanes (the dashboard's model):
#   yours   the captain's move: re-request a reviewer, changes requested, reply
#           needed, approved, conflict or failing checks with no live worker,
#           review requested from the captain
#   theirs  waiting on others: a requested reviewer, running checks, or a live
#           firstmate task that owns the PR (owner shown)
#   later   drafts nobody is working, PRs idle 7+ days, merged or closed refs
#
# rerequest_needed: every reviewer whose latest decisive review (approve, request
# changes, dismissed) is CHANGES_REQUESTED, who is not currently in reviewRequests,
# and whose reviewed commit is no longer the PR head (commits were pushed after
# that review). Such a PR is always in yours, why naming the reviewer.
#
# JSON contract (read by the Herdr pane; keep these names):
#   {"schema":"fm-prs.v1","generated_at":ISO8601,"source":"<mode>","prs":[{
#     "lane":"yours|theirs|later","pr":"repo#N","url","title","author","draft":bool,
#     "age_days":int,"head":"sha7","sync":"clean|behind|conflict|blocked|unstable|unknown",
#     "checks":"pass|fail|pending|none","failing_checks":[names],
#     "review":"approved|changes|pending|none",
#     "requested":[{"login","days"}],           # teams appear as team:<slug>
#     "approvals":{"have":int,"required":int|null,"codeowner_missing":bool|null},
#     "rerequest_needed":[logins],"threads_open":int,"reply_needed":int,
#     "assignees":[logins],"owner":"<firstmate task id>"|null,"why":"...",
#     "checked_at":ISO8601,
#     "repo":"owner/repo","number":int,         # repo and number are extras
#     "base":"<base branch>","head_ref":"<head branch>",
#     "commenters":[logins],                    # who left the open threads that need a reply
#     "review_decision":"APPROVED"|"CHANGES_REQUESTED"|"REVIEW_REQUIRED"|null,  # GitHub's own, null when no review is required
#     "merge_state":"CLEAN|BEHIND|BLOCKED|...", # raw mergeStateStatus, "UNKNOWN" when absent
#     "head_parents":[sha7],                    # the head commit's parents (a base-branch merge has two)
#     "codeowner_pending":bool,                 # a code-owner review request is outstanding
#     "stage":"draft|review|changes|approved|queue|merged|closed",  # where the PR is in its life
#     "merge_queue":{"position":int,"state":"QUEUED|AWAITING_CHECKS|..."}|null,  # its merge-queue entry
#     "changes_requested_by":[logins],          # reviewers whose latest decisive review asks for changes
#     "sources":["mine"|"review"|"fleet"|"explicit"]}],
#    "capped":["mine"|"review"]}               # searches cut at FM_PRS_MAX_PAGES pages of 50
# stage: closed or merged for a closed ref, else queue while in a merge queue, then
# draft, then changes or approved from the review, else review.
# The mine and review searches read 50 PRs a page, up to FM_PRS_MAX_PAGES pages
# (default 4); a search with more left is named in "capped" and warned on stderr.
# Source words combine in one call (fm-prs.sh mine review fleet --write PATH);
# a PR found by several is listed once with every source in "sources", and the
# top-level "source" lists the words given, space-separated.
# required and codeowner_missing are null when the branch rule is unreadable.
# reply_needed counts open threads whose last comment is not by the PR author;
# thread counts cover the first 100 threads. Sorted yours, theirs, later; oldest
# first inside a lane. An unreadable ref is reported on stderr and the command
# exits 1 once every ref has been tried. Usage errors exit 2.
# Env: FM_HOME, FM_STATE_OVERRIDE, FM_DATA_OVERRIDE, FM_PRS_RETRY_SLEEP (seconds),
# FM_PRS_MAX_PAGES (search pages per source, default 4).
set -eu

usage() {
  sed -n '2,/^set -eu$/s/^# \{0,1\}//p' "$0" | sed '$d'
}

die() {
  printf 'fm-prs: %s\n' "$*" >&2
  exit 2
}

MODES=() LANE='' JSON=0 WRITE='' REFS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --help | -h) usage; exit 0 ;;
    --json) JSON=1 ;;
    --lane) [ $# -ge 2 ] || die "--lane needs yours|theirs|later"; LANE=$2; shift ;;
    --write) [ $# -ge 2 ] || die "--write needs a path"; WRITE=$2; shift ;;
    --*) die "unknown option: $1" ;;
    mine | review | fleet) MODES+=("$1") ;;
    *) REFS+=("$1") ;;
  esac
  shift
done
[ ${#MODES[@]} -gt 0 ] || [ ${#REFS[@]} -gt 0 ] || die "usage: fm-prs.sh mine|review|fleet|<pr-url|owner/repo#N>... [--lane L] [--json] [--write PATH]"
case "$LANE" in '' | yours | theirs | later) ;; *) die "--lane must be yours, theirs or later" ;; esac
[ ${#REFS[@]} -eq 0 ] || MODES+=(explicit)
SOURCE="${MODES[*]}"
command -v gh >/dev/null 2>&1 || die "gh is required"
command -v jq >/dev/null 2>&1 || die "jq is required"

FM_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
FM_HOME="${FM_HOME:-$FM_ROOT}"
STATE="${FM_STATE_OVERRIDE:-$FM_HOME/state}"
DATA="${FM_DATA_OVERRIDE:-$FM_HOME/data}"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
ERRFILE=$(mktemp "${TMPDIR:-/tmp}/fm-prs-err.XXXXXX")
CAPFILE=$(mktemp "${TMPDIR:-/tmp}/fm-prs-cap.XXXXXX")
trap 'rm -f "$ERRFILE" "$CAPFILE"' EXIT
STATUS=0
fail_ref() {
  printf 'fm-prs: %s\n' "$*" >&2
  printf x >> "$ERRFILE"
}

# --- owners: pr= lines in this home's and each secondmate home's task meta ----
homes_state=("$STATE")
if [ -r "$DATA/secondmates.md" ]; then
  while IFS= read -r h; do
    [ -d "$h/state" ] && homes_state+=("$h/state")
  done < <(grep -o '(home: [^;)]*' "$DATA/secondmates.md" | sed 's/^(home: //')
fi
OWNERS='{}'
FLEET_REFS=()
for sd in "${homes_state[@]}"; do
  for meta in "$sd"/*.meta; do
    [ -f "$meta" ] || continue
    id=$(basename "$meta" .meta)
    while IFS= read -r url; do
      [[ "$url" =~ ^https://github\.com/([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+)/pull/([1-9][0-9]*)$ ]] || continue
      OWNERS=$(printf '%s' "$OWNERS" | jq -c --arg u "$url" --arg i "$id" '. + {($u): $i}')
      FLEET_REFS+=("${BASH_REMATCH[1]}/${BASH_REMATCH[2]}#${BASH_REMATCH[3]}")
    done < <(sed -n 's/^pr=//p' "$meta" | tail -1)
  done
done

# --- GraphQL -------------------------------------------------------------------
# shellcheck disable=SC2016
FIELDS='number title url state isDraft createdAt updatedAt headRefOid baseRefName headRefName mergeable mergeStateStatus reviewDecision
mergeQueueEntry{position state}
repository{nameWithOwner} author{login} assignees(first:10){nodes{login}}
baseRef{branchProtectionRule{requiredApprovingReviewCount requiresCodeOwnerReviews}}
reviewRequests(first:20){nodes{asCodeOwner requestedReviewer{... on User{login} ... on Team{slug}}}}
timelineItems(last:50,itemTypes:[REVIEW_REQUESTED_EVENT]){nodes{... on ReviewRequestedEvent{createdAt requestedReviewer{... on User{login} ... on Team{slug}}}}}
reviews(last:100){nodes{state submittedAt author{login} commit{oid}}}
reviewThreads(first:100){nodes{isResolved comments(last:1){nodes{author{login}}}}}
commits(last:1){nodes{commit{parents(first:2){nodes{oid}} statusCheckRollup{state contexts(first:100){nodes{__typename
... on CheckRun{name conclusion} ... on StatusContext{context state}}}}}}}'

# Prints a JSON array of PR objects for the given owner/repo#N refs; refs GitHub
# cannot return are reported on stderr and set STATUS=1.
fetch_refs() {
  local q i ref alias raw nodes
  local -a batch
  while [ $# -gt 0 ]; do
    batch=("${@:1:8}")
    shift "${#batch[@]}"
    q='query{' i=0
    for ref in "${batch[@]}"; do
      local o=${ref%%/*} rest=${ref#*/}
      q+="p$i:repository(owner:\"$o\",name:\"${rest%#*}\"){pullRequest(number:${rest#*#}){$FIELDS}} "
      i=$((i + 1))
    done
    q+='}'
    raw=$(gh api graphql -f query="$q" 2>/dev/null || true)
    i=0
    for ref in "${batch[@]}"; do
      alias="p$i"
      nodes=$(printf '%s' "$raw" | jq -c --arg a "$alias" '.data[$a].pullRequest // empty' 2>/dev/null || true)
      if [ -n "$nodes" ]; then
        printf '%s\n' "$nodes"
      else
        fail_ref "$ref error=not-found-or-unreadable"
      fi
      i=$((i + 1))
    done
  done
}

fetch_search() {  # <source word> <search query>
  local raw after='' page=0 max=${FM_PRS_MAX_PAGES:-4}
  local -a cursor
  case "$max" in '' | *[!0-9]* | 0) max=4 ;; esac
  while :; do
    page=$((page + 1))
    cursor=()
    [ -z "$after" ] || cursor=(-f after="$after")
    # shellcheck disable=SC2016
    if ! raw=$(gh api graphql -f q="$2" "${cursor[@]+"${cursor[@]}"}" -f query="query(\$q:String!,\$after:String){search(query:\$q,type:ISSUE,first:50,after:\$after){pageInfo{hasNextPage endCursor} nodes{... on PullRequest{$FIELDS}}}}" 2>/dev/null) \
      || ! printf '%s' "$raw" | jq -e '.data.search.nodes' >/dev/null 2>&1; then
      fail_ref "search error=lookup-failed"
      return 0
    fi
    printf '%s' "$raw" | jq -c '.data.search.nodes[] | select(.number != null)'
    [ "$(printf '%s' "$raw" | jq -r '.data.search.pageInfo.hasNextPage // false')" = true ] || return 0
    after=$(printf '%s' "$raw" | jq -r '.data.search.pageInfo.endCursor // ""')
    [ -n "$after" ] || return 0
    if [ "$page" -ge "$max" ]; then
      printf '%s\n' "$1" >> "$CAPFILE"
      printf 'fm-prs: %s: more than %s PRs; showing the first %s\n' "$1" "$((max * 50))" "$((max * 50))" >&2
      return 0
    fi
  done
}

parse_refs() {  # normalise each arg to owner/repo#N, printing one per line
  local ref
  for ref in "$@"; do
    if [[ "$ref" =~ ^https://github\.com/([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+)/pull/([1-9][0-9]*)/?$ ]] \
      || [[ "$ref" =~ ^([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+)#([1-9][0-9]*)$ ]]; then
      printf '%s/%s#%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}"
    else
      fail_ref "$ref error=unrecognised-ref"
    fi
  done
}

read_lines() {  # <var> : fill array from stdin
  local line
  eval "$1=()"
  while IFS= read -r line; do
    [ -n "$line" ] && eval "$1+=(\"\$line\")"
  done
  return 0
}

ALL=''
for m in "${MODES[@]}"; do
  case "$m" in
    mine) part=$(fetch_search mine 'is:pr is:open archived:false author:@me') ;;
    review) part=$(fetch_search review 'is:pr is:open archived:false user-review-requested:@me') ;;
    fleet)
      part=''
      if [ ${#FLEET_REFS[@]} -gt 0 ]; then
        part=$(fetch_refs "${FLEET_REFS[@]}" | jq -c 'select(.state == "OPEN")' 2>/dev/null || true)
      fi
      ;;
    explicit)
      read_lines NORM < <(parse_refs "${REFS[@]}")
      part=''
      if [ ${#NORM[@]} -gt 0 ]; then part=$(fetch_refs "${NORM[@]}"); fi
      ;;
  esac
  [ -z "$part" ] || ALL+=$(printf '%s\n' "$part" | jq -c --arg s "$m" '. + {sources: [$s]}')$'\n'
done
NODES=$(printf '%s' "$ALL" | jq -sc 'group_by(.url) | map(.[0] + {sources: (map(.sources[]) | unique_by(.))})')


# UNKNOWN mergeability is re-read once, then shown as unknown.
read_lines UNKNOWN < <(printf '%s' "$NODES" | jq -r '.[] | select(.state == "OPEN" and (.mergeable == "UNKNOWN" or .mergeStateStatus == "UNKNOWN")) | "\(.repository.nameWithOwner)#\(.number)"')
if [ ${#UNKNOWN[@]} -gt 0 ]; then
  sleep "${FM_PRS_RETRY_SLEEP:-2}"
  RETRIED=$(ERRFILE=/dev/null fetch_refs "${UNKNOWN[@]}" 2>/dev/null | jq -sc '.')
  NODES=$(jq -nc --argjson a "$NODES" --argjson b "$RETRIED" '($b | map({(.url): .}) | add // {}) as $m | $a | map($m[.url] // .)')
fi

# shellcheck disable=SC2016
ENRICH='
def days($t): ((($now | fromdateiso8601) - ($t | fromdateiso8601)) / 86400 | floor);
def who: (.requestedReviewer.login // (if .requestedReviewer.slug then "team:" + .requestedReviewer.slug else null end));
def sync:
  if .mergeable == "CONFLICTING" or .mergeStateStatus == "DIRTY" then "conflict"
  elif .mergeStateStatus == "BEHIND" then "behind"
  elif .mergeStateStatus == "BLOCKED" then "blocked"
  elif .mergeStateStatus == "CLEAN" or .mergeStateStatus == "HAS_HOOKS" then "clean"
  elif .mergeStateStatus == "UNSTABLE" then "unstable"
  else "unknown" end;
def row:
  . as $p
  | ($p.author.login // "ghost") as $author
  | ($p.commits.nodes[0].commit.statusCheckRollup // {}) as $ro
  | ([($p.reviews.nodes // [])[] | select(.author.login != null and (.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED"))]
     | group_by(.author.login) | map(sort_by(.submittedAt) | last)) as $latest
  | ([($p.timelineItems.nodes // [])[] | select(who != null) | {k: who, t: .createdAt}] | group_by(.k) | map({(.[0].k): (map(.t) | max)}) | add // {}) as $asked
  | ([($p.reviewRequests.nodes // [])[] | select(who != null) | who] | unique) as $reqlogins
  | ([$reqlogins[] | {login: ., days: days($asked[.] // $p.createdAt)}]) as $requested
  | ([$latest[] | select(.state == "CHANGES_REQUESTED" and .author.login != $author
        and (.author.login as $l | $reqlogins | index($l) | not)
        and (.commit.oid // $p.headRefOid) != $p.headRefOid) | .author.login]) as $rerequest
  | ([$latest[] | select(.state == "CHANGES_REQUESTED") | .author.login]) as $crlogins
  | ($p.baseRef.branchProtectionRule) as $rule
  | (($p.reviewRequests.nodes // []) | any(.asCodeOwner == true)) as $coPending
  | ([($p.reviewThreads.nodes // [])[] | select(.isResolved | not)]) as $open
  | ([($ro.contexts.nodes // [])[]
      | if .__typename == "CheckRun" then select(.conclusion == "FAILURE" or .conclusion == "TIMED_OUT" or .conclusion == "CANCELLED" or .conclusion == "ACTION_REQUIRED" or .conclusion == "STARTUP_FAILURE") | .name
        else select(.state == "FAILURE" or .state == "ERROR") | .context end] | unique) as $failing
  | (if $ro.state == "SUCCESS" then "pass" elif $ro.state == "FAILURE" or $ro.state == "ERROR" then "fail"
     elif $ro.state == "PENDING" or $ro.state == "EXPECTED" then "pending" else "none" end) as $checks
  | (if $p.reviewDecision == "APPROVED" then "approved" elif $p.reviewDecision == "CHANGES_REQUESTED" then "changes"
     elif $p.reviewDecision == "REVIEW_REQUIRED" then "pending"
     elif ($latest | any(.state == "CHANGES_REQUESTED")) then "changes"
     elif ($latest | any(.state == "APPROVED")) then "approved" else "none" end) as $review
  | ($p | sync) as $sync
  | (if $p.state == "MERGED" then "merged" elif $p.state == "CLOSED" then "closed"
     elif $p.mergeQueueEntry != null then "queue" elif $p.isDraft then "draft"
     elif $review == "changes" then "changes" elif $review == "approved" then "approved" else "review" end) as $stage
  | ($owners[$p.url] // null) as $owner
  | ([$open[] | select((.comments.nodes[0].author.login // "") != $author)] | length) as $reply
  | ([$open[] | (.comments.nodes[0].author.login // empty) | select(. != $author)] | unique) as $commenters
  | (days($p.createdAt)) as $age
  | (days($p.updatedAt)) as $idle
  | ($p.repository.nameWithOwner) as $repo
  | (if $p.state != "OPEN" then ["later", ($p.state | ascii_downcase)]
     elif ($p.sources | index("review")) != null then ["yours", "review requested from you (\($author))"]
     elif ($rerequest | length) > 0 then ["yours", "changes requested by \($rerequest | join(", ")); fix pushed, reviewer not re-requested"]
     elif $owner != null then ["theirs", "worker \($owner) owns it"]
     elif $review == "changes" and ($crlogins | length) > 0 and ($crlogins | all(. as $l | $reqlogins | index($l))) then
       ["theirs", "re-requested from \($requested | map(select(.login as $l | $crlogins | index($l))) | map("\(.login) \(.days)d") | join(", "))"]
     elif $review == "changes" then ["yours", "changes requested"]
     elif $reply > 0 then ["yours", "\($reply) thread(s) need your reply"]
     elif $review == "approved" and ($p.isDraft | not) then ["yours", "approved, sync \($sync), checks \($checks)"]
     elif $p.isDraft then ["later", "draft"]
     elif $sync == "conflict" then ["yours", "conflict with base"]
     elif $checks == "fail" then ["yours", "failing checks: \($failing | join(", "))"]
     elif $checks == "pending" then ["theirs", "checks running"]
     elif ($requested | length) > 0 then ["theirs", "waiting on \($requested | map("\(.login) \(.days)d") | join(", "))"]
     elif $idle >= 7 then ["later", "no activity for \($idle)d"]
     else ["theirs", "waiting on review (no reviewer requested), sync \($sync)"] end) as $lane
  | {lane: $lane[0], pr: "\($repo | split("/")[1])#\($p.number)", url: $p.url, title: $p.title, author: $author,
     draft: $p.isDraft, age_days: $age, head: $p.headRefOid[0:7], sync: $sync, checks: $checks,
     failing_checks: $failing, review: $review, requested: $requested,
     approvals: {have: ([$latest[] | select(.state == "APPROVED")] | length),
                 required: ($rule.requiredApprovingReviewCount // null),
                 codeowner_missing: (if $rule == null then (if $coPending then true else null end)
                                     elif $rule.requiresCodeOwnerReviews then $coPending else false end)},
     rerequest_needed: $rerequest, threads_open: ($open | length), reply_needed: $reply,
     assignees: [($p.assignees.nodes // [])[].login], owner: $owner, why: $lane[1], checked_at: $now,
     repo: $repo, number: $p.number, base: $p.baseRefName, head_ref: $p.headRefName, commenters: $commenters,
     review_decision: ($p.reviewDecision // null), merge_state: ($p.mergeStateStatus // "UNKNOWN"),
     head_parents: [($p.commits.nodes[0].commit.parents.nodes // [])[].oid[0:7]], codeowner_pending: $coPending,
     stage: $stage,
     merge_queue: (if $p.mergeQueueEntry != null then {position: $p.mergeQueueEntry.position, state: ($p.mergeQueueEntry.state // null)} else null end),
     changes_requested_by: $crlogins,
     sources: $p.sources};
map(row)
| sort_by([(if .lane == "yours" then 0 elif .lane == "theirs" then 1 else 2 end), -.age_days])'

ROWS=$(printf '%s' "$NODES" | jq -c --arg now "$NOW" --argjson owners "$OWNERS" "$ENRICH") \
  || { printf 'fm-prs: unreadable response\n' >&2; exit 1; }
CAPPED=$(sort -u "$CAPFILE" | jq -Rsc 'split("\n") | map(select(. != ""))')
DOC=$(jq -nc --arg now "$NOW" --arg source "$SOURCE" --argjson prs "$ROWS" --argjson capped "$CAPPED" '{schema: "fm-prs.v1", generated_at: $now, source: $source, prs: $prs, capped: $capped}')

if [ -n "$WRITE" ]; then
  mkdir -p "$(dirname "$WRITE")"
  tmp=$(mktemp "$WRITE.XXXXXX")
  if ! { printf '%s\n' "$DOC" > "$tmp" && mv "$tmp" "$WRITE"; }; then
    rm -f "$tmp"
    die "could not write $WRITE"
  fi
fi

SHOWN=$(printf '%s' "$DOC" | jq -c --arg lane "$LANE" 'if $lane == "" then . else .prs |= map(select(.lane == $lane)) end')
if [ "$JSON" = 1 ]; then
  printf '%s' "$SHOWN" | jq .
else
  printf '%s' "$SHOWN" | jq -r '
    def q: tostring
      | if (. == "") or test("^\\s|\\s$") or (. == "true" or . == "false" or . == "null")
           or test("^-?[0-9]+(\\.[0-9]+)?$") or test("[:\"\\\\\\[\\]{},]") or test("^-")
        then "\"" + (gsub("\\\\"; "\\\\") | gsub("\""; "\\\"")) + "\"" else . end;
    "source: \(.source)", "checked_at: \(.generated_at)",
    (if (.prs | length) == 0 then "prs: []"
     else "prs[\(.prs | length)]{lane,pr,why,age,sync,checks,owner,url}:",
       (.prs[] | "  " + ([.lane, .pr, .why, "\(.age_days)d", .sync, .checks, (.owner // "-"), .url] | map(q) | join(","))) end)'
fi
[ ! -s "$ERRFILE" ] || STATUS=1
exit "$STATUS"
