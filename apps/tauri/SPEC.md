---
id: tauri-host
type: module-design
status: draft
title: Tauri Host and Platform Adapters
parent: rimecut-architecture
depends-on: [web-app, package-api, rust-rimecut-headless, rust-compositor, rust-rimecut-plugin-api]
---

# Tauri Host and Platform Adaptation

## Responsibilities

Desktop updates check once at startup and manually from About, comparing distributor version, build time and supported platform. The status-bar chip opens the shared About UI. On Windows x86_64, Download update stages the ordinary NSIS installer and verifies its declared size and SHA-256; a separate Save, exit and install action flushes the current project before handing off to an acknowledged helper that waits for application exit, verifies the checksum again, then launches the installer in passive update mode and relaunches RimeCut. Failed downloads and handoffs remain retryable. macOS retains manual installation from the distributor-owned Releases page. Older metadata without installer checksums and distributors without a configured HTTPS download base retain manual installation. Build-owned configuration determines release and download URLs; renderer requests never supply URLs or local executable paths. Public GitHub and downstream channels remain independent; lower base versions and stale same-base builds are ignored. No updater plugin, signing key or in-place OTA archive is required.


This module is the desktop/mobile host for the shared editor. It owns WebView startup, the routing shell, build aliases, browser API shims, native IPC, plugin dynamic libraries, and host resource wiring. It does not own a second editor UI or platform-specific project/timeline semantics; `rimecut-architecture` owns the global boundaries.

The frontend uses `vite.config.ts` to map `@/` to the Web sources and precisely map API sub-entry points, Next.js substitutes, media input, export destinations, and Headless transport; `App.tsx` provides projects/editor routes and loading/error boundaries. The native side assembles RenderState, HeadlessRuntime, NativePluginRegistry, and command dispatch in `src-tauri/src/lib.rs`.

## Platform and Resource Boundaries

Direct desktop Vite builds resolve a concrete host platform when TAURI_ENV_PLATFORM is absent or empty, while explicit Tauri cross-compilation targets remain authoritative. The same platform reaches main and Worker factories, preserving exact runtime descriptor identity with the native catalog. Mismatched descriptors still fail with provider/platform diagnostics; no compatibility check is weakened.

Tauri development disables Vite React Fast Refresh because shared TSX modules are also evaluated in the headless Worker realm, where the HTML refresh preamble is absent. This keeps Worker bootstrap independent of `$RefreshSig$` globals and prevents project loading from failing as `host-init-failed`; production bundling is unaffected.

Media input shims adapt native paths and authorized content sources to public media contracts. Codec, GPU, and ML availability is still determined by their respective capability probes and compatible sets; neither the operating system nor the presence of a codec can substitute for selection. Generic Provider identity and native module identity are not the same concept.

When path-based video uses the public WebCodecs import path, video probing must finish and obtain dimensions before constructing telemetry-derived gyro metadata and lens presets. Do not construct stabilization source calibration with unprobed 0×0 dimensions; when dimensions are missing, retain the diagnostic boundary that omits this metadata rather than replacing non-finite values with zero in rendering output.

Windows native video import keeps the MF decoder's coded width/height and probes container video-track ordinal 0 rotation separately through `probeVideoRotation`, without Web decode capability checks, packet statistics, or duration scanning. Rotation is stored on the asset for the existing scene-frame media map / Rust transform resolution, not baked into decoded pixels. Unrecognized private containers retain native import with a debug diagnostic and no rotation metadata. This adaptation is gated by `getCurrentPlatform() === "windows"`; Apple uses preferred-transform dimensions and Android SurfaceTexture orientation is unverified, so other platforms retain their existing metadata and sampling behavior. Windows native thumbnail/exact-frame cache payloads remain coded/unrotated; do not rotate those shared source frames a second time before scene composition.

Windows realtime preview's active per-occurrence cache adapts the shared `PlaybackScheduler` intent, seek-revision and decode-demand contract to native output leases. WebCodecs uses the same scheduler contract. Native queue entries remain complete logical outputs, including both lenses when stereo. A full owner queue rejects the newly decoded pair and retires both leases under that owner's pending-decode gate; it never replaces one eye independently. Target consumption discards older complete outputs only when a valid head exists, preserving the queue on a miss. Frame selection is checked against the newly consumed cache entry, and `sampleIndex` distinguishes sequential outputs that repeat a PTS. Each backend retains its capacity calculation and resource retirement, and native leases remain native textures. Windows fills sequential front/rear pairs independently of the render loop and browser TextureStream delivery, accounts for queued plus in-flight pairs under a shared GPU byte budget, and keeps the held image available while the compositor consumes ready entries. Presentation callbacks do not schedule decoding. Pause, seek, cancellation and owner release retire queued leases for both lenses before decoder reuse or close. Exact paused reads keep their existing request/response path; a successful stereo rear decode is returned on the front sample as `pairedRear`, while a failed rear read withdraws the scoped rear instead of mixing ticks. Non-Windows platforms retain their current scheduling.

