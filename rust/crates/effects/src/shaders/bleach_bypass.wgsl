// Ported from ISF: v002 Bleach Bypass.fs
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

const one: vec4f = vec4f(1.0);
const two: vec4f = vec4f(2.0);
const lumcoeff: vec4f = vec4f(0.2126, 0.7152, 0.0722, 0.0);

fn overlay(myInput: vec4f, previousmix: vec4f, amt: vec4f) -> vec4f {
	var luminance: f32 = dot(previousmix, lumcoeff);
	var mixamount: f32 = clamp((luminance - 0.45) * 10.0, 0.0, 1.0);

	var branch1: vec4f = two * previousmix * myInput;
	var branch2: vec4f = one - (two * (one - previousmix) * (one - myInput));

	var result: vec4f = mix(branch1, branch2, vec4f(mixamount));

	return mix(previousmix, result, amt);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var input0: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	var luma: vec4f = vec4f(dot(input0, lumcoeff));
	return overlay(luma, input0, vec4f(u.params[0][0]));
}
