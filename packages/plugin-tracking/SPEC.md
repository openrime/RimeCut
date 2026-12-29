---
id: package-plugin-tracking
type: module-design
status: draft
title: Tracking Feature and Worker Wiring
parent: rimecut-architecture
depends-on: [package-api, package-tracking-contract]
---

# Tracking Feature and Worker Wiring

## Responsibilities and Public Entries

- See `rimecut-architecture` for global layering and model/runtime boundaries; this package owns tracking UI and package-local algorithm bridges.
- `src/index.tsx` exports the default module, `trackingFeatureModule`, public tracking types and capability-method adapters.
- Module ID is `tracking`; it probes tracking markers for videos with duration and contributes video parameters and property pages.
- The tracking property tab contributes a 16px Lucide `ScanEye` icon: a cornered target frame around an observed object. The shared property rail renders this plugin-owned icon with its localized tracking label and tooltip in both Web and Tauri.
- `getProviders()` is empty and `render.frame` returns an empty object; the feature module itself is not an algorithm provider.
- `src/capability-method.ts` looks up providers by full algorithm ID and enumerates provider-owned menu metadata (`provider.tracking`, `provider.tracking-yolov8n`, or external/Premium providers). `buildTrackingElementParams` populates `tracking.model` options dynamically from registered `TrackerProvider.menuOptions`, and `TrackingTabContent` derives region-vs-marker target UI strictly from `option.targetKind === "region"` without hardcoded algorithm-ID branches while providing nine-locale accessible labels for marker/region lock and delete controls.
- `src/capability-requirements.ts` requires only track for lk and also detect for other algorithms; missing capabilities do not justify silently switching algorithms.

## Initialization and Scheduling

- UI `init` only sets the asset service; it does not immediately create inference sessions or Workers.
- `provideWasmModule` lazily loads `dist/rimeflow_tracking_bg.wasm` through `src/wasm-runtime.ts`.
- The WASM loading Promise is reused in the current realm and cleared on failure for retry; uninitialized assets produce explicit errors.
- Worker accessor/ORT/child-inference-Worker wiring belongs to `apps/web/src/lib/headless/worker-runtime-setup.ts`, not an implicit UI init side effect.
- Capability adapters convert TrackerProvider into shared TrackingMethod, initialize dimensions, add/remove targets and consume results.
- UI ticks do not wait for slow inference; no duplicate submission occurs without targets, for duplicate source frames or with an in-flight job.
- Inputs carry frame, time, generation, dimensions and preview/stabilized-erp coordinate space.
- bbox-only updates become center points; lost updates produce lost-state points, not empty successful results.
- step exceptions warn and are isolated; dispose invalidates stale results, releases the provider and clears targets/results.
- The module has no additional top-level dispose; WASM module caching and individual tracking-instance resource lifecycles differ.

## Package-local Rust Ownership

- `rust/rimeflow-tracking/src/lib.rs` is authoritative for currently compiled modules; LK is always enabled and YOLO modules are gated by `wasm-yolo`.
- `rust/rimeflow-tracking/src/lk_tracker.rs` and `rust/rimeflow-tracking/src/wasm_lk.rs` own LK adaptation and WASM APIs; `rust/rimeflow-types` owns cross-bridge data types.
- `rust/rimeflow-tracking/src/bytetrack.rs` owns multi-target association; `rust/rimeflow-tracking/src/wasm_yolo.rs` exposes the YOLO WASM lifecycle.
- `rust/rimeflow-tracking/src/web_yolo.rs`, `rust/rimeflow-tracking/src/ort_bridge.rs` and the crate's build.rs compose the model operator and WebONNX runtime.
- Model shaders/decode/weights belong to `rimeflow-yolov8n`; generic sessions and execution runtime belong to `provider-rimeflow-webonnx-base`.
- On-disk `native_yolo.rs` is not exported by current lib.rs; file presence alone does not prove native tracking is wired up.

## Dependencies and Verification Entry Points

- Depends on API, `tracking-contract` and package-generated WASM; UI consumes algorithms through public capabilities without importing concrete vendor classes.
- `rust/rimeflow-tracking/Cargo.toml` pins `optical-flow-lk` to immutable revision `f34658f98bee75e9535062513d4603ec2b7f1b14`; do not switch this to a floating branch.
- See `apps/web/src/lib/plugins/registry.ts` and `apps/web/src/lib/headless/worker-runtime-setup.ts` for host calls.
- `src/__tests__/contract-seam.test.ts` covers manifest and public contracts.
- `src/__tests__/capability-requirements.test.ts` covers algorithm capability requirements and unavailable behavior.
- `src/__tests__/capability-method.test.ts` covers normalization, source-frame deduplication and nonblocking ticks.
- `rust/rimeflow-tracking/src/lk_tracker.rs` and `bytetrack.rs` currently have no embedded unit tests; TS mocked seam tests must not count as algorithm tests.
- These seam tests do not prove actual model inference, Worker GPU behavior or tracking quality on each platform.
## RimeAgent Skill and Tracking Lifecycle

The plugin contributes its tracking skill through the existing `ai.skills` injection point. Public tools expose current marker/region configuration and provider-owned capability menu entries. The Agent target lifecycle tool creates markers/regions from finite geometry and a source reference frame, updates their geometry, toggles locks and removes a target while atomically persisting each target list with its count through PluginToolHost. Malformed lists or invalid edits fail before the durable write. Host tools bake accumulated tracking history through the shared bake service and clear marker/region definitions, result history and owned keyframes through existing timeline managers; the Agent adapter waits for timeline commits before reporting completion and supplies resolved panorama source/element context for camera-channel baking. Algorithm execution still requires a loaded tracking provider and real frame processing; configuration writes alone do not claim a tracking run occurred.
