// Ported from ISF: Sharpen RGB.fs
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
// u.params[0] = intensity

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let texel = 1.0 / u.resolution;
    let intensity = u.params[0][0];

    let color = textureSample(input_texture, input_sampler, uv);
    let colorL = textureSample(input_texture, input_sampler, uv + vec2f(-texel.x, 0.0));
    let colorR = textureSample(input_texture, input_sampler, uv + vec2f(texel.x, 0.0));
    let colorA = textureSample(input_texture, input_sampler, uv + vec2f(0.0, -texel.y));
    let colorB = textureSample(input_texture, input_sampler, uv + vec2f(0.0, texel.y));
    let colorLA = textureSample(input_texture, input_sampler, uv + vec2f(-texel.x, -texel.y));
    let colorRA = textureSample(input_texture, input_sampler, uv + vec2f(texel.x, -texel.y));
    let colorLB = textureSample(input_texture, input_sampler, uv + vec2f(-texel.x, texel.y));
    let colorRB = textureSample(input_texture, input_sampler, uv + vec2f(texel.x, texel.y));

    let sharpened = color + intensity * (8.0 * color - colorL - colorR - colorA - colorB - colorLA - colorRA - colorLB - colorRB);
    return vec4f(clamp(sharpened.rgb, vec3f(0.0), vec3f(1.0)), color.a);
}
