// Ported from ISF concept: Hue-Saturation adjustment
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
// u.params[0] = hue
// u.params[1] = saturation

fn rgb2hsv(c: vec3f) -> vec3f {
    let K = vec4f(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
    let p = select(vec4f(c.bg, K.wz), vec4f(c.gb, K.xy), c.g < c.b);
    let q = select(vec4f(p.xyw, c.r), vec4f(c.r, p.yzx), p.x > c.r);
    let d = q.x - min(q.w, q.y);
    let e = 1.0e-10;
    return vec3f(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

fn hsv2rgb(c: vec3f) -> vec3f {
    let K = vec4f(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
    let p = abs(fract(vec3f(c.x) + K.xyz) * 6.0 - vec3f(K.w));
    return c.z * mix(vec3f(K.x), clamp(p - vec3f(K.x), vec3f(0.0), vec3f(1.0)), c.y);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let color = textureSample(input_texture, input_sampler, input.tex_coord);
    var hsv = rgb2hsv(color.rgb);
    hsv.x = fract(hsv.x + u.params[0][0]);
    hsv.y = clamp(hsv.y * u.params[0][1], 0.0, 1.0);
    return vec4f(hsv2rgb(hsv), color.a);
}
