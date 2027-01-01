---
id: rust-compositor
type: module-design
status: draft
title: Frame Compositing and Rendering Resources
parent: rimecut-architecture
depends-on: [rust-gpu, rust-effects, rust-transitions, rust-masks]
---

# Frame Compositing and Rendering Resources

## Purpose and Boundaries

This crate composites data-only `FrameDescriptor` values into textures or surfaces, and owns texture registration/pooling, effect and transition orchestration, program resources and raster recipes.
It also owns shared output-camera mathematics and CPU rasterization for text/shapes/masks; it does not own decoding, playback scheduling, project transactions or provider selection.
See [rimecut-architecture](../../../ARCHITECTURE.md) for cross-layer GPU/module-instance and readback rules.
`Compositor::new` receives an existing `&GpuContext`; callers also pass the same shared device contract during execution, and the compositor does not asynchronously create a context internally. `Compositor::new` eagerly compiles only the core presentation pipelines (`layer_pipeline`, `blit_pipeline`, `alpha_blend_pipeline`) while deferring optional feature pipelines (`blend_pipeline`, `mask_pipeline`, `mask_union_pipeline`, `globe_pipeline`, `globe_sdr_pipeline`, `motion_pipeline`, `motion_overlay_pipeline`, and `helmet_resources` including mesh parsing/buffers) via `OnceLock` and registering `"globe-sphere"` through `EffectPipeline::register_deferred_shader` until first use.

## Frame and Math Invariants

- Frames carry dimensions, clear color, ordered items, time and host `frameIndex`; items may be Layer, SceneEffect or Transition.
- Layers use pixel-quad center/size, rotation and flips; pre-transform passes run in source coordinates, and later effect groups operate on the transformed result.
- Masks resolve through texture IDs; feathering and inversion are applied during compositing; missing textures error explicitly.
- Layer and scene-effect descriptors carry an ordered masks[] list; each entry resolves through its texture ID and applies its own feather and inversion before union composition. The union shader combines effective alpha coverage with max blending, then the ordinary layer mask pass applies that combined matte once. Empty lists preserve the unmasked path, and any missing listed texture errors explicitly. Overlapping coverage is neither intersected nor accumulated additively.

- Ordinary layers, scene effects and two-layer transitions execute in item order; blend modes map stable enum/shader codes to WGSL.
- Compositing and effect intermediates use RGBA16F; public SDR output is blitted to the context's RGBA8/BGRA8 format, while single-layer transparent inspector globe frames render directly into the 8-bit SDR destination in one alpha-blended pass (`globe_sdr_pipeline`), and single-layer full-frame opaque `video:` compositions (`opacity == 1`, normal blend, identity transform, no post-transform effects/masks, exact target dimensions, and either no pre-transform passes or a final declarative render pass with no target/capture/readback) render directly into the 8-bit SDR destination (`ColorWrites::COLOR` over opaque black, matching `layer.wgsl` `force_opaque = 1.0`) without allocating RGBA16F compositing intermediates.
- Globe sources cannot nest another globe; this validation does not validate every globe value.
- Motion quaternions are right-handed WXYZ; rotation is `inverse(observer) × referenceToNed × source × bodyFromFrd`.
- Motion rejects nonfinite/zero quaternions and invalid color/zoom/direction; display zoom and size are then clamped to interface ranges.
- OutputCamera owns shared direction and inverse mappings for spherical H/e, ERP and AVM; spherical input accepts finite reachable combinations H 1..359 and e 0..1, with finite positive aspect and V used only as an internal scale. AVM retains independent FOV 1..180 and distance 1..8 meters.
- An inspector globe can sample a matching compositor output tap or use a bounded 384×192 cached neutral ERP from the existing source textures. The owning inspector namespace releases the retained ERP. Globe layers in the composition keep frame-local 512×256 ERP caching.
- Inspector globes overlay their shaded surface with an antialiased 30° graticule at 50% opacity: red for latitude 0° and longitude 0°, yellow for remaining lines including longitude 180°. Canonical coordinates determine identity through observer rotation; red takes priority at intersections, with the forward marker and camera footprint edge above the grid. Screen-space angular derivatives keep lines thin across inspector sizes and avoid a false widened line at the longitude seam. Ordinary scene globes retain their existing grid style.
- `sphere_camera_metrics` provides authorable and fixed-slider intervals; `zoom_sphere_horizontal` computes a reversible finite path from the interaction start without affecting playback of saved cameras; `clamp_sphere_horizontal` preserves already-valid spherical `(H, e)` pairs bit-for-bit while coercing out-of-domain or curve-overshot animated samples to clamped `H ∈ [1, 359]` and the minimal reachable distortion interval `[e_min(H), e_max(H)]` (consumed by `encode_globe` and WASM/host runtime evaluators while `sphere_from_horizontal` retains strict static validation). See output-camera contract (historical design archived separately) for mathematical/operational domains and continuous recovery of out-of-domain views.
- `panorama_drag_pose` in shared Rust fixes input roll and solves only yaw/pitch, without tilt-pole limits and while preserving accumulated angles. It computes total angular delta from gesture-start pose/UV to current UV; the center-section ruler maps through the starting adapter/roll into independent channels. It does not integrate per frame or cross-compensate axes by error. 5°/15° yaw gain is fixed at the start and affects only the horizontal channel; returning to the anchor restores it exactly, and sample count does not affect the endpoint. Verify actual matrix-side rotation and off-center ultra-wide round trips; exact fixed-point grabbing is not promised. All canvas drags, including Shift, use this path; the old screen-space roll gesture solver is removed. Pitch has no pole clamp and no ray-path integration; AVM still validates visibility. Do not solve all three axes then overwrite roll. Issue #53 interaction contract is in section 4.1 of the output-camera contract.
- Recipe availability gates and narrow CSS-gradient syntax have explicit scope and do not promise full browser text/CSS equivalence.

