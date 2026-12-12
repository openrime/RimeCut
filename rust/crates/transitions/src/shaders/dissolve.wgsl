// Ported from gl-transitions/dissolve.glsl
// Author: hjm1fb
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
// u.params[0..2] = uHotClr (default: vec3(0.9, 0.9, 0.2))
// u.params[3] = uIntensity (default: 1.0)
// u.params[4] = uLineWidth (default: 0.1)
// u.params[5] = uPow (default: 5.0)
// u.params[6..8] = uSpreadClr (default: vec3(1.0, 0.0, 0.0))

fn hash22(p: vec2f) -> vec2f {
  var pp: vec2f = vec2f(dot(p, vec2f(127.1, 311.7)), dot(p, vec2f(269.5, 183.3)));
  return -1.0 + 2.0 * fract(sin(pp) * 43758.5453123);
}

fn noise(p: vec2f) -> f32 {
  const K1: f32 = 0.366025404;
  const K2: f32 = 0.211324865;

  var i: vec2f = floor(p + (p.x + p.y) * K1);
  var a: vec2f = p - i + (i.x + i.y) * K2;
  var m: f32 = step(a.y, a.x);
  var o: vec2f = vec2f(m, 1.0 - m);
  var b: vec2f = a - o + K2;
  var c: vec2f = a - 1.0 + 2.0 * K2;
  var h: vec3f = max(0.5 - vec3f(dot(a, a), dot(b, b), dot(c, c)), vec3f(0.0));
  var n: vec3f = h * h * h * h * vec3f(dot(a, hash22(i + 0.0)), dot(b, hash22(i + o)), dot(c, hash22(i + 1.0)));
  return dot(n, vec3f(70.0));
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var fromColor: vec4f = getFromColor(uv);
  var toColor: vec4f = getToColor(uv);
  var outColor: vec4f;
  var burn: f32;
  burn = 0.5 + 0.5 * (0.299 * fromColor.r + 0.587 * fromColor.g + 0.114 * fromColor.b);

  var show: f32 = burn - u.progress;
  if (show < 0.001) {
    outColor = toColor;
  } else {
    var factor: f32 = 1.0 - smoothstep(0.0, u.params[1][0], show);
    var burnColor: vec3f = mix(vec3f(u.params[1][2], u.params[1][3], u.params[2][0]), vec3f(u.params[0][0], u.params[0][1], u.params[0][2]), factor);
    burnColor = pow(burnColor, vec3f(u.params[1][1])) * u.params[0][3];
    var finalRGB: vec3f = mix(fromColor.rgb, burnColor, factor * step(0.0001, u.progress));
    outColor = vec4f(finalRGB * fromColor.a, fromColor.a);
  }
  return outColor;
}
