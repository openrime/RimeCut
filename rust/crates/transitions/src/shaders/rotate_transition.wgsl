// Ported from gl-transitions/rotateTransition.glsl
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
const PI: f32 = 3.1415926;

fn rotate2D(uv: vec2f, angle: f32) -> vec2f {
  return uv * mat2x2f(cos(angle), -sin(angle), sin(angle), cos(angle));
}
@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;

  var p: vec2f = fract(rotate2D(uv - 0.5, u.progress * PI * 2.0) + 0.5);

  return mix(
    getFromColor(p),
    getToColor(p),
    u.progress
  );
}
