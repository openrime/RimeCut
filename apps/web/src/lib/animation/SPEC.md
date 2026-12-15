---
id: web-animation-adapter
type: submodule-design
status: draft
title: Animation Channels and Motion Speed Adapters
parent: web-app
depends-on: [rust-time, rust-rimecut-timeline]
---

# Animation Channels and Movement/Retime Adaptation
## Ownership and Boundaries
This boundary covers this directory and adjacent [movement](../movement/index.ts), [retime](../retime/resolve.ts), and [fps](../fps/utils.ts) adapters.
It owns UI channel projection, parameter paths, keyframe candidates, and WASM wiring, without becoming another authority for projects or time mathematics.
Integer time, movement, and retime evaluation belong to the [time crate](../../../../../rust/crates/time/SPEC.md).
Canonical editing and scene evaluation belong to the [timeline crate](../../../../../rust/crates/rimecut-timeline/SPEC.md), with sessions responsible for commits and history.
[TimelineManager](../../core/managers/timeline-manager.ts) and the [interaction spec](../timeline/SPEC.md) connect intent, preview, and final transactions.
Existing TS interpolation/split helpers must not be described as fully migrated to Rust or used to bypass canonical commits.
## Channel Data, Units, and Paths

In [types.ts](types.ts), key.time/handle.dt are MediaTime ticks, 120000 per second; handle.dv is the difference in the parameter's native value.
Ordinary animation uses element-local ticks; getElementLocalTime in [resolve.ts](resolve.ts) clamps timeline-start to [0,duration].
Scalar channels support step/linear/bezier and before/after hold/linear extrapolation; discrete string/boolean channels hold values without numeric blending.
[channel-data.ts](channel-data.ts) distinguishes leaf keys from composite components and filters legacy stored keys bindings/channels.
Colors use linear RGBA component channels; parse failures, missing channels, or fallback type mismatches return the static fallback.
[Parameter paths](path.ts) connect transform, opacity, volume, params.*, effects.*.params.*, numeric mask parameters, and freeform point components.
[mask-param-channel.ts](mask-param-channel.ts) resolves registered numeric mask parameters and freeform point components addressed by stable IDs at `masks.<maskId>.params.path.<pointId>.<component>`. Point components are x/y and inX/inY/outX/outY.
Mask evaluation samples all registered numeric mask controls plus freeform point components at local time. Interaction edits keyed components without baking their resolved values into the authored base; unkeyed components remain static. Topology changes retain channels for surviving point IDs and retire channels for removed points. Primitive rectangle/ellipse-like handles remain derived from their keyframed center, dimensions, scale, and rotation rather than introducing a second corner geometry store.
## Keyframe and Preview Helpers

[index.ts](index.ts) exports editing helpers; [keyframe-query.ts](keyframe-query.ts) combines composite components into timeline diamonds.
At a shared composite time, the first component takes priority; curve graphs still address specific components, and display diamonds must not be treated as complete channel storage.
[keyframes.ts](keyframes.ts) creates new channel state, preserves/generates IDs, removes empty channels, and retains original animation if coercion fails.
Ordinary same-time matching uses exact tick equality; speed-diamond queries separately allow ±1 tick, not a global fuzzy time match.
Splitting may create boundary keys and zero-base right-side time; Bezier helpers split handles and roundMediaTime, without promising floating-point bitwise identity.
[interpolation.ts](interpolation.ts) sorts keys and limits handle dt to adjacent spans; scalar endpoints default to hold.
Discrete channels return fallback before the first key, then hold the latest value; empty channels return fallback.
[bezier.ts](bezier.ts) retains 20 bisection iterations for TS curve preview; [curve-bridge.ts](curve-bridge.ts) converts normalized control points.
The normalized bridge clamps x to [0,1], returning null for zero time span or no usable value scale; it is not a new underlying curve authority.
## Movement Wiring and Handles

