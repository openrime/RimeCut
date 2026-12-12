// Ported from Lygia: filter/fibonacciBokeh.glsl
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
// u.params[0] = radius
// u.params[1] = samples

const GOLDEN_ANGLE: f32 = 2.39996323;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let texel = 1.0 / u.resolution;
    let radius = u.params[0][0];
    let num_samples = i32(clamp(u.params[0][1], 4.0, 128.0));

    var acc = vec4f(0.0);
    var total_weight = 0.0;

    for (var i = 0; i < num_samples; i = i + 1) {
        let t = f32(i) / f32(num_samples);
        let r = sqrt(t) * radius;
        let theta = f32(i) * GOLDEN_ANGLE;
        let offset = vec2f(cos(theta), sin(theta)) * r * texel;
        let w = 1.0 - t;
        acc += textureSample(input_texture, input_sampler, uv + offset) * w;
        total_weight += w;
    }
    return acc / total_weight;
}
