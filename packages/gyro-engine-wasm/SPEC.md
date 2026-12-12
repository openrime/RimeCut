---
id: package-gyro-engine-wasm
type: module-design
status: draft
title: Shared Gyro Rust and WASM Engine
parent: rimecut-architecture
depends-on: [package-gyro-contract, package-media-telemetry]
---

# Shared Gyro Rust and WASM Engine

## Responsibilities and Dependencies

This draft owns TS loading, parameter packing, session instances and read adapters for the shared Rust stabilization engine; it does not own the provider catalog, project parameter UI, panorama projection or telemetry parsing. See [rimecut-architecture](../../ARCHITECTURE.md) for global layering and resource compatibility.

`src/index.ts` exports both the session API and the bridge API cached by assetId; old entry-point comments alone do not justify describing every path as a singleton engine.

## Instances and Loading

`src/wasm-runtime.ts` caches the module initialization Promise, reading `dist/gyro_stabilizer_bg.wasm` from an injected asset service first, otherwise using the package URL; failure clears the Promise for retry. Changing the asset service does not reset a successfully loaded module.

`src/engine/stabilizer-session.ts` creates an independent StabilizerEngine each time without writing the global engines map; the payload contains the engine, exposure track and parameter snapshot. The provider hands out an opaque session through `../provider-gyro/src/index.ts` and owns release and invalidation marking.

`src/engine/wasm-bridge.ts` instead caches engines, parameters and exposure by assetId; disposeStabilizerEngine/disposeAllEngines release registered instances. The creation cache is checked only once before asynchronous loading; deduplication/safety of concurrent creation for the same asset is unproven. Module sharing does not prove shared-instance concurrency safety.

## Data, Timing and Parameter Invariants

OSV Stabilization Timestamp Alignment Fix (historical design archived separately) records the original OSV query behavior. RIMV MEI Stabilization Basis Change Analysis (historical design archived separately) owns the panorama target-basis derivation. `plugin-panorama/src/scene.ts` owns target-basis selection and `plugin-gyro-stabilizer/src/runtime.ts` owns uniform conjugation of center and rolling shutter corrections.

- Samples come from `@rimecut/media-telemetry`; sessions prefer quaternions, then currentOrientations, then raw IMU. The bridge does not equivalently support all these branches.
- IMU is packed as timestamp_us/gx/gy/gz/ax/ay/az and orientation as timestamp_us/WXYZ; undeclared data, empty samples or missing WASM exports throw.
- The telemetry parser normalizes sensor axes before integration. Raw samples and the video-relative flag reach Rust. GYROFLOW_SOURCE_FRAME in `src/types.ts` describes the independent reference/body basis.
- The built-in fusion method is gyro-only (`1`). It uses the motion filter and opening gravity estimate. The WASM integration entry reports unsupported method IDs explicitly.
- A provider with an existing raw-IMU session can install fused source poses through `replaceFusedOrientations`. Records are ordered `[timestamp_us,w,x,y,z]` on that session's rebased IMU clock. Validate the entire track before replacing it and invalidating derived poses and transforms. The session retains its raw IMU (used by Auto Sync), origin, sync offset and lens parameters.
- `loadVideoFrameTimes` decodes legacy arrays and compact PTS for video-relative IMU clocks or assets with an explicit timestamp anchor. Recorded PTS reach the engine unchanged.
- A declared start, center or end anchor maps source time to the middle of the sensor readout. The TS adapter converts that center to the end of the evaluated row interval expected by WASM. Disabling rolling shutter correction reduces that interval to zero and preserves its center. Rust applies the residual sync offset and drift once. Frame IIR uses the same anchor for its target samples.
- The importer declares center for verified Action 4 quaternion metadata and start for OSV. New INSV imports with native omni calibration also collect primary video PTS. Rust pairs the first exposure and verifies the subsequent cadence by frame order, allowing capture clock drift past half a frame. The pose clock uses capture timestamp minus half shutter duration for verified frames. Smoothing and both rolling shutter targets use the same center. A failed match keeps the existing timing policy. Reopening an older project retains its saved timing policy. PTS remains the clock for decode, the timeline and audio.
- `src/engine/params.ts` owns smoothing parameter packing and signed-duration encoding of readout direction; frameworks must not duplicate this layout.
- Parameter changes are classified as reintegrate, resmooth or retransform; the session panorama branch does not compute flat transforms. Changing only fields outside these diffs does not guarantee an engine behavior change.
- Insufficient correction/row-orientation/transform lengths return undefined, as do absent optional sync estimation or time-origin bindings; this differs from creation failure.

## Fusion, Smoothing, Sync and Projection

- Smoothing and timestamped pose queries share shortest-arc quaternion interpolation. Close rotations use normalized linear interpolation to preserve motion at angles where the dot product rounds to one.
- Raw-IMU sync filters each span separately and requires measured overlap for more than half the usable optical-motion samples. The reported margin considers the local offset neighborhood and the strongest separated candidate found by the coarse search. The API returns a single residual offset in milliseconds.
- When Auto Sync supplies reliable offset measurements from widely spaced windows, the engine can fit an affine residual clock correction. It must reduce the motion correlation cost compared with a constant offset. The intercept is an offset at source PTS zero in milliseconds, and the slope is expressed in ppm. The same map converts frame centres and sensor readout intervals. Legacy projects default to zero drift and device-target replay retains its device clock.
- Flat projection inverts the output intrinsics once per frame and composes them with the inverse image-space rotation for each row or column. Fisheye-preserving replay uses inverse rotations directly.

## Resource and Diagnostic Boundaries

Session dispose calls WASM free but has no double-release guard itself; the provider's dead-handle marking is not a universal engine-layer guarantee. Complete cleanup on creation failure cannot be inferred solely from normal dispose paths either.

The bridge includes explicit debug CSV downloads and global debug entry points; it returns early without document. Generated WASM artifacts live in `wasm/pkg/`; `rust/gyro-stabilizer/src/lib.rs` and its integration/smoothing/transform modules are authoritative source. Do not hand-edit generated bindings.

## Verification Entry Points and Evidence Scope

Place the optional DJI Action 4 integration fixture under `.stage/gyro-fixtures/action4/` at the repository root.

- `src/engine/session-timing.test.ts`: verifies source-orientation sampling center, OSV shift and row corrections using existing WASM; not proof of rebuilding Rust source.
- `src/engine/wasm-bridge.test.ts`: debug output in Workers without DOM.
- `rust/gyro-stabilizer/src/lib.rs`: embedded Rust timing and orientation tests.

Run `bun test packages/gyro-engine-wasm/src/engine`; choose Rust verification commands according to the crate/workspace relationship in `rust/gyro-stabilizer/Cargo.toml`. This draft does not establish stabilization effectiveness, concurrent resource safety or product/platform verification.

The Public engine owns offline gyro-only fusion and IIR Smoothing (10) and Fixed (3) smoothing. Providers can install fused orientations or absolute smoothed targets as timestamped WXYZ records on the session clock. Targets must match the source timestamps. The engine derives corrections and invalidates cached geometry after either track changes. Recorded device targets retain precedence.

The offline default frameIir samples fused poses at recorded frame centers when video-relative target timestamps are available, otherwise at nominal source frame centers on the motion clock. Flat views adapt the IIR retention to a directional correction envelope. Panoramic views use an unconstrained time-based follower (2.5 seconds at full strength). A provider may supply additional offline target tracks. An unavailable stored method resolves to the baseline without rewriting the stored selection.
