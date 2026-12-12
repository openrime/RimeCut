#!/usr/bin/env bash

set -Eeuo pipefail
IFS=$' \t\n'
umask 077

readonly REGISTRY="${RIMECUT_CI_REGISTRY:-registry.example.invalid}"
readonly REGISTRY_API="${RIMECUT_CI_REGISTRY_API:-http://${REGISTRY}}"
readonly IMAGE="${RIMECUT_LINUX_DESKTOP_IMAGE:-${REGISTRY}/rimecut/ci-linux-desktop}"
readonly REPOSITORY="${IMAGE#"${REGISTRY}"/}"
readonly TAG="${RIMECUT_LINUX_DESKTOP_IMAGE_TAG:-2026.08.15.1}"
readonly FULL_IMAGE="${IMAGE}:${TAG}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SCRIPT_DIR
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd -P)"
readonly REPO_ROOT
readonly DOCKERFILE="${SCRIPT_DIR}/linux-desktop/Dockerfile"
readonly CONTRACT="${SCRIPT_DIR}/linux-desktop/image-contract.env"
readonly UI_PACKAGE="${REPO_ROOT}/tests/ui_automation/package.json"
readonly UI_LOCKFILE="${REPO_ROOT}/tests/ui_automation/bun.lock"
readonly PHASE="${1:-build}"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

