#!/usr/bin/env bash
# Install, update or remove the firstmate sidebar mod for the Herdr desktop app.
#
# usage: fm-herdr-sidebar.sh install [--root DIR] [--layout NAME] [--parent BLOCK_ID]
#        fm-herdr-sidebar.sh update
#        fm-herdr-sidebar.sh uninstall [--layout NAME]
#
# The mod source is herdr-mod/firstmate-sidebar/ in this repo; it is installed as the Herdr mod
# `firstmate` under $HERDR_APP_HOME (default ~/.config/herdr-app).
#   install    copies the folder to mods/firstmate (an existing mods/firstmate, such as a custom
#              version, is moved to backups/ first), inserts the `firstmate` block at the end of
#              --parent (default sidebar-lists) in layouts/<--layout>.json (default desk), and binds
#              cmd-u to firstmate.toggle in keys.json unless that key is already bound to something
#              else. --root sets the firstmate checkout the block reads (default: this repo); an
#              existing firstmate block keeps its other props and only has its root set to it.
#   update     replaces the installed mod files with the repo's, keeping the layout and keys as is.
#   uninstall  removes the block and the key, then moves mods/firstmate to backups/.
# Every file changed is copied to backups/<date>-firstmate-sidebar-<time>/ first. Herdr itself is
# never started, stopped or driven; restart or reload it to pick up the change.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
MOD_SRC="$SRC/herdr-mod/firstmate-sidebar"
HOME_DIR="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
MOD_DIR="$HOME_DIR/mods/firstmate"
KEYS="$HOME_DIR/keys.json"
BACKUP="$HOME_DIR/backups/$(date +%F)-firstmate-sidebar-$(date +%H%M%S)"

die() { echo "fm-herdr-sidebar: $*" >&2; exit 1; }
usage() { sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

cmd="${1:-}"
[ -n "$cmd" ] || { usage; exit 2; }
shift || true
root="$SRC"
layout=desk
parent=sidebar-lists
while [ $# -gt 0 ]; do
  case "$1" in
    --root) root="${2:?--root needs a directory}"; shift 2 ;;
    --layout) layout="${2:?--layout needs a name}"; shift 2 ;;
    --parent) parent="${2:?--parent needs a block id}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

command -v jq >/dev/null || die "jq is required"
[ -d "$MOD_SRC" ] || die "mod source not found: $MOD_SRC"
[ -d "$HOME_DIR" ] || die "no Herdr app home at $HOME_DIR (set HERDR_APP_HOME)"
LAYOUT_FILE="$HOME_DIR/layouts/$layout.json"

save() { mkdir -p "$BACKUP"; cp "$1" "$BACKUP/$2"; }

shelve_mod() {
  local n=1 dest="$BACKUP/mod-firstmate"
  mkdir -p "$BACKUP"
  while [ -e "$dest" ]; do n=$((n + 1)); dest="$BACKUP/mod-firstmate-$n"; done
  mv "$MOD_DIR" "$dest"
  echo "moved the existing mods/firstmate to $dest"
}

copy_mod() {
  if [ -e "$MOD_DIR" ]; then shelve_mod; fi
  mkdir -p "$MOD_DIR"
  cp -R "$MOD_SRC/." "$MOD_DIR/"
  chmod +x "$MOD_DIR/attach.sh"
}

has_block() { jq -e 'any(.. | objects; .id == "firstmate")' "$LAYOUT_FILE" >/dev/null; }

# Rewrites a JSON file through jq, with a backup, only when the content changes.
rewrite() { # file backup-name jq-args...
  local file="$1" name="$2" tmp
  shift 2
  tmp="$(mktemp "$file.XXXXXX")"
  jq "$@" "$file" > "$tmp"
  if [ "$(jq -S . "$file")" = "$(jq -S . "$tmp")" ]; then rm -f "$tmp"; return 1; fi
  save "$file" "$name"
  mv "$tmp" "$file"
}

case "$cmd" in
  install)
    [ -f "$LAYOUT_FILE" ] || die "no layout $LAYOUT_FILE (use --layout)"
    jq -e --arg p "$parent" 'any(.. | objects; .id == $p and (.children | type) == "array")' "$LAYOUT_FILE" >/dev/null \
      || die "layout '$layout' has no block '$parent' with children (use --parent); nothing changed"
    if [ -f "$KEYS" ]; then
      bound="$(jq -r '.global["cmd-u"] // empty' "$KEYS")"
      [ -z "$bound" ] || [ "$bound" = firstmate.toggle ] || die "cmd-u is already bound to $bound in $KEYS; nothing changed"
    fi
    copy_mod
    if has_block; then
      # shellcheck disable=SC2016
      rewrite "$LAYOUT_FILE" "layout-$layout.json" --arg root "$root" \
        'walk(if type == "object" and .id == "firstmate" and (.content | type) == "object" then .content.props.root = $root else . end)' \
        && echo "set the firstmate block root in layouts/$layout.json (root: $root)"
    else
      block="$(jq -c --arg root "$root" '.[0].insert | .content.props.root = $root' <<<"$(jq -c --arg l desk '.layouts[$l]' "$MOD_SRC/wiring.json")")"
      # shellcheck disable=SC2016
      rewrite "$LAYOUT_FILE" "layout-$layout.json" --arg p "$parent" --argjson b "$block" \
        'walk(if type == "object" and .id == $p and (.children | type) == "array" then .children += [$b] else . end)' \
        && echo "added the firstmate block to layouts/$layout.json (root: $root)"
    fi
    [ -f "$KEYS" ] || echo '{}' > "$KEYS"
    rewrite "$KEYS" keys.json '.global["cmd-u"] = "firstmate.toggle"' && echo "bound cmd-u in keys.json"
    echo "installed $MOD_DIR; restart or reload Herdr to see it"
    ;;
  update)
    [ -d "$MOD_DIR" ] || die "not installed; run install"
    copy_mod
    echo "updated $MOD_DIR; restart or reload Herdr to pick it up"
    ;;
  uninstall)
    if [ -f "$LAYOUT_FILE" ] && has_block; then
      rewrite "$LAYOUT_FILE" "layout-$layout.json" \
        'walk(if type == "object" and (.children | type) == "array" then .children |= map(select(.id != "firstmate")) else . end)' \
        && echo "removed the firstmate block from layouts/$layout.json"
    fi
    if [ -f "$KEYS" ]; then
      rewrite "$KEYS" keys.json 'if .global["cmd-u"] == "firstmate.toggle" then del(.global["cmd-u"]) else . end' \
        && echo "unbound cmd-u in keys.json"
    fi
    if [ -d "$MOD_DIR" ]; then shelve_mod; fi
    ;;
  *) usage; exit 2 ;;
esac
