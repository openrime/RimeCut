---
id: rust-transitions
type: module-design
status: draft
title: Two-Input GPU Transition Programs
parent: rimecut-architecture
depends-on: [rust-gpu, rust-effects]
---

# Two-Input GPU Transition Programs

## Purpose and Boundaries

This crate maps stable transition shader IDs to shared GPU render pipelines and generates HDR intermediate textures from two inputs, source A/B.
It does not own clip timelines, transition-selection UI, texture decoding or cross-device resource bridges; see [rimecut-architecture](../../../ARCHITECTURE.md) for global capability/fallback rules.

## Public Entries and Math Contract

`TransitionPass` carries shader, progress and uniform map; `ApplyTransitionOptions` requires two same-device inputs and nonzero dimensions.
Each pipeline uses a fullscreen quad: group 0 is uniforms, group 1 is A texture, B texture and linear sampler.
Uniforms contain resolution, progress, `width / height` ratio and up to 16 f32 parameters.
Parameters expand stably in uniform-key lexicographic order; scalars occupy one slot, vectors expand element by element, and values beyond 16 slots are truncated.
Rust does not clamp progress; each shader's domain and boundary behavior belong to its WGSL, and callers must supply acceptable values.
Output is always RGBA16F from `GpuContext::create_intermediate_texture`, cleared transparent then drawn with one 6-vertex quad.

## Resource and Error Invariants

`TransitionPipeline::new` creates layouts and the shared vertex module once on the supplied shared context; built-in transition render pipelines resolve from `builtin_transition_source` and compile lazily on first execution under an internal `RwLock` while retaining the `&self` execution contract.
`register_shader` must use the same context/device; duplicate IDs replace the pipeline in the map, and higher-layer registration discipline handles stable-ID conflicts.
`apply_with_encoder` only encodes, without submitting, allowing compositor to place multiple passes in one command buffer; `apply` creates its own encoder and submits.
Each execution creates independent output and uniform buffer/bind group; pipeline caching does not imply zero allocations per frame.
Callers own and composite output textures; this module has no texture pool and manages no cross-frame retention protocol.
Unknown shaders return `TransitionError::UnknownShader`, without fabricated output or silent fallback.
Zero dimensions, different devices or invalid shader WGSL are wgpu/caller precondition errors, not uniformly wrapped as business errors by this crate.

## Dependencies and Caller Evidence

Depends on `effects::UniformValue`, `gpu::GpuContext`, wgpu, bytemuck and thiserror, not timelines or UI.
[transitions.rs](src/transitions.rs) is the public module entry; [builtin.rs](src/builtin.rs) is the authoritative registry of all 113 public built-in transitions (`is_builtin_transition`, `resolve_builtin_transition`), mapping authored scalar numeric parameters and static defaults to `UniformValue::Number` for pure-Rust timeline/export/CLI evaluation; [types.rs](src/types.rs) holds wire-adjacent pass data.
`builtin_transition_source` in [pipeline.rs](src/pipeline.rs) is the actual built-in ID list (shared with `builtin.rs` tests); `pack_transition_uniforms` evidences parameter order.
The `render_transition`/frame-item path in [compositor.rs](../compositor/src/compositor.rs) is the actual caller; scene results are then composited according to alpha rules.
[fade.wgsl](src/shaders/fade.wgsl) is concrete mathematical evidence for two-input blending; source existence does not prove compilation on all adapters or verified visual results.
[validate_shaders.rs](tests/validate_shaders.rs) uses naga to parse built-in WGSL and check shader count; this is a syntax entry, not GPU execution or transition-pixel acceptance. [Compositor texture-pool tests](../compositor/src/texture_pool.rs) verify shared resources, not transition pixels.
`cargo test -p transitions` verifies `builtin.rs` 113-definition TypeScript parity (`f32` uniform tolerance), unique IDs and shader lookup, and `validate_shaders.rs` WGSL naga validation on the host; GPU adapter rendering and real Web/Tauri interactive transition surfaces remain separate target-environment checks.
