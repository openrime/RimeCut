// Ported from ISF: Color Levels.fs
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
// u.params[0] = gamma
// u.params[1] = inputBlack
// u.params[2] = inputWhite
// u.params[3] = outputBlack
// u.params[4] = outputWhite

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let color = textureSample(input_texture, input_sampler, input.tex_coord);
    let gamma = max(u.params[0][0], 0.01);
    let inBlack = u.params[0][1];
    let inWhite = max(u.params[0][2], inBlack + 0.001);
    let outBlack = u.params[0][3];
    let outWhite = u.params[1][0];

    let normalized = clamp((color.rgb - vec3f(inBlack)) / vec3f(inWhite - inBlack), vec3f(0.0), vec3f(1.0));
    let curved = pow(normalized, vec3f(1.0 / gamma));
    let result = mix(vec3f(outBlack), vec3f(outWhite), curved);
    return vec4f(clamp(result, vec3f(0.0), vec3f(1.0)), color.a);
}
