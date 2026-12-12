// Ported from gl-transitions/swap.glsl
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
// u.params[0] = depth (default: 3.0)
// u.params[1] = perspective (default: 0.2)
// u.params[2] = reflection (default: 0.4)

const black: vec4f = vec4f(0.0, 0.0, 0.0, 1.0);
const boundMin: vec2f = vec2f(0.0, 0.0);
const boundMax: vec2f = vec2f(1.0, 1.0);

fn inBounds(p: vec2f) -> bool {
  return all(boundMin < p) && all(p < boundMax);
}

fn project(p: vec2f) -> vec2f {
  return p * vec2f(1.0, -1.2) + vec2f(0.0, -0.02);
}

fn bgColor(p: vec2f, pfr_in: vec2f, pto_in: vec2f) -> vec4f {
  var c: vec4f = black;
  var pfr: vec2f = project(pfr_in);
  var fromC: vec4f = getFromColor(pfr);
  if (inBounds(pfr)) {
    c += mix(black, fromC, u.params[0][2] * mix(1.0, 0.0, pfr.y));
  }
  var pto: vec2f = project(pto_in);
  var toC: vec4f = getToColor(pto);
  if (inBounds(pto)) {
    c += mix(black, toC, u.params[0][2] * mix(1.0, 0.0, pto.y));
  }
  return c;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var pfr: vec2f = vec2f(-1.0);
  var pto: vec2f = vec2f(-1.0);

  var size: f32 = mix(1.0, u.params[0][0], u.progress);
  var persp: f32 = u.params[0][1] * u.progress;
  pfr = (p + vec2f(-0.0, -0.5)) * vec2f(size/(1.0-u.params[0][1]*u.progress), size/(1.0-size*persp*p.x)) + vec2f(0.0, 0.5);

  size = mix(1.0, u.params[0][0], 1.0-u.progress);
  persp = u.params[0][1] * (1.0-u.progress);
  pto = (p + vec2f(-1.0, -0.5)) * vec2f(size/(1.0-u.params[0][1]*(1.0-u.progress)), size/(1.0-size*persp*(0.5-p.x))) + vec2f(1.0, 0.5);

  // Sample all textures unconditionally to avoid non-uniform control flow
  let fromPfr = getFromColor(pfr);
  let toPto = getToColor(pto);
  let bg = bgColor(p, pfr, pto);

  let pfrIn = inBounds(pfr);
  let ptoIn = inBounds(pto);

  if (u.progress < 0.5) {
    if (pfrIn) {
      return fromPfr;
    }
    if (ptoIn) {
      return toPto;
    }
  }
  if (ptoIn) {
    return toPto;
  }
  if (pfrIn) {
    return fromPfr;
  }
  return bg;
}
