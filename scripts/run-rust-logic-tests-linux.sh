#!/usr/bin/env bash

set -Eeuo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
readonly REPO_ROOT

# shellcheck source=ci-rust-fetch-linux.sh
source "${REPO_ROOT}/scripts/ci-rust-fetch-linux.sh"

cd "${REPO_ROOT}"
ci_fetch_rust_dependencies \
  "${REPO_ROOT}/Cargo.toml" \
  x86_64-unknown-linux-gnu \
  portable-rust-ci
exec cargo "$@"
