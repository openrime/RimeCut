// Ported from ISF: Color Posterize.fs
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
// u.params[0] = levels

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	//	get the src pixel, convert to HSL, posterize the 'L', convert back to RGB
	var srcPixel: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	var amountPerLevel: vec4f = vec4f(1.0/u.params[0][0]);
	var numOfLevels: vec4f = floor(srcPixel/amountPerLevel);
	var outColor: vec4f = numOfLevels * (vec4f(1.0) / (vec4f(u.params[0][0]) - vec4f(1.0)));
	outColor.a = srcPixel.a;
	return outColor;
}
