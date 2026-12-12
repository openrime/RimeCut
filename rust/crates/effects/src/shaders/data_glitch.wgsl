// Data Glitch effect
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
// u.params[0] = blockSize
// u.params[1] = intensity
// u.params[2] = seed

fn hash21(p: vec2f) -> f32 {
    var n = sin(dot(p, vec2f(127.1, 311.7)));
    return fract(n * 43758.5453123);
}

fn hash22(p: vec2f) -> vec2f {
    let n = vec2f(dot(p, vec2f(127.1, 311.7)), dot(p, vec2f(269.5, 183.3)));
    return fract(sin(n) * 43758.5453123);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let blockSize = max(u.params[0][0], 1.0);
    let intensity = u.params[0][1];
    let seed = u.params[0][2] + floor(u.time * 5.0);

    let block = floor(uv * u.resolution / blockSize);
    let block_hash = hash21(block + vec2f(seed * 13.7, seed * 7.3));

    var sample_uv = uv;
    if (block_hash < intensity * 0.5) {
        let shift = hash22(block + vec2f(seed)) * 2.0 - 1.0;
        sample_uv.x += shift.x * blockSize * intensity / u.resolution.x;
    }

    var color = textureSample(input_texture, input_sampler, sample_uv);

    // Pre-sample all channel-shifted textures outside of non-uniform control flow
    let shifted_r = textureSample(input_texture, input_sampler, sample_uv + vec2f(blockSize / u.resolution.x, 0.0)).r;
    let shifted_g = textureSample(input_texture, input_sampler, sample_uv - vec2f(blockSize / u.resolution.x, 0.0)).g;
    let shifted_b = textureSample(input_texture, input_sampler, sample_uv + vec2f(0.0, blockSize / u.resolution.y)).b;

    if (block_hash > 0.7 && block_hash < 0.7 + intensity * 0.2) {
        let corrupt = hash21(block + vec2f(seed * 3.1));
        let ch = i32(corrupt * 3.0);
        if (ch == 0) {
            color.r = shifted_r;
        } else if (ch == 1) {
            color.g = shifted_g;
        } else {
            color.b = shifted_b;
        }
    }

    return color;
}
