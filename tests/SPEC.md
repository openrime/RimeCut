---
id: test-surfaces
type: module-design
status: draft
title: Executable Surfaces and Regression Evidence
parent: rimecut-architecture
depends-on: [build-tooling]
references: [web-app, tauri-host, rust-rimecut-cli]
---

# Executable Surfaces and Regression Evidence

## Ownership and Non-goals

This directory owns contract manifests, UI-automation harnesses/fixtures, performance-measurement surfaces and staged-ESM browser fixtures.
Product behavior belongs to applications, public API and Rust core; tests must not become second editing, rendering or Provider implementations.
Package unit tests remain alongside source; this directory is not an index of all regressions, and case-file counts do not prove coverage.
Root `package.json` owns verification commands; `bunfig.toml` preloads WASM mocks and excludes UI automation. Ordinary `bun test` is not real WASM/UI acceptance.
Decode-clock forwarding fixtures use the complete current VideoFrame interface and reject pixel access; they do not preserve the retired native texture-carrier shape through a type assertion.
Evidence production and aggregation belong to scripts/; public workflow scheduling belongs to .github/workflows/ci.yml. Private runner scheduling is configured outside this public repository.

## Contracts and Evidence Levels

`contracts/product-core.v1.json` fixes TS Session-journal fixtures, digests, protocol and expected steps.
`scripts/run-product-contracts.ts` explicitly instantiates generated public Rust/WASM and injects an in-memory Session executor.
It writes `run.json`, `steps.ndjson` and final snapshots; this is not production Worker/factory or executable-UI evidence.
`product-evidence.v1.schema.json` defines data shape; validators additionally check requests, revision-hash chains and complete final documents.
`required-lanes.v1.json` fixes TS and CLI/Rust lanes, commands, cases and fixture digests.
`scripts/run-cli-contracts.mjs` saves Cargo stdout/stderr, metadata and actually built CLI binaries for aggregator rechecking.
Missing, ignored or duplicate cases, incorrect provenance, digest mismatches and incomplete logs cannot pass.
This depends on trusted-runner observations, not cryptographic execution proof; contract lanes do not mean whole-product acceptance.
`headless-edit-migration.v1.json` lists call migration/gaps; its route/reproduction descriptions do not replace current execution evidence.
`media-core.v1.json` specifies synthetic color/tone media and independent sampling tolerances; see `scripts/product-media.mjs` for media generation/verification.

## UI Surfaces, Selection and Lifecycle

Browser E2E records actual H.264 1080p hardware-preferred, software-preferred and no-preference probe results in preflight evidence. Failed export assertions cancel any active export and dismiss the settings dialog in afterEach, so an unavailable encoder cannot leave an overlay that blocks independent history or gauge assertions. This cleanup preserves the original failure and does not waive export availability or content checks.

On Ubuntu 24.04 the GitHub browser job loads a user-namespace AppArmor allowance scoped to the exact pinned Chrome executable, preserving the Chrome sandbox and leaving global namespace restrictions unchanged. A bounded headless about:blank startup probe runs before the suite and retains its diagnostics; ChromeDriver verbose output and the failing WDIO tail remain available when session creation fails.

Ordinary E2E remains disabled on all platforms by explicit user request due to execution cost. performance-test also remains disabled. Build, lint, type, unit and Rust-logic checks stay enabled. The completed hardware diagnostic is manual-only (workflow_dispatch), with no PR/push trigger; its source and previous evidence remain available. Re-enabling E2E requires a new user instruction and does not imply a change to the prefer-hardware export policy.

Issue #53 interaction regression must call production panorama_drag_pose and real WASM, covering poles, accumulated angles, nonzero roll, off-center input and reflected bases; all drags strictly preserve roll. Verify center-section rulers, fixed starting 5°/15° yaw gain, pure pitch without yaw compensation and same-direction ultra-wide response; test side rotation using actual relative-view matrices. Through the same actual UI path, use 1/4/16/64 events to verify endpoint consistency, pose/image restoration on returning to the anchor and nochange preview restoration. Pure functions repeating final expressions must not replace the UI call chain; exact fixed-point grabbing is no longer required. History-transaction, cancellation, playback-handback and save/reopen constraints remain.

