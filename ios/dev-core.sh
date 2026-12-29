#!/usr/bin/env bash
# A throwaway Bean for the iOS app: bean-core on its own data dir plus an sshd only this script's keys can
# use, both in ios/.dev (gitignored). Touches neither ~/.bean nor ~/.ssh.
#   ios/dev-core.sh                        simulator (127.0.0.1)
#   ios/dev-core.sh --listen <address>     a phone, e.g. this Mac's Tailscale address
#   ios/dev-core.sh --add "<public key>"   let a device in (the app shows its key)
#   ios/dev-core.sh --stub                 no model: canned replies on a data dir of their own (the UI test)
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
dev="$root/ios/.dev"
port=2222
listen=127.0.0.1
home="$dev/home"
key=""
run="$dev/run"
if [ "${1:-}" = --stub ]; then
  home="$dev/home-stub" key=stub run="$dev/run-stub" # its own files: a phone may be using the other one
  export OPENAI_BASE_URL=http://127.0.0.1:2223/v1
fi
mkdir -p "$home/.bean" "$run"
chmod 700 "$dev" "$home/.bean"
touch "$dev/authorized_keys"
case "${1:-}" in
  --add)
    # One key line: anything else (options, a second line) could widen what the key may do.
    [[ "${2:-}" =~ ^(ecdsa-sha2-nistp256|ssh-ed25519)\ [A-Za-z0-9+/=]+$ ]] || { echo "not a public key" >&2; exit 1; }
    echo "$2" >> "$dev/authorized_keys"; echo "Added."; exit 0 ;;
  --listen) listen="${2:?address}" ;;
esac
[ -f "$dev/host_key" ] || ssh-keygen -q -t ed25519 -N "" -C "" -f "$dev/host_key"
[ -f "$dev/test-key.pem" ] || {
  openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out "$dev/test-key.pem"
  chmod 600 "$dev/test-key.pem"
  ssh-keygen -y -f "$dev/test-key.pem" >> "$dev/authorized_keys"
}
[ -f "$home/.bean/config.json" ] || { echo "{ \"openaiApiKey\": \"$key\" }" > "$home/.bean/config.json"; chmod 600 "$home/.bean/config.json"; }

node="$(command -v node)"
core="$root/packages/host/dist/bean-core.js"
# Every login runs the attach and nothing else, as a real pairing's authorized_keys line would.
cat > "$run/attach" <<S
#!/bin/sh
HOME="$home" exec "$node" "$core" attach
S
chmod 700 "$run/attach"
cat > "$run/sshd_config" <<S
ListenAddress $listen
Port $port
HostKey "$dev/host_key"
PidFile none
AuthorizedKeysFile "$dev/authorized_keys"
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
# The checkout's parents may be group-writable; the file itself is in a 0700 folder.
StrictModes no
AllowUsers $(id -un)
DisableForwarding yes
PermitTTY no
ForceCommand "$run/attach"
S
/usr/sbin/sshd -D -e -f "$run/sshd_config" &
# An `if`, not `||`: that would background a subshell, and the trap would leave node behind.
if [ -n "$key" ]; then "$node" "$root/ios/stub-model.mjs" 2223 "$home/demo" & fi
trap 'kill $(jobs -p) 2>/dev/null' EXIT
echo "Bean for the iOS app: $(id -un)@$listen port $port"
TZ="${TZ:-UTC}" HOME="$home" "$node" "$core"
