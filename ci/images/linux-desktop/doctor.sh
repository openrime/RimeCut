#!/usr/bin/env bash

set -Eeuo pipefail
IFS=$' \t\n'

readonly CONTRACT="${RIMECUT_LINUX_DESKTOP_CONTRACT:-/etc/rimecut/ci-linux-desktop-image.env}"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

[[ -r "${CONTRACT}" ]] || die "missing image contract: ${CONTRACT}"
# The repository owns this file and permits only inert key=value identities.
# shellcheck disable=SC1090
source "${CONTRACT}"

expect_equal() {
  local field="$1"
  local actual="$2"
  local expected="$3"
  [[ "${actual}" == "${expected}" ]] \
    || die "${field}: expected ${expected}, got ${actual}"
  printf '%s=%s\n' "${field}" "${actual}"
}

expect_prefix() {
  local field="$1"
  local actual="$2"
  local expected="$3"
  [[ "${actual}" == "${expected}"* ]] \
    || die "${field}: expected prefix ${expected}, got ${actual}"
  printf '%s=%s\n' "${field}" "${actual}"
}

expect_command() {
  local command_name="$1"
  command -v "${command_name}" >/dev/null 2>&1 \
    || die "missing command: ${command_name}"
  printf 'command.%s=%s\n' "${command_name}" "$(command -v "${command_name}")"
}

expect_package() {
  local package_name="$1"
  local expected="$2"
  local actual
  actual="$(dpkg-query -W -f='${Version}' "${package_name}")" \
    || die "missing package: ${package_name}"
  expect_equal "package.${package_name}" "${actual}" "${expected}"
}

expect_file() {
  local name="$1"
  local expected_hash="$2"
  local expected_size="$3"
  local path="${RIMECUT_TAURI_BUNDLER_CACHE}/${name}"
  [[ -f "${path}" && ! -L "${path}" && -x "${path}" ]] \
    || die "invalid Tauri bundler asset: ${path}"
  expect_equal "bundler.${name}.sha256" "$(sha256sum "${path}" | awk '{print $1}')" "${expected_hash}"
  expect_equal "bundler.${name}.size" "$(stat --format='%s' "${path}")" "${expected_size}"
}

expect_identity_file() {
  local field="$1"
  local path="$2"
  local expected_hash="$3"
  [[ -f "${path}" && ! -L "${path}" ]] || die "missing identity file: ${path}"
  expect_equal "${field}.sha256" "$(sha256sum "${path}" | awk '{print $1}')" "${expected_hash}"
}

expect_wdio_closure() {
  expect_equal bun.cache "${BUN_INSTALL_CACHE_DIR}" "${RIMECUT_LINUX_DESKTOP_BUN_CACHE}"
  expect_identity_file wdio.package "${RIMECUT_LINUX_DESKTOP_WDIO_PACKAGE_PATH}" \
    "${RIMECUT_LINUX_DESKTOP_WDIO_PACKAGE_SHA256}"
  expect_identity_file wdio.lockfile "${RIMECUT_LINUX_DESKTOP_WDIO_LOCKFILE_PATH}" \
    "${RIMECUT_LINUX_DESKTOP_WDIO_LOCKFILE_SHA256}"
  [[ -d "${BUN_INSTALL_CACHE_DIR}" ]] \
    || die "missing seeded Bun cache: ${BUN_INSTALL_CACHE_DIR}"
  [[ -n "$(find "${BUN_INSTALL_CACHE_DIR}" -mindepth 1 -print -quit)" ]] \
    || die "seeded Bun cache is empty"
  (
    set -Eeuo pipefail
    root="$(mktemp -d)"
    trap 'rm -rf -- "${root}"' EXIT
    cp -- "${RIMECUT_LINUX_DESKTOP_WDIO_PACKAGE_PATH}" "${root}/package.json"
    cp -- "${RIMECUT_LINUX_DESKTOP_WDIO_LOCKFILE_PATH}" "${root}/bun.lock"
    cd "${root}"
    bun install --frozen-lockfile
    [[ -d node_modules ]] || die "offline WDIO install produced no node_modules"
    printf 'wdio.offline-install=pass\n'
  )
}

expect_pkg_config() {
  local module="$1"
  local expected="$2"
  local actual
  actual="$(pkg-config --modversion "${module}")" \
    || die "missing pkg-config module: ${module}"
  expect_prefix "pkg-config.${module}" "${actual}" "${expected}"
}

# shellcheck disable=SC1091
source /etc/os-release
expect_equal os.id "${ID}" "${RIMECUT_LINUX_DESKTOP_OS_ID}"
expect_equal os.version "${VERSION_ID}" "${RIMECUT_LINUX_DESKTOP_OS_VERSION}"
expect_equal arch "$(dpkg --print-architecture)" "${RIMECUT_LINUX_DESKTOP_ARCH}"
expect_equal image.version "${RIMECUT_LINUX_DESKTOP_IMAGE_VERSION}" "2026.08.15.1"
expect_equal image.base "${RIMECUT_LINUX_DESKTOP_BASE_IMAGE}" \
  "registry.example.invalid/rimecut/ci-base@sha256:7c61c0d3b0042dcd01e0f14b9a619f8765c082299618817b9d3f1d374c7e67cc"

