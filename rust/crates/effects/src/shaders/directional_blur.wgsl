// Ported from ISF concept: Directional Blur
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
// u.params[0] = amount
// u.params[1] = angle (degrees)

const SAMPLES: i32 = 16;
const PI: f32 = 3.14159265359;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let amount = u.params[0][0];
    let angle_rad = u.params[0][1] * PI / 180.0;
    let dir = vec2f(cos(angle_rad), sin(angle_rad)) * amount / u.resolution;

    var color = vec4f(0.0);
    for (var i: i32 = 0; i < SAMPLES; i = i + 1) {
        let t = (f32(i) / f32(SAMPLES - 1) - 0.5);
        let sampleUv = uv + dir * t;
        color += textureSample(input_texture, input_sampler, sampleUv);
    }
    color /= f32(SAMPLES);
    return color;
}
