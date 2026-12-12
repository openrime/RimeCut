// Ported from gl-transitions/randomsquares.glsl
// Author: gre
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
// Params mapping (sorted alphabetically):
// u.params[0..1] = size (default: ivec2(10, 10))
// u.params[2] = smoothness (default: 0.5)

fn rand(co: vec2f) -> f32 {
  return fract(sin(dot(co.xy ,vec2f(12.9898,78.233))) * 43758.5453);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var r: f32 = rand(floor(vec2f(vec2i(i32(u.params[0][0]), i32(u.params[0][1]))) * p));
  var m: f32 = smoothstep(0.0, -u.params[0][2], r - (u.progress * (1.0 + u.params[0][2])));
  return mix(getFromColor(p), getToColor(p), m);
}
