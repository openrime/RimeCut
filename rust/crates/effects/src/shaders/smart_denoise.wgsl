// Ported from Lygia: filter/smartDeNoise.glsl
// Credit: Michele Morrone (BSD 2-Clause)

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
// u.params[0] = kSigma
// u.params[1] = sigma
// u.params[2] = threshold

const INV_PI: f32 = 0.31830988618;
const INV_SQRT_TAU: f32 = 0.39894228040;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let texel = 1.0 / u.resolution;
    let kSigma = max(u.params[0][0], 0.5);
    let sigma = max(u.params[0][1], 0.5);
    let threshold = max(u.params[0][2], 0.001);

    let radius = floor(kSigma * sigma + 0.5);
    let radQ = radius * radius;
    let invSigmaQx2 = 0.5 / (sigma * sigma);
    let invSigmaQx2PI = INV_PI * invSigmaQx2;
    let invThresholdSqx2 = 0.5 / (threshold * threshold);
    let invThresholdSqrt2PI = INV_SQRT_TAU / threshold;

    let centrPx = textureSample(input_texture, input_sampler, uv);
    var zBuff = 0.0;
    var aBuff = vec4f(0.0);
    let ri = i32(radius);

    for (var x = -ri; x <= ri; x = x + 1) {
        let pt = i32(sqrt(radQ - f32(x * x)));
        for (var y = -pt; y <= pt; y = y + 1) {
            let d = vec2f(f32(x), f32(y));
            let blurFactor = exp(-dot(d, d) * invSigmaQx2) * invSigmaQx2PI;
            let walkPx = textureSample(input_texture, input_sampler, uv + d * texel);
            let dC = walkPx - centrPx;
            let deltaFactor = exp(-dot(dC, dC) * invThresholdSqx2) * invThresholdSqrt2PI * blurFactor;
            zBuff += deltaFactor;
            aBuff += deltaFactor * walkPx;
        }
    }
    return aBuff / zBuff;
}
