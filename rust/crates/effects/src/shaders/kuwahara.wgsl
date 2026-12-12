// Ported from Lygia: filter/kuwahara.glsl
// Credit: Brad Larson, Ben Cochran, et al.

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
// u.params[0] = radius

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let texel = 1.0 / u.resolution;
    let radius = i32(clamp(u.params[0][0], 1.0, 10.0));
    let n = f32((radius + 1) * (radius + 1));

    var m0 = vec4f(0.0); var m1 = vec4f(0.0); var m2 = vec4f(0.0); var m3 = vec4f(0.0);
    var s0 = vec4f(0.0); var s1 = vec4f(0.0); var s2 = vec4f(0.0); var s3 = vec4f(0.0);

    for (var j = -radius; j <= 0; j = j + 1) {
        for (var i = -radius; i <= 0; i = i + 1) {
            let c = textureSample(input_texture, input_sampler, uv + vec2f(f32(i), f32(j)) * texel);
            m0 += c; s0 += c * c;
        }
    }
    for (var j = -radius; j <= 0; j = j + 1) {
        for (var i = 0; i <= radius; i = i + 1) {
            let c = textureSample(input_texture, input_sampler, uv + vec2f(f32(i), f32(j)) * texel);
            m1 += c; s1 += c * c;
        }
    }
    for (var j = 0; j <= radius; j = j + 1) {
        for (var i = 0; i <= radius; i = i + 1) {
            let c = textureSample(input_texture, input_sampler, uv + vec2f(f32(i), f32(j)) * texel);
            m2 += c; s2 += c * c;
        }
    }
    for (var j = 0; j <= radius; j = j + 1) {
        for (var i = -radius; i <= 0; i = i + 1) {
            let c = textureSample(input_texture, input_sampler, uv + vec2f(f32(i), f32(j)) * texel);
            m3 += c; s3 += c * c;
        }
    }

    var min_sigma2 = 1e+2;
    var result = vec4f(0.0);

    m0 /= n; s0 = abs(s0 / n - m0 * m0);
    var sigma2 = s0.r + s0.g + s0.b;
    if (sigma2 < min_sigma2) { min_sigma2 = sigma2; result = m0; }

    m1 /= n; s1 = abs(s1 / n - m1 * m1);
    sigma2 = s1.r + s1.g + s1.b;
    if (sigma2 < min_sigma2) { min_sigma2 = sigma2; result = m1; }

    m2 /= n; s2 = abs(s2 / n - m2 * m2);
    sigma2 = s2.r + s2.g + s2.b;
    if (sigma2 < min_sigma2) { min_sigma2 = sigma2; result = m2; }

    m3 /= n; s3 = abs(s3 / n - m3 * m3);
    sigma2 = s3.r + s3.g + s3.b;
    if (sigma2 < min_sigma2) { min_sigma2 = sigma2; result = m3; }

    return result;
}
