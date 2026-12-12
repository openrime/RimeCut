// Ported from ISF: Gamma Correction.fs
// Credit: by zoidberg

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
// u.params[0] = gamma

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var realGamma: f32 = 0.0;
	if (u.params[0][0] <= 0.5) {
		realGamma = u.params[0][0] * 2.0;
	} else {
		realGamma = ((u.params[0][0] - 0.5) * 2.0 * 4.0) + 1.0;
	}
	var tmpColorA: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	var corrected: vec3f = pow(tmpColorA.rgb, vec3f(1.0/realGamma));
	return vec4f(corrected, tmpColorA.a);
}
