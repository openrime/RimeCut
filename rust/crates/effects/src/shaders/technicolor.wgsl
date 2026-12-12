// Ported from ISF: v002 Technicolor.fs
// Credit: by v002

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
// u.params[0] = amount
// u.params[1] = style

//	Based on v002 technicolor – https://github.com/v002/v002-Film-Effects/

const redfilter1: vec4f = vec4f(1.0, 0.0, 0.0, 1.0);
const bluegreenfilter1: vec4f = vec4f(0.0, 1.0, 0.7, 1.0);

const redfilter2: vec4f = vec4f(1.0, 0.0, 0.0, 0.0);
const bluegreenfilter2: vec4f = vec4f(0.0, 1.0, 1.0, 0.0);

const cyanfilter: vec4f = vec4f(0.0, 1.0, 0.5, 0.0);
const magentafilter: vec4f = vec4f(1.0, 0.0, 0.25, 0.0);

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var input0: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	var result: vec4f = vec4f(0.0);

	if (i32(u.params[0][1]) == 0)	{
		var redrecord: vec4f = input0 * redfilter1;
		var bluegreenrecord: vec4f = input0 * bluegreenfilter1;
		var rednegative: vec4f = vec4f(redrecord.r);
		var bluegreennegative: vec4f = vec4f((bluegreenrecord.g + bluegreenrecord.b)/2.0);

		var redoutput: vec4f = rednegative * redfilter1;
		var bluegreenoutput: vec4f = bluegreennegative * bluegreenfilter1;

		// additive 'projection"
		result = redoutput + bluegreenoutput;

		result = mix(input0, result, u.params[0][0]);
		result.a = input0.a;
	}
	else if (i32(u.params[0][1]) == 1)	{
		var redrecord: vec4f = input0 * redfilter2;
		var bluegreenrecord: vec4f = input0 * bluegreenfilter2;

		var rednegative: vec4f = vec4f(redrecord.r);
		var bluegreennegative: vec4f = vec4f((bluegreenrecord.g + bluegreenrecord.b)/2.0);

		var redoutput: vec4f = rednegative + cyanfilter;
		var bluegreenoutput: vec4f = bluegreennegative + magentafilter;

		result = redoutput * bluegreenoutput;

		result = mix(input0, result, u.params[0][0]);
		result.a = input0.a;	
	}
	else if (i32(u.params[0][1]) == 2)	{
		var redmatte: vec3f = vec3f(input0.r - ((input0.g + input0.b)/2.0));
		var greenmatte: vec3f = vec3f(input0.g - ((input0.r + input0.b)/2.0));
		var bluematte: vec3f = vec3f(input0.b - ((input0.r + input0.g)/2.0));

		redmatte = 1.0 - redmatte;
		greenmatte = 1.0 - greenmatte;
		bluematte = 1.0 - bluematte;

		var red: vec3f =  greenmatte * bluematte * input0.r;
		var green: vec3f = redmatte * bluematte * input0.g;
		var blue: vec3f = redmatte * greenmatte * input0.b;

		result = vec4f(red.r, green.g, blue.b, input0.a);

		result = mix(input0, result, u.params[0][0]);
		result.a = input0.a;	
	}
	return result;		
}
