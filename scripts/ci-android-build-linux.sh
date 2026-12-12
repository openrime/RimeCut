#!/usr/bin/env bash

set -Eeuo pipefail
IFS=$' \t\n'

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
readonly REPO_ROOT
readonly ARTIFACT_DIR="${RIMECUT_ARTIFACT_DIR:-${REPO_ROOT}/ci-delivery/android}"

# shellcheck source=ci-android-env-linux.sh
source "${REPO_ROOT}/scripts/ci-android-env-linux.sh"
ci_android_prepare_rust_cache

die() {
  echo "ERROR: $*" >&2
  exit 1
}

[[ -n "${CI_COMMIT_SHA:-}" ]] || die "CI_COMMIT_SHA is required"
[[ -n "${CI_PIPELINE_ID:-}" ]] || die "CI_PIPELINE_ID is required"
[[ -n "${ANDROID_SDK_ROOT:-}" ]] || die "ANDROID_SDK_ROOT is required"
[[ -x "${ANDROID_SDK_ROOT}/platform-tools/adb" ]] || die "adb is missing"
[[ -d "${ANDROID_SDK_ROOT}/build-tools/35.0.0" ]] || die "pinned Android Build-Tools 35.0.0 are missing"
[[ -d "${ANDROID_SDK_ROOT}/ndk/27.2.12479018" ]] || die "pinned Android NDK is missing"
[[ -n "${RIMECUT_GRADLE_DISTRIBUTION:-}" ]] || die "local Gradle distribution is required"
[[ -f "${RIMECUT_GRADLE_DISTRIBUTION}" ]] || die "local Gradle distribution is missing"

cd "${REPO_ROOT}"

cleanup() {
  local status=$?
  trap - EXIT
  if [[ -x apps/tauri/src-tauri/gen/android/gradlew ]]; then
    apps/tauri/src-tauri/gen/android/gradlew \
      --project-dir apps/tauri/src-tauri/gen/android --stop || true
  fi
  exit "${status}"
}
trap cleanup EXIT

printf 'java=%s\n' "$(java -version 2>&1 | head -n 1)"
printf 'sdkmanager=%s\n' "$(sdkmanager --version 2>&1 | awk 'NF {print; exit}')"
printf 'adb=%s\n' "$(adb version | head -n 1)"
printf 'emulator=%s\n' "$(emulator -version 2>&1 | head -n 1)"
printf 'ndk=%s\n' "27.2.12479018"
printf 'gradle_distribution=%s\n' "${RIMECUT_GRADLE_DISTRIBUTION}"
printf 'rustc=%s\n' "$(rustc --version)"

bun install --frozen-lockfile
ci_android_fetch_rust_dependencies "${REPO_ROOT}/Cargo.toml"
rustup target add x86_64-linux-android
bun run --cwd apps/tauri stage:plugins:core

(
  cd apps/tauri
  npm_execpath=bun bun node_modules/@tauri-apps/cli/tauri.js android init --ci
  sed -i -E 's/^([[:space:]]*)minSdk = [0-9]+/\1minSdk = 28/' \
    src-tauri/gen/android/app/build.gradle.kts
  wrapper_properties=src-tauri/gen/android/gradle/wrapper/gradle-wrapper.properties
  [[ -f "${wrapper_properties}" ]] || die "Gradle wrapper properties are missing"
  sed -i -E \
    "s#^distributionUrl=.*#distributionUrl=file://${RIMECUT_GRADLE_DISTRIBUTION}#" \
    "${wrapper_properties}"
  grep -Fqx \
    "distributionUrl=file://${RIMECUT_GRADLE_DISTRIBUTION}" \
    "${wrapper_properties}" || die "unable to select the local Gradle distribution"
  npm_execpath=bun bun node_modules/@tauri-apps/cli/tauri.js \
    android build --debug --target x86_64
)

app_version="$(bun -e "console.log(require('./apps/tauri/src-tauri/tauri.conf.json').version)")"
bun scripts/ci-artifacts.mjs stage \
  --platform android \
  --source apps/tauri/src-tauri/gen/android/app/build/outputs/apk/universal/debug \
  --output "${ARTIFACT_DIR}" \
  --commit "${CI_COMMIT_SHA}" \
  --pipeline "${CI_PIPELINE_ID}" \
  --version "${app_version}"
bun scripts/ci-artifacts.mjs verify \
  --directory "${ARTIFACT_DIR}" \
  --platform android \
  --commit "${CI_COMMIT_SHA}" \
  --pipeline "${CI_PIPELINE_ID}"