[evaluator.ts](../movement/evaluator.ts) converts channels/params to Maps and calls the Rust compiled movement evaluator.
Range startTime/duration and localTime are ticks; internal key.time, curveStart/curveEnd are normalized curve coordinates.
resolveMovementParam prioritizes movement, then ordinary animation, then fallback; the discrete resolver does not fall back to ordinary animation.
Rust evaluates endpoint holds, gap easing, and discrete holds; angles are not implicitly reduced modulo 0..360 here.
The cache keys on movements-array object identity, with an LRU of at most 64 tracks, releasing Rust handles on eviction.
Mutating the same array in place does not recompile; the module has no unified cache-clear entry, and bounded eviction does not mean all resources are released on project exit.
Splitting first calls prepareMovementSplit to expand holds/gaps, then adjusts windows and carries preserved channels and discrete parameters.
[index.ts](../movement/index.ts) sends preset/range/FOV/curve operations to editMovementIntents rather than publishing local rewrites directly.
Missing sessions, absent ranges, or session/scene changes after awaiting cause errors, without publishing old results to a new project.
<a id="retime-与-fps-适配"></a>

## Retime and FPS Adaptation

[retime-channel.ts](retime-channel.ts) projects retime.speed as local-tick diamonds, while storage remains retime.points rather than animations.
sourceTime and speed-handle dt anchor to absolute source ticks; trims hide rather than delete points, and display rounding should not write back into source anchors.
The first addition converts constant speed to an equivalent source-anchored curve; a single-point curve remains an authored channel and must not collapse merely because only one point remains. Only explicit deletion of the last speed point converts to constant speed: canonical deletion samples the rate at sampleTime under the original mapping; see `final_deletion_samples_original_playhead_and_preserves_false_pitch` in [retime_edit.rs](../../../../../rust/crates/rimecut-timeline/src/retime_edit.rs). TS `removeRetimeKeyframe` uses the supplied sample or deleted point's rate. Non-finite values, duplicate IDs, incorrect handle signs, and invalid interpolation enums are explicitly rejected.
[resolve.ts](../retime/resolve.ts) adapts constant speed through multiplication/division and rate; curve compilation, integral mapping, and batch queries are delegated to Rust.
Default timeScale=1 means tick queries; audio-second calls explicitly pass 120000, and returned source offsets exclude trimStart.
[rate.ts](../retime/rate.ts) limits valid rates to 0.01..5, falling back to 1 for non-finite/abnormal rates.
The curve cache uses config-object identity, with at most 128 active handles; eviction releases them, and releaseCompiledRetimeMappings releases active entries.
Missing curve compile/query values or non-finite scalar results throw; there is no independent JS curve fallback when WASM is uninitialized.
[split.ts](../retime/split.ts) retains the same full source curve in both halves, with trims defining visible ranges; it does not re-anchor the curve.
[audio-stretch.ts](../retime/audio-stretch.ts) only adapts PCM/SoundTouch; see the [audio spec](../media/audio-SPEC.md) for resources and limitations.
[fps/utils.ts](../fps/utils.ts) normalizes common FPS with 0.01 tolerance, otherwise reducing millionths; equality compares original numerator/denominator values.
Import chooses the highest finite positive video FPS, raising but never lowering it; ProjectManager consumes candidates without directly modifying the current document.
floatToFrameRate itself does not completely validate invalid inputs or guarantee divisibility of the tick grid; exact frame conversion still follows Rust FrameRate.
## Reading Evidence and Limitations

[Speed-channel tests](__tests__/retime-channel.test.ts) cover source anchors, hidden-point recovery, stable IDs, and rejection of invalid edits.
[Movement tests](../movement/__tests__/movement-evaluator.test.ts) cover angles, gaps, split continuity, and hold carryover.
[Retime tests](../retime/__tests__/resolve.test.ts) and [FPS tests](../fps/__tests__/fps.test.ts) cover constant-speed mapping and import FPS increases.
This review read implementations, consumers, and tests only, without running checks; helper tests do not prove real playback, rendering, or cross-host mathematical consistency.
