---
id: package-panorama-contract
type: module-design
status: draft
title: Panorama Calibration, Camera, and Stitching Contracts
parent: rimecut-architecture
depends-on: [package-api, package-media-telemetry]
---

# Panorama Calibration, Camera and Stitching Contracts

## Responsibilities and Boundaries

This draft owns `compute.panorama.stitch/v1`, calibration adaptation, shared view bases and calibration cache hashes; it implements no concrete stitching solver, WGSL, compositor or mode UI. See [rimecut-architecture](../../ARCHITECTURE.md) for cross-module GPU and provider-selection rules.

`src/index.ts` is the public entry; `src/contracts.ts` depends on shader/readback types from `@rimecut/api` and dual-lens calibration from `@rimecut/media-telemetry`, not concrete providers. `PanoramaStitchProvider` declares `stitchModes` together with optional provider-owned `stitchModeLabels` (mapping each mode literal to the provider's own i18n key) and `settings`, so frameworks render localized mode pickers without owning private provider mode translations.

## Camera and Calibration Invariants

Public / Premium Unified Output Camera Contract (historical design archived separately) is the sole normative entry for both repositories' output cameras; formulas, constants, preset tables and acceptance matrices are maintained only there. This package owns public requests, Public compositor owns CPU geometry, and shared Public WGSL defines GPU output; plugins own UI/presets and Premium owns Adaptive solving, without separate private output semantics.

- Output `mode` is `little-planet`/`erp`/`avm`; wide, ultra-wide, dewarped and little-planet are numeric presets of the same H/e unified-sphere kernel, not shader branches. AVM uses a separate bowl mapping. Direct/Adaptive and Native/Web selection does not change camera semantics; input models and real lens calibration remain separate.
- Spherical `fov` is horizontal HFOV H unwrapped along the sphere (degrees, reachable combinations within `[1,359]`); `distortion` is e in `[0,1]` (0 pinhole, 1 stereographic). V derives from H/e and aspect ratio, not a UI or persisted parameter. Authoring range differs from the wider rendering math domain; see the sole contract for formulas and reversible zoom. AVM retains FOV `[1,180]` and distance `[1,8]` meters, consuming no e; ERP consumes no H/e. pan/tilt/roll use degrees and retain accumulated angles: do not zero 360°/720° before interpolation. Values must be finite and aspect finite/positive; curve overshoot must also be checked. Invalid values must not silently become a default lens.
- Source PTS serves IMU/exposure/RS and clip-local time serves camera movement; output chains share the same evaluated camera and reference space. EIS/RS already applied to intermediate ERP must not be applied again in final output. Tracking uses canonical ERP and pose records with shared forward/inverse projection; spatial audio consumes only the same orientation, not FOV/distortion as rotation.
- Retain no legacy projection evaluator or old-image migration and add no projectionVersion; unsupported old-camera projects must explicitly require creating a new project and reimporting, not silently rewriting originals. This does not remove input-calibration versions, API/ABI or other media/storage upgrade rules.
- Input and target bases must not be compensated through device-preset signs. RIMV MEI Stabilization Basis Change Analysis (historical design archived separately) exclusively owns the derivation: only RIMV MEI with complete front/rear absolute extrinsics qualifies; selection belongs to `plugin-panorama/src/scene.ts`, center/RS conjugation to `plugin-gyro-stabilizer/src/runtime.ts`. INSV, DJI and RIMV with incomplete extrinsics do not take this new path. INSV MEI residual mounting restoration and direct consumption of RIMV complete extrinsics still follow input-calibration rules in the output contract.

- Providers declare unified output-camera contract `unified-sphere-hfov-erp-avm-bowl`; implementations with differing historical projection formulas are not interchangeable.
- `src/calibration.ts` prefers explicit dual-lens data, then device presets/generic defaults; presets are fallback values, not measured device-accuracy guarantees.
- Fisheye helpers handle only equidistant/mei and explicitly throw for double-sphere; the general PanoramaCalibration union still supports double-sphere and equirectangular.
- Providers own packed calibration/params layouts; frameworks must not reverse-infer gyro or projection semantics from packed uniforms.
- `src/view-adapter.ts` supplies one read-only basis for gestures/rendering: equidistant/mei uses X flip and positive pan, double-sphere identity basis and negative pan, ERP identity basis and positive pan.
- `src/hash.ts` applies FNV1a32 to packed Float32 bytes for cache recognition, not a secure digest or collision-free identity.

## Frame Preparation and Resource Lifecycle

`buildRenderFrame` synchronously returns declarative passes; asynchronous solving lives in runtime.prepareFrame. Context provides sourcePtsUs, front/rear inputs, structured orientation and independent outputWidth/outputHeight; decoded source dimensions must not substitute for output density.

Passes may declare render/compute/copy/clear/readback, namespace-local named resources, texture/storage bindings and output taps. Callers declare compute dispatch and readback spans/row widths; hosts do not guess plane layouts.

`submitPreparePasses` is a separate same-frame preparation submission; it neither presents nor advances the frame chain. Previous readbacks and presented feedback are different stages; unpresented frames must not count as presented feedback.

Runtime state must distinguish instanceKey and surfaceId; preview, cover and export for one occurrence cannot share mutable surface state. Without resetInstance, hosts may fall back to reset; releaseSurface should cancel/drain its surface's work while retaining siblings, and dispose ends the runtime.

Persistent GPU resources survive until reset/dispose; hosts release named resources through resetProgramResources. Providers must determine availability when optional native calls, submission or readback interfaces are missing; the contract itself implements neither fallback nor unified error envelopes.

## Online Calibration Source Formats

`OnlineCalibrationProvider.supportedSourceExtensions` must declare supported extensions (leading dot, case-insensitive matching). Hosts use `isOnlineCalibrationSourceSupported` for both entry availability and start blocking; empty declarations or older providers lacking them disable the entry. Public maintains no concrete-format allowlist.

Match actual `MediaSource`: File uses filename, path sources use path, content URIs prefer displayName and otherwise URI; editable media display names are not used. Format declarations constrain source format only, not solver-time data/runtime checks. Disabling calibration entry does not prevent resetting existing online-calibration results.

## Inspection and Verification Entry Points

- `src/__tests__/view-adapter.test.ts`: projection bases and frozen objects.
- `../provider-panorama-direct/src/adapter.ts`, `adapter.test.ts`: concrete calibration/pass implementation and regression entries.
- `../plugin-panorama/src/runtime.ts`: framework runtime lifecycle wiring.
- `../../apps/web/src/lib/headless/worker-panorama-runtime.test.ts`: Worker runtime verification entry.

Run `bun test packages/panorama-contract/src/__tests__/view-adapter.test.ts`. Public/Premium unified-output-camera code cutover is complete; draft status does not reopen legacy output compatibility paths. This does not mean platform acceptance is complete. The detailed contract's evidence matrix still marks the full real INSV/OSV/RIMV/ERP playback/export matrix, Apple/Linux/mobile/native hardware and unrun UI automation as unverified; this draft also claims no verified stitching quality or concurrent GPU behavior.
