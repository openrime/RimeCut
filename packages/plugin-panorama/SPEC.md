---
id: package-plugin-panorama
type: module-design
status: draft
title: Panorama Media and View Feature Framework
parent: rimecut-architecture
depends-on: [package-api, package-panorama-contract, package-media-telemetry]
---

# Panorama Media and View Feature Framework

## Responsibilities and Boundaries

- Refer to `rimecut-architecture` for cross-module invariants; this package owns orchestration of panorama media, parameters, views, audio and thumbnails.
- `src/index.tsx` exports the default module and `panoramaFeatureModule`, with module ID `panorama`.
- Recognizes panorama media, registers extensions, opens dual tracks, inserts default parameters, and contributes property tabs, skills, movement presets and render handlers.
- Publishes `org.rimecut.panorama-framework`'s `render.frame.compositor/v1`, adapting the current host compositor.
- Stitching algorithms and shaders are supplied by Providers of `panorama-contract`; the framework does not embed an adaptive solver or private provider stitch-mode translations. Mode labels in the stitch picker and parameter definitions resolve from each registered provider's `stitchModeLabels` (such as `provider.panorama-direct.stitch_mode.direct` or Premium's `plugin.rimeflow-panorama-adaptive.stitch_mode.*`), while framework-owned UI copy (`plugin.panorama`, including the playback read-only banner, keyframe toggle titles, online calibration states, and panoramic asset badge) maintains 100% parity across all nine supported locales.
- When a provider advertises `opflow-fusion`, the stitch picker surfaces that provider's localized mode label. It shares frame-center corrections and color settings with `opflow`. The default mode is unchanged. Independent Web covers use direct stitching without changing the saved mode.
- `src/runtime.ts` exposes detection, view/orientation and continuity utilities; it does not include UI initialization or automatic Provider runtime creation.

## Initialization and Rendering Lifecycle

- UI `init` retains host services and asset services and enumerates all implementations of `compute.panorama.stitch/v1`.
- Calls each optional `initRuntime`, passing shared readback/resource-reset seams; Windows may optionally load a native binary bridge.
- With no Provider, warns and clears entries; an individual runtime initialization failure is logged in isolation and does not block stateless implementations.
- `provideWasmModule` loads the package's audio WASM through `src/wasm-runtime.ts`; it is not an alternative implementation of the stitching compositor.
- The Worker consumer `apps/web/src/lib/headless/worker-panorama-runtime.ts` uses runtime utilities and adapter seams, without executing the React feature entry.
- `src/continuity.ts` maintains source PTS continuity per instance/surface; seeking or switching modes first resets the old mode's state.
- The host snapshots `sourceFrame` once, and prepare plus the deferred projection resolver consume its `pairedRear`. Neither re-queries a mutable cache after an await: sourceInstanceKey still scopes ownership, but a time lookup is not sample identity. Missing required stereo input rejects preparation/projection instead of returning empty passes and showing ordinary front video. When `pairedRear` is a `native-texture` handle, `render.frame` also attaches it to `auxTextureSource` (matching `worker-panorama-runtime.ts`) so stereo rear-eye `sourceTimestampSeconds` participates in Native `presentKey` deduplication without altering WebCodecs. Pose and rolling shutter still use the decoded source PTS rather than output tick, and both main-thread and Worker panorama paths enable stabilization queries whenever `gyro.enabled` is true and the asset carries `hasImu`, `hasQuaternions`, `hasCurrentOrientations`, or `hasDeviceStabilization`.
- Prepare and presentation handlers pass same-frame identifiers to the corresponding runtime (honoring `ctx.nativeGpu === true` via a scoped prepare-depth counter so provider runtimes observe `nativeCompositor: true` during host-prepared native export even when editor preview uses WASM, without mutating global `compositorHost`, and forwarding `ctx.preparationFailed` on `render.framePresented` to `runtime.onFramePresented` so stateful providers discard uncommitted sessions after deferred GPU preparation failures); surfaceDispose releases single-surface state. When the Panorama Sphere inspector requests a neutral source and no neutral ERP tap was already produced by the active frame, `src/sphere-source.ts` builds a `captureOnly` direct-stitch neutral ERP pass at `PANORAMA_SPHERE_ERP_SIZE` (384×192) tagged with `PANORAMA_SPHERE_SOURCE_PREFIX` over the already paired sample.
- Unavailable modes may display through stateless basic projection, but must not silently rewrite the saved mode; invalid projection values explicitly error.
- The stitch panel renders provider-declared booleans and method choices. A method choice can depend on its enable switch. These settings are static clip parameters, and main-thread preview and Worker rendering resolve them from the same saved values.
- Top-level dispose releases runtimes and Providers in sequence, isolates individual release exceptions, then clears continuity and host references.
- Audio and thumbnails have separate `audio.dispose` and `timeline.thumbnailDispose`; releasing these caches must not rely solely on top-level dispose.

## Lens Parameters and Interaction

