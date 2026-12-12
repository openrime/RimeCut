// Ported from gl-transitions/AdvancedMosaic.glsl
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
// u.params[0] = pixelSize (default: 50.0)

// Ported from https://gist.github.com/corporateshark/21d2fdd24c706952dc8c

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var T: f32 = u.progress;
  var half_: f32 = 0.5;
  var size: f32 = select(mix(u.params[0][0], 1.0, (T - half_) / half_), mix(1.0, u.params[0][0], T / half_), T < half_);
  var D: f32 = size * 0.005;
  // Remap UV to center the mosaic pattern
  var UV: vec2f = (uv - 0.5) / D;
  var coord: vec2f = clamp(D * (ceil(UV - 0.5)) + 0.5, vec2f(0.0), vec2f(1.0));
  var C0: vec4f = getFromColor(coord);
  var C1: vec4f = getToColor(coord);
  return mix(C0, C1, T);
}
