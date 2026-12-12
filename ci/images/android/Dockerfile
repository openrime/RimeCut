FROM registry.example.invalid/rimecut/ci-base@sha256:7c61c0d3b0042dcd01e0f14b9a619f8765c082299618817b9d3f1d374c7e67cc

ARG ANDROID_COMMAND_LINE_TOOLS=13114758
ARG ANDROID_COMMAND_LINE_TOOLS_SHA256=7ec965280a073311c339e571cd5de778b9975026cfcbe79f2b1cdcb1e15317ee
ARG ANDROID_PLATFORM=36
ARG ANDROID_BUILD_TOOLS=36.0.0
ARG ANDROID_NDK=27.2.12479018
ARG ANDROID_SYSTEM_IMAGE=system-images\;android-36\;google_apis\;x86_64

ENV DEBIAN_FRONTEND=noninteractive \
    JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 \
    ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    ANDROID_NDK_ROOT=/opt/android-sdk/ndk/27.2.12479018 \
    PATH=/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/platform-tools:/opt/android-sdk/emulator:/opt/android-sdk/build-tools/36.0.0:${PATH}

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN apt-get update \
    && apt-get install --no-install-recommends -y \
        fontconfig \
        libasound2t64 \
        libdbus-1-3 \
        libfontconfig1 \
        libgl1 \
        libnss3 \
        libpulse0 \
        libx11-6 \
        libx11-xcb1 \
        libxcomposite1 \
        libxcursor1 \
        libxdamage1 \
        libxext6 \
        libxfixes3 \
        libxi6 \
        libxkbcommon0 \
        libxkbcommon-x11-0 \
        libxkbfile1 \
        libxrandr2 \
        libxrender1 \
        libxtst6 \
        openjdk-17-jdk-headless \
        procps \
    && rm -rf /var/lib/apt/lists/*

RUN install --directory --mode=0755 \
        "${ANDROID_SDK_ROOT}/cmdline-tools" \
        /root/.android \
    && touch /root/.android/repositories.cfg \
    && curl --fail --silent --show-error --location --retry 5 \
        --output /tmp/android-command-line-tools.zip \
        "https://dl.google.com/android/repository/commandlinetools-linux-${ANDROID_COMMAND_LINE_TOOLS}_latest.zip" \
    && echo "${ANDROID_COMMAND_LINE_TOOLS_SHA256}  /tmp/android-command-line-tools.zip" \
        | sha256sum --check --strict \
    && unzip -q /tmp/android-command-line-tools.zip -d /tmp/android-command-line-tools \
    && mv /tmp/android-command-line-tools/cmdline-tools \
        "${ANDROID_SDK_ROOT}/cmdline-tools/latest" \
    && rm -rf /tmp/android-command-line-tools /tmp/android-command-line-tools.zip \
    && (set +o pipefail; yes | sdkmanager --licenses >/dev/null)

ARG ANDROID_APP_BUILD_TOOLS=35.0.0

RUN sdkmanager --install \
        "platform-tools" \
        "platforms;android-${ANDROID_PLATFORM}" \
        "build-tools;${ANDROID_BUILD_TOOLS}" \
        "build-tools;${ANDROID_APP_BUILD_TOOLS}" \
        "ndk;${ANDROID_NDK}" \
        "emulator" \
        "${ANDROID_SYSTEM_IMAGE}" \
    && rustup target add x86_64-linux-android \
    && test -x "${ANDROID_SDK_ROOT}/platform-tools/adb" \
    && test -x "${ANDROID_SDK_ROOT}/emulator/emulator" \
    && test -x "${ANDROID_SDK_ROOT}/cmdline-tools/latest/bin/avdmanager" \
    && test -d "${ANDROID_SDK_ROOT}/platforms/android-${ANDROID_PLATFORM}" \
    && test -d "${ANDROID_SDK_ROOT}/build-tools/${ANDROID_BUILD_TOOLS}" \
    && test -d "${ANDROID_SDK_ROOT}/build-tools/${ANDROID_APP_BUILD_TOOLS}" \
    && test -d "${ANDROID_SDK_ROOT}/ndk/${ANDROID_NDK}" \
    && test -d "${ANDROID_SDK_ROOT}/system-images/android-${ANDROID_PLATFORM}/google_apis/x86_64" \
    && rm -rf /root/.android/cache /root/.gradle/caches /tmp/*

ARG GRADLE_VERSION=8.14.3
ARG GRADLE_SHA256=bd71102213493060956ec229d946beee57158dbd89d0e62b91bca0fa2c5f3531
ARG GRADLE_DISTRIBUTION_URL=https://services.gradle.org/distributions/gradle-8.14.3-bin.zip
ENV RIMECUT_GRADLE_DISTRIBUTION=/opt/gradle/gradle-8.14.3-bin.zip

RUN install --directory --mode=0755 /opt/gradle \
    && curl --fail --silent --show-error --location --retry 5 \
        --output "${RIMECUT_GRADLE_DISTRIBUTION}" \
        "${GRADLE_DISTRIBUTION_URL}" \
    && echo "${GRADLE_SHA256}  ${RIMECUT_GRADLE_DISTRIBUTION}" \
        | sha256sum --check --strict \
    && chmod 0644 "${RIMECUT_GRADLE_DISTRIBUTION}"

RUN java -version \
    && sdkmanager --version \
    && adb version \
    && emulator -version \
    && rustc --version \
    && unzip -tq "${RIMECUT_GRADLE_DISTRIBUTION}" \
    && rustup target list --installed | grep -Fx x86_64-linux-android

LABEL org.opencontainers.image.title="RimeCut Android CI" \
      org.opencontainers.image.description="Pinned Android x86_64 build and emulator toolchain for RimeCut" \
      org.opencontainers.image.version="2026.08.2" \
      org.opencontainers.image.source="ssh://git@https://github.com/openrime/rimecut.git" \
      org.opencontainers.image.base.name="registry.example.invalid/rimecut/ci-base@sha256:7c61c0d3b0042dcd01e0f14b9a619f8765c082299618817b9d3f1d374c7e67cc" \
      org.opencontainers.image.java.major="17" \
      org.opencontainers.image.android.command-line-tools="13114758" \
      org.opencontainers.image.android.platform="36" \
      org.opencontainers.image.android.build-tools="35.0.0,36.0.0" \
      org.opencontainers.image.android.ndk="27.2.12479018" \
      org.opencontainers.image.android.system-image="system-images;android-36;google_apis;x86_64" \
      org.opencontainers.image.gradle.version="8.14.3"