for command_name in \
  bun node rustc cargo clang cmake ninja pkg-config sccache wasm-pack wasm-bindgen wasm-opt \
  patchelf file desktop-file-validate unsquashfs Xvfb dbus-run-session \
  WebKitWebDriver gst-inspect-1.0 gst-launch-1.0 glxinfo \
  xdpyinfo xwd ss ffprobe xauth; do
  expect_command "${command_name}"
done

expect_package x11-utils "${RIMECUT_LINUX_DESKTOP_X11_UTILS_VERSION}"
expect_package x11-apps "${RIMECUT_LINUX_DESKTOP_X11_APPS_VERSION}"
expect_package iproute2 "${RIMECUT_LINUX_DESKTOP_IPROUTE2_VERSION}"
expect_package ffmpeg "${RIMECUT_LINUX_DESKTOP_FFMPEG_VERSION}"
expect_package xauth "${RIMECUT_LINUX_DESKTOP_XAUTH_PACKAGE_VERSION}"
expect_prefix tool.xdpyinfo "$(xdpyinfo -version 2>&1)" \
  "xdpyinfo ${RIMECUT_LINUX_DESKTOP_XDPYINFO_VERSION}"
expect_prefix tool.xwd "$(xwd -version 2>&1)" \
  "xwd ${RIMECUT_LINUX_DESKTOP_XWD_VERSION}"
expect_prefix tool.ss "$(ss --version 2>&1)" \
  "ss utility, iproute2-${RIMECUT_LINUX_DESKTOP_SS_VERSION}"
expect_prefix tool.ffprobe "$(ffprobe -version 2>&1)" \
  "ffprobe version ${RIMECUT_LINUX_DESKTOP_FFPROBE_VERSION}"
expect_equal tool.xauth "$(xauth -V 2>&1)" "${RIMECUT_LINUX_DESKTOP_XAUTH_VERSION}"

expect_pkg_config gtk+-3.0 "${RIMECUT_LINUX_DESKTOP_GTK_VERSION}"
expect_pkg_config webkit2gtk-4.1 "${RIMECUT_LINUX_DESKTOP_WEBKIT_VERSION}"
expect_pkg_config javascriptcoregtk-4.1 "${RIMECUT_LINUX_DESKTOP_JAVASCRIPTCORE_VERSION}"
expect_pkg_config libsoup-3.0 "${RIMECUT_LINUX_DESKTOP_SOUP_VERSION}"
expect_pkg_config gstreamer-1.0 "${RIMECUT_LINUX_DESKTOP_GSTREAMER_VERSION}"
expect_pkg_config gstreamer-app-1.0 "${RIMECUT_LINUX_DESKTOP_GSTREAMER_VERSION}"

expect_equal tauri.cli.version "${RIMECUT_TAURI_CLI_VERSION}" "2.10.1"
expect_equal tauri.cache "${XDG_CACHE_HOME}/tauri" "${RIMECUT_TAURI_BUNDLER_CACHE}"
expect_equal tauri.appimage.runtime "${LDAI_RUNTIME_FILE}" "${RIMECUT_TAURI_APPIMAGE_RUNTIME_PATH}"
expect_wdio_closure
expect_file AppRun-x86_64 "${RIMECUT_TAURI_APPRUN_SHA256}" "${RIMECUT_TAURI_APPRUN_SIZE}"
expect_file linuxdeploy-x86_64.AppImage "${RIMECUT_TAURI_LINUXDEPLOY_SHA256}" "${RIMECUT_TAURI_LINUXDEPLOY_SIZE}"
expect_file linuxdeploy-plugin-appimage.AppImage "${RIMECUT_TAURI_APPIMAGE_PLUGIN_SHA256}" "${RIMECUT_TAURI_APPIMAGE_PLUGIN_SIZE}"
expect_file linuxdeploy-plugin-gtk.sh "${RIMECUT_TAURI_GTK_PLUGIN_SHA256}" "${RIMECUT_TAURI_GTK_PLUGIN_SIZE}"
expect_file linuxdeploy-plugin-gstreamer.sh "${RIMECUT_TAURI_GSTREAMER_PLUGIN_SHA256}" "${RIMECUT_TAURI_GSTREAMER_PLUGIN_SIZE}"
expect_file runtime-x86_64 "${RIMECUT_TAURI_APPIMAGE_RUNTIME_SHA256}" "${RIMECUT_TAURI_APPIMAGE_RUNTIME_SIZE}"

for element in playbin3 appsrc decodebin uridecodebin videoconvert audioconvert \
  qtdemux matroskademux h264parse avdec_h264 vp9dec opusdec; do
  gst-inspect-1.0 "${element}" >/dev/null 2>&1 \
    || die "missing GStreamer element: ${element}"
  printf 'gstreamer.element.%s=present\n' "${element}"
done

printf 'doctor=pass\n'
