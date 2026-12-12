// Ported from gl-transitions/pixelize.glsl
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
// u.params[0..1] = squaresMin (default: ivec2(20))
// u.params[2] = steps (default: 50)

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    var d: f32 = min(u.progress, 1.0 - u.progress);
    var dist: f32 = select(d, ceil(d * f32(i32(u.params[0][2]))) / f32(i32(u.params[0][2])), i32(u.params[0][2]) > 0);
    var squareSize: vec2f = 2.0 * dist / vec2f(f32(i32(u.params[0][0])), f32(i32(u.params[0][1])));
  var p: vec2f = select(uv, (floor(uv / squareSize) + 0.5) * squareSize, dist > 0.0);
  return mix(getFromColor(p), getToColor(p), u.progress);
}
