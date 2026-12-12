#!/usr/bin/env bash

declare -gA CI_CORRUPT_CARGO_GIT_REPOSITORIES=()
declare -gA CI_INCOMPLETE_CARGO_GIT_REPOSITORIES=()

ci_quarantine_corrupt_cargo_git_cache() {
  local log_prefix="${1:-rust-ci}"
  local failure_log="${2:-}"
  local include_incomplete="${3:-false}"
  local git_cache="${CARGO_HOME:?CARGO_HOME is required}/git"
  local quarantine_root="${git_cache}/quarantine"
  local quarantine_directory=""
  local database
  local database_name
  local fsck_log
  local repository_name
  local repository_url
  local repaired=0
  local -A corrupt_databases=()

  mkdir -p "${git_cache}/db" "${git_cache}/checkouts"

  if [[ -f "${failure_log}" ]]; then
    while read -r repository_url; do
      repository_name="${repository_url%%\?*}"
      repository_name="${repository_name%.git}"
      repository_name="${repository_name##*/}"
      [[ "${repository_name}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || continue
      CI_INCOMPLETE_CARGO_GIT_REPOSITORIES["${repository_name}"]=1
      if grep -Fq 'object not found' "${failure_log}"; then
        CI_CORRUPT_CARGO_GIT_REPOSITORIES["${repository_name}"]=1
      fi
    done < <(
      sed -nE \
        's#.*unable to update (https://github\.com/[^?[:space:]]+).*#\1#p' \
        "${failure_log}" | sort -u
    )
  fi

  for repository_name in "${!CI_CORRUPT_CARGO_GIT_REPOSITORIES[@]}"; do
    for database in "${git_cache}"/db/"${repository_name}"-*; do
      [[ -d "${database}" ]] || continue
      corrupt_databases["${database}"]="Cargo reported a missing object earlier in this fetch transaction"
    done
  done

  if [[ "${include_incomplete}" == true ]]; then
    for repository_name in "${!CI_INCOMPLETE_CARGO_GIT_REPOSITORIES[@]}"; do
      for database in "${git_cache}"/db/"${repository_name}"-*; do
        [[ -d "${database}" ]] || continue
        corrupt_databases["${database}"]="repository fetch was incomplete earlier in this fetch transaction"
      done
    done
  fi

  for database in "${git_cache}"/db/*; do
    [[ -d "${database}" ]] || continue
    fsck_log="$(mktemp "${TMPDIR:-/tmp}/rimecut-cargo-git-fsck.XXXXXX")"
    if git --git-dir="${database}" fsck --full --no-dangling \
      >"${fsck_log}" 2>&1; then
      rm -f -- "${fsck_log}"
      continue
    fi

    corrupt_databases["${database}"]="Git object verification failed"
    sed 's/^/cargo-git-fsck: /' "${fsck_log}" >&2
    rm -f -- "${fsck_log}"
  done

  for database in "${!corrupt_databases[@]}"; do
    [[ -d "${database}" ]] || continue
    database_name="$(basename -- "${database}")"
    if [[ -z "${quarantine_directory}" ]]; then
      mkdir -p "${quarantine_root}"
      quarantine_directory="$(mktemp -d \
        "${quarantine_root}/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
      mkdir -p "${quarantine_directory}/db" \
        "${quarantine_directory}/checkouts"
    fi

    echo "${log_prefix}: quarantining corrupt Cargo Git cache ${database_name}: ${corrupt_databases[${database}]}" >&2
    mv -- "${database}" "${quarantine_directory}/db/${database_name}"
    if [[ -d "${git_cache}/checkouts/${database_name}" ]]; then
      mv -- "${git_cache}/checkouts/${database_name}" \
        "${quarantine_directory}/checkouts/${database_name}"
    fi
    repaired=$((repaired + 1))
  done

  if ((repaired > 0)); then
    echo "${log_prefix}: quarantined ${repaired} corrupt Cargo Git cache(s) under ${quarantine_directory}"
  fi
}

ci_run_logged() {
  local log_path="${1:?log path is required}"
  shift
  local command_status

  "$@" 2>&1 | tee -a "${log_path}"
  command_status="${PIPESTATUS[0]}"
  return "${command_status}"
}

ci_verify_rust_dependencies_offline() {
  local log_prefix="${1:?log prefix is required}"
  local fetch_log="${2:?fetch log is required}"
  shift 2

  echo "${log_prefix}: verifying fetched dependencies without network access"
  ci_run_logged "${fetch_log}" env \
    GIT_CONFIG_GLOBAL=/dev/null CARGO_NET_OFFLINE=true "$@" --offline
}

_ci_fetch_rust_dependencies_locked() {
  local manifest_path="${1:?Cargo manifest path is required}"
  local target="${2:-}"
  local log_prefix="${3:-rust-ci}"
  local mirror_url="${RIMECUT_GIT_MIRROR_URL:-}"
  local github_timeout="${RIMECUT_GITHUB_FETCH_TIMEOUT_SECONDS:-90}"
  local mirror_timeout="${RIMECUT_GIT_MIRROR_FETCH_TIMEOUT_SECONDS:-600}"
  local mirror_config
  local mirror_status
  local fetch_log
  local -a cargo_fetch=(
    cargo fetch
    --manifest-path "${manifest_path}"
    --locked
  )
  if [[ -n "${target}" ]]; then
    cargo_fetch+=(--target "${target}")
  fi

  fetch_log="$(mktemp "${TMPDIR:-/tmp}/rimecut-cargo-fetch.XXXXXX")"
  echo "${log_prefix}: checking the persistent Cargo cache without network access"
  if ci_run_logged "${fetch_log}" env \
    GIT_CONFIG_GLOBAL=/dev/null CARGO_NET_OFFLINE=true \
    "${cargo_fetch[@]}" --offline; then
    rm -f -- "${fetch_log}"
    echo "${log_prefix}: Cargo dependencies are complete in the local cache"
    export CARGO_NET_OFFLINE=true
    return 0
  fi

  ci_quarantine_corrupt_cargo_git_cache "${log_prefix}" "${fetch_log}"
  rm -f -- "${fetch_log}"

  echo "${log_prefix}: Cargo cache is incomplete; fetching from GitHub"
  fetch_log="$(mktemp "${TMPDIR:-/tmp}/rimecut-cargo-fetch.XXXXXX")"
  if ci_run_logged "${fetch_log}" env \
    GIT_CONFIG_GLOBAL=/dev/null CARGO_NET_OFFLINE=false CARGO_NET_RETRY=0 \
    timeout --signal=TERM --kill-after=10s "${github_timeout}" \
    "${cargo_fetch[@]}" && \
    ci_verify_rust_dependencies_offline \
      "${log_prefix}" "${fetch_log}" "${cargo_fetch[@]}"; then
    rm -f -- "${fetch_log}"
    echo "${log_prefix}: Cargo dependencies fetched from GitHub"
    export CARGO_NET_OFFLINE=true
    return 0
  fi

  ci_quarantine_corrupt_cargo_git_cache "${log_prefix}" "${fetch_log}" true
  rm -f -- "${fetch_log}"

  if [[ -z "${mirror_url}" ]]; then
    echo "ERROR: GitHub dependency fetch failed and RIMECUT_GIT_MIRROR_URL is empty" >&2
    return 1
  fi

  [[ "${mirror_url}" == */ ]] || mirror_url="${mirror_url}/"
  echo "${log_prefix}: GitHub dependency fetch failed; trying ${mirror_url}"

  mirror_config="$(mktemp "${TMPDIR:-/tmp}/rimecut-git-mirror.XXXXXX")"
  if ! git config --file "${mirror_config}" \
    url."${mirror_url}".insteadOf "https://github.com/"; then
    rm -f -- "${mirror_config}"
    echo "ERROR: unable to create the temporary Git mirror configuration" >&2
    return 1
  fi

  mirror_status=0
  fetch_log="$(mktemp "${TMPDIR:-/tmp}/rimecut-cargo-fetch.XXXXXX")"
  ci_run_logged "${fetch_log}" env \
    GIT_CONFIG_GLOBAL="${mirror_config}" CARGO_NET_OFFLINE=false \
    timeout --signal=TERM --kill-after=10s "${mirror_timeout}" \
    "${cargo_fetch[@]}" || mirror_status=$?
  if ((mirror_status == 0)); then
    ci_verify_rust_dependencies_offline \
      "${log_prefix}" "${fetch_log}" "${cargo_fetch[@]}" || mirror_status=$?
  fi
  rm -f -- "${mirror_config}"

  if ((mirror_status != 0)); then
    ci_quarantine_corrupt_cargo_git_cache "${log_prefix}" "${fetch_log}" true
    rm -f -- "${fetch_log}"
    echo "ERROR: Cargo dependency fetch failed from both GitHub and ${mirror_url}" >&2
    return "${mirror_status}"
  fi

  rm -f -- "${fetch_log}"
  echo "${log_prefix}: Cargo dependencies fetched from ${mirror_url}"
  export CARGO_NET_OFFLINE=true
}

ci_fetch_rust_dependencies() {
  : "${CARGO_HOME:=${HOME:?HOME is required}/.cargo}"
  export CARGO_HOME
  CI_CORRUPT_CARGO_GIT_REPOSITORIES=()
  CI_INCOMPLETE_CARGO_GIT_REPOSITORIES=()

  local fetch_lock="${CARGO_HOME}/.rimecut-git-cache-fetch.lock"
  local fetch_lock_fd
  local fetch_status=0

  mkdir -p "${CARGO_HOME}"
  exec {fetch_lock_fd}>"${fetch_lock}"
  flock "${fetch_lock_fd}"

  _ci_fetch_rust_dependencies_locked "$@" || fetch_status=$?

  flock -u "${fetch_lock_fd}"
  exec {fetch_lock_fd}>&-
  return "${fetch_status}"
}
