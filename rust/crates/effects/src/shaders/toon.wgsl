// Ported from ISF: Toon.fs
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
// u.params[0] = normalEdgeThreshold
// u.params[1] = qLevel

//	with help from https://github.com/neilmendoza/ofxPostProcessing/blob/master/src/ToonPass.cpp

fn getNormal(st: vec2f) -> vec3f {
	var texcoord: vec2f = clamp(st, vec2f(0.001), vec2f(0.999));
	return textureSample(input_texture, input_sampler, texcoord).rgb;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var dxtex: f32 = 1.0 / u.resolution.x;
	var dytex: f32 = 1.0 / u.resolution.y;

	var st: vec2f = vec2f(input.tex_coord[0],input.tex_coord[1]);
	// access center pixel and 4 surrounded pixel
	var center: vec3f = getNormal(st).rgb;
	var left: vec3f = getNormal(st + vec2f(dxtex, 0.0)).rgb;
	var right: vec3f = getNormal(st + vec2f(-dxtex, 0.0)).rgb;
	var up: vec3f = getNormal(st + vec2f(0.0, -dytex)).rgb;
	var down: vec3f = getNormal(st + vec2f(0.0, dytex)).rgb;

	// discrete Laplace operator
	var laplace: vec3f = abs(-4.0*center + left + right + up + down);
	// if one rgb-component of convolution result is over threshold => edge
	var line: vec4f = textureSample(input_texture, input_sampler, st);
	if(laplace.r > u.params[0][0]
	|| laplace.g > u.params[0][0]
	|| laplace.b > u.params[0][0]){
		line = vec4f(0.0, 0.0, 0.0, 1.0); // => color the pixel green
	} else {
		line = vec4f(1.0, 1.0, 1.0, 1.0); // black
	}

	//end Line;
	//return line;
	
	var color: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);

	// store previous alpha value
	var alpha: f32 = color.a;
	// quantize process: multiply by factor, round and divde by factor
	color = floor((u.params[0][1] * color)) / u.params[0][1];
	// set fragment/pixel color
	color.a = alpha;

	return color * line;
	
}
