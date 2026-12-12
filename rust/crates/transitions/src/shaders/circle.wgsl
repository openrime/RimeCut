// Ported from gl-transitions/circle.glsl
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
// Params mapping (sorted alphabetically):
// u.params[0..2] = backColor (default: vec3(0.1, 0.1, 0.1))
// u.params[3..4] = center (default: vec2(0.5, 0.5))

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;

  // Hoist all texture samples outside non-uniform control flow
  let fromC = getFromColor(uv);
  let toC = getToColor(uv);

  var distance: f32 = length(uv - vec2f(u.params[0][3], u.params[1][0]));
  var radius: f32 = sqrt(8.0) * abs(u.progress - 0.5);

  if (distance > radius) {
    return vec4f(vec3f(u.params[0][0], u.params[0][1], u.params[0][2]), 1.0);
  }
  else {
    if (u.progress < 0.5) { return fromC; }
    else { return toC; }
  }
}
