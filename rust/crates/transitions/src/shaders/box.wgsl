// Ported from gl-transitions/Box.glsl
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
// u.params[0] = location (default: 0)
// u.params[1] = rectIn (default: 1)

// center:0, left_top:1, left_bottom:2, right_top:3, right_bottom:4

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    var p: f32 = select(u.progress, 1.0 - u.progress, i32(u.params[0][1]) == 1);
    var x1: f32;
    var y1: f32;
    var x2: f32;
    var y2: f32;

    var loc: i32 = i32(u.params[0][0]);
    if (loc == 0) {
        x1 = 0.5 * (1.0 - p);
        y1 = x1;
        x2 = 1.0 - x1;
        y2 = x2;
    } else {
        x1 = select(1.0 - p, 0.0, (loc == 1 || loc == 2));
        y1 = select(0.0, 1.0 - p, (loc == 1 || loc == 3));
        x2 = select(1.0, p, (loc == 1 || loc == 2));
        y2 = select(p, 1.0, (loc == 1 || loc == 3));
    }

    var in_rect: f32 = step(x1, uv.x) * step(uv.x, x2) * step(y1, uv.y) * step(uv.y, y2);
    in_rect = select(in_rect, 1.0 - in_rect, i32(u.params[0][1]) == 1);

    return mix(getFromColor(uv), getToColor(uv), in_rect);
}
