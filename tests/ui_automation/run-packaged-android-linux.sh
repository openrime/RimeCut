#!/usr/bin/env bash

set -Eeuo pipefail
IFS=$' \t\n'

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
readonly REPO_ROOT

# shellcheck source=../../scripts/ci-android-env-linux.sh
source "${REPO_ROOT}/scripts/ci-android-env-linux.sh"

readonly ARTIFACT_DIR="${RIMECUT_ARTIFACT_DIR:-${REPO_ROOT}/ci-delivery/android}"
readonly RESULTS_DIR="${RIMECUT_E2E_RESULTS:-${REPO_ROOT}/e2e-results/android-linux}"
readonly AVD_NAME="${RIMECUT_ANDROID_AVD:-rimecut-api36}"
readonly SYSTEM_IMAGE="${RIMECUT_ANDROID_SYSTEM_IMAGE:-system-images;android-36;google_apis;x86_64}"
readonly WEBDRIVER_PORT="${RIMECUT_WEBDRIVER_PORT:-4445}"
readonly EMULATOR_PORT="${RIMECUT_ANDROID_EMULATOR_PORT:-5554}"
readonly EMULATOR_SERIAL="emulator-${EMULATOR_PORT}"
readonly BOOT_TIMEOUT="${RIMECUT_ANDROID_BOOT_TIMEOUT:-300}"
readonly WEBDRIVER_TIMEOUT="${RIMECUT_E2E_TIMEOUT:-180}"
readonly PACKAGE_ID="com.rimecut.app"
readonly ACTIVITY="${PACKAGE_ID}/.MainActivity"
readonly STATE_DIR="${RIMECUT_ANDROID_STATE_DIR:-${TMPDIR:-/tmp}/rimecut-android-${CI_JOB_ID:-$$}}"

export ANDROID_SDK_HOME="${STATE_DIR}"
export ANDROID_USER_HOME="${STATE_DIR}/.android"
export ANDROID_EMULATOR_HOME="${STATE_DIR}/.android"
export ANDROID_AVD_HOME="${STATE_DIR}/.android/avd"

emulator_pid=""
device_ready=0
state_owned=0

die() {
  echo "ERROR: $*" >&2
  exit 1
}

adb_for_device() {
  adb -s "${EMULATOR_SERIAL}" "$@"
}

