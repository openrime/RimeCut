// Ported from gl-transitions/rotate_scale_fade.glsl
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
// u.params[0..3] = backColor (default: vec4(0.15, 0.15, 0.15, 1.0))
// u.params[4..5] = center (default: vec2(0.5, 0.5))
// u.params[6] = rotations (default: 1)
// u.params[7] = scale (default: 8)

const PI: f32 = 3.14159265359;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  
  var difference: vec2f = uv - vec2f(u.params[1][0], u.params[1][1]);
  var dir: vec2f = normalize(difference);
  var dist: f32 = length(difference);
  
  var angle: f32 = 2.0 * PI * u.params[1][2] * u.progress;
  
  var c: f32 = cos(angle);
  var s: f32 = sin(angle);
  
  var currentScale: f32 = mix(u.params[1][3], 1.0, 2.0 * abs(u.progress - 0.5));
  
  var rotatedDir: vec2f = vec2f(dir.x  * c - dir.y * s, dir.x * s + dir.y * c);
  var rotatedUv: vec2f = vec2f(u.params[1][0], u.params[1][1]) + rotatedDir * dist / currentScale;
  
  let from_col = getFromColor(rotatedUv);
  let to_col = getToColor(rotatedUv);

  if (rotatedUv.x < 0.0 || rotatedUv.x > 1.0 ||
      rotatedUv.y < 0.0 || rotatedUv.y > 1.0) {
    return vec4f(u.params[0][0], u.params[0][1], u.params[0][2], u.params[0][3]);
  }

  return mix(from_col, to_col, u.progress);
}
