// Ported from gl-transitions/polar_function.glsl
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
// u.params[0] = segments (default: 5)

const PI: f32 = 3.14159265359;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  
  var angle: f32 = atan2(uv.y - 0.5, uv.x - 0.5) - 0.5 * PI;
  var normalized: f32 = (angle + 1.5 * PI) * (2.0 * PI);
  
  var radius: f32 = (cos(f32(i32(u.params[0][0])) * angle) + 4.0) / 4.0;
  var difference: f32 = length(uv - vec2f(0.5, 0.5));
  
  var fromCol: vec4f = getFromColor(uv);
  var toCol: vec4f = getToColor(uv);
  if (difference > radius * u.progress) {
    return fromCol;
  } else {
    return toCol;
  }
}
