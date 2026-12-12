// Chromatic Aberration effect
// Credit: hand-written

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
// u.params[1] = angle (degrees)

const PI: f32 = 3.14159265359;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let amount = u.params[0][0];
    let angle_rad = u.params[0][1] * PI / 180.0;
    let dir = vec2f(cos(angle_rad), sin(angle_rad)) * amount / u.resolution;

    let r = textureSample(input_texture, input_sampler, uv + dir).r;
    let g = textureSample(input_texture, input_sampler, uv).g;
    let b = textureSample(input_texture, input_sampler, uv - dir).b;
    let a = textureSample(input_texture, input_sampler, uv).a;

    return vec4f(r, g, b, a);
}
