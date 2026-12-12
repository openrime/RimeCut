// Ported from gl-transitions/mosaic_transition.glsl
// Author: YueDev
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
// u.params[0] = mosaicNum (default: 10.0)

fn getMosaicUV(uv: vec2f) -> vec2f {
  var mosaicWidth: f32 = 2.0 / u.params[0][0] * min(u.progress, 1.0 - u.progress);
  var mX: f32 = floor(uv.x / mosaicWidth) + 0.5;
  var mY: f32 = floor(uv.y / mosaicWidth) + 0.5;
  return vec2f(mX * mosaicWidth, mY * mosaicWidth);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var mosaicUV: vec2f = select(getMosaicUV(uv), uv, min(u.progress, 1.0 - u.progress) == 0.0);
  return mix(getFromColor(mosaicUV), getToColor(mosaicUV), u.progress * u.progress);
}
