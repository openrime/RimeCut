---
id: package-plugin-gyro-stabilizer
type: module-design
status: draft
title: Gyro Stabilization Feature Framework
parent: rimecut-architecture
depends-on: [package-api, package-gyro-contract, package-gyro-engine-wasm, package-media-telemetry]
---

# Gyro Stabilization Feature Framework

## Responsibilities and Boundaries

- See `rimecut-architecture` for global layering, optional plugins and resource compatibility rules; this package owns only stabilization orchestration.
- `src/index.tsx` exports the default feature module and `gyroStabilizerFeatureModule`, with module ID `gyro-stabilizer`.
- Provides media probing, badges, video parameters, property pages, skills, render passes and storage shader registration.
- Publishes `feature.video.stabilization/v1` under `org.rimecut.gyro-stabilizer`, implemented by `stabilizerService`.
- Fusion/filter algorithms do not belong to this framework; it consumes selected providers only through `gyro-contract`, without hard-coding vendor method menus.
- `src/runtime.ts` is the UI-free runtime entry, exporting a default feature module with the same ID and preparation, orientation, parameter and session utilities; its module has no UI handlers.

## Initialization and Sessions

- UI `init` calls `src/runtime-services.ts`, sets the asset service and obtains fusion/filter; either missing capability is an error.
- A Worker loading the default runtime module must still init the same module instance; loader-free paths instead inject paired implementations and synchronize the catalog through `setGyroSessionProviders`.
- fusion and filter must reference the same `methodCatalog`; mixed pairs are rejected before use.
- Each asset record stores both the session and its creating provider pair; release must not use a subsequently selected implementation. Newly created sessions run initial `fusion.updateParams` before being published to `poseSessions` (releasing the embryonic session if initial configuration throws) and record their applied parameter fingerprint atomically on publication.
- Asynchronous parameter updates track in-flight work separately from committed `paramFingerprints`: failed or superseded updates do not mark a fingerprint as applied, allowing subsequent renders to retry, and `src/scene.ts` lazily subscribes to `onGyroSessionReset` from `src/pose-sessions.ts` (avoiding circular module-init TDZ hazards) so `setGyroPoseSession`, `releaseGyroSession`, and `releaseAllGyroSessions` atomically clear pending session initializations, parameter fingerprints, in-flight parameter trackers and cached frame transforms for the affected asset(s).
- Discrete parameter updates and unmounting slider/numeric drafts in `src/stabilizer-tab.tsx` discard uncommitted per-element preview overlays so unblurred WebKit/WKWebView drafts cannot shadow canonical stabilization settings.
- Available methods for parameters, UI and skills come from the current catalog; historical parameter values are not direct evidence of current algorithm availability.

## Frame Semantics and Failures

- `src/stabilizer-service.ts` provides preparation, source orientation, correction, rolling shutter and Worker preview compatibility probing.
- Corrections are queried at source-frame microsecond time; the framework owns target-basis conversion, while the provider still owns fusion state.
- Flat lens correction blends the calibrated radial output projection with the rectilinear output projection, then inversely resolves the output ray before applying the per-row rotation and the full source lens calibration. Zero correction preserves the source projection at identity rotation. The radial inversion is skipped at full correction and for footage without radial coefficients, and device fisheye replay keeps its own mapping.
- Auto Sync compares angular motion from decoded frame-pair PTS with the engine's motion signal. It combines at least two offset-consistent windows and requires a margin of at least `0.001` on the combined estimate. The shared engine accounts for separated competing offsets in that margin.
- The optical tracker follows surviving points across frame pairs within each window. It refreshes detections after two pairs or when fewer than 160 points survive, and releases the tracker when the window ends. Duplicate or older decoded timestamps do not advance the tracker.
- Auto Sync can select a source-zero offset plus a clock drift in ppm for offline raw IMU when there are enough independently reliable, separated windows and the affine match improves the motion cost. It writes the two values in one element update. The drift is editable once active and defaults to zero on existing projects. Debug motion curves use the selected clock.
- `src/source-pose-samples.ts` separately manages source-orientation sample caches; smoothed corrections must not replace original camera motion.
- Corrections without a session return `undefined`; runtime correction-query failures may also return `undefined`. A matrix on every query is not guaranteed.
- Asynchronous frame preparation notifies preview after updates; temporary results must not permanently occupy the same frame cache.
- `dispose` clears the method catalog and releases all pose sessions; single-asset release also clears its source-pose samples.
- Release calls fusion.release from the stored record; this framework does not directly free provider WASM payloads.

## Dependencies and Verification Entry Points

- Depends on `@rimecut/api`, `gyro-contract`, asset/metadata seams in `gyro-engine-wasm`, and host texture services.
- Worker consumer: `apps/web/src/lib/headless/worker-adapter.ts`; see this package's `src/scene.ts` for UI service consumption.
- `src/__tests__/contract-seam.test.ts` checks manifest and capability boundaries.
- `src/__tests__/provider-set.test.ts` covers atomic pairing, creator-owned release and Worker compatibility delegation.
- `src/__tests__/runtime-services.test.ts`, `method-catalog.test.ts` cover initialization and catalog wiring.
- `src/__tests__/frame-cache.test.ts`, `runtime-basis.test.ts`, `source-pose-samples.test.ts` cover caches and pose semantics.
- These are existing test entry points, not verification of all hosts, actual stabilization effectiveness or cross-platform GPU paths.
## Mode-aware Agent Configuration

The Agent skill and property tab share `gyroModeParamKeys`. Offline, online, and semi-online methods, fusion, smoothing, gravity assist, smoothness, horizon and synchronization settings resolve to the same mode-qualified storage paths. Reads report the effective mode and writes do not mutate settings owned by another mode. Asset lookup uses the timeline element mediaId through the public PluginToolHost, so provider-owned gyro capability is resolved from the same asset as the UI.
