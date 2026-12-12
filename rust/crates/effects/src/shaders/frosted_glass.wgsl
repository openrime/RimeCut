// Ported from ISF: Frosted Glass.fs
// Credit: geeks3d

struct EffectUniforms {
    resolution: vec2f,
    time: f32,
    _pad: f32,
    params: array<vec4f, 8>,
}

struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) tex_coord: vec2f,
}

@group(0) @binding(0) var input_texture: texture_2d<f32>;
@group(0) @binding(1) var input_sampler: sampler;
@group(1) @binding(0) var<uniform> u: EffectUniforms;

// Params mapping (sorted alphabetically):
// u.params[0] = magnitude
// u.params[1] = seed

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn glsl_mod2(x: vec2f, y: vec2f) -> vec2f {
    return x - y * floor(x / y);
}

fn glsl_mod3(x: vec3f, y: vec3f) -> vec3f {
    return x - y * floor(x / y);
}

/*

	adapted from http://www.geeks3d.com/20101228/shader-library-frosted-glass-post-processing-shader-glsl/

*/

const vx_offset: f32 = 0.5;

fn spline(x: f32, c1: vec4f, c2: vec4f, c3: vec4f, c4: vec4f, c5: vec4f, c6: vec4f, c7: vec4f, c8: vec4f, c9: vec4f) -> vec4f {
	var w1: f32 = 0.0;
	var w2: f32 = 0.0;
	var w3: f32 = 0.0;
	var w4: f32 = 0.0;
	var w5: f32 = 0.0;
	var w6: f32 = 0.0;
	var w7: f32 = 0.0;
	var w8: f32 = 0.0;
	var w9: f32 = 0.0;
	var tmp: f32 = x * 8.0;
	if (tmp<=1.0) {
		w1 = 1.0 - tmp;
		w2 = tmp;
	}
	else if (tmp<=2.0) {
		tmp = tmp - 1.0;
		w2 = 1.0 - tmp;
		w3 = tmp;
	}
	else if (tmp<=3.0) {
		tmp = tmp - 2.0;
		w3 = 1.0-tmp;
		w4 = tmp;
	}
	else if (tmp<=4.0) {
		tmp = tmp - 3.0;
		w4 = 1.0-tmp;
		w5 = tmp;
	}
	else if (tmp<=5.0) {
		tmp = tmp - 4.0;
		w5 = 1.0-tmp;
		w6 = tmp;
	}
	else if (tmp<=6.0) {
		tmp = tmp - 5.0;
		w6 = 1.0-tmp;
		w7 = tmp;
	}
	else if (tmp<=7.0) {
		tmp = tmp - 6.0;
		w7 = 1.0 - tmp;
		w8 = tmp;
	}
	else {
		//tmp = saturate(tmp - 7.0);
		// http://www.ozone3d.net/blogs/lab/20080709/saturate-function-in-glsl/
		tmp = clamp(tmp - 7.0, 0.0, 1.0);
		w8 = 1.0-tmp;
		w9 = tmp;
	}
	return w1*c1 + w2*c2 + w3*c3 + w4*c4 + w5*c5 + w6*c6 + w7*c7 + w8*c8 + w9*c9;
}

fn rand(co: vec2f) -> f32 {
    return fract(sin(dot(co.xy ,vec2f(12.9898,78.233))) * 43758.5453);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var uv: vec2f = input.tex_coord.xy;
	var tc: vec4f = vec4f(1.0, 0.0, 0.0, 0.0);

	var DeltaX: f32 = u.params[0][0] / 2.0;
	var DeltaY: f32 = u.params[0][0] / 2.0;
	var ox: vec2f = vec2f(DeltaX,0.0);
	var oy: vec2f = vec2f(0.0,DeltaY);
	var PP: vec2f = uv - oy;
	var C00: vec4f = textureSample(input_texture, input_sampler, PP - ox);
	var C01: vec4f = textureSample(input_texture, input_sampler, PP);
	var C02: vec4f = textureSample(input_texture, input_sampler, PP + ox);
	PP = uv;
	var C10: vec4f = textureSample(input_texture, input_sampler, PP - ox);
	var C11: vec4f = textureSample(input_texture, input_sampler, PP);
	var C12: vec4f = textureSample(input_texture, input_sampler, PP + ox);
	PP = uv + oy;
	var C20: vec4f = textureSample(input_texture, input_sampler, PP - ox);
	var C21: vec4f = textureSample(input_texture, input_sampler, PP);
	var C22: vec4f = textureSample(input_texture, input_sampler, PP + ox);

	var n: f32 = rand(u.params[0][1]*uv);
	n = glsl_mod(n, 0.111111)/0.111111;
	var result: vec4f = spline(n,C00,C01,C02,C10,C11,C12,C20,C21,C22);
	tc = result.rgba;  

	return tc;
}
