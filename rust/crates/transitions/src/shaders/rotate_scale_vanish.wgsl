// Ported from gl-transitions/RotateScaleVanish.glsl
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
// u.params[0] = FadeInSecond (default: true)
// u.params[1] = ReverseEffect (default: false)
// u.params[2] = ReverseRotation (default: false)

// mrmcsoftware on github and youtube ( http://www.youtube.com/MrMcSoftware )

// RotateScaleVanish Transition by Mark Craig (Copyright © 2022)

const M_PI: f32 = 3.14159265358979323846;
const _TWOPI: f32 = 6.283185307179586476925286766559;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
var iResolution: vec2f = vec2f(u.ratio, 1.0);
var t: f32 = select(u.progress, 1.0 - u.progress, (u.params[0][1] > 0.5));
var theta: f32 = select(-_TWOPI * t, _TWOPI * t, (u.params[0][2] > 0.5));
var c1: f32 = cos(theta);
var s1: f32 = sin(theta);
var rad: f32 = max(0.00001, 1.0 - t);
var xc1: f32 = (uv.x - 0.5) * iResolution.x;
var yc1: f32 = (uv.y - 0.5) * iResolution.y;
var xc2: f32 = (xc1 * c1 - yc1 * s1) / rad;
var yc2: f32 = (xc1 * s1 + yc1 * c1) / rad;
var uv2: vec2f = vec2f(xc2 + iResolution.x / 2.0, yc2 + iResolution.y / 2.0);
var col3: vec4f;
var ColorTo: vec4f = select(getToColor(uv), getFromColor(uv), (u.params[0][1] > 0.5));
var uv2_norm: vec2f = uv2 / iResolution;
var col3_from: vec4f = getFromColor(uv2_norm);
var col3_to: vec4f = getToColor(uv2_norm);
var col3_inside: vec4f = select(col3_from, col3_to, (u.params[0][1] > 0.5));
if ((uv2.x >= 0.0) && (uv2.x <= iResolution.x) && (uv2.y >= 0.0) && (uv2.y <= iResolution.y))
	{
	col3 = col3_inside;
	}
else { col3 = select(ColorTo, vec4f(0.0, 0.0, 0.0, 1.0), (u.params[0][0] > 0.5)); }
return((1.0 - t) * col3 + t * ColorTo); // could have used mix
}
