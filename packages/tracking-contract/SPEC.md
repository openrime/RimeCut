---
id: package-tracking-contract
type: module-design
status: draft
title: Tracking Method and Runtime Wiring Contracts
parent: rimecut-architecture
depends-on: [package-api]
---

# Tracking Method and Runtime Wiring Contracts

## Responsibilities and Dependencies

This draft owns detect/track capabilities, TrackingMethod and shared runtime wiring; it does not own LK/YOLO algorithms, models, Worker scheduling, result persistence or baking UI. [rimecut-architecture](../../ARCHITECTURE.md) owns provider layering and stable identity.

`src/index.ts` exports CapabilityMap extensions from `src/contracts.ts`, plus methods, WASM accessors, metrics notification and YOLO factories. This is not a types-only package: the latter four contain realm-local module-level mutable registration state.

## Frame and Result Invariants

- `TrackingFrameInput.source` must be safe to sample synchronously; the input image is authoritative. Passing only frame/time cannot replace a real source.
- generation isolates media/provider/target identity changes; old-generation results must not be applied. The interface does not automatically filter results.
- sourcePtsUs is supplied only when the decoding producer knows source PTS, never substituted with timeline time; preview and stabilized-erp coordinate spaces must be explicit.
- Capability-layer bbox is normalized x/y/width/height; TrackingMethod/TrackingFrameResult bbox is normalized `[x1,y1,x2,y2]`. Conversion cannot simply forward four numbers.
- point.status/error are provider-defined; unknown error may be NaN. Comment examples must not define a universal lost test for all algorithms.
- A detector runs detect per frame after init; supportedModels determines models. trackId may be absent; not every detector provides cross-frame association.
- One tracker instance owns multiple targets in one session through init/addTarget/step/removeTarget/dispose; targetId is a correlation key, not a cross-provider resource handle.
- TrackingMethod distinguishes per-marker/shared and is consumed through tick and consumeResult; providers supply menuOptions algorithm identity and labels.

## Registration, Resources and Failures

The setter in `src/plugin-wasm.ts` replaces the current accessor; load requests feature `tracking`. Uninitialized or unloaded-plugin access throws explicit errors, and module Promise failures propagate. This package neither loads binaries, caches instances nor frees WASM.

The factory in `src/yolo-worker-setup.ts` can be set or cleared and its getter may return null; the notifier in `src/metrics.ts` can also be cleared, and unregistered notifications do nothing. These are not conflict-detecting registries and promise neither multi-host isolation nor automatic unload cleanup.

Hosts own startup wiring and cleanup; concrete methods own image/Worker/algorithm resource disposal. Input types do not grant this package ownership to close caller images. This package has no unified detect/track exception codes.

## Inspection and Verification Entry Points

- `../../apps/web/src/lib/plugins/registry.ts` and `../../apps/web/src/lib/headless/worker-runtime-setup.ts`: independent main-thread/Worker DI wiring.
- `../provider-tracking/src/lk-tracking-provider.ts`, `lk-tracking-provider.test.ts`: capability adaptation, target management and release.
- `../provider-tracking-yolov8n/src/__tests__/capability-provider.test.ts`: factory-present/missing paths.
- `../../apps/web/src/lib/tracking/__tests__/tracking-method-lifecycle.test.ts`: method lifecycle regression entry.

No package-local test files were found; use the consumer tests above to verify changes. This draft is not a conclusion about tracking accuracy, real video workloads or product/platform verification.
