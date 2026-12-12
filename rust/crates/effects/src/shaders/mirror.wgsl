// Ported from ISF: Mirror.fs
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
// u.params[0] = horizontal
// u.params[1] = vertical

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	//	input.tex_coord[0] and input.tex_coord[1] are my normalized x/y coordinates
	//	if we're not doing a flip in either direction we can just pass thru
	var normSrcCoord: vec2f =  vec2f(0.0);

	normSrcCoord.x = input.tex_coord[0];
	normSrcCoord.y = input.tex_coord[1];

	if ((normSrcCoord.x > 0.5)&&((u.params[0][0] > 0.5)))	{
		normSrcCoord.x = (1.0-normSrcCoord.x);
	}
	if ((normSrcCoord.y > 0.5)&&((u.params[0][1] > 0.5)))	{
		normSrcCoord.y = (1.0-normSrcCoord.y);
	}
	
	return textureSample(input_texture, input_sampler, normSrcCoord);
}
