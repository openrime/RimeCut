// Ported from ISF: Bright.fs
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
// u.params[0] = bright

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	return clamp(textureSample(input_texture, input_sampler, input.tex_coord) + vec4f(u.params[0][0],u.params[0][0],u.params[0][0],0.0), vec4f(0.0), vec4f(1.0));
}