save_diagnostics() {
  set +e
  adb devices -l >"${RESULTS_DIR}/adb-devices.log" 2>&1
  if adb_for_device get-state >/dev/null 2>&1; then
    adb_for_device shell dumpsys activity activities >"${RESULTS_DIR}/activity-dump.log" 2>&1
    adb_for_device shell dumpsys window windows >"${RESULTS_DIR}/window-dump.log" 2>&1
    adb_for_device logcat -d -v threadtime >"${RESULTS_DIR}/logcat.log" 2>&1
    adb_for_device exec-out screencap -p >"${RESULTS_DIR}/emulator-final.png" 2>>"${RESULTS_DIR}/cleanup.log"
  fi
  if [[ -f "${ANDROID_AVD_HOME}/${AVD_NAME}.avd/config.ini" ]]; then
    cp "${ANDROID_AVD_HOME}/${AVD_NAME}.avd/config.ini" "${RESULTS_DIR}/avd-config.ini"
  fi
  set -e
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  set +e
  save_diagnostics
  if [[ "${device_ready}" -eq 1 ]]; then
    {
      adb_for_device forward --remove "tcp:${WEBDRIVER_PORT}"
      adb_for_device shell am force-stop "${PACKAGE_ID}"
    } >>"${RESULTS_DIR}/cleanup.log" 2>&1
  fi
  if [[ -n "${emulator_pid}" ]] && kill -0 "${emulator_pid}" 2>/dev/null; then
    kill "${emulator_pid}" 2>/dev/null
    for _ in $(seq 1 15); do
      kill -0 "${emulator_pid}" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "${emulator_pid}" 2>/dev/null; then
      kill -KILL "${emulator_pid}" 2>/dev/null
    fi
    wait "${emulator_pid}" 2>/dev/null
  fi
  printf 'cleanup completed status=%s\n' "${status}" >>"${RESULTS_DIR}/cleanup.log"
  if [[ "${state_owned}" -eq 1 && -f "${STATE_DIR}/.rimecut-ci-owned" ]]; then
    rm -rf -- "${STATE_DIR}"
  fi
  exit "${status}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

[[ -n "${CI_COMMIT_SHA:-}" ]] || die "CI_COMMIT_SHA is required"
[[ -n "${CI_PIPELINE_ID:-}" ]] || die "CI_PIPELINE_ID is required"
[[ -n "${ANDROID_SDK_ROOT:-}" ]] || die "ANDROID_SDK_ROOT is required"
[[ -c /dev/kvm ]] || die "/dev/kvm is not available in the Android runner container"
[[ -r /dev/kvm && -w /dev/kvm ]] || die "/dev/kvm is not readable and writable"
[[ "${STATE_DIR}" == /* && "${STATE_DIR}" != / ]] ||
  die "Android state directory must be an absolute non-root path"
[[ ! -e "${STATE_DIR}" ]] || die "Android state directory already exists: ${STATE_DIR}"
[[ "${WEBDRIVER_PORT}" =~ ^[0-9]+$ ]] || die "WebDriver port must be numeric"
((WEBDRIVER_PORT >= 1 && WEBDRIVER_PORT <= 65535)) ||
  die "WebDriver port must be from 1 through 65535"
[[ "${EMULATOR_PORT}" =~ ^[0-9]+$ ]] || die "emulator port must be numeric"
((EMULATOR_PORT >= 5554 && EMULATOR_PORT <= 5682 && EMULATOR_PORT % 2 == 0)) ||
  die "emulator port must be an even console port from 5554 through 5682"
[[ "${BOOT_TIMEOUT}" =~ ^[0-9]+$ && "${BOOT_TIMEOUT}" -gt 0 ]] ||
  die "boot timeout must be a positive integer"
[[ "${WEBDRIVER_TIMEOUT}" =~ ^[0-9]+$ && "${WEBDRIVER_TIMEOUT}" -gt 0 ]] ||
  die "WebDriver timeout must be a positive integer"

mkdir -p \
  "${RESULTS_DIR}" \
  "${ANDROID_USER_HOME}" \
  "${ANDROID_EMULATOR_HOME}" \
  "${ANDROID_AVD_HOME}"
touch "${STATE_DIR}/.rimecut-ci-owned"
state_owned=1
printf 'cleanup started\n' >"${RESULTS_DIR}/cleanup.log"

bun "${REPO_ROOT}/scripts/ci-artifacts.mjs" verify \
  --directory "${ARTIFACT_DIR}" \
  --platform android \
  --commit "${CI_COMMIT_SHA}" \
  --pipeline "${CI_PIPELINE_ID}"
apk_path="$(bun "${REPO_ROOT}/scripts/ci-artifacts.mjs" path \
  --directory "${ARTIFACT_DIR}" \
  --platform android \
  --commit "${CI_COMMIT_SHA}" \
  --pipeline "${CI_PIPELINE_ID}" \
  --role apk | tail -n 1)"
[[ -f "${apk_path}" ]] || die "APK artifact lookup failed"

printf 'no\n' | HOME="${STATE_DIR}" avdmanager create avd \
  --force \
  --name "${AVD_NAME}" \
  --package "${SYSTEM_IMAGE}" \
  --device "pixel_6" \
  --path "${ANDROID_AVD_HOME}/${AVD_NAME}.avd"

HOME="${STATE_DIR}" emulator -avd "${AVD_NAME}" \
  -port "${EMULATOR_PORT}" \
  -no-window \
  -no-audio \
  -no-boot-anim \
  -no-snapshot-load \
  -no-snapshot-save \
  -wipe-data \
  -gpu swiftshader \
  -memory 4096 \
  -partition-size 2047 \
  -accel on \
  -no-metrics \
  >"${RESULTS_DIR}/emulator.log" \
  2>"${RESULTS_DIR}/emulator.stderr.log" &
emulator_pid=$!
printf 'emulator_pid=%s\n' "${emulator_pid}" >>"${RESULTS_DIR}/cleanup.log"

booted=0
for ((elapsed = 0; elapsed < BOOT_TIMEOUT; elapsed++)); do
  kill -0 "${emulator_pid}" 2>/dev/null || die "Android emulator exited before boot completed"
  if [[ "$(adb_for_device get-state 2>/dev/null || true)" == "device" ]]; then
    device_ready=1
    if [[ "$(adb_for_device shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == "1" ]]; then
      booted=1
      break
    fi
  fi
  sleep 1
done
[[ "${booted}" -eq 1 ]] || die "timed out waiting for Android emulator boot"
sleep 45

adb_for_device shell input keyevent 82
adb_for_device logcat -c
adb_for_device install -r -t -g "${apk_path}"
adb_for_device shell pm clear "${PACKAGE_ID}"
adb_for_device forward "tcp:${WEBDRIVER_PORT}" "tcp:${WEBDRIVER_PORT}"
adb_for_device shell am force-stop "${PACKAGE_ID}"
adb_for_device shell am start -W -n "${ACTIVITY}" >"${RESULTS_DIR}/activity-start.log"

webdriver_ready=0
for ((elapsed = 0; elapsed < WEBDRIVER_TIMEOUT; elapsed++)); do
  if curl --fail --silent --show-error --max-time 2 \
    "http://127.0.0.1:${WEBDRIVER_PORT}/status" \
    >"${RESULTS_DIR}/webdriver-status.json" 2>"${RESULTS_DIR}/webdriver-wait.log"; then
    webdriver_ready=1
    break
  fi
  sleep 1
done
[[ "${webdriver_ready}" -eq 1 ]] || die "timed out waiting for Android WebDriver"

export RIMECUT_E2E_FIXTURES="${REPO_ROOT}/tests/ui_automation/fixtures"
export RIMECUT_E2E_RESULTS="${RESULTS_DIR}"
export RIMECUT_E2E_PLATFORM=android
export RIMECUT_WEBDRIVER_PORT="${WEBDRIVER_PORT}"
export BASE_URL=http://tauri.localhost

export RIMECUT_E2E_SINGLE_SESSION=1
cd "${REPO_ROOT}/tests/ui_automation"
bun install --frozen-lockfile
node ./node_modules/@wdio/cli/bin/wdio.js run wdio.conf.ts
