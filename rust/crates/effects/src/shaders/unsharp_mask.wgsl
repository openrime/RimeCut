// Ported from ISF: Unsharp Mask.fs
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
// u.params[0] = amount
// u.params[1] = radius

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let texel = 1.0 / u.resolution;
    let amount = u.params[0][0];
    let radius = u.params[0][1];

    let color = textureSample(input_texture, input_sampler, uv);

    // 3x3 box blur with radius scale
    let off = texel * radius;
    var blurred = textureSample(input_texture, input_sampler, uv);
    blurred += textureSample(input_texture, input_sampler, uv + vec2f(-off.x, 0.0));
    blurred += textureSample(input_texture, input_sampler, uv + vec2f(off.x, 0.0));
    blurred += textureSample(input_texture, input_sampler, uv + vec2f(0.0, -off.y));
    blurred += textureSample(input_texture, input_sampler, uv + vec2f(0.0, off.y));
    blurred += textureSample(input_texture, input_sampler, uv + vec2f(-off.x, -off.y));
    blurred += textureSample(input_texture, input_sampler, uv + vec2f(off.x, -off.y));
    blurred += textureSample(input_texture, input_sampler, uv + vec2f(-off.x, off.y));
    blurred += textureSample(input_texture, input_sampler, uv + vec2f(off.x, off.y));
    blurred /= 9.0;

    let sharpened = color + (color - blurred) * amount;
    return vec4f(clamp(sharpened.rgb, vec3f(0.0), vec3f(1.0)), color.a);
}
