#!/usr/bin/env bash
# The UI test in a simulator, against a throwaway stub-model Bean. Usage: ios/ui-test.sh <simulator udid>
set -euo pipefail
cd "$(dirname "$0")"
rm -rf .dev/home-stub # a fresh Home: an old reply must not pass for a new one
./dev-core.sh --stub > .dev/stub.log 2>&1 &
trap 'kill $! 2>/dev/null' EXIT
for _ in $(seq 40); do grep -q "bean-core on" .dev/stub.log && break; sleep 0.5; done
rm -rf .build/ui.xcresult
export TEST_RUNNER_BEAN_USER="$(id -un)" TEST_RUNNER_BEAN_HOST_KEY="$(cut -d' ' -f1,2 .dev/host_key.pub)"
xcodebuild -project Bean.xcodeproj -scheme Bean -destination "id=$1" -derivedDataPath .build/xcode ARCHS=arm64 \
  -resultBundlePath .build/ui.xcresult -quiet test 2>&1 | grep -E "error:|BEAN|passed|failed|skipped" || true
xcrun xcresulttool get test-results summary --path .build/ui.xcresult | grep -E '"(result|passedTests|failedTests|skippedTests)"'
