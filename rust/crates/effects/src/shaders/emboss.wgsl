// Ported from ISF: Emboss.fs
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
// u.params[0] = brightness
// u.params[1] = colorize
// u.params[2] = intensity

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let texel = 1.0 / u.resolution;
    let intensity = u.params[0][2];
    let colorize_mix = u.params[0][1];
    let brightness = u.params[0][0];

    let colorL = textureSample(input_texture, input_sampler, uv + vec2f(-texel.x, 0.0));
    let colorR = textureSample(input_texture, input_sampler, uv + vec2f(texel.x, 0.0));
    let colorA = textureSample(input_texture, input_sampler, uv + vec2f(0.0, -texel.y));
    let colorB = textureSample(input_texture, input_sampler, uv + vec2f(0.0, texel.y));
    let colorLA = textureSample(input_texture, input_sampler, uv + vec2f(-texel.x, -texel.y));
    let colorRB = textureSample(input_texture, input_sampler, uv + vec2f(texel.x, texel.y));

    var result = intensity * (colorR + colorB + colorRB - colorL - colorA - colorLA) + brightness;
    let grayscale = (result.r + result.g + result.b) / 3.0;
    result = mix(vec4f(grayscale, grayscale, grayscale, result.a), result, colorize_mix);
    return result;
}
