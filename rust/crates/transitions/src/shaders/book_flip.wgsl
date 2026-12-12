// Ported from gl-transitions/BookFlip.glsl
// Author: hong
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
fn skewRight(p: vec2f) -> vec2f {
  var skewX: f32 = (p.x - u.progress)/(0.5 - u.progress) * 0.5;
  var skewY: f32 =  (p.y - 0.5)/(0.5 + u.progress * (p.x - 0.5) / 0.5)* 0.5  + 0.5;
  return vec2f(skewX, skewY);
}

fn skewLeft(p: vec2f) -> vec2f {
  var skewX: f32 = (p.x - 0.5)/(u.progress - 0.5) * 0.5 + 0.5;
  var skewY: f32 = (p.y - 0.5) / (0.5 + (1.0 - u.progress ) * (0.5 - p.x) / 0.5) * 0.5  + 0.5;
  return vec2f(skewX, skewY);
}

fn addShade() -> vec4f {
  var shadeVal: f32 =  max(0.7, abs(u.progress - 0.5) * 2.0);
  return vec4f(vec3f(shadeVal ), 1.0);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var pr: f32 = step(1.0 - u.progress, p.x);

  // Hoist all texture samples outside non-uniform control flow
  let fromP = getFromColor(p);
  let toP = getToColor(p);
  let toSkewLeft = getToColor(skewLeft(p));
  let fromSkewRight = getFromColor(skewRight(p));
  let shade = addShade();

  if (p.x < 0.5) {
    return mix(fromP, toSkewLeft * shade, pr);
  } else {
    return mix(fromSkewRight * shade, toP, pr);
  }
}
