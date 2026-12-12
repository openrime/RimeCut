// Ported from gl-transitions/Rolls.glsl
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
// u.params[0] = RotDown (default: false)
// u.params[1] = type (default: 0)

const M_PI: f32 = 3.14159265358979323846;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
var theta: f32;
var c1: f32;
var s1: f32;
var iResolution: vec2f = vec2f(u.ratio, 1.0);
var uvi: vec2f;
if (i32(u.params[0][1]) == 0) { theta = (select(-M_PI, M_PI, (u.params[0][0] > 0.5))) / 2.0 * u.progress; uvi.x = 1.0 - uv.x; uvi.y = uv.y; }
else if (i32(u.params[0][1]) == 1) { theta = (select(-M_PI, M_PI, (u.params[0][0] > 0.5))) / 2.0 * u.progress; uvi = uv; }
else if (i32(u.params[0][1]) == 2) { theta = (select(M_PI, -M_PI, (u.params[0][0] > 0.5))) / 2.0 * u.progress; uvi.x = uv.x; uvi.y = 1.0 - uv.y; }
else { theta = (select(M_PI, -M_PI, (u.params[0][0] > 0.5))) / 2.0 * u.progress; uvi = 1.0 - uv; }
c1 = cos(theta); s1 = sin(theta);
var uv2: vec2f;
uv2.x = (uvi.x * iResolution.x * c1 - uvi.y * iResolution.y * s1);
uv2.y = (uvi.x * iResolution.x * s1 + uvi.y * iResolution.y * c1);
var uv2_norm: vec2f = uv2 / iResolution;
if (i32(u.params[0][1]) == 0) { uv2_norm.x = 1.0 - uv2_norm.x; }
else if (i32(u.params[0][1]) == 2) { uv2_norm.y = 1.0 - uv2_norm.y; }
else if (i32(u.params[0][1]) == 3) { uv2_norm = 1.0 - uv2_norm; }
let from_col = getFromColor(uv2_norm);
let to_col = getToColor(uv);
if ((uv2.x >= 0.0) && (uv2.x <= iResolution.x) && (uv2.y >= 0.0) && (uv2.y <= iResolution.y))
	{
	return from_col;
	}
return to_col;
}
