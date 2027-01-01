#!/usr/bin/env bash
# Two stub cores side by side, BeanLink's live tests against each as an iPhone and as an iPad, and nothing left running after.
# CI's `dev-core` job. Needs `pnpm build` first, and ports 2222 and 2223 with theirs.
set -euo pipefail
cd "$(dirname "$0")/../.."
logs="$(mktemp -d)"
cores=""
trap 'kill $cores 2>/dev/null || true; wait' EXIT
for n in 1 2; do
  rm -f "ios/.dev/$n/ios.env" "ios/.dev/$n/ipad.env" # a killed run's
  ios/dev-core.sh --stub --port $((2221 + n)) > "$logs/core-$n.log" 2>&1 &
  cores="$cores $!"
done
swift build --build-tests --package-path ios/BeanLink
tests="$(swift build --package-path ios/BeanLink --show-bin-path)/BeanLinkTests.xctest"
[ -d "$tests" ] || { echo "no $tests" >&2; exit 1; }
n=0
for core in $cores; do
  n=$((n + 1))
  until [ -f "ios/.dev/$n/ipad.env" ]; do
    kill -0 "$core" 2>/dev/null || { cat "$logs/core-$n.log"; exit 1; }
    sleep 0.2
  done
done

# One device at a time on a core, both cores at once: hence xctest itself, as one `swift test` waits for the other.
live() {
  local rc=0
  for device in ios ipad; do
    echo "== core $1 as $device"
    (set -a && . "ios/.dev/$1/$device.env" && xcrun xctest -XCTest BeanLinkTests.LiveAttachTests,BeanLinkTests.StubCoreTests "$tests") || rc=1
  done
  return $rc
}
failed=""
live 1 > "$logs/tests-1.log" 2>&1 & first=$!
live 2 > "$logs/tests-2.log" 2>&1 & second=$!
wait $first || failed="$failed core-1"
wait $second || failed="$failed core-2"
cat "$logs"/tests-*.log
[ -z "$failed" ] || tail -n 100 "$logs"/core-*.log

below() { for pid in $(pgrep -P "$1"); do echo "$pid"; below "$pid"; done; }
all="$cores $(for core in $cores; do below "$core"; done)"
[ "$(echo $all | wc -w)" -ge 8 ] || { echo "expected a core, a control server and an sshd for each" >&2; exit 1; }
kill $cores
wait $cores || true
for pid in $all; do
  ! kill -0 "$pid" 2>/dev/null || { echo "still running: $(ps -o pid=,command= -p "$pid")" >&2; failed="$failed leftovers"; }
done
[ -z "$failed" ] || { echo "failed:$failed" >&2; exit 1; }
echo "Both cores are fine, and gone."
