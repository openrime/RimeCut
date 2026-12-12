// Ported from gl-transitions/x_axis_translation.glsl
// Author: lizhongjian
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
@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var newUV: vec2f = uv;
  newUV.x -= u.progress;

  // Hoist all texture samples before non-uniform control flow
  var fromNewUV: vec4f = getFromColor(newUV);
  var fromUV: vec4f = getFromColor(uv);
  var toUV: vec4f = getToColor(uv);

  if(uv.x >= u.progress)
  {
    return fromNewUV;
  }

  return mix(fromUV, toUV, u.progress);
}
