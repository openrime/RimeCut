#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ARTIFACT_DIR="${RIMECUT_ARTIFACT_DIR:-$REPO_ROOT/ci-delivery/macos}"
RESULTS_DIR="${RIMECUT_E2E_RESULTS:-$REPO_ROOT/e2e-results/macos}"
PORT=4445
TIMEOUT="${RIMECUT_E2E_TIMEOUT:-180}"
APP_PID=""
MOUNT_POINT=""
TEST_ROOT=""

kill_app() {
  if [[ -n "$APP_PID" ]] && kill -0 "$APP_PID" 2>/dev/null; then
    kill "$APP_PID" 2>/dev/null || true
    for _ in $(seq 1 10); do
      kill -0 "$APP_PID" 2>/dev/null || break
      sleep 1
    done
    kill -9 "$APP_PID" 2>/dev/null || true
    wait "$APP_PID" 2>/dev/null || true
  fi
  APP_PID=""
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  set +e
  kill_app
  if [[ -n "$MOUNT_POINT" ]] && mount | grep -Fq "on $MOUNT_POINT "; then
    hdiutil detach "$MOUNT_POINT" -force >>"$RESULTS_DIR/cleanup.log" 2>&1
  fi
  [[ -n "$MOUNT_POINT" ]] && rmdir "$MOUNT_POINT" 2>/dev/null
  [[ -n "$TEST_ROOT" ]] && rm -rf "$TEST_ROOT"
  echo "cleanup completed with test status $status" >>"$RESULTS_DIR/cleanup.log"
  exit "$status"
}
trap cleanup EXIT INT TERM

mkdir -p "$RESULTS_DIR"
: >"$RESULTS_DIR/cleanup.log"
bun "$REPO_ROOT/scripts/ci-artifacts.mjs" verify \
  --directory "$ARTIFACT_DIR" --platform macos \
  --commit "${CI_COMMIT_SHA:?CI_COMMIT_SHA is required}" \
  --pipeline "${CI_PIPELINE_ID:?CI_PIPELINE_ID is required}"
DMG_PATH="$(bun "$REPO_ROOT/scripts/ci-artifacts.mjs" path \
  --directory "$ARTIFACT_DIR" --platform macos \
  --commit "$CI_COMMIT_SHA" --pipeline "$CI_PIPELINE_ID" --role dmg)"

TEST_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/rimecut-packaged-e2e-XXXXXX")"
MOUNT_POINT="$(mktemp -d "${TMPDIR:-/tmp}/rimecut-dmg-XXXXXX")"
hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT_POINT" "$DMG_PATH" \
  >"$RESULTS_DIR/hdiutil-attach.log" 2>&1

APP_BUNDLE_LIST="$TEST_ROOT/app-bundles.txt"
find "$MOUNT_POINT" -maxdepth 2 -type d -name "RimeCut.app" >"$APP_BUNDLE_LIST"
APP_BUNDLE_COUNT="$(wc -l <"$APP_BUNDLE_LIST" | tr -d ' ')"
if [[ "$APP_BUNDLE_COUNT" != "1" ]]; then
  printf 'expected one RimeCut.app in DMG, found %s\n' "$APP_BUNDLE_COUNT" >&2
  exit 1
fi
APP_BUNDLE="$(head -n 1 "$APP_BUNDLE_LIST")"
APP_BINARY_NAME="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP_BUNDLE/Contents/Info.plist")"
APP_EXECUTABLE="$APP_BUNDLE/Contents/MacOS/$APP_BINARY_NAME"
[[ -x "$APP_EXECUTABLE" ]] || { echo "application executable is missing: $APP_EXECUTABLE" >&2; exit 1; }

mkdir -p "$TEST_ROOT/default-home" "$TEST_ROOT/e2e-home"

if nc -z 127.0.0.1 "$PORT" 2>/dev/null; then
  echo "port $PORT is already occupied before application startup" >&2
  exit 1
fi

env -u RIMECUT_E2E_WEBDRIVER RIMECUT_E2E_ISOLATION=1 RIMECUT_DATA_DIR="$TEST_ROOT/default-data" \
  CFFIXED_USER_HOME="$TEST_ROOT/default-home" \
  "$APP_EXECUTABLE" >"$RESULTS_DIR/default-startup.log" 2>&1 &
APP_PID=$!
sleep 8
if ! kill -0 "$APP_PID" 2>/dev/null; then
  echo "packaged application exited during default startup" >&2
  exit 1
fi
if nc -z 127.0.0.1 "$PORT" 2>/dev/null; then
  echo "normal release startup unexpectedly exposed WebDriver port $PORT" >&2
  exit 1
fi
kill_app

export RIMECUT_E2E_WEBDRIVER=1
export RIMECUT_E2E_ISOLATION=1
export RIMECUT_DATA_DIR="$TEST_ROOT/e2e-data"
export RIMECUT_E2E_FIXTURES="$REPO_ROOT/tests/ui_automation/fixtures"
export RIMECUT_E2E_RESULTS="$RESULTS_DIR"
export BASE_URL="tauri://localhost"
CFFIXED_USER_HOME="$TEST_ROOT/e2e-home" \
  "$APP_EXECUTABLE" >"$RESULTS_DIR/application.log" 2>&1 &
APP_PID=$!

elapsed=0
until curl -fsS --max-time 2 "http://127.0.0.1:$PORT/status" \
  >"$RESULTS_DIR/webdriver-status.json" 2>"$RESULTS_DIR/webdriver-wait.log"; do
  kill -0 "$APP_PID" 2>/dev/null || { echo "packaged application exited before WebDriver was ready" >&2; exit 1; }
  (( elapsed >= TIMEOUT )) && { echo "timed out waiting for WebDriver" >&2; exit 1; }
  sleep 1
  ((elapsed += 1))
done

# Launching the binary from a shell leaves WKWebView in a background app.
# Activate this exact bundle before media decoding and animation-based tests.
/usr/bin/open -a "$APP_BUNDLE"


# Snapshot failures can originate outside the WebView (locked GUI session,
# sleeping/offline display). Preserve native state instead of weakening pixels.
{
  date -u
  /usr/sbin/ioreg -n Root -d1
  /usr/bin/pmset -g assertions
  /usr/sbin/system_profiler SPDisplaysDataType
} >"$RESULTS_DIR/display-session.txt" 2>&1

cd "$REPO_ROOT/tests/ui_automation"
bun install --frozen-lockfile
bun run test
