---
id: rust-rimecut-timeline
type: module-design
status: draft
title: Timeline Editing and Scene Evaluation Core
parent: rimecut-architecture
depends-on:
  - rust-time
  - rust-compositor
  - rust-effects
  - rust-transitions
---

## Responsibilities and Non-Goals

This crate owns deterministic timeline editing, scene evaluation, compositing descriptor construction and export time planning.
It does not own session revision commits, idempotent replay, provider leases, media decoding or GPU execution.
The public entry point is [`src/lib.rs`](src/lib.rs); typed schema and raw JSON paths serve different boundaries and are not unconditional substitutes for one another.

## Dependencies and Call Direction

- Direct dependencies are compositor, effects, time, transitions and serialization/math utilities; see [`Cargo.toml`](Cargo.toml).
- compositor provides descriptor types here; this does not mean this layer creates a GPU device or executes rendering.
- This crate **does not depend on headless**; headless serializes its typed commands to JSON and delegates execution to this layer.
- The composition entry point is [`../rimecut-headless/src/timeline_runtime.rs`](../rimecut-headless/src/timeline_runtime.rs).
- Scene frames are also invoked by [`../../wasm/src/scene_frame.rs`](../../wasm/src/scene_frame.rs) and [`../rimecut-cli/src/render.rs`](../rimecut-cli/src/render.rs).

## Editing and Document Invariants

- Time uses signed integer ticks at 120,000 ticks per second; conversion to/from microseconds must use an explicit boundary.
- [`src/edit_exec.rs`](src/edit_exec.rs) dispatches commands against a private draft and returns a scene payload, optional settings or a structured rejection.
- A batch is composed atomically on a private draft; success here means only that a change was computed, while the host decides whether to commit it.
- The host owns expectedRevision, command-ID deduplication, revision hashes, events and the session undo/redo stack.
- Although this layer has checkpoint/diff tools and revision helpers, it is not the authority for commits to an active session.
- [`src/payload.rs`](src/payload.rs) provides raw reading, wrapping, hashing and boundary checks that prohibit pixel payloads.
- Raw semantic edits should change only their owned paths, preserving unknown fields and unrelated scene content.
- Typed `TScene` is a structural view of known vocabulary and does not establish lossless re-encoding of arbitrary unknown fields.
- payloadHash is a transport marker, not cryptographic integrity proof and not a substitute for the session revision hash.
- Template scene snapshot synchronization and duration/settings finalization after semantic edits are computed by public pure functions, then committed together by the host.

### Placement and Paste-Like Commands

- `timeline.insert`'s `beforeElementId` must refer to an existing element in the **selected track's own** `elements`; cross-track anchors, nonexistent anchors and empty IDs are rejected before mutating the draft (`element-not-found` / `payload-invalid`), without relying on UI pre-validation.
- Missing `beforeElementId` applies only to the legacy path without `placement`: append to the end of the target list without snapping or collision avoidance.
- Insertion with `placement` uses the domain path in [`src/insert_domain.rs`](src/insert_domain.rs) and may also produce settings; **placement choice belongs to this layer**: `mode: explicit` validates target-track existence/type compatibility; `mode: auto` selects the first compatible track without time overlap (`newTrackId` is rejected if it already exists), creating a track if none is available; on the main track, a requested start no later than the earliest element is normalized to `startTime` 0. The UI declares intent only (mode, target or new-track parameters); pre-drop gesture candidates are estimated by Web `timeline/placement` but must not become a second authority for serialization—the final position is determined by this layer's insertion result.
- The protocol declares separate `timeline.paste` and `timeline.duplicate` kinds (with their own allowed field sets), so the old claim that paste/duplicate are only composed by the UI from existing kinds is no longer true; this layer still validates and executes their semantics without reusing `timeline.insert`.
- Evidence: insert/paste/duplicate branches in [`src/edit_exec.rs`](src/edit_exec.rs), and kind/field sets in [`packages/api/src/headless/timeline-command.ts`](../../../packages/api/src/headless/timeline-command.ts).

<a id="变速语义与-json-兼容"></a>

## Retime Semantics and JSON Compatibility

