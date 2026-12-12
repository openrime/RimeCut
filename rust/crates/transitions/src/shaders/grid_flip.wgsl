// Ported from gl-transitions/GridFlip.glsl
// Author: TimDonselaar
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
// u.params[0..3] = bgcolor (default: vec4(0.0, 0.0, 0.0, 1.0))
// u.params[4] = dividerWidth (default: 0.05)
// u.params[5] = pause (default: 0.1)
// u.params[6] = randomness (default: 0.1)
// u.params[7..8] = size (default: ivec2(4))
// WARNING: More than 8 param slots needed!

// ported by gre from https://gist.github.com/TimDonselaar/9bcd1c4b5934ba60087bdb55c2ea92e5


fn rand(co: vec2f) -> f32 {
  return fract(sin(dot(co.xy ,vec2f(12.9898,78.233))) * 43758.5453);
}

fn getDelta(p: vec2f) -> f32 {
  var rectanglePos: vec2f = floor(vec2f(vec2i(i32(u.params[1][3]), i32(u.params[2][0]))) * p);
  var rectangleSize: vec2f = vec2f(1.0 / vec2f(vec2i(i32(u.params[1][3]), i32(u.params[2][0]))).x, 1.0 / vec2f(vec2i(i32(u.params[1][3]), i32(u.params[2][0]))).y);
  var top: f32 = rectangleSize.y * (rectanglePos.y + 1.0);
  var bottom: f32 = rectangleSize.y * rectanglePos.y;
  var left: f32 = rectangleSize.x * rectanglePos.x;
  var right: f32 = rectangleSize.x * (rectanglePos.x + 1.0);
  var minX: f32 = min(abs(p.x - left), abs(p.x - right));
  var minY: f32 = min(abs(p.y - top), abs(p.y - bottom));
  return min(minX, minY);
}

fn getDividerSize() -> f32 {
  var rectangleSize: vec2f = vec2f(1.0 / vec2f(vec2i(i32(u.params[1][3]), i32(u.params[2][0]))).x, 1.0 / vec2f(vec2i(i32(u.params[1][3]), i32(u.params[2][0]))).y);
  return min(rectangleSize.x, rectangleSize.y) * u.params[1][0];
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    var p = input.uv;

  var q: vec2f = p;
  var rectanglePos: vec2f = floor(vec2f(vec2i(i32(u.params[1][3]), i32(u.params[2][0]))) * q);
  var r: f32 = rand(rectanglePos) - u.params[1][2];
  var currentProgMid: f32 = (u.progress - u.params[1][1]) / (1.0 - u.params[1][1] * 2.0);
  var cp: f32 = smoothstep(0.0, 1.0 - r, currentProgMid);
  var rectangleSizeX: f32 = 1.0 / vec2f(vec2i(i32(u.params[1][3]), i32(u.params[2][0]))).x;
  var delta: f32 = rectanglePos.x * rectangleSizeX;
  var offset: f32 = rectangleSizeX / 2.0 + delta;
  var pFlipped: vec2f = vec2f((p.x - offset)/abs(cp - 0.5)*0.5 + offset, p.y);

  // Hoist all texture samples before non-uniform control flow
  var fromColor: vec4f = getFromColor(p);
  var toColor: vec4f = getToColor(p);
  var fromColorFlipped: vec4f = getFromColor(pFlipped);
  var toColorFlipped: vec4f = getToColor(pFlipped);

  let bgcolor = vec4f(u.params[0][0], u.params[0][1], u.params[0][2], u.params[0][3]);

  if(u.progress < u.params[1][1]) {
    var currentProg: f32 = u.progress / u.params[1][1];
    var a: f32 = 1.0;
    if(getDelta(p) < getDividerSize()) {
      a = 1.0 - currentProg;
    }
    return mix(bgcolor, fromColor, a);
  }
  else if(u.progress < 1.0 - u.params[1][1]){
    if(getDelta(p) < getDividerSize()) {
      return bgcolor;
    } else {
      var s: f32 = step(abs(vec2f(vec2i(i32(u.params[1][3]), i32(u.params[2][0]))).x * (q.x - delta) - 0.5), abs(cp - 0.5));
      return mix(bgcolor, mix(toColorFlipped, fromColorFlipped, step(cp, 0.5)), s);
    }
  }
  else {
    var currentProg: f32 = (u.progress - 1.0 + u.params[1][1]) / u.params[1][1];
    var a: f32 = 1.0;
    if(getDelta(p) < getDividerSize()) {
      a = currentProg;
    }
    return mix(bgcolor, toColor, a);
  }
}
