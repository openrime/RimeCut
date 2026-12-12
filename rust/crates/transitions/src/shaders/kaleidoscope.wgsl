// Ported from gl-transitions/kaleidoscope.glsl
// Author: nwoeanhinnogaehr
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
// u.params[0] = angle (default: 1.0)
// u.params[1] = power (default: 1.5)
// u.params[2] = speed (default: 1.0)

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn glsl_mod2(x: vec2f, y: vec2f) -> vec2f {
    return x - y * floor(x / y);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var p: vec2f = uv.xy / vec2f(1.0).xy;
  var q: vec2f = p;
  var t: f32 = pow(u.progress, u.params[0][1])*u.params[0][2];
  p = p -0.5;
  for (var i: i32 = 0; i < 7; i++) {
    p = vec2f(sin(t)*p.x + cos(t)*p.y, sin(t)*p.y - cos(t)*p.x);
    t += u.params[0][0];
    p = abs(glsl_mod2(p, vec2f(2.0)) - vec2f(1.0));
  }
  p = abs(glsl_mod2(p, vec2f(1.0)));

  // Hoist all texture samples before non-uniform control flow
  var fromQ: vec4f = getFromColor(q);
  var toQ: vec4f = getToColor(q);
  var fromP: vec4f = getFromColor(p);
  var toP: vec4f = getToColor(p);

  return mix(
    mix(fromQ, toQ, u.progress),
    mix(fromP, toP, u.progress), 1.0 - 2.0*abs(u.progress - 0.5));
}
