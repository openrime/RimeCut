#!/usr/bin/env bash
set -euo pipefail

# iOS E2E test runner — supports both Simulator and real device.
#
# Usage:
#   ./run-ios.sh                           # auto-pick: real device if connected, else simulator
#   ./run-ios.sh --simulator               # force simulator
#   ./run-ios.sh --device                  # force real device (must be connected)
#   ./run-ios.sh --simulator "iPhone 17 Pro"   # specific simulator by name
#   DEVICE_ID=XXXXXXXX ./run-ios.sh        # specific device by UDID

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT=4445
BUNDLE_ID="com.rimecut.app"

MODE=""        # "simulator" or "device"
DEVICE_NAME=""
DEVICE_ID="${DEVICE_ID:-}"
IPROXY_PID=""

# ── Parse arguments ──

while [[ $# -gt 0 ]]; do
  case "$1" in
    --simulator|-s) MODE="simulator"; shift ;;
    --device|-d)    MODE="device"; shift ;;
    *)              DEVICE_NAME="$1"; shift ;;
  esac
done

# ── Auto-detect mode ──

if [[ -z "$MODE" && -z "$DEVICE_ID" ]]; then
  # Check for USB-connected real device (WiFi-only won't work for WebDriver)
  DEVCTL_TMP=$(mktemp)
  xcrun devicectl list devices -j "$DEVCTL_TMP" 2>/dev/null
  if python3 -c "
import json, sys
data = json.load(open(sys.argv[1]))
for d in data.get('result', {}).get('devices', []):
    if d.get('connectionProperties', {}).get('transportType') == 'wired':
        sys.exit(0)
sys.exit(1)
" "$DEVCTL_TMP" 2>/dev/null; then
    MODE="device"
    echo "Auto-detected USB-connected real device, using --device mode"
  else
    MODE="simulator"
    if xcrun devicectl list devices 2>/dev/null | grep -q "available"; then
      echo "Real device found but not USB-connected (WiFi only won't work). Using --simulator mode."
    else
      echo "No real device found, using --simulator mode"
    fi
  fi
  rm -f "$DEVCTL_TMP"
elif [[ -z "$MODE" ]]; then
  # DEVICE_ID is set — figure out if it's a simulator or real device
  if xcrun simctl list devices -j 2>/dev/null | python3 -c "
import json, sys
data = json.load(sys.stdin)
for rt, devs in data['devices'].items():
    for d in devs:
        if d['udid'] == sys.argv[1]: sys.exit(0)
sys.exit(1)
" "$DEVICE_ID" 2>/dev/null; then
    MODE="simulator"
  else
    MODE="device"
  fi
fi

echo "Mode: $MODE"

# ── Cleanup ──

cleanup() {
  if [[ "$MODE" == "device" ]]; then
    [[ -n "$IPROXY_PID" ]] && kill "$IPROXY_PID" 2>/dev/null || true
  else
    xcrun simctl terminate "$DEVICE_ID" "$BUNDLE_ID" 2>/dev/null || true
  fi
  rm -rf "$REPO_ROOT/apps/web/public/test-fixtures"
}
trap cleanup EXIT

# ── Generate test fixtures ──

FIXTURES_DIR="$REPO_ROOT/tests/ui_automation/fixtures"
export RIMECUT_E2E_FIXTURES="$FIXTURES_DIR"
export RIMECUT_E2E_PLATFORM=ios
mkdir -p "$FIXTURES_DIR"
echo "Generating test fixtures with ffmpeg..."
ffmpeg -f lavfi -i "color=c=blue:s=320x240:d=1:r=30" -f lavfi -i "sine=frequency=1000:sample_rate=48000" -shortest -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 96k -y "$FIXTURES_DIR/test-video.mp4" 2>/dev/null
ffmpeg -f lavfi -i "color=c=red:s=640x320:d=1:r=30" -f lavfi -i "sine=frequency=440:sample_rate=48000" -shortest -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 96k -y "$FIXTURES_DIR/test-panoramic.mp4" 2>/dev/null

