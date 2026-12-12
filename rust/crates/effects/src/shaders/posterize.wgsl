// Ported from ISF: Posterize.fs
// Credit: VIDVOX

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
// u.params[1] = numColors

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    var c: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
    var rgb: vec3f = pow(c.rgb, vec3f(u.params[0][0], u.params[0][0], u.params[0][0]));
    rgb = rgb * u.params[0][1];
    rgb = floor(rgb);
    rgb = rgb / u.params[0][1];
    rgb = pow(rgb, vec3f(1.0/u.params[0][0]));
    return vec4f(rgb, c.a);
}
