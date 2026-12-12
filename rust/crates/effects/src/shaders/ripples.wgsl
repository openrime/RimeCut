// Ported from ISF: Ripples.fs
// Credit: by carter rosenberg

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
// u.params[0..1] = center
// u.params[2] = level
// u.params[3] = mode
// u.params[4] = offset
// u.params[5] = x_smear
// u.params[6] = y_smear

const pi: f32 = 3.14159265359;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var uv: vec2f = vec2f(input.tex_coord[0],input.tex_coord[1]);
	var texSize: vec2f = u.resolution;
	var tc: vec2f = uv * texSize;
	var modifiedCenter: vec2f = vec2f(u.params[0][0], u.params[0][1]) * u.resolution;
	var r: f32 = distance(modifiedCenter, tc);
	var a: f32 = atan2((tc.y-modifiedCenter.y),(tc.x-modifiedCenter.x));
	var radius: f32 = 1.0;
	var radius_sized: f32 = radius * length(u.resolution);

	tc -= modifiedCenter;

	if (r < radius_sized) {
		var percent: f32 = 1.0-(radius_sized - r) / radius_sized;
		var adjustedOffset: f32 = u.params[1][0] * 2.0 * pi;
		if (i32(u.params[0][3]) == 0) {
			tc.x = r*(1.0+sin(percent * u.params[0][2] * 2.0 * pi + adjustedOffset))/2.0 * cos(a);
			tc.y = r*(1.0+sin(percent * u.params[0][2] * 2.0 * pi + adjustedOffset))/2.0 * sin(a);
		}
		else if (i32(u.params[0][3]) == 1) {
			tc.x = r*(1.0+sin(percent * u.params[0][2] * 2.0 * pi * cos(adjustedOffset + percent * percent * u.params[0][2] * 2.0 * pi)))/2.0 * cos(a);
			tc.y = r*(1.0+sin(percent * u.params[0][2] * 2.0 * pi * cos(adjustedOffset + percent * percent * u.params[0][2] * 2.0 * pi)))/2.0 * sin(a);
		}
		tc.x = mix(uv.x, tc.x, max(1.0-u.params[1][1],0.001));
		tc.y = mix(uv.y, tc.y, max(1.0-u.params[1][2],0.001));
	}
	tc += modifiedCenter;
	var loc: vec2f = clamp(tc / texSize, vec2f(0.0), vec2f(1.0));

	var color: vec4f = textureSample(input_texture, input_sampler, loc);

	var rawLoc: vec2f = tc / texSize;
	if (rawLoc.x < 0.0 || rawLoc.y < 0.0 || rawLoc.x > 1.0 || rawLoc.y > 1.0) {
		color = vec4f(0.0);
	}
	return color;
}
