// Ported from ISF: Sepia Tone.fs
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
// u.params[0] = contrast

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var rawColor: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	var color: vec4f = rawColor;
	var sepia1: vec4f = vec4f( 0.2, 0.05, 0.0, 1.0 );
	var sepia2: vec4f = vec4f( 1.0, 0.9, 0.5, 1.0 );
	var sepiaMix: f32 = dot(vec3f(0.3, 0.59, 0.11), color.rgb);
	color = mix(color, vec4f(sepiaMix), 0.5);
	var sepia: vec4f = mix(sepia1, sepia2, sepiaMix);
	sepia = vec4f( min( vec3f( 1.0 ), sepia.rgb ), color.a );

	var bright: f32 = 0.05;
	sepia = sepia + vec4f(bright, bright, bright, 0.0);
	var sepia_rgb: vec3f = ((vec3f(2.0) * (sepia.rgb - vec3f(0.5))) * vec3f(u.params[0][0]) / vec3f(2.0)) + vec3f(0.5);
	return vec4f(sepia_rgb, rawColor.a);
}
