// Ported from ISF: ASCII Art.fs
// Credit: by VIDVOX (Ported from https://www.shadertoy.com/view/lssGDj)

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
// u.params[0] = gamma
// u.params[1] = size
// u.params[2] = tint

fn character(n: f32, p: vec2f) -> f32 {
    let p2 = floor(p * vec2f(4.0, -4.0) + 2.5);
    if (p2.x >= 0.0 && p2.x <= 4.0 && p2.y >= 0.0 && p2.y <= 4.0) {
        let idx = p2.x + 5.0 * p2.y;
        if (i32(n / pow(2.0, idx)) % 2 == 1) {
            return 1.0;
        }
    }
    return 0.0;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let size_px = u.params[0][1] * 36.0 + 8.0;
    let gamma_val = u.params[0][0];
    let tint_val = u.params[0][2];

    let pixel = input.position.xy;
    let block_uv = floor(pixel / size_px) * size_px / u.resolution;
    let inputColor = textureSample(input_texture, input_sampler, block_uv);
    var col = inputColor.rgb;
    var gray = (col.r + col.g + col.b) / 3.0;
    gray = pow(gray, gamma_val);

    let green = vec3f(0.0, 1.0, 0.0);
    col = mix(green, col, 1.0 - tint_val);

    var n: f32 = 65536.0;
    if (gray > 0.2) { n = 65600.0; }
    if (gray > 0.3) { n = 332772.0; }
    if (gray > 0.4) { n = 15255086.0; }
    if (gray > 0.5) { n = 23385164.0; }
    if (gray > 0.6) { n = 15252014.0; }
    if (gray > 0.7) { n = 13199452.0; }
    if (gray > 0.8) { n = 11512810.0; }

    let p = (pixel / (size_px / 2.0)) % vec2f(2.0) - vec2f(1.0);
    col = col * character(n, p);
    return vec4f(col, inputColor.a);
}
