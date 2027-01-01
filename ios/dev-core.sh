#!/usr/bin/env bash
# A throwaway Bean for the iOS code: bean-core on its own data dir plus an sshd only this script's keys can use, both in
# ios/.dev (gitignored). Touches neither ~/.bean nor ~/.ssh. Needs `pnpm build` first.
#   ios/dev-core.sh                        this Mac and its simulators (127.0.0.1:2222)
#   ios/dev-core.sh --listen <address>     a phone, e.g. this Mac's Tailscale address
#   ios/dev-core.sh --add "<public key>"   let a device in (the app shows its key); an iPad with --device ipad
#   ios/dev-core.sh --stub                 the same data every time, a stub model and a fake claude, and a control server for faults
#   ios/dev-core.sh --stub --port 2223     a second one beside it
# Options: --port <ssh port>, --dir <folder> (short: a socket's path has little room). A stub's are ios/.dev/1 for port 2222 and
# ios/.dev/2 for 2223; it starts afresh each time, with control on the port + 1000 and the model on the port + 2000.
# With it running, as either kind of device: (set -a; . ios/.dev/ios.env; swift test --package-path ios/BeanLink)
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
port=2222 listen=127.0.0.1 dir="" stub="" key="" device=ios
while [ $# -gt 0 ]; do
  case "$1" in
    --stub) stub=1; shift; continue ;;
    --add) key="${2:?public key}" ;;
    --device) device="${2:?ios or ipad}" ;;
    --listen) listen="${2:?address}" ;;
    --port) port="${2:?ssh port}" ;;
    --dir) dir="${2:?folder}" ;;
    *) echo "unknown option $1" >&2; exit 1 ;;
  esac
  shift 2
done
fail() { echo "$1" >&2; exit 1; }
[[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && [ "$port" -ge 1024 ] && [ "$port" -le 63535 ] || fail "--port takes 1024 to 63535"
case "$device" in ios | ipad) ;; *) fail "--device is ios or ipad" ;; esac
if [ -n "$stub" ]; then
  [ "$listen" = 127.0.0.1 ] || fail "a stub core only listens on 127.0.0.1"
  [ -z "$key" ] || fail "--add goes without --stub"
  case "$port" in 2222 | 2223) dir="${dir:-$root/ios/.dev/$((port - 2221))}" ;; esac
