// Ported from gl-transitions/LinearBlur.glsl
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
// u.params[0] = intensity (default: 0.1)

const passes: i32 = 6;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    var c1: vec4f = vec4f(0.0);
    var c2: vec4f = vec4f(0.0);

    var disp: f32 = u.params[0][0]*(0.5-distance(0.5, u.progress));
    for (var xi: i32 = 0; xi<passes; xi++)
    {
        var x: f32 = f32(xi) / f32(passes) - 0.5;
        for (var yi: i32 = 0; yi<passes; yi++)
        {
            var y: f32 = f32(yi) / f32(passes) - 0.5;
            var v: vec2f = vec2f(x,y);
            var d: f32 = disp;
            c1 += getFromColor( uv + d*v);
            c2 += getToColor( uv + d*v);
        }
    }
    c1 /= f32(passes*passes);
    c2 /= f32(passes*passes);
    return mix(c1, c2, u.progress);
}