<a id="转场端点渲染"></a>

## Transition Endpoint Rendering

`TransitionDescriptor` wire fields `layerA`/`layerB` each carry a complete `LayerDescriptor`, not only a source texture ID.
`render_transition` in [compositor.rs](src/compositor.rs) calls ordinary `render_layer` for A, stabilizes `source_a` off the shared `EffectPipeline` ping-pong targets via `stabilize_scene_output` before calling `render_layer` for B (preventing `layerB` effects from overwriting `source_a`), passes both canvas-sized results to the transition shader, and releases both intermediates back to `texture_pool`; source rotation/flip, transform, opacity, pre-transform passes, effect groups and mask groups follow the ordinary layer path. The transition result is then alpha-composited into the scene in frame-item order.
This adds no separate scene-compositing step for endpoint blend modes and is not acceptance evidence for UV/flip pixels or consistency across surfaces.

Missing referenced endpoint source textures or masks still return `MissingTexture`; unknown shaders return and propagate wrapped `UnknownShader` from transitions.
The historical design statement “skip emission when texture/transition definition is missing” cannot be generalized to this execution layer. A unified missing-shader/definition policy remains unresolved; this work does not approve silent skipping or fallback. See the [timeline spec](../rimecut-timeline/SPEC.md#转场求值与缺失端点) for scene-construction boundaries.

## Shared GPU Scope Pipeline

`scope_gpu::ScopeGpuPipeline` owns reusable scope bins, peaks and compute/render pipelines on the caller's existing `GpuContext`; it creates no device and performs no submission, waiting or CPU readback. Callers supply same-device resources, serialize reuse and drain in-flight work before dropping them. This shared Rust kernel is usable by hosts but does not establish migration of the native legacy scope branch.
Input is single-sampled, single-layer 2D RGBA8Unorm, 1..320 pixels per axis, with TEXTURE_BINDING usage; alpha is ignored and no gamma transform is applied. The caller supplies a 960×320 RGBA8Unorm render attachment. Bits 1/2/4 select RGB Parade, RGB Overlay and BT.601 full-range CbCr Vectorscope, in that atlas order; invalid bits/input error before encoding. Unsupported compute/fragment-storage capabilities or storage limits reject construction.
Each encode clears statistics, accumulates bins, reduces per-scope peaks and renders the atlas, with no temporal accumulation. Disabled tiles are opaque black; density uses square-root peak normalization. Parade partitions 320 pixels into 106/107/107 channel widths; vectorscope has Cb right, Cr up and reference graticules. Fixed resources and immutable mask bindings avoid per-frame large allocations and mask-uniform races.
The WASM host downsamples/canonicalizes the current armed preview source, encodes this kernel after preview presentation, then presents a scope-owned OffscreenCanvas atlas for bitmap delivery. That public GPU path has no explicit pixel-buffer readback; this is not a guarantee of browser-internal zero-copy behavior. Legacy ScopeTap readback remains a separate explicit CPU fallback boundary.

## Program Resources and Errors

Shader signatures enter the same effects registry; named textures/buffers, taps, copy/clear and readback staging are owned by the host executor.
An empty namespace and `default` normalize to the same name; reset with an empty string clears all, while reset `default` clears only the default owner.
Reset matches recorded namespace ownership, not resource ownership inferred from slash-containing ID prefixes.
Non-persistent resources are swept when unused by the current main frame; persistent resources remain until reset/release. Auxiliary renders through `encode_independent_frame_to_texture` / `encode_independent_frame_into_texture` / `render_independent_frame_to_texture` tag only brand-new non-persistent allocations from that pass for immediate reclamation without advancing `frame_index` or evicting non-persistent resources owned by the active main timeline frame. Resource generations are not readback identities.
Readback is tagged with the host `frameIndex` that produced it, preserves caller-declared row layout and removes GPU row padding before delivery.
The caller owns ScopeTap buffers, which require MAP_READ|COPY_DST, sufficient capacity and 256-byte-aligned row pitch; pixel ordering must be interpreted according to the context format.
Native readback may block while polling; WASM bindings await `mapAsync`. Submission returning does not mean CPU data is ready.
Errors include MissingTexture, wrapped effects/transition/GPU errors, ProgramResource, PluginShader and invalid procedural sources.
`CompositorError::diagnostic` is the shared stable error-code source for native/WASM; classification does not depend on message text. MissingTexture retains `textureId`, but does not prove publication is incomplete or authorize retry. Hosts must classify unknown errors explicitly as unknown, not infer source-not-ready from text.
Controlled diagnostics may optionally read up to 256 store/output-tap IDs and dimensions; they do not own JS mappings, decoder generations or publication-queue state. Hosts own development-build gating, ID privacy, count/size limits and sample correlation; diagnostic keys must not become resource identities or persistence protocols.
Registration failure removes invalid programs to prevent later encoding from using them; local error catching does not mean all WASM GPU errors return synchronously.

## Retention and Release

`encode_frame_into_texture` renders through the same composition/effect implementation into a caller-owned compatible SDR target instead of allocating the final pooled SDR output, while `encode_frame_into_present_texture` appends the `TextureUses::PRESENT` transition and `encode_frame_into_present_texture_with_prepare` additionally records zero or more readback-free `ProgramPassSubmission`s ahead of `program.begin_frame()` into the same `CommandEncoder` under a single `EffectPipeline::begin_frame()` uniform/storage arena reset (sweeping transient prepare scratch after the frame while distinguishing `PresentEncodeError::Prepare` from `PresentEncodeError::Render`; `run_program_passes_batch` likewise batches standalone readback-free submissions into one encoder and submit). It validates positive frame dimensions, a target large enough to contain the frame, format, sample count and render usage before encoding. A larger target preserves the frame's original top-left viewport and clears the remaining padding within the existing final output pass; it must not stretch the frame. This permits chroma-aligned native allocations while preserving odd canvas edges. The caller owns external-resource synchronization, submission, COMMON return and lifetime. This entry does not add a frame-copy compatibility stage; it permits native presentation targets to receive the final render directly.

Results registered in the texture store must be detached from transient pools so later frames do not overwrite referenced pixels; cloning a wgpu handle alone does not isolate contents.
Scene results from shared effects ping-pong must first be stabilized by snapshot; long-term retained output must follow the pool's ownership-transfer contract.
Same-sized textures may be reused in place; pools reuse concurrent-demand allocations and reclaim idle ones. No guarantee of zero copies/allocations for arbitrary scenes.
`trim_transient_pools` drops pooled RGBA16F/SDR intermediates and effect ping-pong allocations while keeping registered source textures, pipelines, LUT assets and shader programs intact (used before native export allocates high-resolution surfaces and when export ends). `release_session_resources` requires callers to have drained in-flight submissions; it clears session textures, pools, taps, readback and caches.
Devices, pipelines, layouts, uniform execution facilities and registered shaders remain for the next session; release itself does not wait for the GPU.
Uniform buffers/bind groups for ordinary layers, masks and non-Normal blends use separate slots per draw in a submission and are reused across submitted frames. Buffers use UNIFORM|COPY_DST, `mapped_at_creation=false`, and `queue.write_buffer`; a slot must not overwrite earlier draws in the same frame. Every frame entry resets cursors, retaining capacity based on historical concurrent demand. Callers of `encode_frame_to_texture` must submit the returned command buffer before the next encoding.

## Dependencies, Callers and Evidence

Depends on gpu, effects, transitions, masks, serde and font shaping/raster libraries; it does not depend upward on Web/Tauri UI.
See [lib.rs](src/lib.rs) for full entries, [frame.rs](src/frame.rs) for frame wire/math unit tests, and [compositor.rs](src/compositor.rs) for execution/release.
[program.rs](src/program.rs) contains naming/readback-layout tests; [texture_pool.rs](src/texture_pool.rs) contains GPU tests for reuse, take and idle reclamation.
[recipe.rs](src/recipe.rs), [rasterizer.rs](src/rasterizer.rs) and [output_camera.rs](src/output_camera.rs) contain local recipe/pixel/math tests.
[WASM compositor](../../wasm/src/compositor.rs) is the actual binding caller; see [GPU runtime](../../wasm/src/gpu.rs) for shared-context initialization.
`tests/gpu_scope_pipeline.rs` is the real-GPU scope kernel verification entry, not browser presentation or performance evidence. This documentation update does not claim its execution. Texture-pool tests may return early when no adapter is available; running the test command alone does not prove GPU tests actually executed.
Issue #52 ran `cargo test -p compositor --offline`, including GPU, WGSL and H/e camera tests, and reviewed four presets, zoom and camera movement in actual Web. This does not claim Tauri, other platforms, the full real-media export matrix or end-to-end visual consistency. Current evidence is in the output-camera contract.
