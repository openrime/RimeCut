// Ported from ISF: Convergence.fs
// Credit: by VIDVOX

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
// u.params[0] = color_magnitude
// u.params[1] = horizontal_magnitude
// u.params[2] = mode
// u.params[3] = vertical_magnitude

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn glsl_mod4(x: vec4f, y: f32) -> vec4f {
    return x - y * floor(x / y);
}

//	adapted from maxilla inc's https://github.com/maxillacult/ofxPostGlitch/

fn rand(co: vec2f) -> f32 {
    return fract(sin(dot(co.xy ,vec2f(12.9898,78.233))) * 43758.5453);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	
	var texCoord: vec2f = input.tex_coord;

	var col: vec4f = textureSample(input_texture, input_sampler, texCoord);

	var col_r: vec4f = vec4f(0.0);
	var col_l: vec4f = vec4f(0.0);
	var col_g: vec4f = vec4f(0.0);

	var rand_offset: vec2f = texCoord + vec2f((u.params[0][1] * rand(vec2f(u.time,0.213))-u.params[0][1]/2.0), (u.params[0][3] * rand(vec2f(u.time,0.463467))) - u.params[0][3] / 2.0);
	col_r = textureSample(input_texture, input_sampler, rand_offset);
	rand_offset = texCoord + vec2f((u.params[0][1] * rand(vec2f(u.time,0.5345))-u.params[0][1]/2.0), (u.params[0][3] * rand(vec2f(u.time,0.7875))) - u.params[0][3] / 2.0);
	col_l = textureSample(input_texture, input_sampler, rand_offset);
	rand_offset = texCoord + vec2f((u.params[0][1] * rand(vec2f(u.time,0.456345))-u.params[0][1]/2.0), (u.params[0][3] * rand(vec2f(u.time,0.9432))) - u.params[0][3] / 2.0);
	col_g = textureSample(input_texture, input_sampler, rand_offset);

	var color_shift: vec4f = vec4f(0.0);
	color_shift.b = u.params[0][0]*col_r.b*max(1.0,sin(texCoord.y*1.2)*2.5)*rand(vec2f(u.time,0.0342));
	color_shift.r = u.params[0][0]*col_l.r*max(1.0,sin(texCoord.y*1.2)*2.5)*rand(vec2f(u.time,0.5253));
	color_shift.g = u.params[0][0]*col_g.g*max(1.0,sin(texCoord.y*1.2)*2.5)*rand(vec2f(u.time,0.1943));
 	color_shift.a = 0.0;

	//	if doing add maths
	if (i32(u.params[0][2]) == 0)	{
		col = col + color_shift;
	}
	//	add mod
	else if (i32(u.params[0][2]) == 1)	{
		col = glsl_mod4(col + color_shift,1.001);
	}
	//	multiply
	else if (i32(u.params[0][2]) == 2)	{
		col = mix(col, col * (u.params[0][0] + color_shift),0.9);
	}
	// difference
	else if (i32(u.params[0][2]) == 3)	{
		col = abs(color_shift - col);
	}

	return col;
}
