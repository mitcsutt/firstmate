#!/usr/bin/env bash
# tests/git-transport-fixture.sh - stand-ins for git's ssh and https transports,
# so a fetch from a remote host is exercised without contacting any host.
#
# Usage:
#   . "$(dirname "${BASH_SOURCE[0]}")/git-transport-fixture.sh"
#   install_git_transport_fixture <dir> <bare-repo>
#   PATH="<dir>/bin:$PATH" GIT_EXEC_PATH="<dir>/libexec" <command that fetches>
#
# Both transports serve <bare-repo> whatever host or path the URL names.
#
# ssh: every run is appended to <dir>/ssh.log. The real ssh resolves the
# arguments against <dir>/ssh_config in its print-only mode (-G, which opens no
# connection), where every host has an IdentityAgent and jumped.example.com also
# has a ProxyJump. A run whose resolved options leave an agent reachable, for the
# host or for a jump host, is appended to <dir>/agent.log and is served. A run
# that cannot reach one is served only when <dir>/key-file exists, and is
# refused otherwise.
#
# https: each fetch is appended to <dir>/https.log as "<url> <username>", where
# <username> is what git's own credential lookup answers under the configuration
# the fetch ran with, or "none". <dir>/https-refused makes it refuse.
#
# <dir>/bin/gh answers `gh auth git-credential get` with the username gh-login.

install_git_transport_fixture() {  # <dir> <bare-repo>
  local dir=$1 bare=$2 real_ssh exec_path
  real_ssh=$(command -v ssh) || fail "fixture: ssh is not installed"
  exec_path=$(git --exec-path)
  mkdir -p "$dir/bin" "$dir/libexec"
  cat > "$dir/ssh_config" <<CONF
Host jumped.example.com
  ProxyJump jump.example.com
Host *
  IdentityAgent $dir/agent.sock
CONF
  cat > "$dir/bin/ssh" <<SH
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$dir/ssh.log"
options=\$("$real_ssh" -F "$dir/ssh_config" -G "\$@" 2>/dev/null </dev/null)
if ! grep -qx 'identityagent none' <<< "\$options" || grep -qE '^proxy(jump|command) ' <<< "\$options"; then
  printf 'used\n' >> "$dir/agent.log"
elif [ ! -e "$dir/key-file" ]; then
  exit 255
fi
exec git upload-pack "$bare"
SH
  cat > "$dir/bin/gh" <<'SH'
#!/usr/bin/env bash
[ "$*" = "auth git-credential get" ] || exit 1
printf '%s\n' protocol=https host=github.com username=gh-login password=placeholder
SH
  ln -s "$exec_path"/* "$dir/libexec/"
  rm -f "$dir/libexec/git-remote-https"
  cat > "$dir/libexec/git-remote-https" <<SH
#!/usr/bin/env bash
host=\${2#https://}
username=\$(printf 'protocol=https\nhost=%s\n\n' "\${host%%/*}" | git credential fill 2>/dev/null | sed -n 's/^username=//p')
printf '%s %s\n' "\$2" "\${username:-none}" >> "$dir/https.log"
[ ! -e "$dir/https-refused" ] || exit 128
exec git remote-ext "\$1" "git %s $bare"
SH
  chmod +x "$dir/bin/ssh" "$dir/bin/gh" "$dir/libexec/git-remote-https"
}
