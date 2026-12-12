// Ported from gl-transitions/BowTieHorizontal.glsl
// Author: huynx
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
const bottom_left: vec2f = vec2f(0.0, 1.0);
const bottom_right: vec2f = vec2f(1.0, 1.0);
const top_left: vec2f = vec2f(0.0, 0.0);
const top_right: vec2f = vec2f(1.0, 0.0);
const center: vec2f = vec2f(0.5, 0.5);

fn check(p1: vec2f, p2: vec2f, p3: vec2f) -> f32 {
  return (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
}

fn PointInTriangle(pt: vec2f, p1: vec2f, p2: vec2f, p3: vec2f) -> bool {
    var b1: bool = check(pt, p1, p2) < 0.0;
    var b2: bool = check(pt, p2, p3) < 0.0;
    var b3: bool = check(pt, p3, p1) < 0.0;
    return ((b1 == b2) && (b2 == b3));
}

fn in_left_triangle(p: vec2f) -> bool {
  var vertex1: vec2f = vec2f(u.progress, 0.5);
  var vertex2: vec2f = vec2f(0.0, 0.5-u.progress);
  var vertex3: vec2f = vec2f(0.0, 0.5+u.progress);
  if (PointInTriangle(p, vertex1, vertex2, vertex3))
  {
    return true;
  }
  return false;
}

fn in_right_triangle(p: vec2f) -> bool {
  var vertex1: vec2f = vec2f(1.0-u.progress, 0.5);
  var vertex2: vec2f = vec2f(1.0, 0.5-u.progress);
  var vertex3: vec2f = vec2f(1.0, 0.5+u.progress);
  if (PointInTriangle(p, vertex1, vertex2, vertex3))
  {
    return true;
  }
  return false;
}

fn blur_edge(bot1: vec2f, bot2: vec2f, top: vec2f, testPt: vec2f) -> f32 {
  var lineDir: vec2f = bot1 - top;
  var perpDir: vec2f = vec2f(lineDir.y, -lineDir.x);
  var dirToPt1: vec2f = bot1 - testPt;
  var dist1: f32 = abs(dot(normalize(perpDir), dirToPt1));

  lineDir = bot2 - top;
  perpDir = vec2f(lineDir.y, -lineDir.x);
  dirToPt1 = bot2 - testPt;
  var min_dist: f32 = min(abs(dot(normalize(perpDir), dirToPt1)), dist1);

  if (min_dist < 0.005) {
    return min_dist / 0.005;
  }
  else  {
    return 1.0;
  }
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;

  // Hoist all texture samples outside non-uniform control flow
  let fromC = getFromColor(uv);
  let toC = getToColor(uv);

  if (in_left_triangle(uv))
  {
    if (u.progress < 0.1)
    {
      return fromC;
    }
    if (uv.x < 0.5)
    {
      var vertex1: vec2f = vec2f(u.progress, 0.5);
      var vertex2: vec2f = vec2f(0.0, 0.5-u.progress);
      var vertex3: vec2f = vec2f(0.0, 0.5+u.progress);
      return mix(
        fromC,
        toC,
        blur_edge(vertex2, vertex3, vertex1, uv)
      );
    }
    else
    {
      if (u.progress > 0.0)
      {
        return toC;
      }
      else
      {
        return fromC;
      }
    }
  }
  else if (in_right_triangle(uv))
  {
    if (uv.x >= 0.5)
    {
      var vertex1: vec2f = vec2f(1.0-u.progress, 0.5);
      var vertex2: vec2f = vec2f(1.0, 0.5-u.progress);
      var vertex3: vec2f = vec2f(1.0, 0.5+u.progress);
      return mix(
        fromC,
        toC,
        blur_edge(vertex2, vertex3, vertex1, uv)
      );
    }
    else
    {
      return fromC;
    }
  }
  else {
    return fromC;
  }
}