`ui_automation/package.json` independently locks the WDIO toolchain; `wdio.conf.ts` runs serially and outputs JUnit.
Default discovery is `specs/**/*.test.ts`, with `windows-specs` added on Windows; adaptive, descriptor and tmp are excluded by default.
Explicit `RIMECUT_E2E_SPECS` selection cancels default exclusions; reports must record actual selection, not claim every file ran.
`config-values.ts` owns platform timeouts/exclusions; failed tests and non-Android hooks attempt screenshots/page-state capture.
Asset waiting directly queries real cards in the current document rather than WebDriver's cached element collections; reopening projects reuses `openNewProject` new-document markers and readiness-check/click in the same browser call, verifying new-project URLs. Preserve pixel, audio, export and lifecycle assertions; do not eliminate failures by relaxing timeouts or skipping cases.
The focused `media-folders` case exercises the shared file manager's icon actions (including the icon-only `Import` button's inward `lucide-import` glyph), nested folder cards, native F2 rename and Escape cancellation, search, breadcrumbs/history, grid/tree switching with nested directory fold/unfold, and deletion reparenting. It waits for the project folder transaction before the next interaction. These cases retain the existing disabled ordinary-E2E CI policy; the implementation's separate local Web acceptance does not claim this WDIO case or packaged Tauri ran.
Windows parameter-editing coverage uses that same creation helper after clearing browser preferences, rather than independently refreshing and clicking a possibly unloading Projects document. It retains its real media import, atomic edit, preview, undo/redo and durable reopen checks.
Project-transaction coverage also commits a title through the header, then focuses and blurs its read-only input before asserting an unchanged document/history and exact undo/redo titles. This catches duplicate blur submissions independently of navigation and keyboard timing.
Direct native Headless edit/history and ProviderSet probes retain real Tauri IPC;
`helpers/headless-state.ts` decodes allowlisted bulk UTF-8 JSON responses inside
the browser before WebDriver serializes evidence. It supports ArrayBuffer, byte
views and validated postMessage number arrays, preserving object/event mocks and
empty arrays; no cross-package application-source decoder import is required.
Failed diagnostic capture produces error files; missing screenshots cannot mean the page is correct, and JUnit does not replace pixel/media checks.
`run.sh`, `run-win.sh`, `run-win.ps1` launch development hosts, prepare fixtures and clean temporary data/processes.
These development runners may rewrite fixtures and derived public copies; they are neither read-only checks nor package acceptance.
`run-packaged-macos.sh`/`run-packaged-win.ps1` first verify delivery packages, mount DMG/install MSI respectively, then run the same application.
Both check normal startup has no WebDriver access, then explicitly enable test startup; logs and cleanup are part of evidence.
Android Linux/Windows packaged runners verify APKs, launch emulators, forward ports and save logcat/screenshots; emulators do not prove physical-device behavior.
`run-ios.sh` has simulator and USB-device entries, including builds/deployment; entry existence does not mean execution on any device.
`run-web-core.mjs` consumes built Next.js and pinned Chrome/Driver, recording buildId, commit, state and subprocess logs.
`wdio.web.conf.ts` separately selects Web specs and probes WebGPU/WebCodecs; failed probes explicitly fail, not downgrade while posing as acceptance.

## Special Fixtures and Known Wiring Limits

`staged-esm/harness.ts` directly consumes the Tauri runtime-module bridge, checking split-package shared state, host namespaces, lazy imports and asset URLs.
It also checks missing-submodule/path-escape diagnostics; `run-browser.mjs` judges headless-Chromium DOM state, not GPU/native-host compatibility.
`run-packaged-linux.mjs` includes AppImage, Xvfb/DBus, process ownership, first-error diagnostics and residual cleanup.
The public GitHub workflow covers portable WASM, plugin, Rust-logic, TypeScript, type, Web-build and ordinary browser E2E checks. Performance E2E remains explicitly disabled pending user-provided artifacts; desktop/mobile hardware acceptance remains outside this lane.
That runner also references `test-color.mp4`, absent from current fixture lists; script existence cannot be presented as Linux acceptance.

## Performance and Verification Entries

See `performance/README.md` for performance conventions; test-only observers count on the shared Web surface without changing production source.
Performance-failure JSON retains realm/stack for the current case's earliest 100 browser errors, including Worker errors; overall fault diagnostics separately retain the latest 100. The first panic/GPU/preview-render error aborts current warmup/sampling, stops observers/playback and prevents another preview/export round; failures remain invalid, without changing normal measurement windows, export specifications or regression thresholds.
Normal/panorama use fixed original assets, checked by digest/stream layout; two short previews and seven-second exports must retain actual counts and ffprobe results.
Formal baselines come from three valid same-environment samples on the designated Windows performance runner, not local smoke or generated constants.
Runner/machine/browser identity changes must be incomparable, without automatic refresh; short windows do not prove long-term memory, Tauri or other-system behavior.
Future entries: `bun run test:contracts`, `bun run test:cli`, `bun run test:evidence`, `bun run test:e2e:web:core`.
Host entries are corresponding `run-packaged-*`/`run-ios.sh`; ESM uses `node tests/staged-esm/run-browser.mjs`.
Performance entries are `bun test tests/performance/` and `node scripts/performance/ci-run.mjs`; the former is not formal performance measurement.
This work statically inspected the runners, configurations, contracts and performance README above, without tests/builds or approval of existing result directories.
All-platform success, release approval, real-device and formal-baseline states still require correlation with specific commits/jobs/raw artifacts.