- The normative entry is the Output Camera Contract (historical design archived separately); this package defines presets and wiring without duplicating Rust geometry.
- The UI uses “Field of View” for `panorama.fov` (H) and “Distortion Control” for `panorama.distortion` (e); V remains an internal calculation and is neither displayed, stored nor animated.
- The four digital lenses share a spherical kernel and operating range; initial values use the DJI 16:9 measured calibration values in `PANORAMA_PRESETS`. Selecting a preset writes full-precision H/e; changing aspect ratio does not rewrite authored H/e.
- The e blue bar uses a fixed 0..1 range, and the H blue bar uses the fixed full range for the current aspect ratio; the editable range is indicated separately, and numeric inputs and sliders share geometry constraints. `PanoramaSliderField` commits slider gestures via Radix `onValueCommit` rather than `onPointerUp` so off-slider pointer releases and keyboard adjustments settle cleanly without leaving an uncommitted `animationPreviewOverlay`.
- Buttons and the preview scroll wheel delegate to the same reversible host zoom path, submitting H/e as a pair; manual adjustments or preset changes reset the path. After only one component saturates, the path can be retraced; at the full endpoint, no dead travel accumulates.
- Little-planet expansion/retraction reuses the H/e endpoints of the static little-planet and wide-angle presets; orbit/flip inherits the lens. Camera movements and ordinary keyframes evaluate H/e directly without reading zoom history; when runtime evaluators, property/movement controls or spatial-audio/direction helpers sample animated or single-channel-keyframed spherical clips (including alongside multi-turn `panorama.pan`/`tilt`/`roll` sweeps beyond ±720°), `clampPanoramaProjection` (`clampSphereCamera`) and `readPanoramaFromParams(..., { allowOutOfDomainSphere: true })` coerce out-of-domain or curve-overshot `(H, e)` samples into the reachable spherical domain while default static `readPanoramaFromParams` validation remains strict, and coupled host zoom batches pair `panorama.fov` and `panorama.distortion` keyframes when only one lens channel was keyframed. The UI follows evaluation of discrete mode and camera-movement channels, retaining channel ownership locks.
- Providers whose output-camera contract does not match are rejected before initialization; Direct remains independently available. Legacy correction/viewFov spherical projects are explicitly rejected, without approximate migration.

## Online Calibration Entry

- Optional host services own sampling, jobs, publication and persistence; the framework displays status and triggers actions through public APIs.
- Users must pause playback before starting calibration; during playback, the entry is disabled with a localized hint. The host service rechecks this precondition and does not proactively pause playback.
- The selected Provider declares source formats and the host matches them centrally; unsupported formats disable the start button with a concise localized format hint, and the host also blocks direct starts. Resetting existing results is not restricted by source format.
- The panel subscribes to job and availability changes; play/pause must immediately refresh the entry even when job state does not change.
- The ordinary panel displays only localized progress, results and action preconditions, not job `error/message` or raw exceptions; technical reasons remain in host diagnostics and logs, and exceptions from start/reset calls are logged separately.

## Thumbnail Sampling

Ordinary, fallback and dual-lens thumbnail sampling use independent keyframe-only sources. The shared Web codec reader replaces the former package-local decoder; no exact VideoSampleSink fallback remains. Native sources request indexed keyframes for both lenses. Each source sample carries actual PTS for pose/calibration and is downscaled and released before the next lens is acquired. This cold sampling policy does not add seek or timestamp matching to sequential stereo playback.

## Package-Owned Audio

- `rust/panorama-audio` owns four-channel AmbiX decoding, pose, resampling and WASM bindings; it does not belong to the public core audio owner.
- `src/audio.ts` replaces the audio source only when it has four channels, its source declaration/format meets Ambisonic conditions, and spatial audio is enabled.
- Input is ACN/SN3D W Y Z X, and output is stereo or binaural; pose is evaluated from panorama animation/movement parameters.
- `renderPrepared` requires a bounded source range; decoding is chunked and access to the cached decoder is serialized, while the host owns retime.
- Missing audio tracks/incorrect channels throw; sample, resampler and Input are released in their respective finally blocks.
- Audio dispose releases the decoder after the queue; bounded chunk scratch does not mean that the entire output AudioBuffer avoids memory proportional to the range length.

## Dependencies and Verification Entry Points

- Depends on API, `panorama-contract`, `gyro-contract`, telemetry types, mediabunny, and host texture/compositor/assets.
- `src/__tests__/contract-seam.test.ts` and `init-runtime.test.ts` cover capabilities, initialization, same-frame rear lens and surface lifecycle.
- `src/__tests__/scene.test.ts`, `panorama-parity.test.ts` and `output-direction.test.ts` cover projection semantics.
- `src/__tests__/thumbnail-stabilization.test.ts` and `view-adapter.test.ts` cover thumbnail and view seams.
- `rust/panorama-audio/tests/e2e.rs` and `streaming.rs` are audio end-to-end and streaming verification entry points.
- Test files and manifest platform declarations do not constitute evidence of passing execution with real media, native bridges or all platforms.
