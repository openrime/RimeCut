// Ported from gl-transitions/scale-in.glsl
// Author: haiyoucuv
// License: MIT

struct TransitionUniforms {
    resolution: vec2f,
    progress: f32,
    ratio: f32,
    params: array<vec4f, 4>,
}

struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
}

@group(0) @binding(0) var<uniform> u: TransitionUniforms;
@group(1) @binding(0) var from_tex: texture_2d<f32>;
@group(1) @binding(1) var to_tex: texture_2d<f32>;
@group(1) @binding(2) var tex_sampler: sampler;

fn getFromColor(uv: vec2f) -> vec4f {
    return textureSample(from_tex, tex_sampler, uv);
}

fn getToColor(uv: vec2f) -> vec4f {
    return textureSample(to_tex, tex_sampler, uv);
}
fn scale(uv: vec2f) -> vec4f {
    var scaled_uv: vec2f = 0.5 + (uv - 0.5) * u.progress;
    return getToColor(scaled_uv);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  return mix(
    getFromColor(uv),
    scale(uv),
    u.progress
  );
}
