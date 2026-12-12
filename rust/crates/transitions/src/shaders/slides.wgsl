// Ported from gl-transitions/Slides.glsl
// Author: Mark Craig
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
// u.params[0] = In (default: false)
// u.params[1] = type (default: 0)

// i32(u.params[1]): slide to/from which edge, which corner, or center
// (u.params[0] > 0.5): if true slide new image in, otherwise slide old image out

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv0 = input.uv;
var rad: f32 = select(1.0 - u.progress, u.progress, (u.params[0][0] > 0.5));
var rad2: f32 = rad / 2.0;
var xc1: f32;
var yc1: f32;
if (i32(u.params[0][1]) == 0) { xc1 = 0.5 - rad2; yc1 = 0.0; }
else if (i32(u.params[0][1]) == 1) { xc1 = 1.0 - rad; yc1 = 0.5 - rad2; }
else if (i32(u.params[0][1]) == 2) { xc1 = 0.5 - rad2; yc1 = 1.0 - rad; }
else if (i32(u.params[0][1]) == 3) { xc1 = 0.0; yc1 = 0.5 - rad2; }
else if (i32(u.params[0][1]) == 4) { xc1 = 1.0 - rad; yc1 = 0.0; }
else if (i32(u.params[0][1]) == 5) { xc1 = 1.0 - rad; yc1 = 1.0 - rad; }
else if (i32(u.params[0][1]) == 6) { xc1 = 0.0; yc1 = 1.0 - rad; }
else if (i32(u.params[0][1]) == 7) { xc1 = 0.0; yc1 = 0.0; }
else { xc1 = 0.5 - rad2; yc1 = 0.5 - rad2; }
var uvy: f32 = 1.0 - uv0.y;
var uv2: vec2f = vec2f((uv0.x - xc1) / rad, 1.0 - (uvy - yc1) / rad);
let from_uv2 = getFromColor(uv2);
let to_uv2 = getToColor(uv2);
let from_uv0 = getFromColor(uv0);
let to_uv0 = getToColor(uv0);
if ((uv0.x >= xc1) && (uv0.x <= xc1 + rad) && (uvy >= yc1) && (uvy <= yc1 + rad))
	{
	return select(to_uv2, from_uv2, (u.params[0][0] > 0.5));
	}
return select(from_uv0, to_uv0, (u.params[0][0] > 0.5));
}
