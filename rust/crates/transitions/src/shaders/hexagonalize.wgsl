// Ported from gl-transitions/hexagonalize.glsl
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
// u.params[0] = horizontalHexagons (default: 20)
// u.params[1] = steps (default: 50)

struct Hexagon {
  q: f32,
  r: f32,
  s: f32,
}

fn createHexagon(q: f32, r: f32) -> Hexagon {
  var hex: Hexagon;
  hex.q = q;
  hex.r = r;
  hex.s = -q - r;
  return hex;
}

fn roundHexagon(hex: Hexagon) -> Hexagon {
  var q: f32 = floor(hex.q + 0.5);
  var r: f32 = floor(hex.r + 0.5);
  var s: f32 = floor(hex.s + 0.5);

  var deltaQ: f32 = abs(q - hex.q);
  var deltaR: f32 = abs(r - hex.r);
  var deltaS: f32 = abs(s - hex.s);

  if (deltaQ > deltaR && deltaQ > deltaS) {
    q = -r - s;
  }
  else if (deltaR > deltaS) {
    r = -q - s;
  }
  else {
    s = -q - r;
  }

  return createHexagon(q, r);
}

fn hexagonFromPoint(point_in: vec2f, size: f32) -> Hexagon {
  var point: vec2f = point_in;
  point.y /= u.ratio;
  point = (point - 0.5) / size;

  var q: f32 = (sqrt(3.0) / 3.0) * point.x + (-1.0 / 3.0) * point.y;
  var r: f32 = 0.0 * point.x + 2.0 / 3.0 * point.y;

  var hex: Hexagon = createHexagon(q, r);
  return roundHexagon(hex);
}

fn pointFromHexagon(hex: Hexagon, size: f32) -> vec2f {
  var x: f32 = (sqrt(3.0) * hex.q + (sqrt(3.0) / 2.0) * hex.r) * size + 0.5;
  var y: f32 = (0.0 * hex.q + (3.0 / 2.0) * hex.r) * size + 0.5;

  return vec2f(x, y * u.ratio);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;

  var dist: f32 = 2.0 * min(u.progress, 1.0 - u.progress);
  dist = select(dist, ceil(dist * f32(i32(u.params[0][1]))) / f32(i32(u.params[0][1])), i32(u.params[0][1]) > 0);

  var size: f32 = (sqrt(3.0) / 3.0) * dist / u.params[0][0];

  var point: vec2f = select(uv, pointFromHexagon(hexagonFromPoint(uv, size), size), dist > 0.0);

  return mix(getFromColor(point), getToColor(point), u.progress);
}
