// Ported from ISF: Channel Slide.fs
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
// u.params[0] = reflection
// u.params[1..4] = slideAmt

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var srcPixel: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	var result: vec4f = vec4f(0.0);
	if (u.params[0][0] > 0.5) {
		var slideAmt: vec4f = vec4f(u.params[0][1], u.params[0][2], u.params[0][3], u.params[1][0]);
		var outPixel: vec4f = vec4f(srcPixel.rgb - slideAmt.rgb, srcPixel.a + slideAmt.a);
		result = vec4f(
			select(outPixel.x, outPixel.x + 1.0, outPixel.x < 0.0),
			select(outPixel.y, outPixel.y + 1.0, outPixel.y < 0.0),
			select(outPixel.z, outPixel.z + 1.0, outPixel.z < 0.0),
			select(outPixel.a, outPixel.a - 1.0, outPixel.a > 1.0)
		);
	} else {
		var outPixel: vec4f = srcPixel + vec4f(u.params[0][1], u.params[0][2], u.params[0][3], u.params[1][0]);
		result = vec4f(
			select(outPixel.x, outPixel.x - 1.0, outPixel.x > 1.0),
			select(outPixel.y, outPixel.y - 1.0, outPixel.y > 1.0),
			select(outPixel.z, outPixel.z - 1.0, outPixel.z > 1.0),
			select(outPixel.a, outPixel.a - 1.0, outPixel.a > 1.0)
		);
	}
	return result;
}