mkdir -p "$REPO_ROOT/apps/web/public/test-fixtures"
cp "$FIXTURES_DIR"/*.mp4 "$REPO_ROOT/apps/web/public/test-fixtures/"

# ══════════════════════════════════════════════════
#  SIMULATOR MODE
# ══════════════════════════════════════════════════

run_simulator() {
  local TIMEOUT=120

  # ── Resolve simulator device ──

  if [[ -n "$DEVICE_NAME" ]]; then
    # User specified a name
    DEVICE_ID=$(xcrun simctl list devices available -j \
      | python3 -c "
import json, sys
data = json.load(sys.stdin)
for runtime, devices in data['devices'].items():
    for d in devices:
        if d['name'] == sys.argv[1] and d['isAvailable']:
            print(d['udid']); sys.exit(0)
sys.exit(1)
" "$DEVICE_NAME" 2>/dev/null) || { echo "Simulator '$DEVICE_NAME' not found"; exit 1; }

  elif [[ -n "$DEVICE_ID" ]]; then
    # User specified UDID via env
    DEVICE_NAME=$(xcrun simctl list devices available -j \
      | python3 -c "
import json, sys
data = json.load(sys.stdin)
for runtime, devices in data['devices'].items():
    for d in devices:
        if d['udid'] == sys.argv[1] and d['isAvailable']:
            print(d['name']); sys.exit(0)
sys.exit(1)
" "$DEVICE_ID" 2>/dev/null) || { echo "Simulator UDID '$DEVICE_ID' not found"; exit 1; }

  else
    # Auto-detect: prefer booted, then pick newest available iPhone
    eval "$(xcrun simctl list devices booted -j \
      | python3 -c "
import json, sys, shlex
data = json.load(sys.stdin)
for runtime, devices in data['devices'].items():
    for d in devices:
        if d['state'] == 'Booted':
            print(f'DEVICE_NAME={shlex.quote(d[\"name\"])} DEVICE_ID={d[\"udid\"]}')
            sys.exit(0)
sys.exit(1)
" 2>/dev/null)" || true

    if [[ -z "${DEVICE_NAME:-}" ]]; then
      # No booted simulator — find newest available iPhone
      eval "$(xcrun simctl list devices available -j \
        | python3 -c "
import json, sys, shlex, re
data = json.load(sys.stdin)
best = None
best_ver = (0, 0)
for runtime, devices in data['devices'].items():
    m = re.search(r'iOS[- ](\d+)[.-](\d+)', runtime)
    if not m: continue
    ver = (int(m.group(1)), int(m.group(2)))
    for d in devices:
        if not d['isAvailable']: continue
        if 'iPhone' not in d['name']: continue
        if ver > best_ver or (ver == best_ver and 'Pro' in d['name']):
            best = d
            best_ver = ver
if best:
    print(f'DEVICE_NAME={shlex.quote(best[\"name\"])} DEVICE_ID={best[\"udid\"]}')
    sys.exit(0)
sys.exit(1)
" 2>/dev/null)" || { echo "No available iPhone simulator found"; exit 1; }
      echo "Booting $DEVICE_NAME..."
      xcrun simctl boot "$DEVICE_ID" 2>/dev/null || true
    fi
  fi

  echo "Simulator: $DEVICE_NAME ($DEVICE_ID)"

  # ── Build ──

  rm -rf "$REPO_ROOT/apps/tauri/src-tauri/gen/apple/build"
  echo "Building Tauri iOS app for simulator..."
  cd "$REPO_ROOT/apps/tauri"
  bun run tauri ios build --debug --target aarch64-sim 2>&1

  APP_PATH=$(find "$REPO_ROOT/apps/tauri/src-tauri/gen/apple/build" -name "RimeCut.app" -type d 2>/dev/null | head -1)
  if [[ -z "$APP_PATH" ]]; then
    echo "Could not find built RimeCut.app"
    exit 1
  fi

  # ── Install and launch ──

  echo "Installing on simulator ($DEVICE_NAME)..."
  xcrun simctl install "$DEVICE_ID" "$APP_PATH"
  echo "Launching..."
  xcrun simctl launch "$DEVICE_ID" "$BUNDLE_ID"

  # ── Wait for WebDriver ──

  echo "Waiting for WebDriver on port $PORT..."
  local elapsed=0
  while ! nc -z 127.0.0.1 "$PORT" 2>/dev/null; do
    if (( elapsed >= TIMEOUT )); then
      echo "Timeout waiting for port $PORT"
      exit 1
    fi
    sleep 1
    ((elapsed++))
  done
  echo "WebDriver ready."

  # ── Run tests ──

  cd "$REPO_ROOT/tests/ui_automation"
  bun install --frozen-lockfile 2>/dev/null || bun install
  BASE_URL="tauri://localhost" npx wdio run wdio.conf.ts
}

# ══════════════════════════════════════════════════
#  DEVICE MODE (real device)
# ══════════════════════════════════════════════════

run_device() {
  local TIMEOUT=180

  # ── Resolve real device ──
  # devicectl uses CoreDevice identifier; iproxy uses hardware UDID.
  # We need both.

  local COREDEVICE_ID=""
  local HW_UDID=""

  if [[ -n "$DEVICE_ID" ]]; then
    # User provided a UDID — could be either CoreDevice or hardware UDID
    COREDEVICE_ID="$DEVICE_ID"
  fi

  # Parse devicectl JSON for device details
  local DEVCTL_JSON
  DEVCTL_JSON=$(mktemp)
  xcrun devicectl list devices -j "$DEVCTL_JSON" 2>/dev/null

  eval "$(python3 -c "
import json, sys, shlex
data = json.load(open(sys.argv[1]))
target_id = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None
for d in data.get('result', {}).get('devices', []):
    props = d.get('deviceProperties', {})
    hw = d.get('hardwareProperties', {})
    conn = d.get('connectionProperties', {})
    cid = d.get('identifier', '')
    udid = hw.get('udid', '')
    name = props.get('name', 'Unknown')
    transport = conn.get('transportType', '')
    # If target specified, match against both identifiers
    if target_id:
        if cid != target_id and udid != target_id:
            continue
    print(f'DEVICE_NAME={shlex.quote(name)}')
    print(f'COREDEVICE_ID={shlex.quote(cid)}')
    print(f'HW_UDID={shlex.quote(udid)}')
    print(f'TRANSPORT={shlex.quote(transport)}')
    sys.exit(0)
sys.exit(1)
" "$DEVCTL_JSON" "${DEVICE_ID:-}" 2>/dev/null)" || { echo "No available iOS device found. Connect a device or use --simulator."; rm -f "$DEVCTL_JSON"; exit 1; }
  rm -f "$DEVCTL_JSON"

  echo "Real device: $DEVICE_NAME"
  echo "  CoreDevice ID: $COREDEVICE_ID"
  echo "  Hardware UDID: $HW_UDID"
  echo "  Transport: $TRANSPORT"
  DEVICE_ID="$COREDEVICE_ID"

  # ── Require USB connection ──
  # tauri-plugin-webdriver binds to 127.0.0.1 on iOS.
  # iproxy can only reach device loopback via USB (usbmuxd), not over WiFi.

  if [[ "$TRANSPORT" != "wired" ]]; then
    echo ""
    echo "ERROR: Device '$DEVICE_NAME' is connected via $TRANSPORT, but USB is required."
    echo "       The WebDriver server binds to 127.0.0.1 on the device — only iproxy"
    echo "       over USB (usbmuxd) can tunnel to that address."
    echo ""
    echo "       Please connect your iPhone via USB cable and try again."
    exit 1
  fi

  # ── Check iproxy ──

  if ! command -v iproxy &>/dev/null; then
    echo "iproxy not found. Install with: brew install libimobiledevice"
    exit 1
  fi

  # ── Build for real device ──

  rm -rf "$REPO_ROOT/apps/tauri/src-tauri/gen/apple/build"
  echo "Building Tauri iOS app for real device..."
  cd "$REPO_ROOT/apps/tauri"
  bun run tauri ios build --debug --target aarch64 2>&1

  APP_PATH=$(find "$REPO_ROOT/apps/tauri/src-tauri/gen/apple/build" -name "RimeCut.app" -type d 2>/dev/null | head -1)
  if [[ -z "$APP_PATH" ]]; then
    echo "Could not find built RimeCut.app"
    exit 1
  fi

  # ── Install and launch via devicectl ──

  echo "Installing on device..."
  xcrun devicectl device install app --device "$COREDEVICE_ID" "$APP_PATH" 2>&1

  echo "Launching..."
  xcrun devicectl device process launch --device "$COREDEVICE_ID" "$BUNDLE_ID" 2>&1

  # ── Port forward: device:4445 → localhost:4445 via USB ──

  echo "Starting iproxy $PORT:$PORT --udid $HW_UDID ..."
  iproxy "$PORT:$PORT" --udid "$HW_UDID" &
  IPROXY_PID=$!
  sleep 2

  if ! kill -0 "$IPROXY_PID" 2>/dev/null; then
    echo "iproxy failed to start"
    exit 1
  fi

  # ── Wait for WebDriver ──

  echo "Waiting for WebDriver on port $PORT (via iproxy)..."
  local elapsed=0
  while ! nc -z 127.0.0.1 "$PORT" 2>/dev/null; do
    if (( elapsed >= TIMEOUT )); then
      echo "Timeout waiting for port $PORT"
      exit 1
    fi
    sleep 1
    ((elapsed++))
  done
  echo "WebDriver ready."

  # ── Run tests ──

  cd "$REPO_ROOT/tests/ui_automation"
  bun install --frozen-lockfile 2>/dev/null || bun install
  BASE_URL="tauri://localhost" npx wdio run wdio.conf.ts
}

# ── Dispatch ──

if [[ "$MODE" == "device" ]]; then
  run_device
else
  run_simulator
fi
