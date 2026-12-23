#!/usr/bin/env bash
# fm-ask.sh - write and read the captain ask records the firstmate dashboard
# shows (state/asks/<id>.json, schema fm-ask.v1).
#
# bin/fm-ask.mjs owns the record contract and every mutation; this wrapper is
# the command-line entry and the owner of the usage below. The dashboard
# (bin/fm-dashboard.sh) renders these records and records the captain's page
# answers itself; firstmate uses this command for everything else.
#
# Usage:
#   fm-ask.sh add --kind <kind> --title <title> [fields] [--json]
#   fm-ask.sh update <id> [fields] [--json]
#   fm-ask.sh reopen <id> [fields] [--json]
#   fm-ask.sh reclassify <id>... --kind <kind> [--requested-by <who>] [--urgent <why>]
#             [--waiting-on <who>] [--command <cmd>] [--expect <text>] [--place <where> --step <text>...] [--subject <s>] [--not-a-review] [--json]
#   fm-ask.sh kinds
#   fm-ask.sh answer <id> --via chat (--text <text> | --choice <label>)... [--item <key>] [--json]
#   fm-ask.sh later <id> --until <time> [--json]
#   fm-ask.sh close <id> [--outcome <line>] [--json]
#   fm-ask.sh show <id>
#   fm-ask.sh list [--all] [--json]
#   fm-ask.sh next-id <n>
#
# Fields (add and update; a list flag given on update replaces that whole list):
#   --title <line>               the question, one line
#   --key <slug>                 short name used in answer text (default: from the title)
#   --kind <kind>                required on add; each kind shows in one page section
#                                (`fm-ask.sh kinds` prints the map):
#                                question  a quick call work is blocked on
#                                command   an exact shell command the captain pastes in a terminal
#                                action    a step in a browser or app (click Retry in
#                                          Buildkite): --place, --step, --link
#                                review    a review someone else asked the captain for
#                                signoff   finished firstmate work held for a go-ahead
#                                wait      waiting on someone other than the captain
#                                update keeps the kind; reclassify changes it
#   --link [<label>=]<url>       repeatable; the first link is the card's primary link
#   --chip <text>                repeatable short state fact; --no-chips clears
#   --since <line>               what changed since the captain last looked
#   --context <text>             plain text; lines starting "- " render as bullets
#   --context-file <path|->      the same, read from a file or stdin
#   --option <label>             repeatable; --detail <text> right after it says
#                                what choosing it does; --who firstmate|captain|nobody
#                                right after it says who acts; --no-options clears
#   --recommend <n>              1-based recommended option
#   --multi                      question only: the captain may tick several options
#                                (needs two or more --option); the answer carries choices[]
#   --single                     question only: back to one pick
#   --command <cmd>              the exact shell command a command ask needs run; prose
#                                or a UI instruction is refused (use --kind action), as is a
#                                <placeholder> or pulumi without --stack <org>/<project>/<stack>
#   --expect <text>              command: what the output must show; the page prints it
#                                under the command
#   --place <where>              action: where the captain does it (Buildkite, GitHub)
#   --step <text>                action: one numbered step, repeatable; --no-steps clears;
#                                the first --link becomes the card's "Open" button.
#                                Card reads "Do this in <place>", never "Run this in your
#                                terminal". Default answers: Done, Could not do it.
#   --waiting-on <who>           required for kind wait
#   --next <line>                what happens once a wait clears ("" clears)
#   --checked-at <iso|now>       when firstmate last re-read the live state
#   --task <task-id>             a captain-held task the answer resolves through
#                                fm-inbox.sh answer; --task-home <path> names a
#                                secondmate home that owns it; --release lifts the
#                                hold instead of closing it; on a question whose
#                                options carry --verb, only the go option lifts it
#   --source <who>, --source-ref <id>   a question or sign-off a source filed (below)
#   --ready-branch <branch>      a ready local branch: files the question "Land
#                                <branch> on main: <title>" with Land it on main (go)
#                                and Needs changes; pass --task <held task> --release
#
# Misfiling is refused: a question, command or `signoff --subject other` whose title
# starts "Review"/"Re-review" or whose options say "Reviewed" is a review (pass
# --not-a-review only when the title merely names something called review); a wait
# whose --waiting-on names the captain ("you", "me", "captain") is refused; and a
# field given for a kind it does not belong to (--waiting-on off a wait, --command
# off a command, --place/--step off an action, --requested-by off a review, --subject off a signoff) is refused.
#
# Review asks (--kind review) are reviews other people asked the captain for:
#   --requested-by <who>         required: who asked
#   --requested-at <iso|now>     when they asked (default: when filed)
#   --urgent <why>               review or signoff: who is chasing, or why it is urgent;
#                                sorts it first in its group; --not-urgent clears
#   --item <label> --item-url <url>   the TRD or PR to review, as for a sign-off
# The default actions are Done, Not yet (parks it) and Not mine; answer them like a
# sign-off's (`answer --via chat --choice Done`).
#
# Sign-off asks (--kind signoff) hold finished work for the captain's go or no-go:
#   --subject pr|prready|plan|design|branch|other   picks the four default actions
#   --item <label>               repeatable, in merge order; each may be followed by
#                                --item-url <http(s)>, --item-path <absolute path>,
#                                --item-branch, --item-repo, --item-number, --item-commits, --item-key;
#                                an image, .html page or folder of pages under data/ shows
#                                on the dashboard itself (bin/fm-dashboard.mjs, GET /files/)
#   --source firstmate|github-drafts|github-mergeable, --source-ref <id>   who filed it, and its id there
#   --verb go|hold|changes|drop  right after an --option: marks it one of the four
#                                actions (only needed to write your own instead of the
#                                defaults; one must be go)
# `answer --item <key>` answers one item of a sign-off; without it, every item that
# has no answer yet. A sign-off never counts as a question on the page.
# Example: fm-ask.sh add --kind signoff --subject plan --title "Move the export onto
# the queue" --item "Export plan" --item-path /abs/report.md --task <id> --release
#
# `add` prints the new id (Q<n>, the next number after the highest existing
# record and the `next-id` floor). `next-id <n>` raises that floor so numbering
# can continue from an earlier surface. `answer --via chat` records an answer
# the captain gave in chat, so the page stops asking. `later --until` takes
# HH:MM (today, or tomorrow once passed), +30m, +2h, YYYY-MM-DD (09:00 that day)
# or an ISO time. `close` marks the ask finished; `--outcome` is the one line the
# page shows under "Done". `reopen` asks a changed question again.
# `reclassify` moves open or sleeping asks to another kind: it writes the new kind's
# default actions and an item from the first link when the old kind had none, drops
# fields the new kind cannot carry, and checks every id before writing any, so one
# refused id changes nothing.
# Exit codes: 0 ok, 1 refused (message on stderr), 2 usage.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
command -v node >/dev/null 2>&1 || { printf 'fm-ask: node is required\n' >&2; exit 1; }
exec node "$SCRIPT_DIR/fm-ask.mjs" "$@"
