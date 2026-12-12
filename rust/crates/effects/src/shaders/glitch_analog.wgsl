// Ported from ISF: v002 Glitch Analog.fs (simplified, no 2nd image input)
// Credit: Vade / VIDVOX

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
// u.params[1] = hsync
// u.params[2] = scanLineMix
// u.params[3] = scanLineSize
// u.params[4] = vsync

fn hash12(p: vec2f) -> f32 {
    var p3 = fract(vec3f(p.x, p.y, p.x) * 0.1031);
    p3 += dot(p3, vec3f(p3.y + 33.33, p3.z + 33.33, p3.x + 33.33));
    return fract((p3.x + p3.y) * p3.z);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    var uv = input.tex_coord;
    let amount = u.params[0][0];
    let hsync = u.params[0][1];
    let scanLineMix = u.params[0][2];
    let scanLineSize = max(u.params[0][3], 1.0);
    let vsync = u.params[1][0];

    // scanlines
    let stripe = (floor(input.position.y) % floor(scanLineSize)) / floor(scanLineSize);
    let scanlineMask = mix(1.0, mix(1.5, 0.75, stripe), scanLineMix);

    // procedural distortion (replaces inputDistortionImage)
    let noise_y = hash12(vec2f(floor(uv.y * 50.0), floor(u.time * 10.0)));
    let d = noise_y - 0.5;
    uv.x -= d * amount * 0.1;

    // sync
    let sync_offset = vec2f(hsync % 1.0, vsync % 1.0);
    var texcoord = uv + sync_offset;
    texcoord = fract(texcoord);

    var result = textureSample(input_texture, input_sampler, texcoord);
    result = vec4f(result.rgb * scanlineMask, result.a);

    let bars = vec4f(vec3f(noise_y * 0.5), 1.0);
    return mix(result, bars * result, amount * 0.25);
}
