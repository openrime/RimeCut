#!/usr/bin/env bash

set -Eeuo pipefail
IFS=$' \t\n'
umask 077

readonly REGISTRY="${RIMECUT_CI_REGISTRY:-registry.example.invalid}"
readonly IMAGE="${RIMECUT_CI_BASE_IMAGE:-${REGISTRY}/rimecut/ci-base}"
readonly TAG="${RIMECUT_CI_IMAGE_TAG:-2026.08.5}"
readonly FULL_IMAGE="${IMAGE}:${TAG}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SCRIPT_DIR
readonly DOCKERFILE="${SCRIPT_DIR}/base/Dockerfile"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

command -v podman >/dev/null 2>&1 || die "podman is required"
[[ -f "${DOCKERFILE}" ]] || die "missing Dockerfile: ${DOCKERFILE}"

build_args=()
if [[ -n "${RIMECUT_SCCACHE_URL:-}" ]]; then
  build_args+=(--build-arg "SCCACHE_URL=${RIMECUT_SCCACHE_URL}")
fi

echo "Building ${FULL_IMAGE}"
podman build \
  --file "${DOCKERFILE}" \
  --format docker \
  --tag "${FULL_IMAGE}" \
  --tls-verify=false \
  "${build_args[@]}" \
  "${SCRIPT_DIR}/base"

echo "Pushing ${FULL_IMAGE} to ${REGISTRY}"
podman push --tls-verify=false "${FULL_IMAGE}"

echo "Published image metadata"
podman image inspect "${FULL_IMAGE}" \
  --format 'image={{.RepoTags}} id={{.Id}} digest={{.Digest}} created={{.Created}}'
