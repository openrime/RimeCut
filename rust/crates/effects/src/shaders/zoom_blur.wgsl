// Ported from ISF concept: Zoom Blur (radial blur from center)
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
// u.params[1] = centerX
// u.params[2] = centerY

const SAMPLES: i32 = 16;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let center = vec2f(u.params[0][1], u.params[0][2]);
    let amount = u.params[0][0];
    let dir = uv - center;

    var color = vec4f(0.0);
    for (var i: i32 = 0; i < SAMPLES; i = i + 1) {
        let t = f32(i) / f32(SAMPLES - 1);
        let scale = 1.0 - amount * t * 0.5;
        let sampleUv = center + dir * scale;
        color += textureSample(input_texture, input_sampler, sampleUv);
    }
    color /= f32(SAMPLES);
    return color;
}
