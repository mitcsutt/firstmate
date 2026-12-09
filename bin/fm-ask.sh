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
#   fm-ask.sh add --title <title> [fields] [--json]
#   fm-ask.sh update <id> [fields] [--json]
#   fm-ask.sh reopen <id> [fields] [--json]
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
#   --kind question|command|wait|signoff (default question)
#   --link [<label>=]<url>       repeatable; the first link is the card's primary link
#   --chip <text>                repeatable short state fact; --no-chips clears
#   --since <line>               what changed since the captain last looked
#   --context <text>             plain text; lines starting "- " render as bullets
#   --context-file <path|->      the same, read from a file or stdin
#   --option <label>             repeatable; --detail <text> right after it says
#                                what choosing it does; --who firstmate|captain|nobody
#                                right after it says who acts; --no-options clears
#   --recommend <n>              1-based recommended option
#   --command <cmd>              the exact command a command ask needs run
#   --waiting-on <who>           required for kind wait
#   --next <line>                what happens once a wait clears ("" clears)
#   --checked-at <iso|now>       when firstmate last re-read the live state
#   --task <task-id>             a captain-held task the answer resolves through
#                                fm-inbox.sh answer; --task-home <path> names a
#                                secondmate home that owns it; --release lifts the
#                                hold instead of closing it
#
# Sign-off asks (--kind signoff) hold finished work for the captain's go or no-go:
#   --subject pr|prready|plan|design|branch|other   picks the four default actions
#   --item <label>               repeatable, in merge order; each may be followed by
#                                --item-url <http(s)>, --item-path <absolute path>,
#                                --item-branch, --item-repo, --item-number, --item-commits, --item-key
#   --source firstmate|github-drafts, --source-ref <id>   who filed it, and its id there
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
# Exit codes: 0 ok, 1 refused (message on stderr), 2 usage.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
command -v node >/dev/null 2>&1 || { printf 'fm-ask: node is required\n' >&2; exit 1; }
exec node "$SCRIPT_DIR/fm-ask.mjs" "$@"
