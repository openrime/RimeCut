#!/usr/bin/env bash

set -Eeuo pipefail

ci_prepare_job_cargo_home() {
  : "${CARGO_HOME:?CARGO_HOME is required}"
  : "${RIMECUT_CARGO_CACHE_DIR:?RIMECUT_CARGO_CACHE_DIR is required}"

  [[ "${CARGO_HOME}" != "${RIMECUT_CARGO_CACHE_DIR}" ]] || {
    echo "ERROR: Cargo home must be job-local and separate from dependency storage" >&2
    return 1
  }
  local base_config="${RIMECUT_BASE_CARGO_CONFIG:-/root/.cargo/config.toml}"
  [[ -f "${base_config}" ]] || {
    echo "ERROR: base Cargo configuration is missing: ${base_config}" >&2
    return 1
  }

  mkdir -p \
    "${CARGO_HOME}" \
    "${RIMECUT_CARGO_CACHE_DIR}/registry" \
    "${RIMECUT_CARGO_CACHE_DIR}/git"
  cp "${base_config}" "${CARGO_HOME}/config.toml"
  rm -rf -- "${CARGO_HOME}/registry" "${CARGO_HOME}/git"
  ln -s "${RIMECUT_CARGO_CACHE_DIR}/registry" "${CARGO_HOME}/registry"
  ln -s "${RIMECUT_CARGO_CACHE_DIR}/git" "${CARGO_HOME}/git"
  export PATH="${CARGO_HOME}/bin:${PATH}"
}
