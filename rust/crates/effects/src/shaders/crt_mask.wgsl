// Ported from ISF: v002-CRT-Mask.fs
// Credit: by vade
// Procedural CRT mask (no external mask textures needed)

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
// u.params[0] = Amount
// u.params[1] = style

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn crt_mask_staggered(coord: vec2f) -> vec3f {
    var c: vec2f = vec2f(glsl_mod(coord.x, 3.0), glsl_mod(coord.y, 6.0));
    var offset: f32 = select(0.0, 1.5, glsl_mod(coord.y, 6.0) >= 3.0);
    var cx: f32 = glsl_mod(coord.x + offset, 3.0);
    var r: f32 = select(0.2, 1.0, cx < 1.0);
    var g: f32 = select(0.2, 1.0, cx >= 1.0 && cx < 2.0);
    var b: f32 = select(0.2, 1.0, cx >= 2.0);
    return vec3f(r, g, b);
}

fn crt_mask_shadow(coord: vec2f) -> vec3f {
    var cx: f32 = glsl_mod(coord.x, 3.0);
    var r: f32 = select(0.3, 1.0, cx < 1.0);
    var g: f32 = select(0.3, 1.0, cx >= 1.0 && cx < 2.0);
    var b: f32 = select(0.3, 1.0, cx >= 2.0);
    var scanline: f32 = select(0.7, 1.0, glsl_mod(coord.y, 2.0) < 1.0);
    return vec3f(r, g, b) * scanline;
}

fn crt_mask_straight(coord: vec2f) -> vec3f {
    var cx: f32 = glsl_mod(coord.x, 3.0);
    var r: f32 = select(0.2, 1.0, cx < 1.0);
    var g: f32 = select(0.2, 1.0, cx >= 1.0 && cx < 2.0);
    var b: f32 = select(0.2, 1.0, cx >= 2.0);
    return vec3f(r, g, b);
}

fn crt_mask_scanline(coord: vec2f) -> vec3f {
    var scanline: f32 = select(0.4, 1.0, glsl_mod(coord.y, 4.0) < 2.0);
    var offset: f32 = select(0.0, 1.5, glsl_mod(coord.y, 4.0) >= 2.0);
    var cx: f32 = glsl_mod(coord.x + offset, 3.0);
    var r: f32 = select(0.3, 1.0, cx < 1.0);
    var g: f32 = select(0.3, 1.0, cx >= 1.0 && cx < 2.0);
    var b: f32 = select(0.3, 1.0, cx >= 2.0);
    return vec3f(r, g, b) * scanline;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    var coord: vec2f = input.position.xy;
    var style_idx: i32 = i32(u.params[0][1]);
    var crt: vec3f = vec3f(0.0);

    if (style_idx == 0) {
        crt = crt_mask_staggered(coord);
    } else if (style_idx == 1) {
        crt = crt_mask_shadow(coord);
    } else if (style_idx == 2) {
        crt = crt_mask_straight(coord);
    } else {
        crt = crt_mask_scanline(coord);
    }

    var image: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
    var result: vec4f = mix(image, vec4f(image.rgb * crt, image.a), u.params[0][0]);
    result.a = image.a;

    return result;
}
