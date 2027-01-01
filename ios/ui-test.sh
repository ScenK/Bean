#!/usr/bin/env bash
# The app's tests on an iOS 27 iPhone and iPad simulator, beside two stub cores of its own (ports 2222 and 2223 with theirs).
# One run at a time on a machine: a second one waits. CI's `ios-ui` job, on main only.
# Needs `pnpm build` first. BEAN_FORCE_UI_TEST_FAILURE=1 = only the smoke test, failing on purpose: this must then fail too.
set -euo pipefail
cd "$(dirname "$0")"

# Every checkout shares the simulators and the ports. The lock is on the open file, so it goes when this shell does, however that ends:
# hence `9>&-` on each child that could outlive it.
lock=/tmp/bean-ios-ui-test.lock
exec 9>> "$lock"
if ! lockf -s -t 0 9; then
  echo "ui-test: another run is on this machine: waiting for $lock"
  lockf 9
fi
started=$(date +%s)
# What a run killed with -9 left behind, by its parent (none) and its command line: it holds the ports, or drives a simulator.
while pkill -P 1 -f '^bash \./dev-core\.sh --stub --port 222[23]$|xcodebuild -project Bean\.xcodeproj -scheme Bean -derivedDataPath \.build/xcode '; do sleep 1; done

# Every UI test there is, and the ones the iPad runs too. One that is missing here, didn't run or was skipped fails the whole run.
smoke=SmokeTests/testTheKeyOutlivesTheAppAndTheStubCoresAnswer
macs=MacsTests/testTwoMacsAtOneAddress
list=ChatTests/testTheListOfChats
paging=ChatTests/testHomeFromItsEndToItsStart
writing=ChatTests/testWritingToBean
cards=ChatTests/testTheCardsOfBean
iphone_tests=("$smoke" "$macs" MacsTests/testAChangedHostKeyStopsEverything MacsTests/testWhyAMacCannotBeUsed
  "$paging" ChatTests/testRowsOfANewerBean ChatTests/testHomeWithoutAConnection "$list"
  "$writing" ChatTests/testASkillAndTheMenuOfAMessage ChatTests/testAPrivateChat
  "$cards" ChatTests/testAnotherDeviceIsFirst)
ipad_tests=("$smoke" "$macs" "$list" "$paging" "$writing" "$cards")
iphone_most=20 ipad_most=8
iphone_only=(-only-testing:BeanTests -only-testing:BeanUITests)
if [ "${BEAN_FORCE_UI_TEST_FAILURE:-}" = 1 ]; then
  iphone_tests=("$smoke") ipad_tests=("$smoke") iphone_only=("-only-testing:BeanUITests/$smoke")
fi
ipad_only=("${ipad_tests[@]/#/-only-testing:BeanUITests/}")

fail() { echo "ui-test: $1" >&2; exit 1; }
simulators="$(xcrun simctl list devices available --json)"
simulator() { # <iPhone or iPad>: "<udid> <state>", on the newest iOS 27 there is
  jq -r --arg kind "$1" '[.devices | to_entries[] | select(.key | test("SimRuntime\\.iOS-27-")) | {minor: (.key | split("-")[2] | tonumber), device: .value[]}
    | select(.device.deviceTypeIdentifier | contains("SimDeviceType." + $kind))] | sort_by(-.minor) | .[0].device // empty | "\(.udid) \(.state)"' <<< "$simulators"
}
read -r iphone iphone_state <<< "$(simulator iPhone)"
read -r ipad ipad_state <<< "$(simulator iPad)"
[ -n "$iphone" ] || fail "no iOS 27 iPhone simulator: add one in Xcode"
[ -n "$ipad" ] || fail "no iOS 27 iPad simulator: add one in Xcode"

out=.build/ui
rm -rf "$out"
mkdir -p "$out"
cores=""
# This run's only: a simulator that stayed booted has earlier ones' too.
links() { xcrun simctl spawn "$1" log show --start "@$started" --style compact --predicate 'subsystem == "dev.scenk.bean.link"'; } # <udid>
# How far each connection got, on both sides, so that one that hung says where (#2018). The bridges' times are UTC, the simulators' local.
connections() { # <lines of each log, for `tail -n`>
  for n in 1 2; do echo "== .dev/$n/bridge.log"; tail -n "$1" ".dev/$n/bridge.log"; done
  for id in "$iphone" "$ipad"; do
    echo "== connections of simulator $id"
    links "$id" | tail -n "$1"
  done
}
cleanup() {
  if [ "$1" != 0 ]; then connections 300 2>&1 || true
  # The app connects again by itself, so a run can pass with a connection that hung (#2033).
  elif [ -n "$({ links "$iphone"; links "$ipad"; } | grep '\] noAnswer after ')" ]; then
    echo "ui-test: passed, but a connection ended with noAnswer:"
    connections +1 2>&1 || true
  fi
  pkill -P $$ || true # the stub cores, and what a killed run was in the middle of
  wait
  # Only what this run started.
  if [ "$iphone_state" != Booted ]; then xcrun simctl shutdown "$iphone"; fi
  if [ "$ipad_state" != Booted ]; then xcrun simctl shutdown "$ipad"; fi
}
trap 'cleanup $?' EXIT

