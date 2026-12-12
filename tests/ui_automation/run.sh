#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT=4445
TIMEOUT=600

kill_tree() {
  local pid=$1
  for child in $(pgrep -P "$pid" 2>/dev/null); do
    kill_tree "$child"
  done
  kill "$pid" 2>/dev/null || true
}

cleanup() {
  if [[ -n "${APP_PID:-}" ]]; then
    kill_tree "$APP_PID"
    wait "$APP_PID" 2>/dev/null || true
  fi
  if [[ -n "${TEST_DATA_DIR:-}" ]]; then
    rm -rf "$TEST_DATA_DIR"
  fi
  rm -rf "$REPO_ROOT/apps/web/public/test-fixtures"
}
trap cleanup EXIT

TEST_DATA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rimecut-test-XXXXXX")"
export RIMECUT_DATA_DIR="$TEST_DATA_DIR"
# Offset window to virtual display (set to primary display width if BetterDisplay is active)
export DISPLAY_OFFSET="${DISPLAY_OFFSET:-}"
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

  FIXTURES_DIR="$REPO_ROOT/tests/ui_automation/fixtures"
  mkdir -p "$FIXTURES_DIR"
  echo "Generating test fixtures with ffmpeg..."
  ffmpeg -f lavfi -i "color=c=blue:s=320x240:d=1:r=30" -f lavfi -i "sine=frequency=1000:sample_rate=48000" -shortest -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 96k -y "$FIXTURES_DIR/test-video.mp4" 2>/dev/null
  ffmpeg -f lavfi -i "color=c=red:s=640x320:d=1:r=30" -f lavfi -i "sine=frequency=440:sample_rate=48000" -shortest -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 96k -y "$FIXTURES_DIR/test-panoramic.mp4" 2>/dev/null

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
while ! nc -z 127.0.0.1 "$PORT" 2>/dev/null; do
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
npx wdio run wdio.conf.ts || TEST_EXIT=$?
exit $TEST_EXIT
