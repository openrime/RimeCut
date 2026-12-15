---
id: ci-environment
type: module-design
status: draft
title: Public GitHub CI Environment
parent: rimecut-architecture
depends-on: [build-tooling, test-surfaces]
---

# Public GitHub CI Environment

## Ownership and Boundaries

Desktop updates check once at startup and manually from About, comparing distributor version, build time and supported platform. The status-bar chip opens the shared About UI. On Windows x86_64, Download update stages the ordinary NSIS installer and verifies its declared size and SHA-256; a separate Save, exit and install action flushes the current project before handing off to an acknowledged helper that waits for application exit, verifies the checksum again, then launches the installer in passive update mode and relaunches RimeCut. Failed downloads and handoffs remain retryable. macOS retains manual installation from the distributor-owned Releases page. Older metadata without installer checksums and distributors without a configured HTTPS download base retain manual installation. Build-owned configuration determines release and download URLs; renderer requests never supply URLs or local executable paths. Public GitHub and downstream channels remain independent; lower base versions and stale same-base builds are ignored. No updater plugin, signing key or in-place OTA archive is required.


All macOS CI and desktop release jobs use Apple Silicon only. Separate Windows and macOS release workflows build Windows x86_64 and macOS aarch64 on macos-15, verify the macOS host is arm64, and reject Intel macOS assets from the release manifest. The workflows require no manual release-time input: the exact selected commit's committer timestamp supplies build/advisory time and the UTC hour version suffix, while commit SHA scopes their shared concurrency. Publish jobs check out the workflow SHA, recursively select exactly one installer from nested downloaded artifact paths, fail on missing or duplicate installers, generate an advisory manifest for the platform assets present, and publish after that platform build without waiting for the other workflow. A later platform run on the same commit refreshes the manifest and assets on the already-published Release. The workflow contract test reads both platform-owned workflow files and executes their identity and publication code.

Ordinary E2E remains disabled on all platforms by explicit user request due to execution cost. performance-test also remains disabled. Build, lint, type, unit and Rust-logic checks stay enabled. The completed hardware diagnostic is manual-only (workflow_dispatch), with no PR/push trigger; its source and previous evidence remain available. Re-enabling E2E requires a new user instruction and does not imply a change to the prefer-hardware export policy.

This public repository owns its GitHub Actions workflow at .github/workflows/ci.yml and the portable scripts invoked by it. The workflow uses GitHub-hosted Ubuntu runners with read-only repository permissions. It does not contain private GitLab runner configuration, internal registry endpoints, credentials, or hardware-pool routing. Premium maintains private native codec, performance and release lanes in its separate repository.

The workflow builds core WASM before dependency installation. The plugin producer consumes that artifact, runs the same public plugin runtime build used by local Tauri preparation, and uploads explicit generated package paths. Portable jobs download both artifacts before frozen installation and run migration lint, type, Rust-logic, TypeScript-test and Web-build checks. The Web-build matrix leg also installs the wasm32 target and pinned wasm-pack because Turbo may rebuild a WASM dependency; TypeScript tests run through one isolated Bun worker with a 30-second per-test timeout and install FFmpeg for the generated-media contract test. Required outputs fail closed when missing.

The Linux Android Cargo fetch contract verifies mirror fallback from the recorded fetch attempts, separately from the final offline cache verification, which deliberately runs with global Git rewrites disabled. GitHub CI does not claim equivalence with private hardware, internal media, native packaging, signing or release acceptance. Those tests require their separately configured runner and asset infrastructure. Public baseline builds do not require Premium packages or assets.

## Toolchain and Artifact Evidence

The Apple Silicon-only encoder probe uses macos-15 and asserts uname -m is arm64 before Chrome starts, so Intel runners cannot enter the evidence set. GitHub retired macos-14 on 2026-11-02.

A standalone Apple Silicon encoder diagnostic runs on the standard `macos-15` runner with pinned Chrome/ChromeDriver 152.0.7977.75. It records Apple hardware, OS/browser versions and headed/headless VideoEncoder results for baseline/high H.264 and HEVC at 1080p/4K. Each hardware/software/no-preference case must emit real synthetic-frame chunks and flush; configuration support alone is not counted as successful encoding. Unsupported results are diagnostic outcomes, not job failures. Browser startup/transport failures fail the job. A successful prefer-hardware request is browser API evidence, not proof of WebKit/WebView2 support. Linux E2E and performance-test remain disabled.

Browser E2E records actual H.264 1080p hardware-preferred, software-preferred and no-preference probe results in preflight evidence. Failed export assertions cancel any active export and dismiss the settings dialog in afterEach, so an unavailable encoder cannot leave an overlay that blocks independent history or gauge assertions. This cleanup preserves the original failure and does not waive export availability or content checks.

On Ubuntu 24.04 the GitHub browser job loads a user-namespace AppArmor allowance scoped to the exact pinned Chrome executable, preserving the Chrome sandbox and leaving global namespace restrictions unchanged. A bounded headless about:blank startup probe runs before the suite and retains its diagnostics; ChromeDriver verbose output and the failing WDIO tail remain available when session creation fails.

Build commands and dependency versions belong to package.json, lockfiles and scripts/with-bun.mjs. GitHub pins the script-test runtime where Bun.YAML is required, while frozen dependency installation uses the repository's lockfile-compatible wrapper. Cargo's default target layout is shared by wasm-pack and the repository Cargo configuration; the workflow must not override CARGO_TARGET_DIR with a divergent path.

Artifacts are transient workflow outputs, not source. The WASM archive contains rust/wasm/pkg; the plugin archive lists each package output directory explicitly to preserve package paths. Consumers verify required files through the build graph before installing. Cache contents are disposable optimizations, never correctness evidence.

## Verification Entry Points

Focused workflow contracts: scripts/ci-pipeline-contract.test.mjs. Incremental lint behavior: scripts/lint-changed.test.mjs. Workflow green status does not establish browser hardware, real-media, native-codec or release correctness.
