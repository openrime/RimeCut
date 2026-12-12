// Ported from ISF: False Color.fs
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
// u.params[0..3] = brightColor
// u.params[4..7] = darkColor

//const lumcoeff: vec4f = vec4f(0.299, 0.587, 0.114, 0.0);
const lumcoeff: vec4f = vec4f(0.2126, 0.7152, 0.0722, 0.0);

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var srcPixel: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	var luminance: f32 = dot(srcPixel,lumcoeff);
	return mix(vec4f(vec4f(u.params[1][0], u.params[1][1], u.params[1][2], u.params[1][3]).rgb, srcPixel.a), vec4f(vec4f(u.params[0][0], u.params[0][1], u.params[0][2], u.params[0][3]).rgb, srcPixel.a), luminance);
}
