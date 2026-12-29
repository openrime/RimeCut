---
id: web-tracking-integration
type: submodule-design
status: draft
title: Tracking Results, Baking, and Project Integration
parent: web-app
depends-on: [package-tracking-contract, web-editor-core, web-headless-adapter]
---

# Tracking Results, Baking, and Project Integration

## Ownership and Entry Points

This directory owns application-side latest results, nonreactive history, coordinate wiring, and baking, not LK, YOLO, or inference runtimes.
Public inputs are in `packages/tracking-contract/src/{contracts,tracking-method}.ts`; algorithm/model execution belongs to plugins/Providers.
`tracking-store.ts` publishes only the latest frame per target; `tracking-history.ts` separately accumulates baking sequences, avoiding React updates for the full history.
Both isolate elements with `elementId::targetId`; marker/region definitions remain plugin parameters, not project documents in this store.
`components/editor/panels/preview/tracking-handles.tsx` consumes Worker updates, records poses, and wires automatic baking.
`lib/plugins/host-provider.tsx` exposes manual Bake/Clear; timeline manager and Headless editing contracts commit project changes.
Application paths above are relative to `apps/web/src/`; package paths are relative to the repository root, and filenames in this directory directly locate implementations.

## Results, Coordinates, and Time

`normalizeTrackerUpdate` converts bbox x/y/width/height to `[x1,y1,x2,y2]`; empty points do not mean a bbox target is lost.
Without bbox, an empty point list or all points with nonzero status is considered lost; explicit lost also applies.
This wiring and baking treat point status 0 as success; the public TrackingPoint comment says status is Provider-defined, which must not invert this convention.
`TrackingFrameResult.time` is seconds for baking, rounded after multiplication by ticksPerSecond; the host wrapper fixes 120000 ticks/second.
frame serves merging/sorting, not as a substitute for time; public sourcePtsUs is optional source PTS in microseconds, not timeline seconds.
Ordinary tracking frames have a longest edge of 640 with aspect preserved; panorama forced-ERP frames are fixed at 640×320, see `tracking-frame-params.ts`.
`forceTrackingParams` isolates the selected element and clears animation/transforms while preserving the gyro chain, avoiding divergence between tracking and preview stabilization.
`panorama-source-model.ts` resolves metadata/calibration from the complete asset; projection wiring delegates to public panorama geometry rather than inventing algorithms.
History saves forced-ERP poses per frame; before baking, trackingUvToRawUv restores unstabilized world coordinates.
Ordinary position writes tracking.result.x/y; panorama writes panorama.pan/tilt in degrees, using unwrap to avoid full-circle rotation across seams.
Scale is the square root of bbox area divided by the first valid area; panorama first restores all four corners then computes seam-crossing bounds.

## Baking, Cancellation, and Cleanup

`bakeTrackingToKeyframes` sorts by marker ID, prioritizes the smaller ID within a frame, and outputs batches of linear keyframes.
Current merging requires the first point's status to be 0; bbox-only results can appear as active ROI but still do not directly enter baking.
Missing valid frames, missing scale bbox, and unsupported rotation are explained through skipped; rotation is currently always skipped, with no multipoint-rotation promise.
`TrackingAutoBakeSession` identifies targets by trackId/elementId and consumes each active session only once on stop, switch, or finish.
Preview wiring serializes stop/switch/configure and waits for trailing Worker frames before baking; Provider draining belongs to the Worker controller.
`initializeTrackingMethod` checks cancellation after init completes and disposes; it neither interrupts init nor swallows init exceptions.
Latest results and history are page-level memory, without persistence, capacity limits, or automatic cancellation; callers remove them on loss/deletion.
`clearTrackingFromHostContext` removes panorama and old tracking channels and clears given-target caches, without deleting plugin target definitions.
The Agent bake/clear adapters collect a synchronous edit plan, then await the captured timeline manager's keyframe/element commit before reporting counts or retiring tracking history. A rejected commit propagates as tool failure and leaves runtime history available for retry. Panorama baking resolves the complete source asset and passes its model plus element parameters, animation and movement context so position tracking writes seam-aware camera pan/tilt channels. Clear preserves runtime history until keyframe removal and target-definition cleanup both commit.
`tracking-assets.ts` accepts only declared WASM relative paths; unknown assets throw, and asset URL wiring does not own model-file provenance.

## Inspection and Verification Boundaries

The tracking plugin's Agent skill also owns marker/region target lifecycle operations: add with a reference frame and geometry, update geometry, lock/unlock, and remove. The complete serialized target list and its count are committed together through PluginToolHost; malformed lists and invalid geometry fail before a write. Target creation makes later frame processing possible but does not claim that a provider has run.

Complete state/bake entry points, public contracts, preview/host call chains, and related tests have been reviewed.
`bake-tracking.test.ts` covers panorama seams, bbox scale after pose, ordinary channels, and Clear; poses are mocked.
`tracking-update.test.ts` covers bbox-only not being misclassified as lost, not supported baking of those results.
`tracking-auto-bake-session.test.ts` covers single consumption on stop, switch, and teardown.
`__tests__/tracking-method-lifecycle.test.ts` covers no publication and disposal after asynchronous init cancellation.
For coordinates/dimensions see also `__tests__/tracking-frame-params.test.ts` and `__tests__/panorama-tracking-projection.test.ts`.
The Worker-drain entry is `lib/headless/worker-tracking-controller.test.ts`, not proof of an independent runtime in this directory.
This was documentation inspection only; no tests, real-media tracking, or Web/Tauri/native target verification were run, and wiring does not establish cross-platform availability.
