---
name: captain-asks
description: >-
  Keep one live page of everything waiting on the captain, so asks stop scattering across chat messages: a Lavish page, or the firstmate dashboard when the captain surface is `dashboard`.
  Use when the captain invokes /captain-asks or asks for a live page, list, or board of the asks waiting on them.
  Also use when adding or removing an ask, on a procevent lavish wake whose source id is the asks page's, and on an inbox note that starts with `Captain answer from the dashboard`, `Captain sign-off from the dashboard` or `Captain review from the dashboard`, or names the dashboard as its source.
user-invocable: true
metadata:
  internal: true
---

# captain-asks

One page, `data/captain-asks/asks.html` in this home, holds only what is waiting on the captain: questions, approvals, and commands for them to run.
It never holds anything waiting on other people; those are not the captain's move.
`assets/asks-template.html` is the starting page and the owner of the card markup and the browser-side persistence; copy it, do not retype it.
The captain's recorded page rules live in `data/captain.md` under "Asks and waits".

## Which surface

Run `bin/fm-dashboard.sh surface` before any ask work; `docs/configuration.md` "Captain surface" owns the switch.
`lavish` means everything from "Setup" on applies unchanged.
`dashboard` means "Dashboard mode" replaces Setup, the page-editing rules, and lavish wake handling.
The content rules in "Page rules" still apply to every ask: full context, live state verified and named, comment-only answers allowed, commands as asks, and nothing waiting on other people presented as a question.

## Dashboard mode

The page is at `bin/fm-dashboard.sh url`, and session start keeps its server running.
If `bin/fm-dashboard.sh status` says stopped, run `bin/fm-dashboard.sh start`; if that fails, tell the captain in one line and ask in chat as before.
`bin/fm-ask.sh --help` owns the record fields and commands.

