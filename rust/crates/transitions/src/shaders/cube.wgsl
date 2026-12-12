// Ported from gl-transitions/cube.glsl
// Author: gre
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
// u.params[0] = floating (default: 3.0)
// u.params[1] = persp (default: 0.7)
// u.params[2] = reflection (default: 0.4)
// u.params[3] = unzoom (default: 0.3)

fn project(p: vec2f) -> vec2f {
  return p * vec2f(1.0, -1.2) + vec2f(0.0, -u.params[0][0]/100.0);
}

fn inBounds(p: vec2f) -> bool {
  return all(vec2f(0.0) < p) && all(p < vec2f(1.0));
}

fn bgColor(p: vec2f, pfr_in: vec2f, pto_in: vec2f, fromC: vec4f, toC: vec4f) -> vec4f {
  var c: vec4f = vec4f(0.0, 0.0, 0.0, 1.0);
  var pfr: vec2f = project(pfr_in);
  var pto: vec2f = project(pto_in);
  if (inBounds(pfr)) {
    c += mix(vec4f(0.0), fromC, u.params[0][2] * mix(1.0, 0.0, pfr.y));
  }
  if (inBounds(pto)) {
    c += mix(vec4f(0.0), toC, u.params[0][2] * mix(1.0, 0.0, pto.y));
  }
  return c;
}

fn xskew(p: vec2f, persp: f32, center: f32) -> vec2f {
  var x: f32 = mix(p.x, 1.0-p.x, center);
  return (
    (
      vec2f( x, (p.y - 0.5*(1.0-persp) * x) / (1.0+(persp-1.0)*x) )
      - vec2f(0.5-distance(center, 0.5), 0.0)
    )
    * vec2f(0.5 / distance(center, 0.5) * (select(-1.0, 1.0, center<0.5)), 1.0)
    + vec2f(select(1.0, 0.0, center<0.5), 0.0)
  );
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let op = input.uv;
  var uz: f32 = u.params[0][3] * 2.0*(0.5-distance(0.5, u.progress));
  var p: vec2f = -uz*0.5+(1.0+uz) * op;
  var fromP: vec2f = xskew(
    (p - vec2f(u.progress, 0.0)) / vec2f(1.0-u.progress, 1.0),
    1.0-mix(u.progress, 0.0, u.params[0][1]),
    0.0
  );
  var toP: vec2f = xskew(
    p / vec2f(u.progress, 1.0),
    mix(pow(u.progress, 2.0), 1.0, u.params[0][1]),
    1.0
  );
  // Hoist all texture samples outside non-uniform control flow
  var fromCol: vec4f = getFromColor(fromP);
  var toCol: vec4f = getToColor(toP);
  // Pre-sample for bgColor's projected coordinates
  var fromProjCol: vec4f = getFromColor(project(fromP));
  var toProjCol: vec4f = getToColor(project(toP));

  if (inBounds(fromP)) {
    return fromCol;
  }
  else if (inBounds(toP)) {
    return toCol;
  }
  return bgColor(op, fromP, toP, fromProjCol, toProjCol);
}
