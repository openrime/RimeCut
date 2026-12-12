#!/usr/bin/env bash

set -Eeuo pipefail
IFS=$' \t\n'

readonly IMAGE_REF="${1:-}"
readonly PREFIX="registry.example.invalid/rimecut/ci-linux-desktop@sha256:"
readonly DIGEST="${IMAGE_REF#"${PREFIX}"}"

die() { echo "ERROR: $*" >&2; exit 1; }

command -v podman >/dev/null 2>&1 || die "podman is required"
[[ "${IMAGE_REF}" == "${PREFIX}${DIGEST}" && "${DIGEST}" =~ ^[0-9a-f]{64}$ ]] \
  || die "an immutable image digest is required"

podman run --rm --network none --pull=never --cap-drop=all \
  --security-opt=no-new-privileges "${IMAGE_REF}" rimecut-linux-desktop-doctor
podman run --rm --interactive --network none --pull=never --cap-drop=all \
  --security-opt=no-new-privileges "${IMAGE_REF}" bash -s <<'VERIFY'
set -Eeuo pipefail
die() { echo "ERROR: $*" >&2; exit 1; }
equal() { [[ "$2" == "$3" ]] || die "$1: expected $3, got $2"; printf '%s=%s\n' "$1" "$2"; }
prefix() { [[ "$2" == "$3"* ]] || die "$1: expected prefix $3, got $2"; printf '%s=%s\n' "$1" "$2"; }
package() { local value; value="$(dpkg-query -W -f='${Version}' "$1")"; equal "package.$1" "$value" "$2"; }
identity_file() {
  local field="$1" path="$2" expected="$3"
  [[ -f "${path}" && ! -L "${path}" ]] || die "missing identity file: ${path}"
  equal "${field}.sha256" "$(sha256sum "${path}" | awk '{print $1}')" "${expected}"
}

readonly CONTRACT=/etc/rimecut/ci-linux-desktop-image.env
[[ -r "${CONTRACT}" ]] || die "missing image contract: ${CONTRACT}"
# The image owns this file and permits only inert key=value identities.
# shellcheck disable=SC1091
source "${CONTRACT}"

equal tool.bun "$(bun --version)" 1.3.14
equal tool.node "$(node --version)" v24.15.0
prefix tool.rustc "$(rustc --version)" "rustc 1.97.1 "
prefix tool.cargo "$(cargo --version)" "cargo 1.97.1 "
equal tool.wasm-pack "$(wasm-pack --version)" "wasm-pack 0.15.0"
equal tool.wasm-bindgen "$(wasm-bindgen --version)" "wasm-bindgen 0.2.126"
equal tool.wasm-opt "$(wasm-opt --version)" "wasm-opt version 117 (version_117)"
equal tool.sccache "$(sccache --version)" "sccache 0.17.0"
equal image.version "${RIMECUT_LINUX_DESKTOP_IMAGE_VERSION}" "2026.08.15.1"
equal tauri.cache "${XDG_CACHE_HOME}/tauri" "${RIMECUT_TAURI_BUNDLER_CACHE}"
equal tauri.appimage.runtime "${LDAI_RUNTIME_FILE}" "${RIMECUT_TAURI_APPIMAGE_RUNTIME_PATH}"
equal bun.cache "${BUN_INSTALL_CACHE_DIR}" "${RIMECUT_LINUX_DESKTOP_BUN_CACHE}"
identity_file wdio.package "${RIMECUT_LINUX_DESKTOP_WDIO_PACKAGE_PATH}" \
  "${RIMECUT_LINUX_DESKTOP_WDIO_PACKAGE_SHA256}"
identity_file wdio.lockfile "${RIMECUT_LINUX_DESKTOP_WDIO_LOCKFILE_PATH}" \
  "${RIMECUT_LINUX_DESKTOP_WDIO_LOCKFILE_SHA256}"
[[ -d "${BUN_INSTALL_CACHE_DIR}" ]] || die "missing seeded Bun cache"
[[ -n "$(find "${BUN_INSTALL_CACHE_DIR}" -mindepth 1 -print -quit)" ]] \
  || die "seeded Bun cache is empty"
wdio_root="$(mktemp -d)"
trap 'rm -rf -- "${wdio_root}"' EXIT
cp -- "${RIMECUT_LINUX_DESKTOP_WDIO_PACKAGE_PATH}" "${wdio_root}/package.json"
cp -- "${RIMECUT_LINUX_DESKTOP_WDIO_LOCKFILE_PATH}" "${wdio_root}/bun.lock"
(cd "${wdio_root}" && bun install --frozen-lockfile)
[[ -d "${wdio_root}/node_modules" ]] || die "offline WDIO install produced no node_modules"
echo wdio.offline-install=pass
rm -rf -- "${wdio_root}"

