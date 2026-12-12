// Ported from gl-transitions/randomNoisex.glsl
// Author: towrabbit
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
fn random(st: vec2f) -> f32 {
    return fract(sin(dot(st.xy,vec2f(12.9898,78.233)))*43758.5453123);
}
@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var leftSide: vec4f = getFromColor(uv);
  var rightSide: vec4f = getToColor(uv);
  var uvz: f32 = floor(random(uv)+u.progress);
  return mix(leftSide,rightSide,uvz);
}
