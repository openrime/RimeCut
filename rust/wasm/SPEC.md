---
id: core-wasm
type: module-design
status: draft
title: Public Core WASM Bridge and Browser Runtime
parent: rimecut-architecture
depends-on: [rust-time, rust-compositor, rust-rimecut-timeline, rust-rimecut-headless, rust-media-telemetry-parser, rust-scopes]
---

# Public Core WASM Bridge and Browser Runtime

## Responsibilities and Dependencies

This crate's general wasm-bindgen entry is `src/wasm.rs`, exposing public Rust time, timeline, project transactions, GPU compositing, effects, masks, telemetry and scopes to JavaScript. It owns JSON/JS-value conversion, browser objects and surface/readback adaptation, not core algorithms or session-document semantics. Global Rust/TS and plugin-instance boundaries belong to `rimecut-architecture`.

Timeline editing, scene evaluation and export schedules delegate to `rimecut-timeline`; project transactions, delta replay and forks delegate to `rimecut-headless`. The compositor GPU runtime must not be described as the authority for project revisions, idempotent commits or undo.

## Data and Error Contracts

The native media frame-policy JSON bridge accepts an optional actual cached-picture duration and exposes its source-time coverage end. Rust owns interval validity and source-time precision; browser cache adapters use this shared result for same-owner playback feedback rather than duplicating time policy in TypeScript.

JSON requests are validated against each entry's types/limits before calling the core. For example, scene-evaluation time must be safe-integer ticks; timeline execution distinguishes applied/rejected and synchronizes related template scenes and semantic settings. Project-transaction and delta input errors may return structured rejections; other entries may return Result, Option or panic. `parseLinearGradientJson` returns null for unsupported CSS and throws a descriptive JS error if recipe serialization fails; this path no longer panics. There is no universal guarantee that all bad inputs safely return errors.

Entry camelCase JS names are consumer contracts; builds generate bindings, and pkg output must not be edited manually. Most browser modules compile only on wasm32; native-host Cargo tests do not mean bindings executed.

## Output-Camera Bindings

`src/compositor.rs` exports Public compositor geometry as `outputCameraDirection`, `outputCameraPoint`, `outputCameraCoverage`, `sphereCameraMetrics`, `clampSphereCamera` and `zoomSphereCamera`. Spherical input is H/e and actual output aspect; V is only internally derived. See output-camera contract (historical design archived separately) for metrics layout, operational intervals and reversible paths.

The old `outputCameraImageScale` and `retuneMovementFov` are removed; hosts, Workers, Providers and test adapters must switch together to the same rebuilt bindings, without hand-editing generated files. Autozoom explicitly accepts/returns an interaction anchor; rendering consumes only authored H/e.

Issue #53's `panoramaDragPose` accepts camera, pose, adapter and delta, calling the shared fixed-roll anchor-angle solver; pose and delta.from are the segment start, delta.to is current UV, not a previous-frame increment. Starting 5°/15° yaw gain is fixed, without added wire fields. Old constraints requests and `panoramaAdjacentPoleBounds` exports are removed; hosts do not capture pole boundaries, overwrite poses afterward or retain old limit-compatibility interfaces. Unused panoramaRollPose bindings and TypeScript wrappers are removed; pose handback continues using shared camera geometry.

## GPU and Compositor Lifecycle

The thread-local runtime in `src/gpu.rs` retains shared GpuContext and effect/mask resources; initialization includes reuse logic and browser GPU-device capture/adaptation (`capture_webgpu_device` coalesces concurrent `requestDevice` calls via a single in-flight promise so overlapping initializers share one `GPUDevice`), not side-effect-free pure function exports.

The runtime in `src/compositor.rs` retains canvas/surface, Compositor and export/readback caches. `renderIndependentFrameSurface` reuses a per-surface render texture through `encode_independent_frame_into_texture` and submits surface presentation synchronously in a single queue submission before returning the `on_submitted_work_done` promise, avoiding per-capture `output_pool` texture detachment and preserving main-frame transient `ProgramResources`. releaseCompositor releases session resources and unconfigures surfaces, but may retain devices/canvas for rebuilding; it does not permanently destroy the whole GPU. Callers must first drain tracked work and must not release/switch sessions during active export. Plugin-owned modules must not treat opaque handles from different device instances as resources here.

The GPU panic hook retains original diagnostics in Window/Worker globalThis.__wasmPanic. WASM traps do not guarantee unwinding of Rust borrows; trapped instances must not continue uploading/rendering or call releaseCompositor to attempt recovery. Hosts must stop that instance and create a new WASM instance through a new Worker/page reload; ordinary session release is not a panic-recovery interface.

## Inspection and Verification Entries

The [aggregation and transaction entry](src/wasm.rs) was inspected. GPU/session ownership evidence is in `src/gpu.rs`, `src/compositor.rs`; host caller is `apps/web/src/services/renderer/compositor/wasm-compositor.ts` (repository-root-relative). Its `__tests__/session-release.test.ts` verifies draining and missing-release-binding errors.

Root `bun run build:wasm` generates bindings. Issue #52 rebuilt bindings and used the built H/e interfaces in actual Web to verify presets, blue bars, zoom round trips and camera movement, with additional real-WASM movement-fixture regression. Tauri, the full real-media export matrix and performance still require target evidence; host-crate checks cannot establish availability of every wasm32 surface.

`parseProjectFileJson` runs the correction-camera migration before import returns the canonical document. `migratePanoramaScenesJson` applies the same Rust timeline migration to older IndexedDB scenes that have no canonical checkpoint.
