#!/usr/bin/env bash
# Windows E2E test runner (Git Bash)
#
# Usage:
#   ./tests/ui_automation/run-win.sh
#   bun run test:e2e:win
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT=4445
TIMEOUT=600

APP_PID=""

cleanup() {
  if [[ -n "$APP_PID" ]]; then
    # Git Bash: taskkill /T kills the entire process tree
    taskkill //F //T //PID "$APP_PID" 2>/dev/null || true
    wait "$APP_PID" 2>/dev/null || true
  fi
  if [[ -n "${TEST_DATA_DIR:-}" ]]; then
    rm -rf "$TEST_DATA_DIR"
  fi
  rm -rf "$REPO_ROOT/apps/web/public/test-fixtures"
}
trap cleanup EXIT

# Use Windows %TEMP% for temp directory
TEST_DATA_DIR="$(mktemp -d "${TEMP:-${TMP:-/tmp}}/rimecut-test-XXXXXX")"
export RIMECUT_DATA_DIR="$TEST_DATA_DIR"
export CI=false
if [[ -n "${RIMECUT_EXTERNAL_FIXTURE_ROOT:-}" ]]; then
  export RIMECUT_E2E_FIXTURES="$RIMECUT_EXTERNAL_FIXTURE_ROOT"
  [[ -f "$RIMECUT_E2E_FIXTURES/hero8.mp4" ]] || {
    echo "missing external fixture: $RIMECUT_E2E_FIXTURES/hero8.mp4" >&2
    exit 1
  }
  mkdir -p "$REPO_ROOT/apps/web/public/test-fixtures"
  cp "$RIMECUT_E2E_FIXTURES/hero8.mp4" "$REPO_ROOT/apps/web/public/test-fixtures/hero8.mp4"
else
  export RIMECUT_E2E_FIXTURES="$REPO_ROOT/tests/ui_automation/fixtures"
  # Generate test fixtures — always regenerate on Windows since
  # macOS run.sh creates H.264 but DXVA needs HEVC.
  FIXTURES_DIR="$REPO_ROOT/tests/ui_automation/fixtures"
  mkdir -p "$FIXTURES_DIR"
  echo "Generating HEVC test fixtures with ffmpeg..."
  ffmpeg -f lavfi -i "testsrc2=s=320x240:d=1:r=30" \
    -f lavfi -i "sine=frequency=1000:sample_rate=48000" -shortest \
    -c:v libx265 -preset ultrafast -pix_fmt yuv420p -tag:v hvc1 \
    -c:a aac -b:a 96k -y "$FIXTURES_DIR/test-video.mp4" 2>/dev/null
  ffmpeg -f lavfi -i "testsrc2=s=640x320:d=2:r=30" \
    -f lavfi -i "sine=frequency=440:sample_rate=48000" -shortest \
    -c:v libx265 -preset ultrafast -pix_fmt yuv420p -tag:v hvc1 \
    -c:a aac -b:a 96k -y "$FIXTURES_DIR/test-panoramic.mp4" 2>/dev/null

  # Copy fixtures to Vite's public dir so tests can fetch them via HTTP
  mkdir -p "$REPO_ROOT/apps/web/public/test-fixtures"
  cp "$FIXTURES_DIR"/*.mp4 "$REPO_ROOT/apps/web/public/test-fixtures/"
fi

echo "Starting Tauri dev app..."
echo "Test data dir: $TEST_DATA_DIR"
cd "$REPO_ROOT"
bun run dev:tauri &
APP_PID=$!

echo "Waiting for WebDriver server on port $PORT (timeout ${TIMEOUT}s)..."
elapsed=0
while ! curl -sf "http://127.0.0.1:$PORT/status" > /dev/null 2>&1; do
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    echo "App process exited unexpectedly"
    exit 1
  fi
  if (( elapsed >= TIMEOUT )); then
    echo "Timeout waiting for port $PORT"
    exit 1
  fi
  sleep 1
  ((elapsed++))
done
echo "WebDriver server ready."

echo "Running tests..."
cd "$REPO_ROOT/tests/ui_automation"
bun install --frozen-lockfile
TEST_EXIT=0
./node_modules/.bin/wdio run wdio.conf.ts || TEST_EXIT=$?
exit $TEST_EXIT
