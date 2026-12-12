// Ported from ISF: Hatch Blur.fs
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
// u.params[0] = angle
// u.params[1] = quality
// u.params[2] = width

const pi: f32 = 3.14159265359;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var loc: vec2f = input.tex_coord * u.resolution;

	var p1: vec2f = vec2f(0.0);
	var p2: vec2f = vec2f(1.0);
	var vector: vec2f = vec2f(cos(pi * u.params[0][0]),sin(pi * u.params[0][0]));
	
	var returnMe: vec4f = vec4f(0.0);
	
	if (u.params[0][2] > 0.0)	{
		p1 = loc - u.params[0][2] * u.resolution * vector;
		p2 = loc + u.params[0][2] * u.resolution * vector;
		
		//	now we have the two points to smear between,
		var count: f32 = clamp(u.params[0][2] * max(u.resolution.x,u.resolution.y) / f32(i32(u.params[0][1])), 5.0, 75.0);
		var diff: vec2f = p2 - p1;
		for (var i: f32 = 0.0; i < 75.0; i += 1.0)	{
			if (i > f32(count)) {
				break;
			}
			var tmp: f32 = (i / (count - 1.0));
			returnMe = returnMe + textureLoad(input_texture, vec2i(p1 + diff * tmp), 0) / count;
		}

		vector = vec2f(cos(pi * (0.5+ u.params[0][0])),sin(pi * (0.5+ u.params[0][0])));
		p1 = loc - u.params[0][2] * u.resolution * vector;
		p2 = loc + u.params[0][2] * u.resolution * vector;

		//	now we have the two points to smear between,
		diff = p2 - p1;
		for (var i: f32 = 0.0; i < 75.0; i += 1.0)	{
			if (i > f32(count)) {
				break;
			}
			var tmp: f32 = (i / (count - 1.0));
			returnMe = returnMe + textureLoad(input_texture, vec2i(p1 + diff * tmp), 0) / count;
		}
		returnMe = returnMe / 2.0;
	}
	else	{
		returnMe = textureSample(input_texture, input_sampler, input.tex_coord);
	}
	return returnMe;
}
