// Ported from gl-transitions/multiply_blend.glsl
// Author: Fernando Kuteken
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
fn blend(a: vec4f, b: vec4f) -> vec4f {
  return a * b;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  
  var blended: vec4f = blend(getFromColor(uv), getToColor(uv));
  
  if (u.progress < 0.5) {
    return mix(getFromColor(uv), blended, 2.0 * u.progress);
  } else {
    return mix(blended, getToColor(uv), 2.0 * u.progress - 1.0);
  }
}