fi
[ -n "$dir" ] || { [ -z "$stub" ] || fail "--port $port needs a --dir of its own"; dir="$root/ios/.dev"; }
case "$dir" in /*) dev="$dir" ;; *) dev="$PWD/$dir" ;; esac
# It goes into sshd's files, quoted.
[[ "$dev" =~ ^[A-Za-z0-9/._\ -]+$ ]] || fail "can't use a folder with this name: $dev"
socket="$dev/home/.bean/core.sock"
bytes="$(printf %s "$socket" | wc -c | tr -d ' ')"
[ "$bytes" -le 100 ] || fail "the socket's path is $bytes bytes, and macOS takes about 103: pass a shorter --dir than $dev"

node="$(command -v node)"
core="$root/packages/host/dist/bean-core.js"
# What says a folder is a stub's, so that starting one never empties any other.
marker="$dev/stub.pid"

# As a real pairing's line: this key runs the attach as this one device and nothing else.
add() { # <public key> <device> [past the faults]
  # One key: anything else (options, a second line) could widen what it may do.
  [[ "$1" =~ ^(ecdsa-sha2-nistp256|ssh-ed25519)\ [A-Za-z0-9+/=]+$ ]] || fail "not a public key"
  local run="'$node' '$core' attach"
  if [ -f "$marker" ] && [ -z "${3:-}" ]; then run="'$node' '$root/ios/stub/bridge.mjs' '$dev/state.json'"; fi
  echo "restrict,command=\"HOME='$dev/home' $run --key-id $(uuidgen | tr A-Z a-z) --device $2\" $1" >> "$dev/authorized_keys"
}
if [ -n "$key" ]; then
  [ -d "$dev" ] || fail "start it once first: there is no $dev"
  add "$key" "$device"
  echo "Added."
  exit 0
fi

[ -f "$core" ] || fail "run pnpm build first"
used() { nc -z "$listen" "$1" 2>/dev/null; }
! used "$port" || fail "port $port is in use"
if [ -n "$stub" ]; then
  control=$((port + 1000)) model=$((port + 2000))
  for p in "$control" "$model"; do ! used "$p" || fail "port $p is in use"; done
  if [ -e "$dev" ]; then
    [ -f "$marker" ] || [ -z "$(ls -A "$dev")" ] || fail "$dev isn't a stub core's folder: it would be emptied"
    ! { [ -s "$marker" ] && kill -0 "$(cat "$marker")" 2>/dev/null; } || fail "a stub core is running in $dev"
    rm -rf "$dev"
  fi
fi
mkdir -p "$dev/home/.bean"
chmod 700 "$dev" "$dev/home/.bean"
[ -z "$stub" ] || echo $$ > "$marker"
rm -f "$dev/ios.env" "$dev/ipad.env"

[ -f "$dev/host_key" ] || ssh-keygen -q -t ed25519 -N "" -C "" -f "$dev/host_key"
# An iPhone, an iPad, and one more iPhone for whoever wants to be there first.
for name in ios ipad race; do
  pem="$dev/$name-key.pem"
  [ ! -f "$pem" ] || continue
  # LibreSSL writes 1 key in 256 a byte short, and CryptoKit can't read that. Only those end in base64 padding.
  while (umask 077; openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out "$pem"); grep -q = "$pem"; do :; done
  pub="$(ssh-keygen -y -f "$pem" | cut -d' ' -f1,2)"
  case "$name" in race) add "$pub" ios straight ;; *) add "$pub" "$name" ;; esac
done
[ -n "$stub" ] || [ -f "$dev/home/.bean/config.json" ] || (umask 077; echo '{ "openaiApiKey": "" }' > "$dev/home/.bean/config.json")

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
# Tests get refused on purpose, all from one address.
PerSourcePenalties no
S

pids=""
cleanup() {
  trap - EXIT
  trap '' INT TERM
  rm -f "$dev/ios.env" "$dev/ipad.env"
  for pid in $pids; do
    [ -n "$stub" ] || pkill -P "$pid" 2>/dev/null || true # sshd's open connections outlive it
    kill "$pid" 2>/dev/null || true
  done
  for pid in $pids; do
    for _ in $(seq 100); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -9 "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ -n "$stub" ]; then
  # Nothing of this Mac's own: no API key, no CLI of its user, and the fake claude before any other. `env` becomes node, so $! is node's.
  run=(env -i HOME="$dev/home" PATH="$root/ios/stub/bin:$(dirname "$node"):/usr/bin:/bin:/usr/sbin:/sbin" SHELL=/bin/sh USER="$(id -un)"
    LANG=en_US.UTF-8 TMPDIR="${TMPDIR:-/tmp}" TZ=UTC OPENAI_BASE_URL="http://127.0.0.1:$model/v1")
  "${run[@]}" "$node" "$root/ios/stub/seed.mjs"
  token="$(openssl rand -hex 32)"
  BEAN_STUB_TOKEN="$token" "$node" "$root/ios/stub/control.mjs" "$dev" "$port" "$control" "$model" &
else
  run=(env TZ="${TZ:-UTC}" HOME="$dev/home")
  /usr/sbin/sshd -D -e -f "$dev/sshd_config" &
fi
ssh_pid=$!
pids="$ssh_pid"
"${run[@]}" "$node" "$core" &
core_pid=$!
pids="$core_pid $ssh_pid"

ready() { [ -S "$socket" ] && used "$port" && { [ -z "$stub" ] || used "$control"; }; }
for _ in $(seq 150); do
  kill -0 "$core_pid" 2>/dev/null && kill -0 "$ssh_pid" 2>/dev/null || fail "it didn't start: see above"
  ! ready || break
  sleep 0.2
done
ready || fail "it didn't start within 30 seconds"

# What the tests read. There only while it runs.
for device in ios ipad; do
  (umask 077
  {
    echo "BEAN_DEV_PORT=$port"
    echo "BEAN_DEV_DEVICE=$device"
    echo "BEAN_DEV_USER='$(id -un)'" # a simulator doesn't know
    echo "BEAN_DEV_KEY='$dev/$device-key.pem'"
    [ -z "$stub" ] || printf 'BEAN_DEV_CONTROL_PORT=%s\nBEAN_DEV_CONTROL_TOKEN=%s\n' "$control" "$token"
  } > "$dev/$device.env.tmp")
  mv "$dev/$device.env.tmp" "$dev/$device.env"
done
echo "Bean for the iOS code: $(id -un)@$listen port $port, $(ssh-keygen -lf "$dev/host_key.pub" | cut -d' ' -f2)"
echo "For the tests: $dev/ios.env, $dev/ipad.env"
wait "$core_pid"
