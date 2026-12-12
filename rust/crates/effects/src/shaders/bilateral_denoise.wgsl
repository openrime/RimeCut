// Ported from Lygia: filter/bilateral.glsl
// Credit: Patricio Gonzalez Vivo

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
// u.params[0] = sigmaR (range sigma, edge preservation)
// u.params[1] = sigmaS (spatial sigma, blur radius)

const KERNEL_SIZE: i32 = 7;

fn luma(c: vec3f) -> f32 {
    return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

fn gaussian(x: f32, sigma: f32) -> f32 {
    return exp(-0.5 * (x * x) / (sigma * sigma));
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let texel = 1.0 / u.resolution;
    let sigmaR = max(u.params[0][0], 0.01);
    let sigmaS = max(u.params[0][1], 0.5);
    let half_k = i32(sigmaS * 2.0);

    let center = textureSample(input_texture, input_sampler, uv);
    let center_luma = luma(center.rgb);

    var acc = vec4f(0.0);
    var weight_sum = 0.0;

    for (var j = -half_k; j <= half_k; j = j + 1) {
        for (var i = -half_k; i <= half_k; i = i + 1) {
            let offset = vec2f(f32(i), f32(j)) * texel;
            let sample_color = textureSample(input_texture, input_sampler, uv + offset);
            let spatial_w = gaussian(length(vec2f(f32(i), f32(j))), sigmaS);
            let range_w = gaussian(luma(sample_color.rgb) - center_luma, sigmaR);
            let w = spatial_w * range_w;
            acc += sample_color * w;
            weight_sum += w;
        }
    }
    return acc / weight_sum;
}
