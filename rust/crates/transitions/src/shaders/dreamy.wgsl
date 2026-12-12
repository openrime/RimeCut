// Ported from gl-transitions/Dreamy.glsl
// Author: mikolalysenko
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
fn offset(progress_val: f32, x: f32, theta: f32) -> vec2f {
  var phase: f32 = progress_val*progress_val + progress_val + theta;
  var shifty: f32 = 0.03*progress_val*cos(10.0*(progress_val+x));
  return vec2f(0, shifty);
}
@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  return mix(getFromColor(p + offset(u.progress, p.x, 0.0)), getToColor(p + offset(1.0-u.progress, p.x, 3.14)), u.progress);
}
