// Ported from ISF: v002 Vignette.fs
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
// u.params[0] = vignette
// u.params[1] = vignetteEdge
// u.params[2] = vignetteMix

fn vignetteFunction(normTexcoord: vec2f, vignetteEdge: f32, vignetteMix: f32) -> vec4f {
	var coord: vec2f = 2.0 * normTexcoord - 1.0;
	var r: f32 = length(coord);
	var vig: vec4f = vec4f(smoothstep(0.0, 1.0, pow(clamp(r - vignetteMix, 0.0, 1.0), 1.0 + vignetteEdge * 10.0)));
	return clamp(vec4f(1.0) - vig, vec4f(0.0), vec4f(1.0));
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var normcoord: vec2f = vec2f(input.tex_coord[0],input.tex_coord[1]);
	var vignetteResult: vec4f = vignetteFunction(normcoord, u.params[0][1], u.params[0][2]);
	var input0: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	return mix(input0, vignetteResult * input0, u.params[0][0]);
}
