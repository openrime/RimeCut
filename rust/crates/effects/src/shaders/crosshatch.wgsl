// Ported from ISF: v002 Crosshatch.fs
// Credit: by v002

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
// u.params[0..3] = back
// u.params[4..7] = front
// u.params[8] = greyscale
// u.params[9] = invert
// u.params[10] = separation
// u.params[11] = thickness

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

const lumacoeff: vec4f = vec4f(0.2126, 0.7152, 0.0722, 0.0);

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    var color: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
    var lum: f32 = dot(color, lumacoeff);
    var coord: vec2f = input.position.xy;

    var colora: vec4f = mix(vec4f(u.params[1][0], u.params[1][1], u.params[1][2], u.params[1][3]), vec4f(u.params[0][0], u.params[0][1], u.params[0][2], u.params[0][3]), u.params[2][1]);
    var colorb: vec4f = mix(vec4f(u.params[0][0], u.params[0][1], u.params[0][2], u.params[0][3]), vec4f(u.params[1][0], u.params[1][1], u.params[1][2], u.params[1][3]), u.params[2][1]);

    colora.a *= color.a;
    colorb.a *= color.a;

    var cout: vec4f = mix(color, colora, u.params[2][0]);
    var result: vec4f = colorb;

    if (lum > 1.00) {
        if (glsl_mod(coord.x + coord.y, u.params[2][3]) >= u.params[2][2]) {
            result = cout;
        }
    }

    if (lum > 0.75) {
        if (glsl_mod(coord.x - coord.y, u.params[2][3]) >= u.params[2][2]) {
            result = cout;
        }
    }

    if (lum > 0.50) {
        if (glsl_mod(coord.x + coord.y - (u.params[2][3] * 0.5), u.params[2][3]) >= u.params[2][2]) {
            result = cout;
        }
    }

    if (lum > 0.3) {
        if (glsl_mod(coord.x - coord.y - (u.params[2][3] * 0.5), u.params[2][3]) >= u.params[2][2]) {
            result = cout;
        }
    }

    return result;
}