`apply_raw_retime_update` in [`src/retime_domain.rs`](src/retime_domain.rs) owns canonical retime derivation: it preserves source in/out points and the left-side startTime, uses the actual trimStart as the source origin, computes the new duration from the visible source span, then rounds to ticks. If sourceDuration is absent, it first recovers the unrounded source span from the old mapping without writing that field. Out-of-range or invalid input returns structured failure. Ordinary animation and video movement follow existing duration bounds; the complete source curve does not lose points because of trim or shorter duration. The nonzero-trim, fractional-fallback, constant-speed update and hidden-point cases in [`tests/raw_retime_update.rs`](tests/raw_retime_update.rs) are supporting references.

Single-element retime functions do not own ripple; semantic/batch paths in [`src/edit_exec.rs`](src/edit_exec.rs) apply existing policies such as `ripple: close` to downstream layout without adding a speed-specific placement algorithm. `ripple_is_optional_validated_and_left_to_the_outer_executor` in [`src/retime_edit.rs`](src/retime_edit.rs) checks this boundary; session commits and history remain host-owned.

The untagged `RetimeConfig` in [`src/schema.rs`](src/schema.rs) accepts the legacy `{rate, maintainPitch?}` constant-speed shape without requiring migration or adding `mode`; curves persist as `{mode: "curve", points, maintainPitch?}`. Points store ID, absolute sourceTime, rate, segmentToNext, tangentMode and optional left/right handles. Each typed constant-speed/curve config and point preserves additive fields for that layer through flattened `extra`, while handles are JSON Value; this scope does not guarantee lossless preservation of arbitrary schema unknown fields. The golden round-trip and `curve_retime_preserves_speed_points_and_unknown_fields` in [`tests/round_trip.rs`](tests/round_trip.rs) support the legacy shape and curve-config extension respectively; preservation of raw config/point/handle extensions is separately covered by the normalization case in [`tests/raw_retime_update.rs`](tests/raw_retime_update.rs). Typed structure round-trip is not equivalent to raw edit validation: the latter explicitly rejects invalid mode, field types and command payloads; preservation of extra must not be interpreted as acceptance of arbitrary edit fields.

## Panorama Movement Camera

- Movement insertion inherits explicit `panorama.fov` (H), `panorama.distortion` (e) and pose; missing values use the current wide-angle lens defaults. AVM retains the FOV 100° default and does not fill in a spherical e channel.
- Visible FOV endpoint edits pass through the actual mode: spherical uses H, AVM uses bowl FOV; e, curve window, easing and unknown fields are preserved. The lens is no longer rewritten through the old stereographic focal-length ratio.
- Parameter values and preset endpoints follow the output camera contract (historical design archived separately); zoom-path caching belongs to the editor session, not movement evaluation or persistence.

## Evaluation and Resource Lifecycle

[`src/scene_frame.rs`](src/scene_frame.rs) accepts payload, time, media dimensions and contributions and returns a frame, texture requests, audio and diagnostics; `SceneFrameMedia::from_portable_metadata` normalizes portable `ProjectDocument.media` entries from display space (`dimensionSpace` absent or `"display"`) into coded axes by normalizing finite `rotation` modulo `360°` into `[0, 360)` and swapping `(width, height)` once for quarter-turn (`90°`/`270°`, including negative container angles such as `-90° -> 270°`) assets while leaving verified `"coded"` dimensions unswapped.
For maskable elements, scene-frame construction visits the full authored masks[] list, applies per-mask sampled animation parameters, including freeform point anchor/handle channels keyed by stable point ID, and skips explicitly disabled masks. Primitive corners remain derived from sampled shape parameters. Each remaining mask emits a shape texture request, an additional matte texture request when it is pixel-backed, and one LayerMaskDescriptor containing its texture ID, feather amount, and inversion flag. Stroke recipes remain separate frame layers. This construction boundary does not rasterize masks or prove the compositor can acquire the requested textures.

For video source rotations of 90° or 270° (after normalizing `source_rotation` modulo `360°` in `[0, 360)`, so negative container rotations such as `-90°` and `-180°` resolve identically to `270°` and `180°`), [resolve.rs](src/resolve.rs) computes contain-fit against the source's rotated display bounds (height × width), while retaining coded-axis quad dimensions and applying source rotation once through `rotationDegrees`. Authored scale is applied after contain-fit; authored rotation does not change the base fit. The 180° path retains the same fit bounds and represents source orientation by toggling both flips. The non-square landscape/portrait canvas regression in `contain_fits_source_rotated_bounds_without_swapping_coded_quad_dimensions` verifies both quarter-turn orientations.
Texture requests do not contain device handles; actual texture creation, upload, caching and release belong to the host.
Nested scenes retain offscreen group boundaries; they must not be flattened for convenience in a way that breaks scale, opacity, clipping or effect semantics.
[`src/export_plan.rs`](src/export_plan.rs) owns frame times, tail frame, audio window, output dimension resolution (`resolve_export_dimensions`, using the height-fixed formula for `16:9` and narrower/portrait canvases and anchoring the standard `16:9` preset width divided by canvas aspect ratio for wider-than-`16:9` canvases such as `2:1` panoramic `3840×1920` at 4K and `7680×3840` at 8K, aligned to even integers), and encoding-parameter selection; it does not encode or write files.
All outputs are released according to Rust ownership; this layer has no session disposal, background thread or persistent GPU state.

