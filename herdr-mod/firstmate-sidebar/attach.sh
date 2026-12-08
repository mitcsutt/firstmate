#!/bin/sh
# Attach to one window of a tmux session through its own grouped session, so
# several Herdr tabs can each show a different window of the same session.
# usage: attach.sh <session> <window>
session=$1
window=$2
view="fmv-$window"
if ! tmux has-session -t "=$view" 2>/dev/null; then
  tmux new-session -d -t "$session" -s "$view" || exec "$SHELL" -l
fi
tmux select-window -t "$view:$window" 2>/dev/null
# destroy-unattached kills a never-attached session at once, so it is set after attaching.
exec tmux attach-session -t "$view" \; set-option -t "$view" destroy-unattached on
