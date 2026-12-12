// Ported from gl-transitions/PuzzleRight.glsl
// Author: JustKirillS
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
// u.params[0] = dividerWidth (default: 0.005)
// u.params[1] = pause (default: 0.1)
// u.params[2..3] = size (default: ivec2(4, 4))

// Ported from https://gist.github.com/JustKirillS/714f095318834f4d2375de872c53af1e

fn rand(co: vec2f) -> f32 {
  return fract(sin(dot(co, vec2f(12.9898, 78.233))) * 43758.5453);
}

fn getDelta(p: vec2f) -> f32 {
  var rectangleSize: vec2f = 1.0 / vec2f(vec2i(i32(u.params[0][2]), i32(u.params[0][3])));
  var rectanglePos: vec2f = floor(vec2f(vec2i(i32(u.params[0][2]), i32(u.params[0][3]))) * p);
  var top: f32 = rectangleSize.y * (rectanglePos.y + 1.0);
  var bottom: f32 = rectangleSize.y * rectanglePos.y;
  var left: f32 = rectangleSize.x * rectanglePos.x;
  var right: f32 = rectangleSize.x * (rectanglePos.x + 1.0);
  var minX: f32 = min(abs(p.x - left), abs(p.x - right));
  var minY: f32 = min(abs(p.y - top), abs(p.y - bottom));
  return min(minX, minY);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  if (u.progress < u.params[0][1]) {
    var currentProg: f32 = u.progress / u.params[0][1];
    var a: f32 = 1.0;
    if (getDelta(uv) < u.params[0][0]) { a = 1.0 - currentProg; }
    return mix(vec4f(0.0, 0.0, 0.0, 1.0), getFromColor(uv), a);
  } else if (u.progress < 1.0 - u.params[0][1]) {
    var currentProg: f32 = (u.progress - u.params[0][1]) / (1.0 - u.params[0][1] * 2.0);
    var rectanglePos: vec2f = floor(vec2f(vec2i(i32(u.params[0][2]), i32(u.params[0][3]))) * uv);
    var r: f32 = rand(rectanglePos) - 0.1;
    var cp: f32 = smoothstep(0.0, 1.0 - r, currentProg);
    var rectangleSize: f32 = 1.0 / f32(vec2i(i32(u.params[0][2]), i32(u.params[0][3])).x);
    var delta: f32 = rectanglePos.x * rectangleSize;
    var offset: f32 = rectangleSize / 2.0 + delta;
    var p: vec2f = uv;
    p.x = (p.x - offset) / abs(cp - 0.5) * 0.5 + offset;
    // Pre-sample textures before non-uniform control flow
    var a: vec4f = getFromColor(p);
    var b: vec4f = getToColor(p);
    if (getDelta(uv) < u.params[0][0]) {
      return vec4f(0.0, 0.0, 0.0, 1.0);
    }
    var s: f32 = step(abs(f32(vec2i(i32(u.params[0][2]), i32(u.params[0][3])).x) * (uv.x - delta) - 0.5), abs(cp - 0.5));
    return vec4f(mix(b, a, step(cp, 0.5)).rgb * s, 1.0);
  } else {
    var currentProg: f32 = (u.progress - 1.0 + u.params[0][1]) / u.params[0][1];
    var a: f32 = 1.0;
    if (getDelta(uv) < u.params[0][0]) { a = currentProg; }
    return mix(vec4f(0.0, 0.0, 0.0, 1.0), getToColor(uv), a);
  }
}
