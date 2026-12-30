---
id: web-timeline-interaction
type: submodule-design
status: draft
title: Timeline Interaction and Domain Adaptation
parent: web-app
---

# Timeline Interaction and Domain Adaptation

## Responsibilities and Non-Goals

Converts pointer input, drag-and-drop, resizing, selection, and snapping into editing intent and temporary previews, without owning portable project transactions, revisions, or history commits.
Boundaries follow the [application spec](../../../SPEC.md) and [architecture](../../../../../ARCHITECTURE.md); deterministic editing belongs to Rust.
[index.ts](index.ts) aggregates types/utilities, not an independent engine; [types.ts](types.ts) locates elements using trackId/elementId.
It does not handle media decoding, GPU rendering, or host permissions.

## Input, Preview, and Commit

The [element controller](controllers/element-interaction-controller.ts) injects viewport, scene, selection, playback, and TimelineOps.
Pointer-down first enters pending; dragging begins only beyond the pixel threshold, and returning to the origin counts as cancellation.
Dragging freezes selection and intra-group time offsets and reserves stable IDs for new tracks, rather than generating identities per frame.
[group-move](group-move/index.ts) computes candidate moves/createTracks; the manager is called only on pointer release.
[group-resize](group-resize/compute-resize.ts) calls computeGroupResizeJson; Rust computes boundaries, frame alignment, and retime mapping.
[resize-controller](controllers/resize-controller.ts) separates previewElements, discardPreview, and commitResize.
The [keyframe controller](controllers/keyframe-drag-controller.ts) outputs animation/retime intents without directly modifying keyframe arrays, and `onKeyframeClick` seeks directly to the exact clamped keyframe tick (`clampMediaTime`) across all keyframe types so clicking sub-frame keyframes aligns the playhead with exact-tick property lookup.
The [playhead controller](controllers/playhead-controller.ts) resolves timeline snap proximity from raw pointer time (clamped to `[0, duration]`) when snapping is enabled (`isSnappingEnabled` and Shift not held) before falling back to frame-quantized seek times, keeping closely spaced and sub-frame keyframes reachable at high zoom; [use-timeline-playhead.ts](../../hooks/timeline/use-timeline-playhead.ts) wires `useTimelineStore.snappingEnabled` and re-synchronizes the playhead DOM position when zoom changes.
The [drag-drop controller](controllers/drag-drop-controller.ts) processes and saves external files before inserting them sequentially.
Replacing media on targetElement is currently unimplemented and must not be considered supported.

## Invariants and Authority Boundaries

Time uses integer MediaTime ticks; pixels/seconds are viewport conversions only, not persisted project time.
Display track order is overlay → main → audio; the earliest main-track element starts at zero, and audio tracks sit below the main track.
[placement](placement/index.ts) supplies compatible-track/new-track-position candidates; explicit does not provide complete overlap rejection.
[Group move resolution](group-move/resolve-move.ts) preserves intra-group offsets and checks overlap on existing tracks, returning null when placement is impossible.
[snap-utils.ts](snap-utils.ts) and [timeline-snap-points.ts](../animation/timeline-snap-points.ts) combine snapping sources while filtering out-of-range keyframes (`keyframe.time < 0 || keyframe.time > element.duration`); moving groups exclude themselves, and Shift temporarily disables snapping.
JS still performs placement, group-move, and [update-pipeline](update-pipeline.ts) derivation/constraint calculations; these have not all migrated to Rust.
These UI adapters/previews are not another host editing authority and must not bypass final transaction decisions.
[TimelineManager](../../core/managers/timeline-manager.ts) connects to the Headless session and checks active project/scene identity.
The [Worker entry](../headless/worker-host-engine.ts) requires canonical timeline, project transaction, and history bindings.
The [Rust timeline spec](../../../../../rust/crates/rimecut-timeline/SPEC.md) owns deterministic editing; the session layer owns revisions and history commits.

<a id="变速更新与放置"></a>

## Retime Updates and Placement

Retime derivation in [update-pipeline](update-pipeline.ts) preserves source in/out points and left-side startTime and recalculates integer-tick duration for the visible source range; known sourceDuration is used directly, otherwise total source length is reconstructed from old trimStart, duration under the old mapping, and trimEnd. The new mapping must receive actual trimStart, not treat a nonzero source in-point as the source origin. Ordinary animation/movement still follows existing duration constraints, which must not crop `retime.points`; `uses visible source origin and retains curve points outside trims` in [update-pipeline.test](__tests__/update-pipeline.test.ts) covers this wiring.

Speed changes do not create a separate placement policy; final ripple/downstream layout is handled by the existing canonical executor, see the [Rust spec](../../../../../rust/crates/rimecut-timeline/SPEC.md#变速语义与-json-兼容). Preserving the left position in local derivation does not mean every scene can be placed without conflict or prove real UI ripple/undo acceptance.

## Errors and Resources

Missing FPS, DOM containers, or valid anchors prevent a valid drag; unplaceable candidates are not committed.
Move/resize/keyframe commit failures log errors and end interaction in finally rather than disguising previews as success.
subscribe returns an unsubscribe function; document listeners attach on activation and are removed on completion or destroy.
Cancellation does not commit; resize.cancel discards preview while destroy only removes listeners, so callers must not assume equivalence.
[seek-controller](controllers/seek-controller.ts) and [zoom-controller](controllers/zoom-controller.ts) manage browser scheduling, not playback evaluation.

## Verification and Open Questions

[Placement tests](placement/__tests__/resolve.test.ts) cover policies, track compatibility, and main-track zero alignment.
[Update tests](__tests__/update-pipeline.test.ts) cover retime duration, animation, and movement constraints.
[Resize tests](group-resize/__tests__/curve-resize.test.ts) cover source in/out mapping.
[Drag tests](controllers/__tests__/retime-keyframe-drag.test.ts) cover frozen mappings and no commit on cancellation.
[Playhead tests](controllers/__tests__/playhead-controller.test.ts) cover high-zoom raw-time sub-frame keyframe snapping, snapping toggle and Shift suppression, out-of-range keyframe filtering, and exact sub-frame click seeking in `KeyframeDragController`.
This review checked entry points, implementation, manager consumption paths, and test source only; builds and tests were not run.
Real Web/Tauri dragging, snapping, cancellation, undo, and project switches still require execution evidence; unit tests do not prove host consistency.
