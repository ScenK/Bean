#!/usr/bin/env bash
# A throwaway Bean for the iOS code: bean-core on its own data dir plus an sshd only this script's keys can use, both in
# ios/.dev (gitignored). Touches neither ~/.bean nor ~/.ssh. Needs `pnpm build` first.
#   ios/dev-core.sh                        this Mac and its simulators (127.0.0.1:2222)
#   ios/dev-core.sh --listen <address>     a phone, e.g. this Mac's Tailscale address
#   ios/dev-core.sh --add "<public key>"   let a device in (the app shows its key)
# With it running: BEAN_DEV="$PWD/ios/.dev" swift test --package-path ios/BeanLink
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
dev="$root/ios/.dev"
port=2222
listen=127.0.0.1
mkdir -p "$dev/home/.bean"
chmod 700 "$dev" "$dev/home/.bean"
node="$(command -v node)"
core="$root/packages/host/dist/bean-core.js"

# As a real pairing's line: this key runs the attach as this one device and nothing else.
add() {
  # One key: anything else (options, a second line) could widen what it may do.
  [[ "$1" =~ ^(ecdsa-sha2-nistp256|ssh-ed25519)\ [A-Za-z0-9+/=]+$ ]] || { echo "not a public key" >&2; exit 1; }
  echo "restrict,command=\"HOME='$dev/home' '$node' '$core' attach --key-id $(uuidgen | tr A-Z a-z) --device ios\" $1" >> "$dev/authorized_keys"
}

case "${1:-}" in
  --add) add "${2:?public key}"; echo "Added."; exit 0 ;;
  --listen) listen="${2:?address}" ;;
  "") ;;
  *) echo "unknown option $1" >&2; exit 1 ;;
esac
[ -f "$dev/host_key" ] || ssh-keygen -q -t ed25519 -N "" -C "" -f "$dev/host_key"
[ -f "$dev/test-key.pem" ] || {
  (umask 077; openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out "$dev/test-key.pem")
  add "$(ssh-keygen -y -f "$dev/test-key.pem" | cut -d' ' -f1,2)"
}
[ -f "$dev/home/.bean/config.json" ] || (umask 077; echo '{ "openaiApiKey": "" }' > "$dev/home/.bean/config.json")

cat > "$dev/sshd_config" <<S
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
S
/usr/sbin/sshd -D -e -f "$dev/sshd_config" &
trap 'kill $(jobs -p) 2>/dev/null' EXIT
echo "Bean for the iOS code: $(id -un)@$listen port $port, $(ssh-keygen -lf "$dev/host_key.pub" | cut -d' ' -f2)"
TZ="${TZ:-UTC}" HOME="$dev/home" "$node" "$core"
