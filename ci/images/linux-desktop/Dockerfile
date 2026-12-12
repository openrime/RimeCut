FROM registry.example.invalid/rimecut/ci-base@sha256:7c61c0d3b0042dcd01e0f14b9a619f8765c082299618817b9d3f1d374c7e67cc

ARG IMAGE_VERSION=2026.08.15.1
ARG UI_PACKAGE_SHA256=dee0d804c81a20a2f7b508f8fce13eb4b3d1959b374d5d30f5bc24aae84e5dac
ARG UI_LOCKFILE_SHA256=62dd0d4c92ef23677d9f7db7f2681f6c2dab7a6516388b1468f332971bf47bce
ARG BUN_CACHE_PATH=/cache/rimecut/linux-amd64/ci-base-2026.08.5/bun

ENV DEBIAN_FRONTEND=noninteractive \
    RIMECUT_LINUX_DESKTOP_IMAGE_VERSION=${IMAGE_VERSION} \
    BUN_INSTALL_CACHE_DIR=${BUN_CACHE_PATH} \
    XDG_CACHE_HOME=/opt/rimecut/tauri-cache \
    LIBGL_ALWAYS_SOFTWARE=1 \
    WEBKIT_DISABLE_DMABUF_RENDERER=1

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Pin every direct desktop dependency. The parent digest owns the portable
# Bun/Node/Rust/WASM/sccache toolchain; this layer deliberately excludes Android.
RUN apt-get -o Acquire::ForceIPv4=true update \
    && apt-get -o Acquire::ForceIPv4=true install --no-install-recommends -y \
        dbus-x11=1.14.10-4ubuntu4.1 \
        desktop-file-utils=0.27-2build1 \
        ffmpeg=7:6.1.1-3ubuntu5 \
        gstreamer1.0-libav=1.24.1-1build1 \
        gstreamer1.0-plugins-bad=1.24.2-1ubuntu4 \
        gstreamer1.0-plugins-base=1.24.2-1ubuntu0.4 \
        gstreamer1.0-plugins-good=1.24.2-1ubuntu1.5 \
        gstreamer1.0-plugins-ugly=1.24.1-1build1 \
        gstreamer1.0-tools=1.24.2-1ubuntu0.1 \
        iproute2=6.1.0-1ubuntu6.4 \
        libayatana-appindicator3-dev=0.5.93-1build3 \
        libfuse2t64=2.9.9-8.1build1 \
        libgl1-mesa-dri=25.2.8-0ubuntu0.24.04.2 \
        libgstreamer-plugins-base1.0-dev=1.24.2-1ubuntu0.4 \
        libgstreamer1.0-dev=1.24.2-1ubuntu0.1 \
        libgtk-3-dev=3.24.41-4ubuntu1.3 \
        libjavascriptcoregtk-4.1-dev=2.52.3-0ubuntu0.24.04.1 \
        librsvg2-dev=2.58.0+dfsg-1build1 \
        libsoup-3.0-dev=3.4.4-5ubuntu0.7 \
        libwebkit2gtk-4.1-dev=2.52.3-0ubuntu0.24.04.1 \
        mesa-utils=9.0.0-2 \
        patchelf=0.18.0-1.1build1 \
        procps=2:4.0.4-4ubuntu3.2 \
        squashfs-tools=1:4.6.1-1build1 \
        webkit2gtk-driver=2.52.3-0ubuntu0.24.04.1 \
        x11-apps=7.7+11build3 \
        x11-utils=7.7+6build2 \
        xauth=1:1.1.2-1build1 \
        xvfb=2:21.1.12-1ubuntu1.6 \
    && rm -rf /var/lib/apt/lists/*

COPY --chmod=0644 ui-package.json /opt/rimecut/wdio-closure/package.json
COPY --chmod=0644 ui-bun.lock /opt/rimecut/wdio-closure/bun.lock

# Seed Bun's immutable Linux/amd64 cache from the reviewed WebDriverIO lock.
# Keep the identities in the image so doctor/verifier can prove a clean,
# network-none install without host mounts or prelinked node_modules.
RUN printf '%s  %s\n' \
        "${UI_PACKAGE_SHA256}" /opt/rimecut/wdio-closure/package.json \
        "${UI_LOCKFILE_SHA256}" /opt/rimecut/wdio-closure/bun.lock \
    | sha256sum --check --strict \
    && rm -rf -- "${BUN_INSTALL_CACHE_DIR}" \
    && install -d -m 0755 "${BUN_INSTALL_CACHE_DIR}" \
    && cd /opt/rimecut/wdio-closure \
    && bun install --frozen-lockfile \
    && test -d node_modules \
    && rm -rf -- node_modules

ENV LDAI_RUNTIME_FILE=/opt/rimecut/tauri-cache/tauri/runtime-x86_64

ARG TAURI_APPRUN_URL=https://github.com/tauri-apps/binary-releases/releases/download/apprun-old/AppRun-x86_64
ARG TAURI_APPRUN_SHA256=f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f
ARG TAURI_LINUXDEPLOY_URL=https://github.com/tauri-apps/binary-releases/releases/download/linuxdeploy/linuxdeploy-x86_64.AppImage
ARG TAURI_LINUXDEPLOY_DOWNLOAD_SHA256=e762bea85c8eb0d4b3508d46e5c1f037f717d0f9303ae3b4aafc8b04991fa1ef
ARG TAURI_LINUXDEPLOY_SHA256=20eebde3c18ae2e44279bd624fc72482503aece216d5d77f10932235342f71c1
ARG TAURI_APPIMAGE_PLUGIN_URL=https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/continuous/linuxdeploy-plugin-appimage-x86_64.AppImage
ARG TAURI_APPIMAGE_PLUGIN_SHA256=a45d3e227bc7f397e9cf6bfa4c9507494efa2293357b6e86690a3de2ca992e79
ARG TAURI_GTK_PLUGIN_URL=https://raw.githubusercontent.com/tauri-apps/linuxdeploy-plugin-gtk/b5eb8d05b4c0ed40107fe2158c5d8527f94568ef/linuxdeploy-plugin-gtk.sh
ARG TAURI_GTK_PLUGIN_SHA256=cb379f9b0733e9ad9f8bd78f8c2fa038aef2478523bb7d4c8e64ff6a1ea3501a
ARG TAURI_GSTREAMER_PLUGIN_URL=https://raw.githubusercontent.com/tauri-apps/linuxdeploy-plugin-gstreamer/2a2e67491c32995a3f279ad0ecbe77abd512b42a/linuxdeploy-plugin-gstreamer.sh
ARG TAURI_GSTREAMER_PLUGIN_SHA256=c107b49d84edbffc6ab226ed1007e0626a4f7aa2c3a36b7782bef62351d49e94
ARG TAURI_APPIMAGE_RUNTIME_URL=https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-x86_64
ARG TAURI_APPIMAGE_RUNTIME_SHA256=1cc49bcf1e2ccd593c379adb17c9f85a36d619088296504de95b1d06215aebbf

# Tauri CLI 2.10.1 otherwise downloads these files while bundling. Pin their
# exact bytes in the cache location used by the CLI so package builds work with
# networking disabled.
RUN install -d -m 0755 "${XDG_CACHE_HOME}/tauri" \
    && download() { \
         local url="$1" sha256="$2" output="$3"; \
         curl --fail --location --http1.1 --retry 3 --retry-all-errors --output "${output}" "${url}"; \
         echo "${sha256}  ${output}" | sha256sum --check --strict; \
       }; \
       download "${TAURI_APPRUN_URL}" "${TAURI_APPRUN_SHA256}" "${XDG_CACHE_HOME}/tauri/AppRun-x86_64" \
    && download "${TAURI_LINUXDEPLOY_URL}" "${TAURI_LINUXDEPLOY_DOWNLOAD_SHA256}" "${XDG_CACHE_HOME}/tauri/linuxdeploy-x86_64.AppImage" \
    && printf '\0\0\0' | dd of="${XDG_CACHE_HOME}/tauri/linuxdeploy-x86_64.AppImage" bs=1 seek=8 count=3 conv=notrunc \
    && echo "${TAURI_LINUXDEPLOY_SHA256}  ${XDG_CACHE_HOME}/tauri/linuxdeploy-x86_64.AppImage" | sha256sum --check --strict \
    && download "${TAURI_APPIMAGE_PLUGIN_URL}" "${TAURI_APPIMAGE_PLUGIN_SHA256}" "${XDG_CACHE_HOME}/tauri/linuxdeploy-plugin-appimage.AppImage" \
    && download "${TAURI_GTK_PLUGIN_URL}" "${TAURI_GTK_PLUGIN_SHA256}" "${XDG_CACHE_HOME}/tauri/linuxdeploy-plugin-gtk.sh" \
    && download "${TAURI_GSTREAMER_PLUGIN_URL}" "${TAURI_GSTREAMER_PLUGIN_SHA256}" "${XDG_CACHE_HOME}/tauri/linuxdeploy-plugin-gstreamer.sh" \
    && download "${TAURI_APPIMAGE_RUNTIME_URL}" "${TAURI_APPIMAGE_RUNTIME_SHA256}" "${LDAI_RUNTIME_FILE}" \
    && chmod 0555 "${XDG_CACHE_HOME}/tauri"/*

COPY --chmod=0644 image-contract.env /etc/rimecut/ci-linux-desktop-image.env
COPY --chmod=0755 doctor.sh /usr/local/bin/rimecut-linux-desktop-doctor

RUN rimecut-linux-desktop-doctor

LABEL org.opencontainers.image.title="RimeCut Linux desktop CI" \
      org.opencontainers.image.description="Pinned Tauri AppImage build and packaged-E2E runtime" \
      org.opencontainers.image.version="2026.08.15.1" \
      org.opencontainers.image.source="ssh://git@https://github.com/openrime/rimecut.git" \
      org.opencontainers.image.base.name="registry.example.invalid/rimecut/ci-base@sha256:7c61c0d3b0042dcd01e0f14b9a619f8765c082299618817b9d3f1d374c7e67cc" \
      org.opencontainers.image.rimecut.contract="/etc/rimecut/ci-linux-desktop-image.env" \
      org.opencontainers.image.rimecut.tauri-cli="2.10.1" \
      org.opencontainers.image.rimecut.tauri-bundler-cache="/opt/rimecut/tauri-cache/tauri" \
      org.opencontainers.image.rimecut.appimage-runtime="/opt/rimecut/tauri-cache/tauri/runtime-x86_64" \
      org.opencontainers.image.rimecut.software-rendering="required" \
      org.opencontainers.image.rimecut.webdriver="WebKitWebDriver"