asset() {
  local name="$1" expected_hash="$2" expected_size="$3"
  local path="${RIMECUT_TAURI_BUNDLER_CACHE}/${name}"
  [[ -f "${path}" && ! -L "${path}" && -x "${path}" ]] || die "invalid bundler asset: ${path}"
  equal "bundler.${name}.sha256" "$(sha256sum "${path}" | awk '{print $1}')" "${expected_hash}"
  equal "bundler.${name}.size" "$(stat --format='%s' "${path}")" "${expected_size}"
}
asset AppRun-x86_64 "${RIMECUT_TAURI_APPRUN_SHA256}" "${RIMECUT_TAURI_APPRUN_SIZE}"
asset linuxdeploy-x86_64.AppImage "${RIMECUT_TAURI_LINUXDEPLOY_SHA256}" "${RIMECUT_TAURI_LINUXDEPLOY_SIZE}"
asset linuxdeploy-plugin-appimage.AppImage "${RIMECUT_TAURI_APPIMAGE_PLUGIN_SHA256}" "${RIMECUT_TAURI_APPIMAGE_PLUGIN_SIZE}"
asset linuxdeploy-plugin-gtk.sh "${RIMECUT_TAURI_GTK_PLUGIN_SHA256}" "${RIMECUT_TAURI_GTK_PLUGIN_SIZE}"
asset linuxdeploy-plugin-gstreamer.sh "${RIMECUT_TAURI_GSTREAMER_PLUGIN_SHA256}" "${RIMECUT_TAURI_GSTREAMER_PLUGIN_SIZE}"
asset runtime-x86_64 "${RIMECUT_TAURI_APPIMAGE_RUNTIME_SHA256}" "${RIMECUT_TAURI_APPIMAGE_RUNTIME_SIZE}"

while IFS='=' read -r name version; do package "$name" "$version"; done <<'PACKAGES'
dbus-x11=1.14.10-4ubuntu4.1
desktop-file-utils=0.27-2build1
ffmpeg=7:6.1.1-3ubuntu5
gstreamer1.0-libav=1.24.1-1build1
gstreamer1.0-plugins-bad=1.24.2-1ubuntu4
gstreamer1.0-plugins-base=1.24.2-1ubuntu0.4
gstreamer1.0-plugins-good=1.24.2-1ubuntu1.5
gstreamer1.0-plugins-ugly=1.24.1-1build1
gstreamer1.0-tools=1.24.2-1ubuntu0.1
iproute2=6.1.0-1ubuntu6.4
libayatana-appindicator3-dev=0.5.93-1build3
libfuse2t64=2.9.9-8.1build1
libgl1-mesa-dri=25.2.8-0ubuntu0.24.04.2
libgstreamer-plugins-base1.0-dev=1.24.2-1ubuntu0.4
libgstreamer1.0-dev=1.24.2-1ubuntu0.1
libgtk-3-dev=3.24.41-4ubuntu1.3
libjavascriptcoregtk-4.1-dev=2.52.3-0ubuntu0.24.04.1
librsvg2-dev=2.58.0+dfsg-1build1
libsoup-3.0-dev=3.4.4-5ubuntu0.7
libwebkit2gtk-4.1-dev=2.52.3-0ubuntu0.24.04.1
mesa-utils=9.0.0-2
patchelf=0.18.0-1.1build1
procps=2:4.0.4-4ubuntu3.2
squashfs-tools=1:4.6.1-1build1
webkit2gtk-driver=2.52.3-0ubuntu0.24.04.1
x11-apps=7.7+11build3
x11-utils=7.7+6build2
xauth=1:1.1.2-1build1
xvfb=2:21.1.12-1ubuntu1.6
PACKAGES

prefix tool.xdpyinfo "$(xdpyinfo -version 2>&1)" "xdpyinfo ${RIMECUT_LINUX_DESKTOP_XDPYINFO_VERSION}"
prefix tool.xwd "$(xwd -version 2>&1)" "xwd ${RIMECUT_LINUX_DESKTOP_XWD_VERSION}"
prefix tool.ss "$(ss --version 2>&1)" "ss utility, iproute2-${RIMECUT_LINUX_DESKTOP_SS_VERSION}"
prefix tool.ffprobe "$(ffprobe -version 2>&1)" "ffprobe version ${RIMECUT_LINUX_DESKTOP_FFPROBE_VERSION}"
equal tool.xauth "$(xauth -V 2>&1)" "${RIMECUT_LINUX_DESKTOP_XAUTH_VERSION}"
ss --numeric --listening --tcp >/dev/null
echo ss.capability=pass
ffprobe_formats="$(ffprobe -v error -formats 2>&1)"
grep -Eq 'mov,mp4,m4a,3gp,3g2,mj2' <<<"${ffprobe_formats}"
echo ffprobe.mp4=present

root="$(mktemp -d)"; pid=""; xauth_file="${root}/xauthority"
cleanup() { [[ -z "$pid" ]] || { kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }; rm -rf -- "$root"; }
trap cleanup EXIT
touch "${xauth_file}"
chmod 0600 "${xauth_file}"
xauth -f "${xauth_file}" add :97 . 0123456789abcdef0123456789abcdef
xauth -f "${xauth_file}" nlist :97 | grep -q .
echo xauth.private-authority=pass
Xvfb :97 -auth "${xauth_file}" -screen 0 1280x720x24 -nolisten tcp -fbdir "$root" >"$root/xvfb.log" 2>&1 & pid=$!
for _ in {1..50}; do [[ -S /tmp/.X11-unix/X97 ]] && break; kill -0 "$pid" || die "Xvfb exited"; sleep 0.1; done
[[ -S /tmp/.X11-unix/X97 ]] || die "Xvfb not ready"; echo xvfb.readiness=pass
DISPLAY=:97 XAUTHORITY="${xauth_file}" xdpyinfo >/dev/null
echo xdpyinfo.private-display=pass
DISPLAY=:97 XAUTHORITY="${xauth_file}" xwd -root -silent -out "${root}/root.xwd"
[[ -s "${root}/root.xwd" ]] || die "xwd produced an empty display capture"
echo xwd.root-capture=pass
kill "$pid"; wait "$pid"; pid=""; [[ ! -e /tmp/.X11-unix/X97 ]] || die "Xvfb socket leaked"; echo xvfb.cleanup=pass
dbus-run-session -- bash -c '[[ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]]' || die "DBus session failed"
echo dbus.session=pass
echo extended-verifier=pass
VERIFY
