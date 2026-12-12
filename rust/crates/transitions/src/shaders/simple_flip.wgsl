// Ported from gl-transitions/SimpleFlip.glsl
// Author: nwoeanhinnogaehr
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
// Ported from https://gist.github.com/nwoeanhinnogaehr/408045772d255df97520

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    var uv = input.uv;
  var q: vec2f = uv;
  uv.x = (uv.x - 0.5) / abs(u.progress - 0.5) * 0.5 + 0.5;
  var a: vec4f = getFromColor(uv);
  var b: vec4f = getToColor(uv);
  return vec4f(mix(a, b, step(0.5, u.progress)).rgb * step(abs(q.x - 0.5), abs(u.progress - 0.5)), 1.0);
}
