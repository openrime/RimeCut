---
id: rust-masks
type: module-design
status: draft
title: Mask Contours and Feathering Primitives
parent: rimecut-architecture
depends-on: [rust-gpu]
---

# Mask Outline and Feathering Primitives

## Purpose and Boundaries

This crate owns R8 matte outline extraction, GPU jump-flood distance fields and mask feathering; it does not own mask-editing UI, geometry rasterization or layer compositing.
Cross-layer resource compatibility follows [rimecut-architecture](../../../ARCHITECTURE.md); all GPU operations accept the caller's shared `GpuContext`.

## CPU Outline Contract

`alpha_outline_segments(data,width,height)` requires nonzero dimensions and `width × height == data.len()`; multiplication overflow is also an error.
R8 values `>=128` are covered and values below are empty; output is flattened line segments `[x1,y1,x2,y2]` in normalized coordinates.
It extracts pixel boundaries and merges contiguous collinear edges; it is neither marching-squares smoothed curves nor closed polygon ordering.
Holes and disconnected islands are retained; fully transparent matte returns an empty set, while invalid dimensions return a static error string.

## GPU Math and Resource Contracts

`SdfPipeline` runs JFA separately from inside/outside mask seeds and returns two seed-coordinate textures, not one float signed-distance texture.
Initialization reads the texture red channel: inside uses `>0.5`, outside `<0.5`; exactly 0.5 is a seed for neither side.
Seed coordinates are encoded into four channels by high/low bytes, with white as the no-seed sentinel; this storage is not arbitrary-precision distance data.
JFA propagates between ping/pong with descending power-of-two steps based on maximum dimensions; sampling is nearest to avoid corrupting the encoding through interpolation.
Feathering computes `distance_to_outside - distance_to_inside`, with positive values on the inside.
alpha is `smoothstep(-feather/2, feather/2, signed_distance)`; all four output RGBA channels have the same value.
`feather` uses the same units as pixel distance; callers ensure finite positive feather, valid dimensions and sampleable textures.
GPU APIs do not return Result or proactively validate feather/dimensions; CPU outline input validation must not be assumed at the GPU entry.
compositor uses feathering only when feather > 0; otherwise it uses/copies the original mask. Zero feather must not rely on degenerate smoothstep.

Layouts and vertex modules are created once per object while JFA/distance render pipelines compile lazily on first execution via `OnceLock`, and JFA scratch/output textures are created per call; per-frame zero allocation is not promised.
Ordinary methods create and submit their own encoder; `*_with_encoder` only encodes, leaving submission order and resource retention to callers.
Textures use the context render format rather than RGBA16F; hosts must also satisfy device format, encoding range and target-dimension constraints.

## Dependencies, Callers and Evidence

Depends on gpu/wgpu and bytemuck, not compositor, applications or concrete algorithm providers.
See [masks.rs](src/masks.rs) for public entries and [outline.rs](src/outline.rs) for complete CPU contract/tests.
Those tests cover fully covered outlines, holes/islands, the half-coverage threshold and malformed dimensions, not JFA accuracy.
[sdf.rs](src/sdf.rs), [feather.rs](src/feather.rs) and the [distance shader](src/shaders/jfa_distance.wgsl) evidence GPU mathematics and resources.
[compositor.rs](../compositor/src/compositor.rs) owns inversion and final layer/scene-effect application; see [rasterizer.rs](../compositor/src/rasterizer.rs) for geometry rasterization.
[WASM masks entry](../../wasm/src/masks.rs) owns canvas import/output and error conversion without adding browser dependencies to this crate.
This work did not run `cargo test -p masks`, GPU accuracy or real mask-surface verification; local math descriptions do not guarantee cross-backend visual consistency.
