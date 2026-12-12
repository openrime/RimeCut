FROM registry.example.invalid/rimecut/binaryen@sha256:6f9b2385a1990f3a7dbf7671d002e5e8fff7fb0885e931968a38344029681266 AS binaryen
FROM registry.example.invalid/rimecut/ubuntu-bootstrap@sha256:1ce8a33d4b772d3c1c6641a245973e298e06ebb30c5225fb936334d070ae5a10

ARG BUN_VERSION=1.3.14
ARG BUN_SHA256=9fd36f87e4b90b07632b987a2e4ec81ca15a62c81bf983190cea6d715be2ad74
ARG NODE_VERSION=24.15.0
ARG NODE_SHA256=472655581fb851559730c48763e0c9d3bc25975c59d518003fc0849d3e4ba0f6
ARG RUST_VERSION=1.97.1
ARG WASM_PACK_VERSION=0.15.0

ENV DEBIAN_FRONTEND=noninteractive \
    CI=true \
    CARGO_TERM_COLOR=always \
    BUN_INSTALL=/opt/bun \
    PATH=/opt/bun/bin:/root/.cargo/bin:${PATH}

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN apt-get update \
    && apt-get dist-upgrade -y \
    && apt-get install --no-install-recommends -y \
        bash \
        build-essential \
        ca-certificates \
        clang \
        cmake \
        curl \
        file \
        git \
        git-lfs \
        jq \
        libssl-dev \
        ninja-build \
        pkg-config \
        python3 \
        unzip \
        xz-utils \
        zip \
    && rm -rf /var/lib/apt/lists/* \
    && git lfs install --system

RUN curl --fail --silent --show-error --location \
        --output /tmp/node.tar.xz \
        "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
    && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum --check --strict \
    && tar --extract --xz --file /tmp/node.tar.xz \
        --directory /usr/local --strip-components 1 \
    && rm -f /tmp/node.tar.xz \
    && test "$(node --version)" = "v${NODE_VERSION}"

ENV RUSTUP_DIST_SERVER=https://rsproxy.cn \
    RUSTUP_UPDATE_ROOT=https://rsproxy.cn/rustup

COPY cargo-config.toml /root/.cargo/config.toml

RUN curl --fail --silent --show-error --location https://sh.rustup.rs \
    | sh -s -- -y --profile minimal --default-toolchain "${RUST_VERSION}" \
    && rustup target add wasm32-unknown-unknown \
    && rustup component add rustfmt clippy \
    && cargo install --locked --version "${WASM_PACK_VERSION}" wasm-pack \
    && rm -rf /root/.cargo/registry

ARG BUN_TARBALL_SHA512=ece55300abf07cf9926c85751e974ea15571e5545ce36ec6b8f3e77bddcdeaf93879004f21df675e664387dff319a28f75b56356d41265a7d6428523c77f14b7

RUN curl --fail --silent --show-error --location --retry 5 \
        --output /tmp/bun.tgz \
        "https://registry.npmmirror.com/@oven/bun-linux-x64/-/bun-linux-x64-${BUN_VERSION}.tgz" \
    && echo "${BUN_TARBALL_SHA512}  /tmp/bun.tgz" | sha512sum --check --strict \
    && install --directory --mode=0755 /opt/bun/bin \
    && tar --extract --gzip --file /tmp/bun.tgz --to-stdout package/bin/bun \
        > /opt/bun/bin/bun \
    && chmod 0755 /opt/bun/bin/bun \
    && ln -s bun /opt/bun/bin/bunx \
    && echo "${BUN_SHA256}  /opt/bun/bin/bun" | sha256sum --check --strict \
    && rm -f /tmp/bun.tgz \
    && test "$(bun --version)" = "${BUN_VERSION}" \
    && test "$(bunx --version)" = "${BUN_VERSION}"

RUN git --version \
    && git-lfs version \
    && rustc --version \
    && cargo --version \
    && wasm-pack --version \
    && bun --version \
    && node --version \
    && npm --version

ARG WASM_BINDGEN_CLI_VERSION=0.2.126

# wasm-pack otherwise downloads or compiles this into an ephemeral container cache.
RUN cargo install --locked --version "${WASM_BINDGEN_CLI_VERSION}" wasm-bindgen-cli \
    && test "$(wasm-bindgen --version)" = "wasm-bindgen ${WASM_BINDGEN_CLI_VERSION}" \
    && rm -rf /root/.cargo/registry

# Keep small tool additions after the heavyweight toolchain layers so updates stay incremental.
COPY --from=binaryen --chmod=0755 /usr/local/bin/wasm-opt /usr/local/bin/wasm-opt

ARG SCCACHE_VERSION=0.17.0
ARG SCCACHE_SHA256=67c4a96dd237c1f518f6b36083f270f9976d516f1e57fce891755ea782e50006
ARG SCCACHE_URL=https://github.com/mozilla/sccache/releases/download/v0.17.0/sccache-v0.17.0-x86_64-unknown-linux-musl.tar.gz

RUN curl --fail --silent --show-error --location --retry 5 \
        --output /tmp/sccache.tar.gz "${SCCACHE_URL}" \
    && echo "${SCCACHE_SHA256}  /tmp/sccache.tar.gz" | sha256sum --check --strict \
    && tar --extract --gzip --file /tmp/sccache.tar.gz --directory /tmp \
    && install --mode=0755 \
        "/tmp/sccache-v${SCCACHE_VERSION}-x86_64-unknown-linux-musl/sccache" \
        /usr/local/bin/sccache \
    && rm -rf \
        /tmp/sccache.tar.gz \
        "/tmp/sccache-v${SCCACHE_VERSION}-x86_64-unknown-linux-musl" \
    && test "$(sccache --version)" = "sccache ${SCCACHE_VERSION}" \
    && test "$(wasm-opt --version)" = "wasm-opt version 117 (version_117)"

LABEL org.opencontainers.image.title="RimeCut CI base" \
      org.opencontainers.image.description="Pinned portable CI toolchain for RimeCut" \
      org.opencontainers.image.version="2026.08.5" \
      org.opencontainers.image.source="ssh://git@https://github.com/openrime/rimecut.git" \
      org.opencontainers.image.base.name="registry.example.invalid/rimecut/ubuntu-bootstrap@sha256:1ce8a33d4b772d3c1c6641a245973e298e06ebb30c5225fb936334d070ae5a10" \
      org.opencontainers.image.bun.version="1.3.14" \
      org.opencontainers.image.node.version="24.15.0" \
      org.opencontainers.image.rust.version="1.97.1" \
      org.opencontainers.image.wasm-pack.version="0.15.0" \
      org.opencontainers.image.wasm-bindgen-cli.version="0.2.126" \
      org.opencontainers.image.binaryen.version="117" \
      org.opencontainers.image.sccache.version="0.17.0"

WORKDIR /workspace
