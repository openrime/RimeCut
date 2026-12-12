// Ported from gl-transitions/Overexposure.glsl
// Author: Ben Zhang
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
// u.params[0] = strength (default: 0.6)

const PI: f32 = 3.141592653589793;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var fromColor: vec4f = getFromColor(uv);
  var toColor: vec4f = getToColor(uv);

  // Multipliers
  var from_m: f32 = 1.0 - u.progress + sin(PI * u.progress) * u.params[0][0];
  var to_m: f32 = u.progress + sin(PI * u.progress) * u.params[0][0];

  return vec4f(
    fromColor.r * fromColor.a * from_m + toColor.r * toColor.a * to_m,
    fromColor.g * fromColor.a * from_m + toColor.g * toColor.a * to_m,
    fromColor.b * fromColor.a * from_m + toColor.b * toColor.a * to_m,
    mix(fromColor.a, toColor.a, u.progress)
  );
}
