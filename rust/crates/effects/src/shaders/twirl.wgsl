// Ported from ISF: Twirl.fs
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
// u.params[0] = amount
// u.params[1..2] = center
// u.params[3] = radius

const pi: f32 = 3.14159265359;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var uv: vec2f = vec2f(input.tex_coord[0],input.tex_coord[1]);
	var texSize: vec2f = u.resolution;
	var tc: vec2f = uv * texSize;
	var radius_sized: f32 = u.params[0][3] * max(u.resolution.x,u.resolution.y);
	tc -= (vec2f(u.params[0][1], u.params[0][2]) * u.resolution);
	var dist: f32 = length(tc);
	if (dist < radius_sized) 	{
		var percent: f32 = (radius_sized - dist) / radius_sized;
		var theta: f32 = percent * percent * u.params[0][0] * 2.0 * pi;
		var s: f32 = sin(theta);
		var c: f32 = cos(theta);
		tc = vec2f(dot(tc, vec2f(c, -s)), dot(tc, vec2f(s, c)));
	}
	tc += (vec2f(u.params[0][1], u.params[0][2]) * u.resolution);
	var loc: vec2f = tc / texSize;
	var color: vec4f = textureSample(input_texture, input_sampler, loc);

	if ((loc.x < 0.0)||(loc.y < 0.0)||(loc.x > 1.0)||(loc.y > 1.0))	{
		return vec4f(0.0);
	}
	else	{
		return color;
	}
}
