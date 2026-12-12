#!/usr/bin/env bash

set -Eeuo pipefail
IFS=$' \t\n'

readonly MIRROR_ROOT="${RIMECUT_GIT_MIRROR_ROOT:?RIMECUT_GIT_MIRROR_ROOT is required}"
readonly REPOSITORIES_FILE="${RIMECUT_GIT_MIRROR_REPOSITORIES_FILE:?RIMECUT_GIT_MIRROR_REPOSITORIES_FILE is required}"
readonly LOCK_FILE="${RIMECUT_GIT_MIRROR_LOCK_FILE:-${MIRROR_ROOT}/.sync.lock}"

log() {
  printf '%s rimecut-git-mirror-sync: %s\n' \
    "$(date --iso-8601=seconds)" "$*"
}

validate_repository() {
  local relative_path="$1"
  local upstream_url="$2"

  [[ "${relative_path}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*\.git$ ]] || {
    log "ERROR invalid relative mirror path: ${relative_path}"
    return 1
  }

  if [[ "${RIMECUT_GIT_MIRROR_ALLOW_FILE_URLS:-false}" == true && \
    "${upstream_url}" == file://* ]]; then
    return 0
  fi

  [[ "${upstream_url}" =~ ^https://github\.com/[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*\.git$ ]] || {
    log "ERROR unsupported upstream URL: ${upstream_url}"
    return 1
  }
}

sync_repository() {
  local relative_path="$1"
  local upstream_url="$2"
  local destination="${MIRROR_ROOT}/${relative_path}"
  local destination_parent
  local configured_url
  local staging_directory

  destination_parent="$(dirname -- "${destination}")"
  install -d -m 0755 -- "${destination_parent}"

  if [[ -e "${destination}" ]]; then
    [[ -d "${destination}" ]] || {
      log "ERROR mirror destination is not a directory: ${destination}"
      return 1
    }
    [[ "$(git --git-dir="${destination}" rev-parse --is-bare-repository)" == true ]] || {
      log "ERROR mirror destination is not a bare repository: ${destination}"
      return 1
    }
    configured_url="$(git --git-dir="${destination}" config --get remote.origin.url)"
    [[ "${configured_url}" == "${upstream_url}" ]] || {
      log "ERROR origin mismatch for ${relative_path}: ${configured_url}"
      return 1
    }

    log "updating ${relative_path}"
    git --git-dir="${destination}" remote update --prune
  else
    staging_directory="$(mktemp -d "${destination_parent}/.rimecut-mirror.XXXXXX")"
    log "cloning ${relative_path}"
    if ! git clone --mirror "${upstream_url}" \
      "${staging_directory}/repository.git"; then
      rm -rf -- "${staging_directory}"
      return 1
    fi
    mv -- "${staging_directory}/repository.git" "${destination}"
    rmdir -- "${staging_directory}"
  fi

  git --git-dir="${destination}" fsck --connectivity-only --no-dangling
  log "verified ${relative_path}"
}

[[ -r "${REPOSITORIES_FILE}" ]] || {
  log "ERROR repository manifest is not readable: ${REPOSITORIES_FILE}"
  exit 1
}

install -d -m 0755 -- "${MIRROR_ROOT}"
exec 9>"${LOCK_FILE}"
if ! flock -w 5 9; then
  log "ERROR another mirror synchronization is still running"
  exit 1
fi

failures=0
repositories=0
while read -r relative_path upstream_url extra; do
  [[ -n "${relative_path:-}" ]] || continue
  [[ "${relative_path}" == \#* ]] && continue
  repositories=$((repositories + 1))

  if [[ -n "${extra:-}" ]]; then
    log "ERROR malformed repository manifest entry: ${relative_path}"
    failures=$((failures + 1))
    continue
  fi
  if ! validate_repository "${relative_path}" "${upstream_url:-}"; then
    failures=$((failures + 1))
    continue
  fi
  if ! sync_repository "${relative_path}" "${upstream_url}"; then
    log "ERROR synchronization failed for ${relative_path}"
    failures=$((failures + 1))
  fi
done <"${REPOSITORIES_FILE}"

if ((repositories == 0)); then
  log "ERROR repository manifest is empty"
  exit 1
fi
if ((failures != 0)); then
  log "ERROR ${failures} of ${repositories} repositories failed"
  exit 1
fi

log "synchronized and verified ${repositories} repositories"
