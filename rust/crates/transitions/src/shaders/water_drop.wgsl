// Ported from gl-transitions/WaterDrop.glsl
// Author: Paweł Płóciennik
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
// u.params[0] = amplitude (default: 30)
// u.params[1] = speed (default: 30)

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var dir: vec2f = p - vec2f(0.5);
  var dist: f32 = length(dir);

  var offset: vec2f = dir * sin(dist * u.params[0][0] - u.progress * u.params[0][1]);

  // Sample all textures unconditionally to avoid non-uniform control flow
  let fromP = getFromColor(p);
  let fromPOffset = getFromColor(p + offset);
  let toP = getToColor(p);

  if (dist > u.progress) {
    return mix(fromP, toP, u.progress);
  } else {
    return mix(fromPOffset, toP, u.progress);
  }
}