The owner operation submits the current pair's conversion and can request one successor pair before that conversion's IPC response settles. Its FIFO budget reserves both pairs, keeps native per-eye pending retries ordered and publishes pairs in output order. Only conversion-complete pairs enter the consumable FIFO; ordered capture returns the ready head without waiting for successor decode. The TextureStream presenter admits a submitted render into the host ring and drains browser frames on a bounded background pump, so render submission does not wait for browser delivery or GPU copy completion. A single-pair budget disables overlap. The same pending owner operation drains any already-started successor and both eyes' releases on pause, seek, publication failure or close, including invalidation during conversion. Host generation checks prevent late conversion from repopulating a closed session. No additional decoder, GPU device, frame copy or presentation scheduler is introduced.

Native Headless sessions are bound to webview identity; page reload and window destruction call `dispose_webview_sessions`. The native export pool is an application-owned temporary staging directory, released after transport commits the bytes, not a second persistent media library.

The native host plugin bridge owns dynamic library loading, invocation, asynchronous completion, and output-buffer reclaim; the public Rust ABI crate owns the plugin ABI itself. Portable descriptions crossing JS/IPC must not be confused with native GPU handles. Native decoding does not imply that final preview avoids CPU/IPC readback; rendering adaptation and the compositor determine the actual path.

The Android activity plugin and its Kotlin/Rust bridge belong to the host; Tauri-generated projects and automatically generated permission references are not independent product modules. Distinguish `src-tauri/src/_frozen/rendering` from active `rendering` by actual mod references; do not infer execution paths from file existence.

## Sub-boundaries and Shared Responsibilities

`tauri-headless-transport` owns Worker/main-thread relay, events, IPC, and pool commits, depending on native session, frame, and staging resources in `tauri-native-runtime`; that native sub-spec also covers the Android activity bridge and dynamic library loading. Neither may create separate project semantics or describe runtime fallback as user selection.

This host spec continues to cover routing/bootstrap, Vite aliases, frontend shims, command/update adaptation in `src/tauri`, and discovery/runtime module bridges in `src/plugins`. Media, preview, export, AI, and other shims reference the corresponding Web domain contracts, with platform implementations remaining in the host; `build-tooling` separately explains the artifact boundaries of build-time Vite asset plugins. Do not create duplicate specs for individual shims.

## Failure and Isolation

Windows installer transfers run in the native host with a ten-minute overall deadline, a thirty-second read deadline, a two-GiB size bound and a sixty-four-KiB metadata bound. The host re-fetches metadata when downloading, rejects a changed version or incompatible installer identity, constructs the asset URL from the configured HTTPS download base and validated tag, streams bytes to a native-owned temporary file, and verifies exact size and SHA-256 before exposing readiness. The IPC contract accepts only the offered version and a progress channel; installation resolves the verified temporary file from native state. One operation holds that state at a time. Failed transfers remove their staging directory; a prepared installer survives failed save/handoff attempts for retry. Process termination can leave temporary staging behind; the installer helper owns cleanup once handoff succeeds.

The packaged PowerShell helper acknowledges its PID before the host exits, retains the original parent process handle and executable path, and waits up to five seconds for both the parent and every other process running that same executable to exit. It verifies that the captured executable belongs to the native-supplied installation directory. After the grace period it kills remaining matching instances through their retained handles, waits up to five additional seconds total for termination confirmation, and rechecks SHA-256. It rescans for live matching instances immediately before running NSIS with `/P /UPDATE /R` and the existing installation directory. Process inspection/termination failures or live matching instances after the final scan cancel installation; same-name processes from other installation paths remain running. Installer success removes the staging directory; post-exit errors retain `installer.log` there. The shared About UI requires an explicit install action after download; loading or migrating projects and failed project saves prevent handoff. macOS never calls these commands. This follows the ordinary-installer approach of oh-my-thinkrail's Windows fork updater; no third-party updater source is embedded.

Frontend editor routes load lazily and provide loading/error feedback. Plugin discovery and asset-scope configuration must not bypass existing file-access boundaries. Optional plugin failures must be diagnosable while the public baseline can still start; the corresponding bridges handle specific provider teardown, cancellation, and asynchronous resource release.

E2E WebDriver is controlled by compile-time features and runtime switches; isolated data directories require absolute paths. Development/packaging behavior must not substitute test-environment exceptions for product semantics.

## Evidence and Verification Entry Points

The [Vite aliases](vite.config.ts), [routing shell](src/App.tsx), [native host assembly](src-tauri/src/lib.rs), and its inline tests have been checked. Other verification entry points include `src/vite-api-alias.test.ts`, `src/plugins/runtime-module-bridge.test.ts`, `src/headless/tauri-engine.test.ts`, `src-tauri/tests/headless_parity.rs`, and `shared_program_passes.rs`.

Executable-surface verification uses root-level `bun run dev:tauri` and `bun run test:e2e:win`; other targets must be verified in their target environments. No build, native plugin, media, or platform tests were executed in this review; this is a package-level draft and does not promise acceptance on all targets.