canonical_image_id() {
  local image_id="$1"
  if [[ "${image_id}" =~ ^[0-9a-f]{64}$ ]]; then
    printf 'sha256:%s\n' "${image_id}"
  elif [[ "${image_id}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    printf '%s\n' "${image_id}"
  else
    die "invalid local image ID: ${image_id}"
  fi
}

command -v podman >/dev/null 2>&1 || die "podman is required"
command -v curl >/dev/null 2>&1 || die "curl is required"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required"
[[ -f "${DOCKERFILE}" ]] || die "missing Dockerfile: ${DOCKERFILE}"
[[ -r "${CONTRACT}" ]] || die "missing image contract: ${CONTRACT}"
[[ -f "${UI_PACKAGE}" && -f "${UI_LOCKFILE}" ]] \
  || die "missing reviewed WebDriverIO manifest or lockfile"
# The repository owns this inert key=value identity file.
# shellcheck disable=SC1090
source "${CONTRACT}"
[[ "${REPOSITORY}" != "${IMAGE}" ]] || die "image must belong to ${REGISTRY}"
[[ "${TAG}" != "latest" ]] || die "latest is forbidden"
[[ "${TAG}" =~ ^[0-9]{4}\.[0-9]{2}\.[0-9]{2}\.[0-9]+$ ]] \
  || die "tag must be a unique calendar version"
[[ "${TAG}" == "${RIMECUT_LINUX_DESKTOP_IMAGE_VERSION}" ]] \
  || die "tag must match the repository image contract version"

actual_ui_package_sha256="$(sha256sum "${UI_PACKAGE}" | awk '{print $1}')"
actual_ui_lockfile_sha256="$(sha256sum "${UI_LOCKFILE}" | awk '{print $1}')"
[[ "${actual_ui_package_sha256}" == "${RIMECUT_LINUX_DESKTOP_WDIO_PACKAGE_SHA256}" ]] \
  || die "WebDriverIO package manifest identity mismatch"
[[ "${actual_ui_lockfile_sha256}" == "${RIMECUT_LINUX_DESKTOP_WDIO_LOCKFILE_SHA256}" ]] \
  || die "WebDriverIO lockfile identity mismatch"

require_absent_tag() {
  local manifest_status
  manifest_status="$(curl --silent --output /dev/null --write-out '%{http_code}' \
    --header 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
    "${REGISTRY_API}/v2/${REPOSITORY}/manifests/${TAG}")"
  [[ "${manifest_status}" == "404" ]] \
    || die "refusing to overwrite ${FULL_IMAGE}; Registry returned ${manifest_status}"
  printf 'registry.tag.preabsence=%s\n' "${manifest_status}"
}

build_candidate() {
  local build_context candidate_image_id candidate_layers
  local -a build_args=(--build-arg "IMAGE_VERSION=${TAG}")

  require_absent_tag
  if [[ -n "${RIMECUT_CI_BUILD_NETWORK:-}" ]]; then
    build_args+=(--network "${RIMECUT_CI_BUILD_NETWORK}")
  fi

  build_context="$(mktemp -d)"
  trap 'rm -rf -- "${build_context}"' EXIT
  cp -- "${DOCKERFILE}" "${build_context}/Dockerfile"
  cp -- "${SCRIPT_DIR}/linux-desktop/image-contract.env" "${build_context}/image-contract.env"
  cp -- "${SCRIPT_DIR}/linux-desktop/doctor.sh" "${build_context}/doctor.sh"
  cp -- "${UI_PACKAGE}" "${build_context}/ui-package.json"
  cp -- "${UI_LOCKFILE}" "${build_context}/ui-bun.lock"
  build_args+=(
    --build-arg "UI_PACKAGE_SHA256=${actual_ui_package_sha256}"
    --build-arg "UI_LOCKFILE_SHA256=${actual_ui_lockfile_sha256}"
  )

  echo "Building local candidate ${FULL_IMAGE}"
  podman build \
    "${build_args[@]}" \
    --file "${DOCKERFILE}" \
    --format docker \
    --tag "${FULL_IMAGE}" \
    --tls-verify=false \
    "${build_context}"

  echo "Validating local candidate without network, privileges, devices, or host mounts"
  podman run --rm --network none --pull=never --cap-drop=all \
    --security-opt=no-new-privileges "${FULL_IMAGE}" \
    rimecut-linux-desktop-doctor

  candidate_image_id="$(canonical_image_id \
    "$(podman image inspect "${FULL_IMAGE}" --format '{{.Id}}')")"
  candidate_layers="$(podman image inspect "${FULL_IMAGE}" --format '{{json .RootFS.Layers}}')"
  printf 'candidate.image=%s\n' "${FULL_IMAGE}"
  printf 'candidate.image_id=%s\n' "${candidate_image_id}"
  printf 'candidate.config_digest=%s\n' "${candidate_image_id}"
  printf 'candidate.layers=%s\n' "${candidate_layers}"
  printf 'candidate.base_image=%s\n' "${RIMECUT_LINUX_DESKTOP_BASE_IMAGE}"
  printf 'candidate.wdio_package_sha256=%s\n' "${actual_ui_package_sha256}"
  printf 'candidate.wdio_lockfile_sha256=%s\n' "${actual_ui_lockfile_sha256}"
  echo "Build-only phase complete; no Registry content was published"
}

publish_candidate() {
  local tested_image_id
  local tagged_image_id candidate_layers registry_digest digest_ref
  local published_image_id published_layers

  tested_image_id="$(canonical_image_id "$1")" \
    || die "publish requires an explicit tested local candidate image ID"
  tagged_image_id="$(podman image inspect "${FULL_IMAGE}" --format '{{.Id}}')" \
    || die "tested local candidate is unavailable: ${FULL_IMAGE}"
  tagged_image_id="$(canonical_image_id "${tagged_image_id}")"
  [[ "${tagged_image_id}" == "${tested_image_id}" ]] \
    || die "tested candidate identity mismatch: tag resolves to ${tagged_image_id}"
  candidate_layers="$(podman image inspect "${tested_image_id}" --format '{{json .RootFS.Layers}}')"
  require_absent_tag

  echo "Publishing explicitly tested candidate ${tested_image_id} as ${FULL_IMAGE}"
  podman push --tls-verify=false "${tested_image_id}" "docker://${FULL_IMAGE}"

  registry_digest="$({
    curl --fail --silent --show-error \
      --dump-header - \
      --output /dev/null \
      --header 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
      "${REGISTRY_API}/v2/${REPOSITORY}/manifests/${TAG}"
  } | awk 'BEGIN { IGNORECASE=1 } /^Docker-Content-Digest:/ { gsub("\r", "", $2); print $2 }')"
  [[ "${registry_digest}" =~ ^sha256:[0-9a-f]{64}$ ]] \
    || die "Registry did not return a manifest digest"

  digest_ref="${IMAGE}@${registry_digest}"
  echo "Registry manifest digest: ${registry_digest}"
  podman pull --tls-verify=false "${digest_ref}"
  published_image_id="$(canonical_image_id \
    "$(podman image inspect "${digest_ref}" --format '{{.Id}}')")"
  published_layers="$(podman image inspect "${digest_ref}" --format '{{json .RootFS.Layers}}')"
  [[ "${published_image_id}" == "${tested_image_id}" ]] \
    || die "published config digest differs from the tested candidate"
  [[ "${published_layers}" == "${candidate_layers}" ]] \
    || die "published layers differ from the tested candidate"
  printf 'published.config_digest=%s\n' "${published_image_id}"
  printf 'published.layers=%s\n' "${published_layers}"

  podman run --rm --network none --pull=never --cap-drop=all \
    --security-opt=no-new-privileges "${digest_ref}" \
    rimecut-linux-desktop-doctor
  podman image inspect "${digest_ref}" \
    --format 'id={{.Id}} digest={{.Digest}} arch={{.Architecture}} os={{.Os}} version={{index .Labels "org.opencontainers.image.version"}} base={{index .Labels "org.opencontainers.image.base.name"}}'
}

case "${PHASE}" in
  build)
    [[ "$#" -le 1 ]] || die "usage: $0 [build]"
    build_candidate
    ;;
  publish)
    [[ "$#" -eq 2 ]] || die "usage: $0 publish sha256:<tested-local-image-id>"
    publish_candidate "$2"
    ;;
  *)
    die "unknown phase: ${PHASE}; expected build or publish"
    ;;
esac