for n in 1 2; do
  rm -f ".dev/$n/ios.env" ".dev/$n/ipad.env" # a killed run's
  ./dev-core.sh --stub --port $((2221 + n)) > "$out/core-$n.log" 2>&1 9>&- &
  cores="$cores $!"
done
xcrun simctl bootstatus "$iphone" -b > "$out/iphone-boot.log" 9>&- & iphone_boot=$!
xcrun simctl bootstatus "$ipad" -b > "$out/ipad-boot.log" 9>&- & ipad_boot=$!

xcodebuild=(xcodebuild -project Bean.xcodeproj -scheme Bean -derivedDataPath .build/xcode)
# Signed ad hoc, never CODE_SIGNING_ALLOWED=NO: an unsigned app has no Keychain.
"${xcodebuild[@]}" build-for-testing -quiet -destination "id=$iphone" CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM= 9>&-
wait "$iphone_boot" || fail "the iPhone simulator didn't boot"
wait "$ipad_boot" || fail "the iPad simulator didn't boot"
n=0
for core in $cores; do
  n=$((n + 1))
  until [ -f ".dev/$n/ipad.env" ]; do
    kill -0 "$core" 2>/dev/null || { cat "$out/core-$n.log" >&2; fail "stub core $n didn't start"; }
    sleep 0.2
  done
done
# One device, two Macs: the second core lets the first one's devices in too.
for device in ios ipad; do ./dev-core.sh --dir .dev/2 --device "$device" --add "$(ssh-keygen -y -f ".dev/1/$device-key.pem")"; done

# xcodebuild hands TEST_RUNNER_<name> to the tests as <name>: the first core's BEAN_DEV_…, the second's BEAN_DEV2_….
run() ( # <ios or ipad> <udid> <result> <-only-testing:…>…
  exec 9>&- # by itself: on the `exec` below, bash 3.2 would leave a copy open
  set -a
  eval "$(sed 's/^/TEST_RUNNER_/' ".dev/1/$1.env")"
  eval "$(sed 's/^BEAN_DEV_/TEST_RUNNER_BEAN_DEV2_/' ".dev/2/$1.env")"
  TEST_RUNNER_BEAN_FORCE_UI_TEST_FAILURE="${BEAN_FORCE_UI_TEST_FAILURE:-}"
  exec "${xcodebuild[@]}" test-without-building -destination "id=$2" -resultBundlePath "$3" -parallel-testing-enabled NO \
    -test-timeouts-enabled YES -default-test-execution-time-allowance 600 "${@:4}" # a failed XCUIElement call can leave an async test hanging
)
# What ran, by the result itself: xcodebuild is content with no tests at all, and with skipped ones.
check() { # <result> <most UI tests> <expected UI test>…
  local tests ran want
  tests="$(xcrun xcresulttool get test-results tests --path "$1")" || return 1
  ran="$(jq -r '.. | objects | select(.nodeType == "UI test bundle") | .. | objects | select(.nodeType == "Test Case") | "\(.nodeIdentifier | rtrimstr("()")) \(.result)"' <<< "$tests" | sort)" || return 1
  want="$(printf '%s Passed\n' "${@:3}" | sort)"
  echo "$1: $ran"
  [ "$ran" = "$want" ] || { printf 'ui-test: %s: expected exactly\n%s\n' "$1" "$want" >&2; return 1; }
  [ "$(wc -l <<< "$ran")" -le "$2" ] || { echo "ui-test: $1: more than $2 UI tests" >&2; return 1; }
}
unit_check() { # <result>: some unit tests ran, and all passed
  xcrun xcresulttool get test-results tests --path "$1" | jq -e '[.. | objects | select(.nodeType == "Unit test bundle") | .. | objects | select(.nodeType == "Test Case") | .result]
    | length > 0 and all(. == "Passed")' > /dev/null || { echo "ui-test: $1: BeanTests didn't all run and pass" >&2; return 1; }
}

rc=0
run ios "$iphone" "$out/iphone.xcresult" "${iphone_only[@]}" || rc=$?
run ipad "$ipad" "$out/ipad.xcresult" "${ipad_only[@]}" || rc=$?
check "$out/iphone.xcresult" "$iphone_most" "${iphone_tests[@]}" || rc=1
check "$out/ipad.xcresult" "$ipad_most" "${ipad_tests[@]}" || rc=1
if [ "${BEAN_FORCE_UI_TEST_FAILURE:-}" != 1 ]; then unit_check "$out/iphone.xcresult" || rc=1; fi
[ "$rc" = 0 ] || tail -n 50 "$out"/core-*.log
exit "$rc"
