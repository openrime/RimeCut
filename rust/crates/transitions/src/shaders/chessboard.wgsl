// Ported from gl-transitions/chessboard.glsl
// Author: lql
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
// u.params[0] = grid_num (default: 10.0)

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    var st: vec2f = uv * u.params[0][0];
    var idx: vec2f = floor(st);
    var grid: vec2f = fract(st);

    var a: vec4f = getFromColor(uv);
    var b: vec4f = getToColor(uv);

    var checker: f32 = glsl_mod(idx.x + idx.y, 2.0);
    var mixFactor: f32;

    if (u.progress <= 0.5) {
        mixFactor = select(0.0, step(grid.x, u.progress * 2.0), (checker > 0.5));
    } else {
        mixFactor = select(step(grid.x, (u.progress - 0.5) * 2.0), 1.0, (checker < 0.5));
    }

    return mix(a, b, mixFactor);
}
