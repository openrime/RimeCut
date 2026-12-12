// Ported from gl-transitions/StarWipe.glsl
// Author: Ben Lucas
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
// u.params[0..3] = border_color (default: vec4(1.0))
// u.params[4] = border_thickness (default: 0.01)
// u.params[5..6] = star_center (default: vec2(0.5))
// u.params[7] = star_rotation (default: 0.75)

const PI: f32 = 3.141592653589793;
const STAR_ANGLE: f32 = 1.2566370614359172;

fn rotate(v: vec2f, theta: f32) -> vec2f {
    var cosTheta: f32 = cos(theta);
    var sinTheta: f32 = sin(theta);

    return vec2f(
        cosTheta * v.x - sinTheta * v.y,
        sinTheta * v.x + cosTheta * v.y
    );
}

fn inStar(uv: vec2f, center: vec2f, radius: f32) -> bool {
  var uv_centered: vec2f = uv - center;
  uv_centered = rotate(uv_centered, u.params[1][3] * STAR_ANGLE);
  var theta: f32 = atan2(uv_centered.y, uv_centered.x) + PI;

  var uv_rotated: vec2f = rotate(uv_centered, -STAR_ANGLE * (floor(theta / STAR_ANGLE) + 0.5));

  var slope: f32 = 0.3;
  if(uv_rotated.y > 0.0){
      return (radius + uv_rotated.x * slope > uv_rotated.y);
  } else {
     return (-radius - uv_rotated.x * slope < uv_rotated.y);
  }
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;

  // Hoist all texture samples before non-uniform control flow
  var fromColor: vec4f = getFromColor(uv);
  var toColor: vec4f = getToColor(uv);

  var progressScaled: f32 = (2.0 * u.params[1][0] + 1.0) * u.progress - u.params[1][0];
  if(inStar(uv, vec2f(u.params[1][1], u.params[1][2]), progressScaled)){
    return toColor;
  } else if(inStar(uv, vec2f(u.params[1][1], u.params[1][2]), progressScaled+u.params[1][0])){
    return vec4f(u.params[0][0], u.params[0][1], u.params[0][2], u.params[0][3]);
  } else {
    return fromColor;
  }
}