<a id="转场求值与缺失端点"></a>

## Transition Evaluation and Missing Endpoints

Video-track evaluation in [resolve.rs](src/resolve.rs) permits video, image and template-clip as A/B. An enabled incoming transition shifts B's `timeOffset` earlier by duration and extends its render duration by the same amount; document startTime is unchanged. If B has multiple enabled transitions, the later-written duration determines the shift. Template endpoints remain recursive offscreen scenes; child layers are not flattened.
The transition window is A's end time minus duration; the resolver's additional condition includes both window endpoints, but frame construction consumes only active entries where `timeOffset <= time < timeOffset + duration`, so the end point is not guaranteed to form a two-endpoint transition. The resolver adds no transition outside the window and skips when an endpoint ID is missing/unsupported or either endpoint is absent from the output index (for example, hidden). Disabled transitions are excluded; invalid fields on enabled transitions still error and are not treated as missing-endpoint skips.

[scene_frame.rs](src/scene_frame.rs) constructs layers only from active entries; if an occurrence did not form an item, or the corresponding item is not a Layer, it is not replaced by a Transition and existing ordinary items are retained. On success it copies complete `layer_a`/`layer_b`, removes both ordinary endpoint items and places one transition at the later endpoint index; when a host transition contribution is present it overrides the shader and uniforms verbatim, whereas absent contributions resolve built-in transition shaders and numeric parameter defaults/overrides through `transitions::resolve_builtin_transition` (preserving raw transition type with empty uniforms for unknown/synthetic non-builtin transition IDs). Actual layer rendering is described by the [compositor spec](../compositor/SPEC.md#转场端点渲染). Missing `templateScene` is a frame-construction error, not a transition skip; a texture request also does not prove the host has pixels.

**Unresolved historical discrepancy:** the historical design (historical design archived separately) describes any missing transition definition/texture as a skip, which does not match the current boundary. Rust frame construction uses transition type when there is no shader contribution (defaulting to `cross-dissolve` if the field is absent) and has no definition-existence gate; the [Web host](../../../apps/web/src/services/renderer/scene-frame-host.ts) separately looks up the definition in a registry and throws for a missing type. The host may materialize a transparent placeholder for missing media/undecoded video, while the compositor errors on unregistered textures and reports `UnknownShader` for unknown shaders. These are not one shared “missing endpoint” rule; unified shader/definition policy remains HOLD. This does not approve behavior changes or treat the historical plan (historical design archived separately) as complete or archivable.

## Error Boundaries

Typed editing uses `TimelineError`; wire editing uses `EditRejection` with reason/detail.
Frame construction and export planning expose `FrameBuildError` and `ExportPlanError` respectively; the host maps transport error codes.
Unsupported edits or invalid payloads must be explicitly rejected; partial commits must not conceal failure.

## Verification Entry Points

- [`tests/round_trip.rs`](tests/round_trip.rs): known-schema round-trip; [`tests/raw_retime_update.rs`](tests/raw_retime_update.rs): raw retime.
- [`tests/ripple_delete.rs`](tests/ripple_delete.rs), [`tests/retime_split.rs`](tests/retime_split.rs): deterministic editing semantics.
- [`tests/scene_frame.rs`](tests/scene_frame.rs), [`tests/scene_frame_contributions.rs`](tests/scene_frame_contributions.rs): compositing descriptor boundaries.
- [`tests/export_bitrate.rs`](tests/export_bitrate.rs): export parameters; session commits are also covered by headless tests.
- Issue #52 ran `cargo test -p rimecut-timeline --offline` and verified the same independent fixture through the headless native movement matrix and actual WASM; this does not mean real export or all target platforms passed.
