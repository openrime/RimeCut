// Ported from gl-transitions/splitSlideInHorizontal.glsl
// Author: OllyOllyOlly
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
// u.params[0] = reverse (default: false)

const boundMin: vec2f = vec2f(0.0, 0.0);
const boundMax: vec2f = vec2f(1.0, 1.0);

fn inBounds(p: vec2f) -> bool {
  return all(boundMin < p) && all(p < boundMax);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var modifier: f32 = select(1.0, -1.0, (u.params[0][0] > 0.5));
  var toP: vec2f = select(
    vec2f((uv.x + (u.progress * modifier)) - modifier, uv.y),
    vec2f((uv.x - (u.progress * modifier)) + modifier, uv.y),
    uv.y > 0.5);

  var fromP: vec2f = uv;

  return select(getFromColor(fromP), getToColor(toP), inBounds(toP));
}
