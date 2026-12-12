// Ported from ISF: Shockwave.fs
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
// u.params[0] = background
// u.params[1..2] = center
// u.params[3] = distortion
// u.params[4] = magnitude
// u.params[5] = positionVal

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var uv: vec2f = input.tex_coord.xy;
	var texCoord: vec2f = uv;
	var mod_center: vec2f = vec2f(u.params[0][1], u.params[0][2]);
	var dist: f32 = distance(uv, mod_center);
	var adjustedTime: f32 = (u.params[1][1] * u.resolution.x/u.resolution.y - u.params[1][0])/(1.0 - u.params[1][0]);

	if ( (dist <= (adjustedTime + u.params[1][0])) && (dist >= (adjustedTime - u.params[1][0])) ) {
		var diff: f32 = (dist - adjustedTime);
		var powDiff: f32 = 1.0 - pow(abs(diff*u.params[0][3]), 0.8);
		var diffTime: f32 = diff * powDiff;
		var diffUV: vec2f = normalize(uv - mod_center);
		texCoord = uv + (diffUV * diffTime);
	}

	var showBg: bool = (u.params[0][0] > 0.5) || ((dist <= (adjustedTime + u.params[1][0])) && (dist >= (adjustedTime - u.params[1][0])));
	var color: vec4f = textureSample(input_texture, input_sampler, texCoord);

	if (!showBg && !(dist <= (adjustedTime + u.params[1][0]) && dist >= (adjustedTime - u.params[1][0]))) {
		color = vec4f(0.0);
	}

	return color;
}
