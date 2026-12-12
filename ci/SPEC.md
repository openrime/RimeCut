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

GitHub PR/main CI runs the existing public browser E2E suite against a production Web build with verified generated WASM/plugins, Chrome/ChromeDriver 152.0.7977.75, FFmpeg-generated public H.264/AAC fixtures and software WebGPU in headless Chrome. The existing capability preflight must still succeed; unavailable GPU/WebCodecs is a failure. Evidence includes run identity, JUnit, diagnostics and screenshots even on failure. The performance-test job is explicitly disabled until the user uploads the required artifacts and requests enablement; software-rendered functional E2E is not a performance baseline or native hardware acceptance.

This public repository owns its GitHub Actions workflow at .github/workflows/ci.yml and the portable scripts invoked by it. The workflow uses GitHub-hosted Ubuntu runners with read-only repository permissions. It does not contain private GitLab runner configuration, internal registry endpoints, credentials, or hardware-pool routing. Premium maintains private native codec, performance and release lanes in its separate repository.

The workflow builds core WASM before dependency installation. The plugin producer consumes that artifact, runs the same public plugin runtime build used by local Tauri preparation, and uploads explicit generated package paths. Portable jobs download both artifacts before frozen installation and run migration lint, type, Rust-logic, TypeScript-test and Web-build checks. The Web-build matrix leg also installs the wasm32 target and pinned wasm-pack because Turbo may rebuild a WASM dependency; TypeScript tests run through one isolated Bun worker with a 30-second per-test timeout and install FFmpeg for the generated-media contract test. Required outputs fail closed when missing.

The Linux Android Cargo fetch contract verifies mirror fallback from the recorded fetch attempts, separately from the final offline cache verification, which deliberately runs with global Git rewrites disabled. GitHub CI does not claim equivalence with private hardware, internal media, native packaging, signing or release acceptance. Those tests require their separately configured runner and asset infrastructure. Public baseline builds do not require Premium packages or assets.

## Toolchain and Artifact Evidence

Browser E2E records actual H.264 1080p hardware-preferred, software-preferred and no-preference probe results in preflight evidence. Failed export assertions cancel any active export and dismiss the settings dialog in afterEach, so an unavailable encoder cannot leave an overlay that blocks independent history or gauge assertions. This cleanup preserves the original failure and does not waive export availability or content checks.

On Ubuntu 24.04 the GitHub browser job loads a user-namespace AppArmor allowance scoped to the exact pinned Chrome executable, preserving the Chrome sandbox and leaving global namespace restrictions unchanged. A bounded headless about:blank startup probe runs before the suite and retains its diagnostics; ChromeDriver verbose output and the failing WDIO tail remain available when session creation fails.

Build commands and dependency versions belong to package.json, lockfiles and scripts/with-bun.mjs. GitHub pins the script-test runtime where Bun.YAML is required, while frozen dependency installation uses the repository's lockfile-compatible wrapper. Cargo's default target layout is shared by wasm-pack and the repository Cargo configuration; the workflow must not override CARGO_TARGET_DIR with a divergent path.

Artifacts are transient workflow outputs, not source. The WASM archive contains rust/wasm/pkg; the plugin archive lists each package output directory explicitly to preserve package paths. Consumers verify required files through the build graph before installing. Cache contents are disposable optimizations, never correctness evidence.

## Verification Entry Points

Focused workflow contracts: scripts/ci-pipeline-contract.test.mjs. Incremental lint behavior: scripts/lint-changed.test.mjs. Workflow green status does not establish browser hardware, real-media, native-codec or release correctness.
