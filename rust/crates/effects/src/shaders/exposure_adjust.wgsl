// Ported from ISF: Exposure Adjust.fs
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
// u.params[0] = inputEV

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	//	based on
	//	https://developer.apple.com/library/mac/documentation/graphicsimaging/reference/CoreImageFilterReference/Reference/reference.html#//apple_ref/doc/filter/ci/CIExposureAdjust
	var tmpColorA: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	var adjusted: vec3f = tmpColorA.rgb * pow(2.0, u.params[0][0]);
	return vec4f(adjusted, tmpColorA.a);
}
