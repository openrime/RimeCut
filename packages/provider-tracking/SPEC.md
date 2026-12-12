---
id: package-provider-tracking
type: module-design
status: draft
title: Public Optical-Flow Tracking Implementation
parent: rimecut-architecture
depends-on: [package-tracking-contract]
---

# Public Optical-Flow Tracking Implementation

## Responsibilities and Identity

- See `rimecut-architecture` for global capability boundaries; this package owns Lucas–Kanade browser-frame adaptation and provider lifecycle.
- `src/index.ts` exports the default module, `trackingProviderModule`, `LKTrackingMethod`, `LkTrackerProvider` and factory.
- Current provider ID is `org.rimecut.tracking`, capability `compute.tracking.track/v1`, algorithm ID `lk`.
- `TRACKING_ALGORITHMS` provides hosts an exact algorithm index; algorithms are not inferred from package names or vendor prefixes.
- It provides no detector, model weights or tracking UI, and does not own Rust LK mathematics.

## Frame and Target Contracts

- `src/lk-tracking-provider.ts` connects public TrackerProvider to per-marker LKTrackingMethod.
- init sets canvas dimensions and frame-source callback; addTarget accepts a point or bbox center and errors if neither exists.
- step saves caller input, then advances the method; there is no internal playback timer or self-driven inference loop.
- Each marker owns a PlaybackTracker; deleting a target resets its tracker.
- `src/tracker-service.ts` loads `LkTrackerWasm` through the tracking-contract WASM accessor; load failure makes initialization fail.
- Tracking width is capped at 640 while preserving canvas aspect ratio; normalized input points become pixels and outputs are normalized again.
- OffscreenCanvas drawImage/getImageData performs explicit CPU readback; this is not zero-copy GPU inference.
- Only strictly increasing source-frame numbers are processed; backward seek does not automatically rebuild state, so callers manage new tracking cycles.
- Results are consumed once; no update is generated without new results, and when all points are lost confidence is zero and lost is true.

## Lifecycle and Failures

- The module registers one existing provider instance and has no UI handlers; module declaration and session-factory paths differ.
- Each `createTrackingProviderFactory` acquire creates an independent LkTrackerProvider; lease dispose calls implementation dispose.
- Method dispose resets all markers; tracker reset releases WASM handles, temporary canvas and unconsumed results.
- lease activate/drain/deactivate currently do no additional work; callers must still avoid interleaving dispose with their own operations.
- Missing WASM, OffscreenCanvas or 2D context is not successful availability; actual initialization cannot be skipped based on a platform registration list.
- Rust owners used by this package are `packages/plugin-tracking/rust/rimeflow-tracking/src/lk_tracker.rs` and `wasm_lk.rs`.

## Dependencies and Verification Entry Points

- Depends on API and `tracking-contract`, consuming plugin WASM through its accessor without importing application state.
- See `packages/plugin-tracking/src/capability-method.ts` for UI capability consumption.
- See `apps/web/src/lib/headless/worker-host-engine.ts` for session factory consumption.
- `src/__tests__/provider.test.ts` covers module registration and instance isolation on each acquire.
- `src/lk-tracking-provider.test.ts` covers explicit provider step progression without a self-driven timer.
- See `packages/plugin-tracking/rust/rimeflow-tracking/src/lk_tracker.rs` for Rust implementation; this file currently has no embedded algorithm unit tests.
- These entry points do not prove real browser readback cost, actual-media tracking quality or availability on all six platforms.