- Open each ask with `bin/fm-ask.sh add --kind <kind>` the moment it opens, with its options, every PR as a `--link`, and the full context.
  Pick the kind by what the ask needs from the captain; each kind shows in exactly one page section (`bin/fm-ask.sh kinds`):

  | The ask | Kind | Section |
  | --- | --- | --- |
  | A quick call firstmate is blocked on, including a yes on a drafted reply, post or ticket change | `question` | Needs your answer |
  | An exact shell command the captain pastes into a terminal | `command --command <cmd>` | Needs your answer |
  | A step the captain does in a browser or app (click Retry in Buildkite, approve in 1Password) | `action --place <where> --step <text>...` plus `--link <url>` for the page | Needs your answer |
  | A review a teammate asked the captain for (their TRD, PR or doc) | `review --requested-by <who>`, plus `--urgent <why>` when someone is chasing | Your queue: To review |
  | A local-only ready branch waiting on the captain's word to land | `question` via `--ready-branch <branch>` (see "Sign-offs") | Needs your answer |
  | Finished firstmate work waiting on a go-ahead (report, design, draft PR, a retest) | `signoff` (see "Sign-offs") | Your queue: To sign off |
  | Waiting on anyone other than the captain | `wait --waiting-on <who>` | Waiting on others |

  `bin/fm-ask.sh` refuses an ask that reads as another kind, such as a review filed as a question or a wait on the captain; file it under the kind the refusal names rather than rewording it to get past the check.
  Move an open record to its right kind with `bin/fm-ask.sh reclassify <id>... --kind <kind>`, never by closing and re-adding it.
  Give a wait every PR and ticket as a `--link`, `--next` for what happens once it clears, and `--checked-at now` whenever you re-read its live state; the page's detail drawer shows them.
  Pass `--who firstmate|captain|nobody` after every `--option`, and write its `--detail` as the verb phrase that follows that actor; the page shows who acts from `--who` and never guesses it.
  When a captain hold backs the ask, pass `--task` (plus `--task-home` for a secondmate's hold, and `--release` when the answer should resume held work) so a page answer goes through the keyed-answer intake.
- When an ask changes, use `bin/fm-ask.sh update`, or `reopen` to ask a changed question again; the page updates live, with no rewrite and no lost drafts.
- In chat, name each new ask once in one line, such as `Q104 on the dashboard: <title> <url>#Q104`, and never re-list older asks.
  Add a count line only when the counts change.
- A page answer arrives as an ordinary inbox note: `Captain answer from the dashboard [<key>] Q<n> <title>: <choice> | comment: <text>`, or for a held ask a note naming the held task and "the dashboard (Q<n>)".
  `(comment only)` means the comment is the answer.
  `Later, until <time>` needs no action, because the page brings the ask back itself.
  `Drop it, I'm not doing this` means drop that work.
  Act under the ordinary authority rules, acknowledge the note, then run `bin/fm-ask.sh close Q<n> --outcome "<what was done>"`.
- Record a chat answer with `bin/fm-ask.sh answer Q<n> --via chat` so the page stops asking, then close it the same way once acted on.
- The Backlog tab's "Start now" arrives as an inbox note: `Captain from the dashboard: work on this now [backlog <task-id>] <title> | comment: <text>`.
  Treat it as the captain asking in chat to start that queued item now: run normal intake and dispatch for it, then acknowledge the note.
  When it cannot start yet (project capacity, a dependency, a decision it needs), say why with `bin/fm-inbox.sh reply <note-id> "<one line>"`; the page shows that reply on the item.
  The page holds one request per item until you acknowledge it, so a second press never starts the work twice.
  A note starting `Captain from the dashboard: reminder, still waiting on the start request` is the captain's nudge about that same request: handle or reply to the original note, then acknowledge both.
- A held backlog item shows "Answer in Now" only when an ask names it with `--task`; without one it shows "Decide now".
  "Decide now" arrives as `Captain from the dashboard: make this a question now [backlog <task-id>] <title> | comment: <text>`.
  Run `bin/fm-ask.sh add --task <task-id>` with the item's written choices (or write them from its notes), each with `--who`, then reply with `bin/fm-inbox.sh reply <note-id> "Q<n> is ready in Now"` and acknowledge the note.
- A queued or held item's "Ask Firstmate to close it" arrives as `Captain from the dashboard: close this if it is already done [backlog <task-id>] <title> | comment: <text>`.
  Check the evidence first: when the work is done, close the item with its outcome, otherwise update its `May be done` and other plain fields (`docs/configuration.md` "Backlog plain fields").
  Reply with one line saying which, then acknowledge the note.
- A wait's "Check now" arrives as `Captain from the dashboard: check this wait now [<Q-id or backlog task-id>] <title>`.
  Re-read its live state, run `bin/fm-ask.sh update <Q-id> --checked-at now` for an ask wait, reply with one line saying what you found (or why you could not check), then acknowledge the note.
  Reply even when nothing changed: the page treats a reply without a newer `checked_at` as "couldn't check".
- A wait's "Stop waiting" arrives as `Captain from the dashboard: stop waiting [<Q-id or backlog task-id>] <title>`.
  Close an ask wait with `bin/fm-ask.sh close <Q-id> --outcome "<line>"`, or release the hold and stop any watch for it, reply with one line, then acknowledge the note.
  A reminder starting `Captain from the dashboard: reminder, still waiting on the` names the same request as the original note, whichever kind it was.

### Sign-offs

Finished work that waits on the captain's go-ahead is a sign-off, never a question.
That covers a scout report that recommends building, a design round, and a PR whose merge needs the captain's word.
A local-only ready branch is the exception: the captain can land it now, so file it as a question with `bin/fm-ask.sh add --ready-branch <branch> --title <title> --task <held task> --release`, which puts `Land it on main` first and `Needs changes` second under "Needs your answer".
The dashboard turns an open `branch` sign-off with no answer into that same question once; a held or answered one stays a sign-off.
File it at the point you would otherwise tell the captain in chat that it is ready, with `bin/fm-ask.sh add --kind signoff --subject pr|prready|plan|design --title <title> --item <label> ...`.
`bin/fm-ask.sh --help` owns the item fields, and the subject fills in the four buttons and what each says happens next.
Give each item its link, path or branch, put the key points as `--context` bullets and any cross-repo order as a `Merge order:` line, and pass `--task <held task> --release` when a captain hold backs it.
A sign-off sits under "Your queue", "To sign off" on the page, with its own count, and never counts as a question.
Nothing a button says happens until you do it, so act on each note under the ordinary authority rules and then close the ask with `bin/fm-ask.sh close`.

A press arrives as `Captain sign-off from the dashboard [<key>] Q<n> <item names>: <button> | comment: <text>`, once per item when the captain ticks items one at a time.
When the record has a `--task`, the press that settles the whole ask arrives instead as a keyed answer naming the held task and "the dashboard (Q<n>)".
What each button means:

| Button | You do |
| --- | --- |
| `Make it live`, `Make all N live` | Mark each draft PR ready on GitHub in merge order, waiting for every earlier PR first, and let a PR that is failing checks go live once they pass. This never merges: with merge authority off, file a `prready` sign-off once it is green. |
| `Merge it` | The captain's explicit word to merge that PR, so merge it through `bin/fm-pr-merge.sh`, which refuses a PR whose base is not the repository's default branch. The mergeable-PR check (`config/pr-mergeable`) files the same word as a question under "Needs your answer" naming its held task: its `Merge it` answer releases the hold, so run `bin/fm-pr-merge.sh <that task> <PR url>`; any other answer closes the task and nothing merges. |
| `Approve: build it`, `Go with this design` | Release the held item and dispatch, or promote the scout, under the normal delivery mode. |
| `Land it on main` | The captain's explicit word to land that local-only branch, so use `bin/fm-merge-local.sh`. Nothing is pushed. On a ready-branch question it arrives as the keyed answer that releases its held task; any other answer closes the task and nothing lands. |
| A hold button (`Looks good, keep in draft` and its kin) | Record the sign-off and change nothing. The ask sleeps with no wake time, and the page offers the go button from "On hold". |
| `Needs changes…`, `Another round…` | Steer or relaunch the worker with the note. File a new sign-off when the fix is ready. |
| `Not needed…`, `Throw it away…` | The captain has confirmed. Close the PR on GitHub (never its branch), close the backlog item, or, for `Throw it away…`, delete that branch: that is the explicit authority to discard it. |

`Have Firstmate fix it` and `Have Firstmate answer them` arrive as `Captain sign-off from the dashboard [<key>] Q<n> <item name>: <that text>`.
They answer nothing: dispatch a fix for that one item, or reply to its comments and fix what they ask, and leave its sign-off as it stands.
A source can also file sign-offs for you; `docs/configuration.md` "Dashboard settings" lists the opt-in ones.

### Reviews

A review a teammate asked the captain for is never a question or a sign-off: it is not firstmate's work, it is slow, and its urgency comes from whoever asked.
File it with `bin/fm-ask.sh add --kind review --requested-by <who> --title <title> --item <label> --item-url <url>`, adding `--urgent "<who is chasing>"` when they chase and `--requested-at` when they asked earlier than now.
It sits under "Your queue", "To review", urgent first and then longest-asked first.
A press arrives as `Captain review from the dashboard [<key>] Q<n> <item name>: <button> | comment: <text>`:

| Button | You do |
| --- | --- |
| `Done` | The captain posted the review. Update the ticket the way its tracker expects, under the ordinary authority rules, then close the ask. |
| `Not yet` | Nothing. The review is parked on the list, and the page offers "Put it back". |
| `Not mine` | The captain has confirmed. Close the ask; tell no one unless the captain's comment asks for it. |

### Switching surfaces

- Lavish to dashboard: run `bin/fm-ask.sh next-id <n>` with the Lavish page's `next-id` so no number is reused, add a record for each open card, then retire the Lavish page.
- Dashboard to Lavish: write each open or deferred record onto the Lavish page as a card under Setup, with `next-id` past the highest record, then run `bin/fm-dashboard.sh ensure` to stop the server.

## Setup

1. Copy the template to `data/captain-asks/asks.html` (create the directory) and fill `{{LAST_CHANGED}}`.
2. Open it with `lavish-axi data/captain-asks/asks.html`, then arm it:

   ```sh
   bin/fm-procevent-lavish.sh arm data/captain-asks/asks.html
   ```

   Never run `lavish-axi poll` in a turn; the armed listener waits for the captain (`process-event-sources`).
3. Give the captain the session URL once.
   An existing page is reused, never recreated, so queued and half-typed answers are not lost.

## Page rules

- Ids are stable: `Q<n>` from the `next-id` comment at the top of the file, never reused or renumbered.
  Bump `next-id` with every new card.
- New cards are appended at the bottom, above the received list, in id order.
- Every card gives full context: what it is, why it matters, what each option does, why the recommendation, and who it affects.
  Write it in plain words, with PR URLs written out in full.
- Every card allows a comment-only answer; the template's form already does.
  Never remove the comment box or require an option.
- A command the captain must run, such as a worker's auto mode refusing an action, is a card too: show the exact command, say what it changes, and offer "I ran it" and "Don't run it" options.
- `--command` is only for text the captain pastes into a terminal; the card reads "Run this in your terminal", and `bin/fm-ask.sh` refuses prose or a UI instruction there.
- Anything done by clicking, such as retrying a CI job, is `--kind action`: name the `--place`, give one `--step` per click, and put the page in `--link`.
  The card reads "Do this in <place>" with an Open button, and its default answers are Done and Could not do it.
- Verify live state before writing any card (re-read the PR, the status, the check), never from memory, and say in the card what was checked.
- Add a card the moment an ask opens and remove it the moment it is answered, whether the answer came through the page or chat.
- Batch page edits.
  Gather every add, removal, and move since the last edit into one rewrite instead of editing on each wake.
- A rewrite reloads the page and wipes unsent typed comments, so warn the captain before rewriting while a draft may exist.
  Queued and draft answers otherwise survive reloads through the page's local storage.
- Chat points at the page and names new asks by Q number; it never re-lists open asks.

## Handling a lavish wake for this page

On a `procevent lavish <source-id> <sequence>` wake whose source id is the asks page's (`bin/fm-procevent-lavish.sh source-id data/captain-asks/asks.html`):

1. Read the captured result with `bin/fm-procevent-lavish.sh read <result-file>`.
2. Act on each answer under the ordinary authority rules.
   The reader prints `Captain answer [<key>] <title>: <choice> | comment: <text>`, and a comment-only answer carries no choice; treat the comment as the answer.
3. Move each answered card to the received list as one `<li>` line saying what was done, then remove the card.
   Do this in the next batched rewrite, not necessarily this turn.
4. Acknowledge with `bin/fm-procevent.sh handled <source-id> <sequence>` once the actions are durable.

A non-terminal round keeps the page armed.
Retire it with `bin/fm-procevent-lavish.sh retire data/captain-asks/asks.html` only when the captain ends the session for good.
