#!/usr/bin/env bash

set -Eeuo pipefail

CI_ANDROID_SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly CI_ANDROID_SCRIPT_DIR

# shellcheck source=ci-rust-fetch-linux.sh
source "${CI_ANDROID_SCRIPT_DIR}/ci-rust-fetch-linux.sh"

export BUN_INSTALL_CACHE_DIR="${BUN_INSTALL_CACHE_DIR:-/cache/rimecut/linux-amd64/ci-base-2026.08.5/bun}"
export CARGO_HOME="${CARGO_HOME:-/cache/rimecut/linux-amd64/ci-base-2026.08.5/cargo}"
export CARGO_REGISTRIES_CRATES_IO_PROTOCOL="${CARGO_REGISTRIES_CRATES_IO_PROTOCOL:-sparse}"
export CARGO_NET_GIT_FETCH_WITH_CLI="${CARGO_NET_GIT_FETCH_WITH_CLI:-true}"
export GRADLE_USER_HOME="${GRADLE_USER_HOME:-/cache/rimecut/linux-amd64/ci-android-2026.08.1/gradle}"
export RUSTC_WRAPPER="${RUSTC_WRAPPER:-/usr/local/bin/sccache}"
export CARGO_BUILD_RUSTC_WRAPPER="${CARGO_BUILD_RUSTC_WRAPPER:-${RUSTC_WRAPPER}}"
export SCCACHE_DIR="${SCCACHE_DIR:-/cache/rimecut/linux-amd64/ci-base-2026.08.5/sccache}"
export SCCACHE_CACHE_SIZE="${SCCACHE_CACHE_SIZE:-30G}"
export TAURI_ENV_PLATFORM=android
export RIMECUT_NATIVE_DECODE=0

mkdir -p \
  "${BUN_INSTALL_CACHE_DIR}" \
  "${CARGO_HOME}" \
  "${GRADLE_USER_HOME}" \
  "${SCCACHE_DIR}"

ci_android_prepare_rust_cache() {
  [[ -f /root/.cargo/config.toml ]] || {
    echo "ERROR: base Cargo configuration is missing" >&2
    return 1
  }
  cp /root/.cargo/config.toml "${CARGO_HOME}/config.toml"
  printf '\n[build]\nrustc-wrapper = "%s"\n' "${RUSTC_WRAPPER}" \
    >>"${CARGO_HOME}/config.toml"
  "${RUSTC_WRAPPER}" --start-server || {
    "${RUSTC_WRAPPER}" --show-stats >/dev/null
  }
  "${RUSTC_WRAPPER}" --zero-stats
}

ci_android_fetch_rust_dependencies() {
  ci_fetch_rust_dependencies \
    "${1:?Cargo manifest path is required}" \
    "${2:-x86_64-linux-android}" \
    android-ci
}
