// Ported from gl-transitions/squareswire.glsl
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
// u.params[0..1] = direction (default: vec2(1.0, -0.5))
// u.params[2] = smoothness (default: 1.6)
// u.params[3..4] = squares (default: ivec2(10,10))

const center: vec2f = vec2f(0.5, 0.5);
@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var v: vec2f = normalize(vec2f(u.params[0][0], u.params[0][1]));
  v /= abs(v.x)+abs(v.y);
  var d: f32 = v.x * center.x + v.y * center.y;
  var offset: f32 = u.params[0][2];
  var pr: f32 = smoothstep(-offset, 0.0, v.x * p.x + v.y * p.y - (d-0.5+u.progress*(1.0+offset)));
  var squarep: vec2f = fract(p*vec2f(vec2i(i32(u.params[0][3]), i32(u.params[1][0]))));
  var squaremin: vec2f = vec2f(pr/2.0);
  var squaremax: vec2f = vec2f(1.0 - pr/2.0);
  var a: f32 = (1.0 - step(u.progress, 0.0)) * step(squaremin.x, squarep.x) * step(squaremin.y, squarep.y) * step(squarep.x, squaremax.x) * step(squarep.y, squaremax.y);
  return mix(getFromColor(p), getToColor(p), a);
}
