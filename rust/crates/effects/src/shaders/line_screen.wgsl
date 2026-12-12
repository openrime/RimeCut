// Ported from ISF: Line Screen.fs
// Credit: by VIDVOX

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
// u.params[0] = angle
// u.params[1] = colorize
// u.params[2] = fill
// u.params[3] = offset
// u.params[4] = scale
// u.params[5] = sharpness

const TAU: f32 = 6.28318530718;

fn pattern(uv: vec2f, angle_val: f32, scale_val: f32, fill_val: f32, offset_val: f32) -> f32 {
    let s = sin(TAU * angle_val * 0.5);
    let c = cos(TAU * angle_val * 0.5);
    let tex = uv * u.resolution;
    let point = vec2f(c * tex.x - s * tex.y, s * tex.x + c * tex.y) * max(scale_val, 0.001);
    let d = point.y;
    return (fill_val + sin(d + offset_val * TAU)) * 4.0;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let texel = 1.0 / u.resolution;
    let angle_val = u.params[0][0];
    let colorize_val = u.params[0][1];
    let fill_val = u.params[0][2];
    let offset_val = u.params[0][3];
    let scale_val = u.params[1][0];
    let sharpness = u.params[1][1];

    let color = textureSample(input_texture, input_sampler, uv);
    let colorL = textureSample(input_texture, input_sampler, uv + vec2f(-texel.x, 0.0));
    let colorR = textureSample(input_texture, input_sampler, uv + vec2f(texel.x, 0.0));
    let colorA = textureSample(input_texture, input_sampler, uv + vec2f(0.0, -texel.y));
    let colorB = textureSample(input_texture, input_sampler, uv + vec2f(0.0, texel.y));
    let colorLA = textureSample(input_texture, input_sampler, uv + vec2f(-texel.x, -texel.y));
    let colorRA = textureSample(input_texture, input_sampler, uv + vec2f(texel.x, -texel.y));
    let colorLB = textureSample(input_texture, input_sampler, uv + vec2f(-texel.x, texel.y));
    let colorRB = textureSample(input_texture, input_sampler, uv + vec2f(texel.x, texel.y));

    let sharpened = color + sharpness * (8.0 * color - colorL - colorR - colorA - colorB - colorLA - colorRA - colorLB - colorRB);
    let average = (sharpened.r + sharpened.g + sharpened.b) / 3.0;
    var result = vec4f(vec3f(average * 10.0 - 5.0 + pattern(uv, angle_val, scale_val, fill_val, offset_val)), color.a);
    result = mix(color * result, result, 1.0 - colorize_val);
    return result;
}
