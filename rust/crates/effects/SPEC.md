---
id: rust-effects
type: module-design
status: draft
title: Effect Programs and GPU Execution
parent: rimecut-architecture
depends-on: [rust-gpu]
---

# Effect Programs and GPU Execution

## Purpose and Boundaries

This crate owns built-in effect-to-pass mappings, effect GPU pipelines, declarative shader/pass data and .cube LUT parsing.
It does not own UI parameter panels, provider selection, host texture namespaces or asynchronous readback scheduling.
See [rimecut-architecture](../../../ARCHITECTURE.md) for global GPU/plugin boundaries; this module consumes only the caller's shared `GpuContext`.

## Data and Execution Contracts

- `EffectPass` defaults to Render; extension fields express Compute, Copy, Clear, Readback and named target/resource.
- `ShaderSignature` declares stage, entry point and authored group/binding; fragment defaults to `fragment_main`, compute to `main`.
- Providers pass descriptions rather than GPU handles; `ProgramBindingValue` is a host-resolved Rust execution value, not a wire type.
- Legacy registrations without explicit bindings are synthesized from a fixed layout; declared group/binding are preserved, without a vendor-specific registration protocol.
- `withAux`/`requiresStorage` are legacy layout flags; storage/compute must respect device capabilities.
- Built-in effect shaders (`builtin_effect_spec`) and host-deferred built-in shaders (`register_deferred_shader`, such as `globe-sphere`) compile their render pipelines lazily on first execution in `apply_with_encoder` instead of eagerly during `EffectPipeline::new`, while preserving pre-seeded `effect-lut` / `effect-lut-3d` metadata and `UnknownEffectShader` rejections.
- Multi-entry declarative program shaders sharing identical WGSL source reuse a cached `wgpu::ShaderModule` (`program_shader_modules`) that is pruned when replaced or released via `release_shader_program`, avoiding redundant WGSL parsing while ensuring rejected invalid modules are never retained. Fragment program render pipelines are cached per `(TextureFormat, opaque_color_only)` so `encode_program_render_pass_opaque` can draw directly into an opaque-black-cleared SDR target with `ColorWrites::COLOR` (preserving `alpha = 1.0`) without allocating RGBA16F compositing intermediates.
- `packedParams` takes precedence; otherwise scalars/vectors expand by uniform key lexicographic order, up to 40 f32 values, zero-padded or truncated if longer.
- `packedCalibration` is an opaque f32 block; non-empty takes precedence, while empty does not mask legacy `bindings.calibration`.
- compositor interprets pass resource IDs, namespaces, capture and readback; an ordinary effect chain is not a complete program executor.
- ReadbackSpec offset/size/bytesPerRow are caller-declared; plane or padding layout must not be inferred from algorithm names.

## Math and Resource Invariants

An ordinary effect chain requires at least one pass and runs sequentially through RGBA16F ping-pong, avoiding intermediate quantization to SDR.
Returned textures may still belong to shared ping-pong; callers retaining results across later executions must stabilize them, not merely clone the handle.
`begin_frame` resets uniform/storage cursors; multiple same-frame calls occupy distinct ranges to prevent queue staged writes overwriting earlier pass parameters.
Caches rebuild on dimension changes and buffers grow as needed; session release clears transient textures/LUTs and similar resources while retaining registered programs and long-lived execution facilities.
`apply` creates an encoder and submits; `apply_with_encoder` only encodes. External callers control submission order.
Built-in blur strength mapping, resolution scaling and repeated horizontal/vertical passes belong to this crate; hosts must not duplicate the formulas.

.cube requires a 3D table and may include a preceding 1D shaper; red changes fastest and each domain axis max must exceed min.
Parsing rejects invalid UTF-8, unknown directives, nonfinite data, incorrect line counts and similar errors; pure 1D LUT is unsupported.
GPU registration also checks the 3D texture limit; asset IDs and shader IDs are distinct, and a missing LUT does not silently become no effect. Built-in LUT pass selection is format-aware: PNG uses an auxiliary image URL, while Cube emits `effect-lut-3d` with a project asset reference for the host to materialize.

## Errors and Dependencies

`EffectsError` explicitly represents empty chains, unknown shaders, missing auxiliary storage/LUT, missing declared bindings/values and invalid programs.
Unsupported compute returns a capability error; underlying wgpu compilation/validation still requires host error scopes, and not every registration entry is guaranteed to return Result.
Depends on gpu/wgpu, bytemuck, serde/serde_json and thiserror; it does not depend upward on compositor or applications.
compositor owns named resources, taps, copy/clear, readback staging and result delivery.

## Inspection and Evidence

See [effects.rs](src/effects.rs) for public exports; wire types and inline round-trip tests are in [types.rs](src/types.rs), [program.rs](src/program.rs).
[pipeline.rs](src/pipeline.rs) provides execution, uniform packing and device storage-capability tests; [builtin.rs](src/builtin.rs) provides built-in mappings and tests.
[cube_lut.rs](src/cube_lut.rs) contains parse-error/table-data tests; [compositor call sites](../compositor/src/compositor.rs) show the distinction between programs and effect chains.
This local evidence does not prove all WGSL executes on target devices or real editor effects are correct.
This work did not run `cargo test -p effects`, shader validation or render smoke; only the body was translated, with no execution behavior changed.
