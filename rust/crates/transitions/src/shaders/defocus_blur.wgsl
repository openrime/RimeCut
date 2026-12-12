// Ported from gl-transitions/DefocusBlur.glsl
// Author: Sergey Kosarevsky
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
// u.params[0] = blurSize (default: 0.02)

// Ported from https://gist.github.com/corporateshark/b9f8e5675c647e615419

// 12-tap Poisson disk
// https://github.com/spite/Wagner/blob/master/fragment-shaders/poisson-disc-blur-fs.glsl

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var T: f32 = u.progress;
  var half_: f32 = 0.5;
  var D: f32 = select(mix(u.params[0][0], 0.0, (T - half_) / half_), mix(0.0, u.params[0][0], T / half_), T < half_);
  var C0: vec4f = getFromColor(uv);
  var C1: vec4f = getToColor(uv);
  C0 += getFromColor(vec2f(-0.326, -0.406) * D + uv);
  C1 += getToColor(vec2f(-0.326, -0.406) * D + uv);
  C0 += getFromColor(vec2f(-0.840, -0.074) * D + uv);
  C1 += getToColor(vec2f(-0.840, -0.074) * D + uv);
  C0 += getFromColor(vec2f(-0.696,  0.457) * D + uv);
  C1 += getToColor(vec2f(-0.696,  0.457) * D + uv);
  C0 += getFromColor(vec2f(-0.203,  0.621) * D + uv);
  C1 += getToColor(vec2f(-0.203,  0.621) * D + uv);
  C0 += getFromColor(vec2f( 0.962, -0.195) * D + uv);
  C1 += getToColor(vec2f( 0.962, -0.195) * D + uv);
  C0 += getFromColor(vec2f( 0.473, -0.480) * D + uv);
  C1 += getToColor(vec2f( 0.473, -0.480) * D + uv);
  C0 += getFromColor(vec2f( 0.519,  0.767) * D + uv);
  C1 += getToColor(vec2f( 0.519,  0.767) * D + uv);
  C0 += getFromColor(vec2f( 0.185, -0.893) * D + uv);
  C1 += getToColor(vec2f( 0.185, -0.893) * D + uv);
  C0 += getFromColor(vec2f( 0.507,  0.064) * D + uv);
  C1 += getToColor(vec2f( 0.507,  0.064) * D + uv);
  C0 += getFromColor(vec2f( 0.896,  0.412) * D + uv);
  C1 += getToColor(vec2f( 0.896,  0.412) * D + uv);
  C0 += getFromColor(vec2f(-0.322, -0.933) * D + uv);
  C1 += getToColor(vec2f(-0.322, -0.933) * D + uv);
  C0 += getFromColor(vec2f(-0.792, -0.598) * D + uv);
  C1 += getToColor(vec2f(-0.792, -0.598) * D + uv);
  C0 /= 13.0;
  C1 /= 13.0;
  return mix(C0, C1, T);
}
