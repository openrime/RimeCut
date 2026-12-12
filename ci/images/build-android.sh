#!/usr/bin/env bash

set -Eeuo pipefail
IFS=$' \t\n'
umask 077

readonly REGISTRY="${RIMECUT_CI_REGISTRY:-registry.example.invalid}"
readonly REGISTRY_API="${RIMECUT_CI_REGISTRY_API:-http://${REGISTRY}}"
readonly IMAGE="${RIMECUT_ANDROID_IMAGE:-${REGISTRY}/rimecut/ci-android}"
readonly REPOSITORY="${IMAGE#"${REGISTRY}"/}"
readonly TAG="${RIMECUT_ANDROID_IMAGE_TAG:-2026.08.2}"
readonly FULL_IMAGE="${IMAGE}:${TAG}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SCRIPT_DIR
readonly DOCKERFILE="${SCRIPT_DIR}/android/Dockerfile"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

command -v podman >/dev/null 2>&1 || die "podman is required"
command -v curl >/dev/null 2>&1 || die "curl is required"
[[ -f "${DOCKERFILE}" ]] || die "missing Dockerfile: ${DOCKERFILE}"
[[ "${REPOSITORY}" != "${IMAGE}" ]] || die "Android image must belong to ${REGISTRY}"

build_args=()
if [[ -n "${RIMECUT_GRADLE_DISTRIBUTION_URL:-}" ]]; then
  build_args+=(
    --build-arg
    "GRADLE_DISTRIBUTION_URL=${RIMECUT_GRADLE_DISTRIBUTION_URL}"
  )
fi
if [[ -n "${RIMECUT_CI_BUILD_NETWORK:-}" ]]; then
  build_args+=(--network "${RIMECUT_CI_BUILD_NETWORK}")
fi

echo "Building ${FULL_IMAGE}"
podman build \
  "${build_args[@]}" \
  --file "${DOCKERFILE}" \
  --format docker \
  --tag "${FULL_IMAGE}" \
  --tls-verify=false \
  "${SCRIPT_DIR}/android"

echo "Pushing ${FULL_IMAGE} to ${REGISTRY}"
podman push --tls-verify=false "${FULL_IMAGE}"

echo "Local image metadata"
podman image inspect "${FULL_IMAGE}" \
  --format 'image={{.RepoTags}} id={{.Id}} digest={{.Digest}} created={{.Created}} size={{.Size}}'

registry_digest="$({
  curl --fail --silent --show-error \
    --dump-header - \
    --output /dev/null \
    --header 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
    "${REGISTRY_API}/v2/${REPOSITORY}/manifests/${TAG}"
} | awk 'BEGIN { IGNORECASE=1 } /^Docker-Content-Digest:/ { gsub("\r", "", $2); print $2 }')"
[[ "${registry_digest}" == sha256:* ]] || die "Registry did not return a manifest digest"
echo "Registry manifest digest: ${registry_digest}"
