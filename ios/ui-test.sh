#!/usr/bin/env bash
# The UI test in a simulator, against a throwaway stub-model Bean. Usage: ios/ui-test.sh <simulator udid> [xcodebuild options, e.g. -only-testing:BeanUITests/ChatTests]
set -euo pipefail
cd "$(dirname "$0")"
# A fresh Home: an old reply must not pass for a new one. With one project and one sprout that already ran.
rm -rf .dev/home-stub
mkdir -p .dev/home-stub/demo .dev/home-stub/.bean/routines
echo "[{ \"name\": \"demo\", \"path\": \"$PWD/.dev/home-stub/demo\" }]" > .dev/home-stub/.bean/projects.json
echo '{ "name": "digest", "enabled": false, "cron": "0 8 * * *", "steps": [{ "kind": "chat", "instruction": "Say hi" }], "sinks": {} }' > .dev/home-stub/.bean/routines/digest.json
now="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
echo "{ \"digest\": { \"history\": [{ \"id\": \"run-1\", \"startedAt\": \"$now\", \"finishedAt\": \"$now\", \"status\": \"ok\", \"digest\": \"## Today\\n\\nTwo **things** to read.\", \"steps\": [] }] } }" > .dev/home-stub/.bean/routines/.state.json
# PUSH=<apns.json>: testPush too, through Apple's real push service.
if [ -n "${PUSH:-}" ]; then
  cp "$PUSH" .dev/home-stub/.bean/apns.json
  echo '{ "name": "minute", "enabled": true, "cron": "* * * * *", "steps": [{ "kind": "command", "command": "echo Fresh from the oven" }], "sinks": { "notify": true } }' > .dev/home-stub/.bean/routines/minute.json
  export TEST_RUNNER_BEAN_PUSH=1
fi
./dev-core.sh --stub > .dev/stub.log 2>&1 &
trap 'kill $! 2>/dev/null' EXIT
for _ in $(seq 40); do grep -q "bean-core on" .dev/stub.log && break; sleep 0.5; done
rm -rf .build/ui.xcresult
export TEST_RUNNER_BEAN_USER="$(id -un)" TEST_RUNNER_BEAN_HOST_KEY="$(cut -d' ' -f1,2 .dev/host_key.pub)"
xcodebuild -project Bean.xcodeproj -scheme Bean -destination "id=$1" -derivedDataPath .build/xcode ARCHS=arm64 \
  -resultBundlePath .build/ui.xcresult -quiet "${@:2}" test 2>&1 | grep -E "error:|BEAN|passed|failed|skipped" || true
xcrun xcresulttool get test-results summary --path .build/ui.xcresult | grep -E '"(result|passedTests|failedTests|skippedTests)"'
